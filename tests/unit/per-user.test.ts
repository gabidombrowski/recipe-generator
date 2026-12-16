import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHarness,
  mockAuth,
  OTHER_ACCOUNT_ID,
  TEST_ACCOUNT_ID,
  type Harness,
  type UserView,
} from "../helpers/harness";

mockAuth();

/**
 * Per-user data: one signed-in person never sees, or changes, another's rows.
 *
 * Every helper takes a user id, so a forgotten scope is usually a compile
 * error. These tests cover what the compiler cannot: a query that takes the id
 * and then ignores it, an id-based mutation that matches someone else's row,
 * and the vector search, whose index has no owner column at all.
 */

let h: Harness;
/** The owner, `TEST_ACCOUNT_ID`. */
let a: UserView;
/** The second allowed person. */
let b: UserView;

beforeAll(async () => {
  h = await createHarness();
  a = h;
  b = await h.asUser(OTHER_ACCOUNT_ID);
});
beforeEach(() => h.reset());
afterAll(() => h.cleanup());

const DATE = "2026-03-04";
const WEEK = "2026-03-01";

describe("seeding", () => {
  it("gives each person their own starter library", () => {
    const mine = a.db.listRecipes();
    const theirs = b.db.listRecipes();

    expect(mine.length).toBeGreaterThan(0);
    expect(theirs.map((r) => r.name)).toEqual(mine.map((r) => r.name));
    // Same dishes, different rows.
    const mineIds = new Set(mine.map((r) => r.id));
    expect(theirs.some((r) => mineIds.has(r.id))).toBe(false);
  });

  it("sends a new person to the setup wizard", async () => {
    expect((await b.caller.setup.state()).settings.setupComplete).toBe(false);
  });
});

describe("recipes", () => {
  it("cannot be read by id across users", async () => {
    const recipe = a.db.listRecipes()[0]!;

    expect(await b.caller.recipes.byId({ id: recipe.id })).toBeNull();
    expect(await a.caller.recipes.byId({ id: recipe.id })).not.toBeNull();
  });

  it("cannot be favourited or deleted by someone else", async () => {
    const recipe = a.db.listRecipes()[0]!;

    await b.caller.recipes.setFavorite({ id: recipe.id, favorite: true });
    await expect(b.caller.recipes.remove({ id: recipe.id })).rejects.toThrow(/No such recipe/);

    const after = a.db.getRecipe(recipe.id);
    expect(after).not.toBeNull();
    expect(after!.favorite).toBe(recipe.favorite);
  });

  it("cannot be put in someone else's plan", async () => {
    const recipe = a.db.listRecipes().find((r) => r.mealType === "cook")!;

    await expect(
      b.caller.plan.assign({ date: DATE, recipeId: recipe.id }),
    ).rejects.toThrow(/No such recipe/);
    // Refused before the slot was created, so nothing is left behind.
    expect(b.db.getWeekSlots(WEEK)).toEqual([]);
  });

  it("cannot take feedback from someone else", async () => {
    const recipe = a.db.listRecipes()[0]!;

    await expect(
      b.caller.generation.submitFeedback({
        recipeId: recipe.id,
        verdict: "rejected",
        reason: "not mine",
      }),
    ).rejects.toThrow(/No such recipe/);
    expect(a.db.listFeedback()).toEqual([]);
  });
});

describe("plans", () => {
  it("keeps the same date and meal separate per person", async () => {
    const mine = a.db.listRecipes().find((r) => r.mealType === "cook")!;
    const theirs = b.db.listRecipes().find((r) => r.mealType === "quick")!;

    await a.caller.plan.assign({ date: DATE, recipeId: mine.id });
    await b.caller.plan.assign({ date: DATE, recipeId: theirs.id });

    const meal = a.state.getSettings().mainMeal;
    expect(a.db.getSlot(DATE, meal)?.recipeId).toBe(mine.id);
    expect(b.db.getSlot(DATE, meal)?.recipeId).toBe(theirs.id);
  });

  it("builds each grocery list from its own plan and its own ticks", async () => {
    const mine = a.db.listRecipes().find((r) => r.mealType === "cook")!;
    await a.caller.plan.setMealSource({ date: DATE, mealSource: "cook" });
    await a.caller.plan.assign({ date: DATE, recipeId: mine.id });

    const aList = await a.caller.grocery.list({ weekStart: WEEK });
    const bList = await b.caller.grocery.list({ weekStart: WEEK });
    const names = (list: typeof aList) =>
      list.sections.flatMap((s) => s.lines.map((l) => l.name));
    expect(names(aList).length).toBeGreaterThan(names(bList).length);

    const line = aList.sections[0]!.lines[0]!;
    await a.caller.grocery.setChecked({ weekStart: WEEK, key: line.key, checked: true });
    expect(b.db.checkedLineKeys(WEEK).size).toBe(0);
    expect(a.db.checkedLineKeys(WEEK).has(line.key)).toBe(true);
  });
});

