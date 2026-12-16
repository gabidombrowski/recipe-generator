import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sqlite } from "./index";
import { type UserId } from "~/server/identity";

/**
 * Hands the data from before per-user rows to its owner.
 *
 * Migration 0011 gave every existing row `user_id = ''`. No session ever has
 * that id, so those rows are invisible until this runs with `OWNER_GITHUB_ID`
 * set — unclaimed data is hidden, never shown to the wrong person.
 *
 * Idempotent: once claimed, nothing is left at `''` and every statement here
 * matches zero rows.
 */

/** Every table with a `user_id` column, in an order that keeps references valid. */
const OWNED_TABLES = [
  "recipes",
  "plan_slots",
  "generation_feedback",
  "scheduler_runs",
  "excluded_ingredients",
  "constraints",
  "ingredient_tags",
  "pantry_staples",
  "leftover_items",
  "grocery_checks",
  "context_chunks",
] as const;

/** The notes file every user shared before notes moved into `context_notes`. */
export const LEGACY_NOTES_FILENAME = "nutrition-context.md";

/** Returns how many rows were claimed. */
export function claimLegacyRows(ownerId: UserId, cwd = process.cwd()): number {
  let claimed = 0;

  sqlite.transaction(() => {
    // Profile and settings are one row per user. If the owner already has
    // rows that were never set up — they signed in while OWNER_GITHUB_ID was
    // unset and got fresh defaults — the legacy rows are the real ones and
    // replace them. If the owner has completed setup since, their current rows
    // win and the legacy ones stay unclaimed rather than being merged blindly.
    const legacySettings = sqlite
      .prepare("SELECT 1 FROM settings WHERE user_id = ''")
      .get();
    const ownerSettings = sqlite
      .prepare("SELECT setup_complete FROM settings WHERE user_id = ?")
      .get(ownerId) as { setup_complete: number } | undefined;
    if (legacySettings && ownerSettings && ownerSettings.setup_complete === 0) {
      sqlite.prepare("DELETE FROM settings WHERE user_id = ?").run(ownerId);
      sqlite.prepare("DELETE FROM profile WHERE user_id = ?").run(ownerId);
    }
    for (const table of ["profile", "settings"] as const) {
      claimed += sqlite
        .prepare(`UPDATE OR IGNORE ${table} SET user_id = ? WHERE user_id = ''`)
        .run(ownerId).changes;
    }

    // `OR IGNORE`: a row whose name the owner already has (a starter recipe
    // seeded while unclaimed, say) keeps `''` instead of failing the whole
    // claim on the unique index. It stays invisible, which is the same as
    // the duplicate it would have been.
    for (const table of OWNED_TABLES) {
      claimed += sqlite
        .prepare(`UPDATE OR IGNORE ${table} SET user_id = ? WHERE user_id = ''`)
        .run(ownerId).changes;
    }

    // Notes: import the shared file once, as the owner's.
    const path = join(cwd, LEGACY_NOTES_FILENAME);
    const hasNotes = sqlite
      .prepare("SELECT 1 FROM context_notes WHERE user_id = ?")
      .get(ownerId);
    if (!hasNotes && existsSync(path)) {
      sqlite
        .prepare("INSERT INTO context_notes (user_id, body) VALUES (?, ?)")
        .run(ownerId, readFileSync(path, "utf8"));
      claimed += 1;
    }
  })();

  return claimed;
}
