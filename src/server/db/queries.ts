import { and, asc, desc, eq, gte, lt, lte } from "drizzle-orm";
import { db } from "./index";
import { toRecipe } from "./recipes";
import { cappedTags } from "~/lib/constraints";
import { getDietaryConfig } from "./config";
import {
  excludedIngredients,
  generationFeedback,
  groceryChecks,
  leftoverItems,
  pantryStaples,
  planSlots,
  recipes,
  schedulerRuns,
} from "./schema";
import { addDays, type IsoDate } from "~/lib/days";
import {
  type MealSource,
  type PlanSlot,
  type Recipe,
  type SchedulerRun,
  type Storage,
} from "~/lib/schemas";
import { type UserId } from "~/server/identity";
import { type PlannedMeal } from "~/server/grocery";
import { type SlotPlan } from "~/server/scheduler/rules";

/**
 * Query helpers shared by the tRPC routers and the scheduler.
 *
 * Both callers need the same reads — the week's slots, the exclude list, recent
 * history — and duplicating them would let the scheduler and the UI drift into
 * disagreeing about what the plan is.
 *
 * Every helper takes the owning user first and scopes by it — including the
 * ones that look a row up by id. An id comes from a request, and a guessed or
 * stale one must match nothing rather than someone else's row.
 */

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

const ownRecipe = (userId: UserId, id: number) =>
  and(eq(recipes.id, id), eq(recipes.userId, userId));

export function listRecipes(userId: UserId): Recipe[] {
  return db
    .select()
    .from(recipes)
    .where(eq(recipes.userId, userId))
    // Explicit: with the (user, name) index SQLite would otherwise hand rows
    // back in name order, silently reshuffling the library from insertion order.
    .orderBy(asc(recipes.id))
    .all()
    .map(toRecipe);
}

export function getRecipe(userId: UserId, id: number): Recipe | null {
  const row = db.query.recipes.findFirst({ where: ownRecipe(userId, id) }).sync();
  return row ? toRecipe(row) : null;
}

export function recipesById(userId: UserId): Map<number, Recipe> {
  return new Map(listRecipes(userId).map((r) => [r.id, r]));
}

export function setFavorite(
  userId: UserId,
  id: number,
  favorite: boolean,
): Recipe | null {
  db.update(recipes).set({ favorite }).where(ownRecipe(userId, id)).run();
  return getRecipe(userId, id);
}

/** True when a row was deleted, false when it was not this user's to delete. */
export function deleteRecipe(userId: UserId, id: number): boolean {
  return db.delete(recipes).where(ownRecipe(userId, id)).run().changes > 0;
}

// ---------------------------------------------------------------------------
// Exclusions
// ---------------------------------------------------------------------------

export function listExcluded(userId: UserId) {
  return db
    .select()
    .from(excludedIngredients)
    .where(eq(excludedIngredients.userId, userId))
    .orderBy(excludedIngredients.name)
    .all();
}

/** Lowercased names, the form every matching predicate expects. */
export function excludedLower(userId: UserId): string[] {
  return listExcluded(userId).map((e) => e.nameLower);
}

export function addExcluded(userId: UserId, name: string) {
  const trimmed = name.trim();
  db.insert(excludedIngredients)
    .values({ userId, name: trimmed, nameLower: trimmed.toLowerCase() })
    .onConflictDoNothing()
    .run();
  return listExcluded(userId);
}

export function removeExcluded(userId: UserId, id: number) {
  db.delete(excludedIngredients)
    .where(
      and(eq(excludedIngredients.id, id), eq(excludedIngredients.userId, userId)),
    )
    .run();
  return listExcluded(userId);
}

// ---------------------------------------------------------------------------
// Pantry
// ---------------------------------------------------------------------------

const ownStaple = (userId: UserId, id: number) =>
  and(eq(pantryStaples.id, id), eq(pantryStaples.userId, userId));

export function listPantry(userId: UserId) {
  return db
    .select()
    .from(pantryStaples)
    .where(eq(pantryStaples.userId, userId))
    .orderBy(pantryStaples.name)
    .all();
}

export function setPantryOnHand(userId: UserId, id: number, onHand: boolean) {
  db.update(pantryStaples).set({ onHand }).where(ownStaple(userId, id)).run();
  return listPantry(userId);
}

export function addPantryStaple(userId: UserId, name: string) {
  db.insert(pantryStaples)
    .values({ userId, name: name.trim(), onHand: false })
    .onConflictDoNothing()
    .run();
  return listPantry(userId);
}

export function removePantryStaple(userId: UserId, id: number) {
  db.delete(pantryStaples).where(ownStaple(userId, id)).run();
  return listPantry(userId);
}

