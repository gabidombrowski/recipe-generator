import { eq } from "drizzle-orm";
import { db } from "~/server/db/index";
import { contextNotes } from "~/server/db/schema";
import { type UserId } from "~/server/identity";

/**
 * Each user's free-text notes: how a cut is going, what has been tasting good,
 * notes to bring to a coach. They feed generation through retrieval (see
 * `~/server/embeddings/context`).
 *
 * These were one `nutrition-context.md` file in the app's working directory
 * until the app had more than one user. The owner's copy is imported once by
 * `claimLegacyRows`; after that the database is the source of truth.
 */

/** Null when this user has never saved notes. */
export function getNotes(userId: UserId): string | null {
  const row = db.query.contextNotes
    .findFirst({ where: eq(contextNotes.userId, userId) })
    .sync();
  return row ? row.body : null;
}

export function saveNotes(userId: UserId, body: string): void {
  const updatedAt = new Date().toISOString();
  db.insert(contextNotes)
    .values({ userId, body, updatedAt })
    .onConflictDoUpdate({ target: contextNotes.userId, set: { body, updatedAt } })
    .run();
}