describe("kitchen", () => {
  it("keeps exclusions personal, and an id from elsewhere matches nothing", async () => {
    const added = await a.caller.kitchen.addExcluded({ name: "Coriander" });
    const id = added.find((e) => e.name === "Coriander")!.id;

    expect(await b.caller.kitchen.excluded()).toEqual([]);
    await b.caller.kitchen.removeExcluded({ id });
    expect(a.db.listExcluded().map((e) => e.name)).toContain("Coriander");
  });

  it("lets two people hold the same exclusion without a clash", async () => {
    await a.caller.kitchen.addExcluded({ name: "Coriander" });
    await b.caller.kitchen.addExcluded({ name: "Coriander" });

    expect(a.db.listExcluded()).toHaveLength(1);
    expect(b.db.listExcluded()).toHaveLength(1);
  });

  it("keeps pantry state personal", async () => {
    const staple = a.db.listPantry()[0]!;
    await b.caller.kitchen.setPantryOnHand({ id: staple.id, onHand: true });
    await b.caller.kitchen.removePantryStaple({ id: staple.id });

    const after = a.db.listPantry().find((p) => p.id === staple.id);
    expect(after?.onHand).toBe(false);
  });

  it("keeps leftovers personal", async () => {
    const stored = a.db.storePortion("Dal", DATE, "fridge");
    const id = stored[0]!.id;

    expect(b.db.listLeftovers()).toEqual([]);
    b.db.eatPortion(id);
    b.db.discardLeftover(id);
    expect(a.db.listLeftovers()).toHaveLength(1);
  });

  it("keeps dietary rules personal", async () => {
    const rules = a.config.addConstraint({ kind: "note", text: "more fibre" });
    const id = rules[0]!.id;

    expect(b.config.listConstraints()).toEqual([]);
    b.config.setConstraintActive(id, false);
    b.config.removeConstraint(id);
    expect(a.config.listConstraints()[0]?.active).toBe(true);
  });
});

describe("settings and notes", () => {
  it("keeps profile and settings personal", () => {
    a.state.updateSettings({ ...a.state.getSettings(), shoppingDay: "Friday" });
    a.state.completeSetup();

    expect(b.state.getSettings().shoppingDay).not.toBe("Friday");
    expect(b.state.getSettings().setupComplete).toBe(false);
  });

  it("keeps notes personal", async () => {
    a.notes.saveNotes("my coach says more fibre");

    expect((await a.caller.context.get()).content).toBe("my coach says more fibre");
    const theirs = await b.caller.context.get();
    expect(theirs.exists).toBe(false);
    expect(theirs.content).not.toContain("more fibre");
  });

  it("exports only your own data", async () => {
    a.db.setFavorite(a.db.listRecipes()[0]!.id, true);
    a.db.addExcluded("Coriander");

    const theirs = await b.caller.context.exportData();
    expect(theirs.favorites).toEqual([]);
    expect(theirs.excluded).toEqual([]);
  });
});

describe("vector search", () => {
  it("finds your own nearest rows even when someone else's are all closer", async () => {
    const { sqlite, vectorSearchAvailable } = await import("~/server/db/index");
    const { nearestForUser } = await import("~/server/embeddings/index");
    expect(vectorSearchAvailable()).toBe(true);

    // A unit vector along one axis, and a nearly-identical one; and the same
    // pair on another axis. A's rows sit right on the query; B's sit far off.
    const vector = (axis: number, wobble = 0) => {
      const v = new Float32Array(384);
      v[axis] = 1;
      v[(axis + 1) % 384] = wobble;
      return v;
    };
    const blob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    const insert = sqlite.prepare("INSERT INTO vec_recipes(recipe_id, embedding) VALUES (?, ?)");

    const mine = a.db.listRecipes().slice(0, 5);
    const theirs = b.db.listRecipes().slice(0, 2);
    for (const r of mine) insert.run(BigInt(r.id), blob(vector(0, 0.01)));
    for (const r of theirs) insert.run(BigInt(r.id), blob(vector(200)));

    const hits = nearestForUser(
      "vec_recipes",
      "recipe_id",
      vector(0),
      theirs.map((r) => r.id),
      2,
    );

    // A global top-2 then filtered would return nothing: all five of A's rows
    // are closer. Scoped first, B gets exactly their own two.
    expect(hits.map((hit) => hit.id).sort()).toEqual(theirs.map((r) => r.id).sort());
  });
});