// ---------------------------------------------------------------------------
// Leftovers
// ---------------------------------------------------------------------------

const ownLeftover = (userId: UserId, id: number) =>
  and(eq(leftoverItems.id, id), eq(leftoverItems.userId, userId));

export function listLeftovers(userId: UserId) {
  return db
    .select()
    .from(leftoverItems)
    .where(and(eq(leftoverItems.userId, userId), gte(leftoverItems.portions, 1)))
    .orderBy(desc(leftoverItems.cookedDate))
    .all();
}

export function storePortion(
  userId: UserId,
  recipeName: string,
  cookedDate: IsoDate,
  storage: Storage,
) {
  db.insert(leftoverItems)
    .values({ userId, recipeName, cookedDate, storage, portions: 1 })
    .run();
  return listLeftovers(userId);
}

/** Decrements a stored portion; rows reaching zero are removed. */
export function eatPortion(userId: UserId, id: number) {
  const row = db.query.leftoverItems
    .findFirst({ where: ownLeftover(userId, id) })
    .sync();
  if (!row) return listLeftovers(userId);

  if (row.portions <= 1) {
    db.delete(leftoverItems).where(ownLeftover(userId, id)).run();
  } else {
    db.update(leftoverItems)
      .set({ portions: row.portions - 1 })
      .where(ownLeftover(userId, id))
      .run();
  }
  return listLeftovers(userId);
}

export function discardLeftover(userId: UserId, id: number) {
  db.delete(leftoverItems).where(ownLeftover(userId, id)).run();
  return listLeftovers(userId);
}

// ---------------------------------------------------------------------------
// Plan slots
// ---------------------------------------------------------------------------

export function getWeekSlots(userId: UserId, weekStart: IsoDate): PlanSlot[] {
  const weekEnd = addDays(weekStart, 7);
  return db
    .select()
    .from(planSlots)
    .where(
      and(
        eq(planSlots.userId, userId),
        gte(planSlots.date, weekStart),
        lt(planSlots.date, weekEnd),
      ),
    )
    .orderBy(planSlots.date)
    .all()
    .map((row) => ({
      id: row.id,
      date: row.date,
      meal: row.meal,
      mealSource: row.mealSource,
      recipeId: row.recipeId,
      servings: row.servings,
    }));
}

/**
 * Whether a week has actually been planned, which gates the scheduler's
 * idempotency check.
 *
 * "Planned" means at least one slot holds a recipe — not merely that a row
 * exists. Rows are created by things other than the scheduler: overriding one
 * day's role from Today writes a single slot with no recipe, and under the old
 * `length > 0` test that lone row made the whole week look planned, so
 * "Generate week now" skipped and left six empty days. Keying on an assigned
 * recipe keeps regeneration idempotent while letting a hand-set role through.
 */
export function weekIsPlanned(userId: UserId, weekStart: IsoDate): boolean {
  return getWeekSlots(userId, weekStart).some((slot) => slot.recipeId !== null);
}

/**
 * Writes a planned week.
 *
 * `onConflictDoUpdate` on the unique (user, date, meal) index is what makes
 * regeneration idempotent: re-running over an existing week updates in place
 * rather than erroring or duplicating.
 */
export function writeSlots(
  userId: UserId,
  slots: readonly SlotPlan[],
  overwriteAssigned: boolean,
): number {
  let written = 0;
  for (const slot of slots) {
    const existing = db.query.planSlots
      .findFirst({
        where: and(
          eq(planSlots.userId, userId),
          eq(planSlots.date, slot.date),
          eq(planSlots.meal, slot.meal),
        ),
      })
      .sync();

    // A slot the user has already filled by hand is left alone unless the
    // caller explicitly asked to force-regenerate.
    if (existing && existing.recipeId !== null && !overwriteAssigned) continue;

    db.insert(planSlots)
      .values({
        userId,
        date: slot.date,
        meal: slot.meal,
        mealSource: slot.mealSource,
        recipeId: slot.recipeId,
      })
      .onConflictDoUpdate({
        target: [planSlots.userId, planSlots.date, planSlots.meal],
        set: { mealSource: slot.mealSource, recipeId: slot.recipeId },
      })
      .run();
    written += 1;
  }
  return written;
}

/**
 * Puts a recipe in a slot. A recipe id that is not this user's is refused
 * (null), so a slot can never point into another person's library.
 */
export function assignSlot(
  userId: UserId,
  date: IsoDate,
  meal: string,
  recipeId: number | null,
): PlanSlot[] | null {
  if (recipeId !== null && getRecipe(userId, recipeId) === null) return null;
  db.update(planSlots)
    .set({ recipeId })
    .where(
      and(
        eq(planSlots.userId, userId),
        eq(planSlots.date, date),
        eq(planSlots.meal, meal),
      ),
    )
    .run();
  return getWeekSlots(userId, date);
}

