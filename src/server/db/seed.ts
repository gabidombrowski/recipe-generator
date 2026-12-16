import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "./index";
import { runMigrations } from "./migrate";
import { claimLegacyRows } from "./owner";
import { insertRecipeIfAbsent } from "./recipes";
import { SEED_PANTRY_STAPLES, SEED_RECIPES } from "./seed-data";
import { pantryStaples, profile, settings } from "./schema";
import {
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  type LocalSeed,
  localSeedSchema,
} from "~/lib/schemas";
import { allowedGitHubIds, ownerGitHubId, type UserId } from "~/server/identity";

/**
 * Seeding, and the local-values escape hatch.
 *
 * Committed code ships neutral defaults and `setupComplete: false`, which is
 * what makes the first-run wizard appear. If a gitignored `seed.local.json`
 * exists, its values are applied instead and setup is marked complete — so the
 * owner of the repo skips the wizard without a single personal number ever
 * reaching a commit.
 *
 * Seeding is per user. Each allowed person gets their own profile, settings,
 * starter recipes and pantry the first time they are seen; only the owner
 * (the `:owner` in `GITHUB_USERS`) gets `seed.local.json`, because it holds the owner's
 * numbers.
 */

export const LOCAL_SEED_FILENAME = "seed.local.json";

export interface SeedResult {
  usedLocalSeed: boolean;
  recipesCreated: number;
  pantryCreated: number;
}

/**
 * Reads and validates `seed.local.json`, or returns null if it is absent.
 *
 * `SEED_SKIP_LOCAL=1` refuses the file even when it exists. The demo fixture
 * recorder sets it because its guarantee is "synthetic by construction" — a
 * temp database it seeds must not quietly absorb the owner's real profile
 * just because the recorder happens to run from a working tree that has one.
 * That exact absorption happened; this is the latch against it.
 */
export function readLocalSeed(cwd = process.cwd()): LocalSeed | null {
  if (process.env.SEED_SKIP_LOCAL === "1") return null;
  const path = resolve(cwd, LOCAL_SEED_FILENAME);
  if (!existsSync(path)) return null;

  try {
    return localSeedSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    // A malformed local seed should be loud but must not stop the app from
    // booting — the wizard is a complete fallback path.
    console.error(
      `[seed] ${LOCAL_SEED_FILENAME} is present but invalid; falling back to the setup wizard.`,
      error,
    );
    return null;
  }
}

/**
 * Creates one user's rows if they are missing. Idempotent: the profile and
 * settings rows are only created when absent, and recipes and staples are
 * matched by name within this user's own rows.
 */
export function seedUser(userId: UserId, localSeed: LocalSeed | null): SeedResult {
  const hasProfile = db.query.profile
    .findFirst({ where: eq(profile.userId, userId) })
    .sync();
  if (!hasProfile) {
    const p = localSeed ?? DEFAULT_PROFILE;
    db.insert(profile)
      .values({
        userId,
        weightKg: p.weightKg,
        heightCm: p.heightCm,
        age: p.age,
        sex: p.sex,
        activityFactor: p.activityFactor,
        deficitKcal: p.deficitKcal,
        proteinPerKg: p.proteinPerKg,
        fatPerKg: p.fatPerKg,
        trainingDays: p.trainingDays,
        cookDays: p.cookDays,
        assemblyDays: p.assemblyDays,
      })
      .run();
  }

  const hasSettings = db.query.settings
    .findFirst({ where: eq(settings.userId, userId) })
    .sync();
  if (!hasSettings) {
    const s = localSeed ?? DEFAULT_SETTINGS;
    db.insert(settings)
      .values({
        userId,
        shoppingDay: s.shoppingDay,
        generationDay: s.generationDay,
        generationTime: s.generationTime,
        timezone: s.timezone,
        aiNovelRecipesPerWeek: s.aiNovelRecipesPerWeek,
        repeatWindowWeeks: s.repeatWindowWeeks,
        plannerMode: s.plannerMode,
        groceryCopyFormat: s.groceryCopyFormat,
        units: s.units,
        cuisines: s.cuisines,
        meals: s.meals,
        plannedMeals: s.plannedMeals,
        mainMeal: s.mainMeal,
        // A local seed means the owner has already supplied real values, so
        // there is nothing left for the wizard to ask.
        setupComplete: localSeed !== null,
      })
      .run();
  }

  let recipesCreated = 0;
  for (const body of SEED_RECIPES) {
    const { created } = insertRecipeIfAbsent(userId, body, { source: "seed" });
    if (created) recipesCreated += 1;
  }

  const existingStaples = new Set(
    db.query.pantryStaples
      .findMany({ where: eq(pantryStaples.userId, userId) })
      .sync()
      .map((s) => s.name),
  );
  const newStaples = SEED_PANTRY_STAPLES.filter((n) => !existingStaples.has(n));
  if (newStaples.length > 0) {
    db.insert(pantryStaples)
      .values(newStaples.map((name) => ({ userId, name, onHand: false })))
      .run();
  }

  return {
    usedLocalSeed: localSeed !== null,
    recipesCreated,
    pantryCreated: newStaples.length,
  };
}

/** Users already seeded by this process, so the per-request check is free. */
const seeded = new Set<UserId>();

/**
 * Makes sure a signed-in user has rows to read. Called on every authenticated
 * request; after the first call per user per process it is a set lookup.
 */
export function ensureUser(userId: UserId, cwd = process.cwd()): void {
  if (seeded.has(userId)) return;
  seedUser(userId, userId === ownerGitHubId() ? readLocalSeed(cwd) : null);
  seeded.add(userId);
}

/**
 * Boot-time seeding: hands the pre-multi-user rows to the owner, then seeds
 * everyone on the allowlist so their scheduled runs exist before they first
 * sign in. Safe to run on every boot.
 */
export function seedDatabase(cwd = process.cwd()): SeedResult & {
  usersSeeded: number;
  legacyRowsClaimed: number;
} {
  // Re-checked from scratch: a test harness truncates between runs, and a
  // stale entry would make `ensureUser` skip a user who no longer has rows.
  seeded.clear();
  const owner = ownerGitHubId();
  const legacyRowsClaimed = owner ? claimLegacyRows(owner, cwd) : 0;

  const totals: SeedResult = { usedLocalSeed: false, recipesCreated: 0, pantryCreated: 0 };
  const users = new Set([...(owner ? [owner] : []), ...allowedGitHubIds()]);
  for (const userId of users) {
    const result = seedUser(userId, userId === owner ? readLocalSeed(cwd) : null);
    seeded.add(userId);
    totals.usedLocalSeed ||= result.usedLocalSeed;
    totals.recipesCreated += result.recipesCreated;
    totals.pantryCreated += result.pantryCreated;
  }
  return { ...totals, usersSeeded: users.size, legacyRowsClaimed };
}

// Allow `npm run db:seed` to drive this directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  runMigrations();
  const result = seedDatabase();
  console.log(
    `Seeded ${result.recipesCreated} recipe(s) and ${result.pantryCreated} pantry staple(s).`,
  );
  console.log(
    result.usedLocalSeed
      ? `Applied values from ${LOCAL_SEED_FILENAME}; the setup wizard is skipped.`
      : `No ${LOCAL_SEED_FILENAME} found; the app will open the first-run setup wizard.`,
  );
}
