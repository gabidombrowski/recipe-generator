import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { protectedProcedure, router } from "../init";
import {
  listExcluded,
  listLeftovers,
  listPantry,
  listRecipes,
} from "~/server/db/queries";
import { getProfile, getSettings } from "~/server/db/state";
import { computeMacroPlan } from "~/lib/macros";
import { reindexContext } from "~/server/embeddings/context";
import { loggerFor } from "~/server/logger";
import { getNotes, saveNotes } from "~/server/notes";

/**
 * The context bridge.
 *
 * Each user's free-text notes, for the things that don't belong in a schema —
 * how a cut is going, what's been tasting good, notes to bring to a coach. They
 * are editable in the app and exportable as JSON, so the data is portable
 * rather than trapped in a SQLite file on one server.
 */

const log = loggerFor("context");

const EXAMPLE_FILE = join(process.cwd(), "nutrition-context.example.md");

/** Cap the writable size so a paste accident cannot fill the disk. */
const MAX_CONTEXT_BYTES = 256 * 1024;

export const contextRouter = router({
  get: protectedProcedure.query(({ ctx }) => {
    const notes = getNotes(ctx.userId);
    if (notes !== null) return { content: notes, exists: true };
    // Seed the editor with the committed example so a fresh clone has a shape
    // to start from rather than a blank box.
    const example = existsSync(EXAMPLE_FILE)
      ? readFileSync(EXAMPLE_FILE, "utf8")
      : "";
    return { content: example, exists: false };
  }),

  save: protectedProcedure
    .input(
      z.object({
        // `.max()` counts characters, not bytes. The cap exists to bound what
        // lands on disk, and a file of multi-byte characters can be several
        // times its character count, so the byte length is what gets checked.
        content: z
          .string()
          // Cheap first-line guard so an absurd payload is rejected before the
          // byte length is computed. The refine below stays the source of truth.
          .max(MAX_CONTEXT_BYTES, {
            message: `Context must be ${MAX_CONTEXT_BYTES} bytes or fewer.`,
          })
          .refine(
            (value) => Buffer.byteLength(value, "utf8") <= MAX_CONTEXT_BYTES,
            { message: `Context must be ${MAX_CONTEXT_BYTES} bytes or fewer.` },
          ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      saveNotes(ctx.userId, input.content);

      // Re-embed so the next generation retrieves against what was just saved.
      // A failure here must not fail the save: the notes are the source of truth
      // and the index is a derivative that a later save will rebuild.
      let indexedChunks = 0;
      try {
        indexedChunks = await reindexContext(ctx.userId, input.content);
      } catch (error) {
        log.warn({ err: error }, "context saved but reindex failed");
      }

      return {
        ok: true,
        bytes: Buffer.byteLength(input.content, "utf8"),
        indexedChunks,
      };
    }),

  /** Everything worth taking elsewhere, as one JSON document. */
  exportData: protectedProcedure.query(({ ctx }) => {
    const profile = getProfile(ctx.userId);
    const settings = getSettings(ctx.userId);

    return {
      exportedAt: new Date().toISOString(),
      profile,
      settings,
      macroPlan: computeMacroPlan(profile),
      favorites: listRecipes(ctx.userId).filter((r) => r.favorite),
      excluded: listExcluded(ctx.userId).map((e) => e.name),
      pantry: listPantry(ctx.userId),
      leftovers: listLeftovers(ctx.userId),
    };
  }),
});