/**
 * Sets a day's role, creating the slot if the scheduler has not been here yet.
 *
 * This has to be an upsert, not an update. Before a week is generated there is
 * no `plan_slots` row for the date, so a bare UPDATE matched nothing, the
 * mutation still reported success, and `plan.today` went back to the role it
 * derives from the profile — the dropdown snapped back to its old value with no
 * error anywhere. `assign` already worked around this by writing the slot first;
 * doing it in one statement means the next caller cannot forget.
 */
export function setSlotMealSource(
  userId: UserId,
  date: IsoDate,
  meal: string,
  mealSource: MealSource,
): void {
  db.insert(planSlots)
    .values({ userId, date, meal, mealSource, recipeId: null })
    .onConflictDoUpdate({
      target: [planSlots.userId, planSlots.date, planSlots.meal],
      // A leftover day eats yesterday's portion and an eat-out day eats
      // elsewhere — neither keeps a recipe.
      set: {
        mealSource,
        ...(mealSource === "leftover" || mealSource === "eat_out"
          ? { recipeId: null }
          : {}),
      },
    })
    .run();
}

export function getSlot(
  userId: UserId,
  date: IsoDate,
  meal: string,
): PlanSlot | null {
  const row = db.query.planSlots
    .findFirst({
      where: and(
        eq(planSlots.userId, userId),
        eq(planSlots.date, date),
        eq(planSlots.meal, meal),
      ),
    })
    .sync();
  return row
    ? {
        id: row.id,
        date: row.date,
        meal: row.meal,
        mealSource: row.mealSource,
        recipeId: row.recipeId,
        servings: row.servings,
      }
    : null;
}

/**
 * Sets how many people eat one slot, creating the slot if the scheduler has
 * not written it yet (the same upsert reasoning as `setSlotMealSource`).
 * `null` goes back to the meal's default.
 */
export function setSlotServings(
  userId: UserId,
  date: IsoDate,
  meal: string,
  mealSource: MealSource,
  servings: number | null,
): void {
  db.insert(planSlots)
    .values({ userId, date, meal, mealSource, recipeId: null, servings })
    .onConflictDoUpdate({
      target: [planSlots.userId, planSlots.date, planSlots.meal],
      set: { servings },
    })
    .run();
}

/**
 * Recipe ids scheduled within `weeks` before `weekStart`.
 *
 * Past plan slots are never deleted precisely so this query can exist — the
 * plan history is what makes repeat-avoidance possible.
 */
export function recentRecipeIds(
  userId: UserId,
  weekStart: IsoDate,
  weeks: number,
): Set<number> {
  if (weeks <= 0) return new Set();
  const windowStart = addDays(weekStart, -7 * weeks);

  const rows = db
    .select({ recipeId: planSlots.recipeId })
    .from(planSlots)
    .where(
      and(
        eq(planSlots.userId, userId),
        gte(planSlots.date, windowStart),
        lt(planSlots.date, weekStart),
      ),
    )
    .all();

  return new Set(
    rows.map((r) => r.recipeId).filter((id): id is number => id !== null),
  );
}

/** The week's slots joined to their recipes, in the shape the grocery list wants. */
export function getWeekMeals(
  userId: UserId,
  weekStart: IsoDate,
  /** Restricts to these meals; omit for every slot in the week. */
  plannedMeals?: readonly string[],
): Array<PlannedMeal & { date: IsoDate; meal: string }> {
  const byId = recipesById(userId);
  const wanted = plannedMeals ? new Set(plannedMeals) : null;
  return getWeekSlots(userId, weekStart)
    .filter((slot) => wanted === null || wanted.has(slot.meal))
    .map((slot) => ({
      date: slot.date,
      meal: slot.meal,
      mealSource: slot.mealSource,
      recipe: slot.recipeId !== null ? (byId.get(slot.recipeId) ?? null) : null,
    }));
}

// ---------------------------------------------------------------------------
// Grocery check state
// ---------------------------------------------------------------------------

export function checkedLineKeys(userId: UserId, weekStart: IsoDate): Set<string> {
  const rows = db
    .select()
    .from(groceryChecks)
    .where(
      and(
        eq(groceryChecks.userId, userId),
        eq(groceryChecks.weekStart, weekStart),
        eq(groceryChecks.checked, true),
      ),
    )
    .all();
  return new Set(rows.map((r) => r.lineKey));
}