describe("claiming data from before per-user rows", () => {
  it("hands unowned rows to the owner, once, and to nobody else", async () => {
    const { sqlite } = await import("~/server/db/index");
    const { claimLegacyRows } = await import("~/server/db/owner");

    sqlite
      .prepare("INSERT INTO excluded_ingredients (user_id, name, name_lower) VALUES ('', 'Celery', 'celery')")
      .run();
    expect(a.db.listExcluded()).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "claim-"));
    try {
      writeFileSync(join(dir, "nutrition-context.md"), "# Old notes\n");
      expect(claimLegacyRows(TEST_ACCOUNT_ID, dir)).toBeGreaterThan(0);
      // Nothing left to claim.
      expect(claimLegacyRows(TEST_ACCOUNT_ID, dir)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(a.db.listExcluded().map((e) => e.name)).toEqual(["Celery"]);
    expect(a.notes.getNotes()).toBe("# Old notes\n");
    expect(b.db.listExcluded()).toEqual([]);
    expect(b.notes.getNotes()).toBeNull();
  });

  it("replaces the owner's untouched defaults with the old profile", async () => {
    const { sqlite } = await import("~/server/db/index");
    const { claimLegacyRows } = await import("~/server/db/owner");

    // The pre-migration singleton rows, as 0011 leaves them: setup done.
    sqlite.prepare("UPDATE settings SET user_id = '', setup_complete = 1, shopping_day = 'Friday' WHERE user_id = ?").run(TEST_ACCOUNT_ID);
    sqlite.prepare("UPDATE profile SET user_id = '' WHERE user_id = ?").run(TEST_ACCOUNT_ID);
    // And the fresh defaults the owner got by signing in before claiming.
    const { seedUser } = await import("~/server/db/seed");
    seedUser(TEST_ACCOUNT_ID, null);
    expect(a.state.getSettings().setupComplete).toBe(false);

    const empty = mkdtempSync(join(tmpdir(), "claim-"));
    try {
      claimLegacyRows(TEST_ACCOUNT_ID, empty);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }

    expect(a.state.getSettings().setupComplete).toBe(true);
    expect(a.state.getSettings().shoppingDay).toBe("Friday");
  });

  it("keeps the old recipe, and its history, over a same-name starter", async () => {
    const { sqlite } = await import("~/server/db/index");
    const { claimLegacyRows } = await import("~/server/db/owner");
    const { seedUser } = await import("~/server/db/seed");

    const before = a.db.listRecipes();
    const legacy = before[0]!;
    // The library as 0011 leaves it, with a plan slot on the old recipe...
    sqlite.prepare("UPDATE recipes SET user_id = '' WHERE user_id = ?").run(TEST_ACCOUNT_ID);
    sqlite
      .prepare("INSERT INTO plan_slots (user_id, date, meal, meal_source, recipe_id) VALUES ('', ?, 'Dinner', 'library', ?)")
      .run(DATE, legacy.id);
    // ...then a boot without OWNER_GITHUB_ID seeds the same starters again,
    // and the owner plans one of those copies.
    seedUser(TEST_ACCOUNT_ID, null);
    const dup = a.db.listRecipes().find((r) => r.name === legacy.name)!;
    expect(dup.id).not.toBe(legacy.id);
    sqlite
      .prepare("INSERT INTO plan_slots (user_id, date, meal, meal_source, recipe_id) VALUES (?, '2026-03-05', 'Dinner', 'library', ?)")
      .run(TEST_ACCOUNT_ID, dup.id);

    const empty = mkdtempSync(join(tmpdir(), "claim-"));
    try {
      claimLegacyRows(TEST_ACCOUNT_ID, empty);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }

    const after = a.db.listRecipes();
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    const slotRecipes = sqlite
      .prepare("SELECT recipe_id AS id FROM plan_slots WHERE user_id = ? ORDER BY date")
      .all(TEST_ACCOUNT_ID) as { id: number }[];
    expect(slotRecipes.map((s) => s.id)).toEqual([legacy.id, legacy.id]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM recipes WHERE user_id = ''").get()).toEqual({ n: 0 });
  });
});

describe("weekly scheduler", () => {
  it("drops the task of someone taken off the allowlist", async () => {
    const { registerScheduler } = await import("~/server/scheduler/cron");
    const tasks = () =>
      [...((globalThis as { __schedulerTasks?: Map<string, unknown> }).__schedulerTasks?.keys() ?? [])];
    a.state.completeSetup();
    b.state.completeSetup();
    const allowed = process.env.ALLOWED_GITHUB_ID;
    try {
      registerScheduler();
      expect(tasks().sort()).toEqual([TEST_ACCOUNT_ID, OTHER_ACCOUNT_ID].sort());

      vi.stubEnv("ALLOWED_GITHUB_ID", TEST_ACCOUNT_ID);
      registerScheduler();
      expect(tasks()).toEqual([TEST_ACCOUNT_ID]);
    } finally {
      // Leave no live cron task behind for the rest of the run.
      vi.stubEnv("ALLOWED_GITHUB_ID", allowed ?? "");
      a.state.reopenSetup();
      b.state.reopenSetup();
      registerScheduler();
    }
  });
});
