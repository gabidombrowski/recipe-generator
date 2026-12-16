import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "./index";
import { constraints, ingredientTags } from "./schema";
import {
  configFingerprint,
  constraintSchema,
  resolveConfig,
  type Constraint,
  type DietaryConfig,
  type IngredientTag,
  type StoredConstraint,
} from "~/lib/constraints";
import { type UserId } from "~/server/identity";

/**
 * The dietary configuration store.
 *
 * One read path (`getDietaryConfig`) feeds the planner, the verifier, the
 * grocery builder and the prompt renderer, so all four cannot disagree about
 * what the rules are — the same reason the verifier reuses the planner's rule
 * functions rather than reimplementing them.
 *
 * Everything here starts empty. The committed repository has no rules. Every
 * function is scoped to one user: rules are personal, and an id from a request
 * only ever matches a row its own user owns.
 */

export function listConstraints(userId: UserId): StoredConstraint[] {
  return db
    .select()
    .from(constraints)
    .where(eq(constraints.userId, userId))
    .orderBy(constraints.id)
    .all()
    .flatMap((row) => {
      // A row that fails validation is skipped rather than crashing the app:
      // a rule written by an older schema version should degrade to "absent",
      // not take down the page that would let you fix it.
      const parsed = constraintSchema.safeParse(row.payload);
      if (!parsed.success) return [];
      return [
        {
          id: row.id,
          constraint: parsed.data,
          active: row.active,
          createdAt: row.createdAt,
        },
      ];
    });
}

export function getDietaryConfig(userId: UserId): DietaryConfig {
  return resolveConfig(listConstraints(userId));
}

/** Short hash of the active config, recorded next to `promptHash`. */
export function configHash(config: DietaryConfig): string {
  return createHash("sha256").update(configFingerprint(config)).digest("hex").slice(0, 16);
}

export function addConstraint(userId: UserId, constraint: Constraint): StoredConstraint[] {
  db.insert(constraints)
    .values({ userId, kind: constraint.kind, payload: constraint, active: true })
    .run();
  return listConstraints(userId);
}

export function addConstraints(
  userId: UserId,
  list: readonly Constraint[],
): StoredConstraint[] {
  for (const constraint of list) {
    db.insert(constraints)
      .values({ userId, kind: constraint.kind, payload: constraint, active: true })
      .run();
  }
  return listConstraints(userId);
}

export function setConstraintActive(
  userId: UserId,
  id: number,
  active: boolean,
): StoredConstraint[] {
  db.update(constraints)
    .set({ active })
    .where(and(eq(constraints.id, id), eq(constraints.userId, userId)))
    .run();
  return listConstraints(userId);
}

export function removeConstraint(userId: UserId, id: number): StoredConstraint[] {
  db.delete(constraints)
    .where(and(eq(constraints.id, id), eq(constraints.userId, userId)))
    .run();
  return listConstraints(userId);
}

// ---------------------------------------------------------------------------
// Tag vocabulary
// ---------------------------------------------------------------------------

export function listIngredientTags(userId: UserId): IngredientTag[] {
  return db
    .select()
    .from(ingredientTags)
    .where(eq(ingredientTags.userId, userId))
    .orderBy(ingredientTags.name)
    .all()
    .map((row) => ({
      id: row.id,
      name: row.name,
      matchPatterns: row.matchPatterns,
    }));
}

export function addIngredientTag(
  userId: UserId,
  name: string,
  matchPatterns: string[],
): IngredientTag[] {
  db.insert(ingredientTags)
    .values({ userId, name: name.trim().toLowerCase(), matchPatterns })
    .onConflictDoUpdate({
      target: [ingredientTags.userId, ingredientTags.name],
      set: { matchPatterns },
    })
    .run();
  return listIngredientTags(userId);
}

export function removeIngredientTag(userId: UserId, id: number): IngredientTag[] {
  db.delete(ingredientTags)
    .where(and(eq(ingredientTags.id, id), eq(ingredientTags.userId, userId)))
    .run();
  return listIngredientTags(userId);
}
