import { createHash } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db, sqlite, vectorSearchAvailable } from "~/server/db/index";
import { contextChunks } from "~/server/db/schema";
import { loggerFor } from "~/server/logger";
import { embed, nearestForUser } from "~/server/embeddings/index";
import { type UserId } from "~/server/identity";

/**
 * Retrieval over each user's free-text notes (see `~/server/notes`).
 *
 * The notes are capped at 256 KB — roughly 64k tokens, which is far
 * too much to put in front of the model on every generation, and most of it is
 * irrelevant to any one recipe. So it is chunked, embedded, and only the pieces
 * that resemble the current request are injected.
 *
 * This is the case retrieval is genuinely for: unstructured text, too large to
 * inline, variably relevant. Unlike the recipe index — which is a demonstration
 * at the current corpus size — there is no keyword fallback that would do as
 * well here, because the notes use the user's own words rather than ingredient
 * names.
 */

const log = loggerFor("context-retrieval");

/**
 * Chunk size in characters. Small enough that three chunks stay a modest
 * addition to the prompt, large enough that a paragraph is rarely split.
 */
const MAX_CHUNK_CHARS = 1200;

export interface ContextChunk {
  ordinal: number;
  heading: string | null;
  body: string;
}

/**
 * Splits markdown on headings first, then packs paragraphs up to the size cap.
 *
 * Heading-first matters: a heading is the strongest signal of what a passage is
 * about, and carrying it onto every chunk beneath it keeps an orphaned
 * paragraph interpretable both to the embedding model and to a reader.
 */
export function chunkContext(markdown: string): ContextChunk[] {
  interface Section {
    heading: string | null;
    lines: string[];
  }

  let current: Section = { heading: null, lines: [] };
  const sections: Section[] = [current];

  for (const line of markdown.split(/\r?\n/)) {
    const headingMatch = /^#{1,6}\s+(.*)$/.exec(line);
    if (headingMatch) {
      const heading = (headingMatch[1] ?? "").trim();
      // `#` with nothing after it is not a heading. Normalising to null here
      // keeps one representation of "no heading" rather than two that behave
      // the same but store differently.
      current = { heading: heading === "" ? null : heading, lines: [] };
      sections.push(current);
    } else {
      current.lines.push(line);
    }
  }

  const chunks: ContextChunk[] = [];
  let ordinal = 0;

  for (const section of sections) {
    const paragraphs = section.lines
      .join("\n")
      // A blank line in Markdown may contain spaces or tabs, so `\n{2,}` alone
      // silently merged paragraphs separated by one.
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);

    let buffer = "";
    const flush = () => {
      if (!buffer) return;
      chunks.push({ ordinal: ordinal++, heading: section.heading, body: buffer });
      buffer = "";
    };

    for (const paragraph of paragraphs) {
      // A single paragraph over the cap becomes its own chunk rather than
      // being cut mid-sentence; the cap is a target, not a hard limit.
      if (buffer && buffer.length + paragraph.length + 2 > MAX_CHUNK_CHARS) flush();
      buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph;
      if (buffer.length >= MAX_CHUNK_CHARS) flush();
    }
    flush();
  }

  return chunks;
}

/** What gets embedded: the heading and body together, so context survives. */
function embeddingTextFor(chunk: ContextChunk): string {
  return chunk.heading ? `${chunk.heading}. ${chunk.body}` : chunk.body;
}

const asVecKey = (chunkId: number): bigint => BigInt(chunkId);

/**
 * Rebuilds one user's index from their notes' current contents.
 *
 * A full rebuild rather than a diff: the notes are small, edits move chunk
 * boundaries around anyway, and a stale chunk that no longer exists in them
 * would silently keep influencing generation.
 */
/**
 * Reindexing is a destructive rebuild with awaited embedding calls in the
 * middle, so two of them interleaving would leave the index neither the old
 * content nor the new. Saves are queued behind each other instead.
 *
 * An in-process queue is the right scope: this is a single-instance app, the
 * same reasoning the rate limiter documents.
 */