/** Keys explicitly unticked — the only way a pantry line stays unticked. */
export function uncheckedLineKeys(userId: UserId, weekStart: IsoDate): Set<string> {
  const rows = db
    .select()
    .from(groceryChecks)
    .where(
      and(
        eq(groceryChecks.userId, userId),
        eq(groceryChecks.weekStart, weekStart),
        eq(groceryChecks.checked, false),
      ),
    )
    .all();
  return new Set(rows.map((r) => r.lineKey));
}

export function setLineChecked(
  userId: UserId,
  weekStart: IsoDate,
  key: string,
  checked: boolean,
): void {
  db.insert(groceryChecks)
    .values({ userId, weekStart, lineKey: key, checked })
    .onConflictDoUpdate({
      target: [groceryChecks.userId, groceryChecks.weekStart, groceryChecks.lineKey],
      set: { checked },
    })
    .run();
}

export function clearChecks(userId: UserId, weekStart: IsoDate): void {
  db.delete(groceryChecks)
    .where(
      and(eq(groceryChecks.userId, userId), eq(groceryChecks.weekStart, weekStart)),
    )
    .run();
}

// ---------------------------------------------------------------------------
// Scheduler runs
// ---------------------------------------------------------------------------

export function recordSchedulerRun(
  userId: UserId,
  run: Omit<SchedulerRun, "id" | "startedAt">,
): void {
  db.insert(schedulerRuns)
    .values({
      userId,
      weekStart: run.weekStart,
      mode: run.mode,
      fellBack: run.fellBack,
      status: run.status,
      slotsCreated: run.slotsCreated,
      aiRecipesCreated: run.aiRecipesCreated,
      message: run.message,
      finishedAt: run.finishedAt,
      verifierVerdicts: run.verifierVerdicts,
    })
    .run();
}

export function latestSchedulerRuns(userId: UserId, limit = 10): SchedulerRun[] {
  return db
    .select()
    .from(schedulerRuns)
    .where(eq(schedulerRuns.userId, userId))
    .orderBy(desc(schedulerRuns.id))
    .limit(limit)
    .all()
    .map((row) => ({
      id: row.id,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      weekStart: row.weekStart,
      mode: row.mode,
      fellBack: row.fellBack,
      status: row.status,
      slotsCreated: row.slotsCreated,
      aiRecipesCreated: row.aiRecipesCreated,
      message: row.message,
      verifierVerdicts: row.verifierVerdicts,
    }));
}

// ---------------------------------------------------------------------------
// Generation feedback
// ---------------------------------------------------------------------------

/** Null when the recipe is not this user's. */
export function addFeedback(
  userId: UserId,
  recipeId: number,
  verdict: "accepted" | "rejected",
  reason: string,
) {
  if (getRecipe(userId, recipeId) === null) return null;
  db.insert(generationFeedback).values({ userId, recipeId, verdict, reason }).run();
  return listFeedback(userId, recipeId);
}

export function listFeedback(userId: UserId, recipeId?: number) {
  const mine = eq(generationFeedback.userId, userId);
  const rows = db
    .select()
    .from(generationFeedback)
    .where(recipeId ? and(mine, eq(generationFeedback.recipeId, recipeId)) : mine)
    .orderBy(desc(generationFeedback.id))
    .all();
  return rows.map((row) => ({
    id: row.id,
    recipeId: row.recipeId,
    verdict: row.verdict,
    reason: row.reason,
    createdAt: row.createdAt,
    promotedToFixture: row.promotedToFixture,
  }));
}

const ownFeedback = (userId: UserId, id: number) =>
  and(eq(generationFeedback.id, id), eq(generationFeedback.userId, userId));

export function markPromoted(userId: UserId, feedbackId: number): void {
  db.update(generationFeedback)
    .set({ promotedToFixture: true })
    .where(ownFeedback(userId, feedbackId))
    .run();
}

export function getFeedback(userId: UserId, feedbackId: number) {
  const row = db.query.generationFeedback
    .findFirst({ where: ownFeedback(userId, feedbackId) })
    .sync();
  return row ?? null;
}

/** Plan slots on or before `date` — used to find yesterday's cook day. */
export function slotsBefore(userId: UserId, date: IsoDate, days: number): PlanSlot[] {
  const start = addDays(date, -days);
  return db
    .select()
    .from(planSlots)
    .where(
      and(
        eq(planSlots.userId, userId),
        gte(planSlots.date, start),
        lte(planSlots.date, date),
      ),
    )
    .orderBy(planSlots.date)
    .all()
    .map((row) => ({
      id: row.id,
      date: row.date,
      meal: row.meal,
      mealSource: row.mealSource,
      recipeId: row.recipeId,
      servings: row.servings,
    }));
}

/** Tags some active cap applies to — what the UI badges. */
export function flaggedTags(userId: UserId): string[] {
  return cappedTags(getDietaryConfig(userId));
}