let reindexQueue: Promise<unknown> = Promise.resolve();

export function reindexContext(userId: UserId, markdown: string): Promise<number> {
  const run = reindexQueue.then(
    () => rebuildContextIndex(userId, markdown),
    () => rebuildContextIndex(userId, markdown),
  );
  // Keep the chain alive after a rejection, or one failure blocks every save
  // that follows it.
  reindexQueue = run.catch(() => undefined);
  return run;
}

async function rebuildContextIndex(userId: UserId, markdown: string): Promise<number> {
  // Clear first, and unconditionally. Returning early on an unavailable
  // extension used to leave the previous index in place, so notes edited while
  // sqlite-vec could not load stayed indexed under their old text — and were
  // retrieved as if current the next time it did load. An empty index is
  // wrong in the harmless direction; a stale one is not.
  // Only this user's chunks: the vectors go first, while their ids can still
  // be found by owner.
  const oldIds = db
    .select({ id: contextChunks.id })
    .from(contextChunks)
    .where(eq(contextChunks.userId, userId))
    .all()
    .map((row) => row.id);
  if (vectorSearchAvailable()) {
    const deleteVector = sqlite.prepare("DELETE FROM vec_context WHERE chunk_id = ?");
    for (const id of oldIds) deleteVector.run(asVecKey(id));
  }
  db.delete(contextChunks).where(eq(contextChunks.userId, userId)).run();
  if (!vectorSearchAvailable()) return 0;

  const chunks = chunkContext(markdown);
  if (chunks.length === 0) return 0;

  let indexed = 0;
  for (const chunk of chunks) {
    const text = embeddingTextFor(chunk);
    const vector = await embed(text);
    if (!vector) {
      // The model went away mid-run. Everything already written matches the
      // file, and the rest is simply absent — a short index, never a stale one.
      log.warn({ indexed, of: chunks.length }, "embedding unavailable; index is partial");
      break;
    }

    const row = db
      .insert(contextChunks)
      .values({
        userId,
        ordinal: chunk.ordinal,
        heading: chunk.heading,
        body: chunk.body,
        contentHash: createHash("sha256").update(text).digest("hex").slice(0, 16),
      })
      .returning({ id: contextChunks.id })
      .get();

    sqlite
      .prepare("INSERT INTO vec_context(chunk_id, embedding) VALUES (?, ?)")
      .run(
        asVecKey(row.id),
        Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength),
      );
    indexed += 1;
  }

  log.info({ userId, chunks: chunks.length, indexed }, "context reindexed");
  return indexed;
}

/**
 * Top-k of this user's context chunks resembling a generation request.
 *
 * Returned in note order rather than by score, so several retrieved passages
 * read the way they were written instead of in similarity order.
 */
export async function similarContext(
  userId: UserId,
  query: string,
  k = 3,
  queryVector?: Float32Array | null,
): Promise<ContextChunk[]> {
  if (!vectorSearchAvailable()) return [];

  const vector = queryVector === undefined ? await embed(query) : queryVector;
  if (!vector) return [];

  const mine = db
    .select({ id: contextChunks.id })
    .from(contextChunks)
    .where(eq(contextChunks.userId, userId))
    .all()
    .map((row) => row.id);
  const hits = nearestForUser("vec_context", "chunk_id", vector, mine, k).map(
    (hit) => hit.id,
  );
  if (hits.length === 0) return [];

  const rows = db
    .select()
    .from(contextChunks)
    .where(and(eq(contextChunks.userId, userId), inArray(contextChunks.id, hits)))
    .orderBy(asc(contextChunks.ordinal))
    .all();

  return rows.map((r) => ({
    ordinal: r.ordinal,
    heading: r.heading,
    body: r.body,
  }));
}
