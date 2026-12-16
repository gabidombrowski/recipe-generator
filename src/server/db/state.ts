import { eq } from "drizzle-orm";
import { db } from "./index";
import { profile, settings } from "./schema";
import {
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  type Profile,
  type Settings,
} from "~/lib/schemas";
import { type UserId } from "~/server/identity";

/**
 * Access to each user's profile and settings rows.
 *
 * Both are created when a user is first seen (see `seedUser`), so the getters
 * should always find a row — but they fall back to the neutral defaults rather
 * than throwing, because a missing profile should render the setup wizard, not
 * a 500.
 */

/**
 * Reads a row, tolerating a database that has not been migrated yet.
 *
 * A missing table means the app is starting for the very first time, or was
 * built before its volume was mounted. Falling back to the neutral defaults
 * renders the setup wizard, which is the correct thing to show — far better
 * than a 500 on the one screen that could fix the problem.
 */
function readRow<T>(read: () => T | undefined): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function getProfile(userId: UserId): Profile {
  const row = readRow(() =>
    db.query.profile.findFirst({ where: eq(profile.userId, userId) }).sync(),
  );
  if (!row) return DEFAULT_PROFILE;
  return {
    weightKg: row.weightKg,
    heightCm: row.heightCm,
    age: row.age,
    sex: row.sex,
    activityFactor: row.activityFactor,
    deficitKcal: row.deficitKcal,
    proteinPerKg: row.proteinPerKg,
    fatPerKg: row.fatPerKg,
    trainingDays: row.trainingDays,
    cookDays: row.cookDays,
    assemblyDays: row.assemblyDays,
  };
}

export interface SettingsWithSetup extends Settings {
  setupComplete: boolean;
}

export function getSettings(userId: UserId): SettingsWithSetup {
  const row = readRow(() =>
    db.query.settings.findFirst({ where: eq(settings.userId, userId) }).sync(),
  );
  if (!row) return { ...DEFAULT_SETTINGS, setupComplete: false };
  return {
    shoppingDay: row.shoppingDay,
    generationDay: row.generationDay,
    generationTime: row.generationTime,
    timezone: row.timezone,
    aiNovelRecipesPerWeek: row.aiNovelRecipesPerWeek,
    repeatWindowWeeks: row.repeatWindowWeeks,
    plannerMode: row.plannerMode,
    groceryCopyFormat: row.groceryCopyFormat,
    units: row.units,
    cuisines: row.cuisines,
    meals: row.meals,
    plannedMeals: row.plannedMeals,
    mainMeal: row.mainMeal,
    // `?? {}`: a dev server whose cached connection predates the column reads
    // it as undefined until restarted; one person per meal is the right reading.
    mealServings: row.mealServings ?? {},
    // Same stale-connection guard: an unread column means "on", the old behaviour.
    scheduledRunsEnabled: row.scheduledRunsEnabled ?? true,
    aiEnabled: row.aiEnabled ?? true,
    setupComplete: row.setupComplete,
  };
}

/** Every user with a settings row: whom the scheduler plans for. */
export function listUserIds(): UserId[] {
  const rows =
    readRow(() => db.select({ userId: settings.userId }).from(settings).all()) ?? [];
  // `''` marks rows from before per-user data that no owner has claimed yet.
  return rows.map((row) => row.userId).filter((id) => id !== "");
}

export function updateProfile(userId: UserId, next: Profile): Profile {
  db.update(profile)
    .set({ ...next, updatedAt: new Date().toISOString() })
    .where(eq(profile.userId, userId))
    .run();
  return getProfile(userId);
}

export function updateSettings(userId: UserId, next: Settings): SettingsWithSetup {
  db.update(settings)
    .set({ ...next, updatedAt: new Date().toISOString() })
    .where(eq(settings.userId, userId))
    .run();
  return getSettings(userId);
}

/** Marks first-run setup finished. */
export function completeSetup(userId: UserId): void {
  db.update(settings)
    .set({ setupComplete: true })
    .where(eq(settings.userId, userId))
    .run();
}

/**
 * Sends the user back to the wizard.
 *
 * Only the flag moves. Every stored value survives, and the wizard seeds each
 * step from what is there — re-running to adjust one meal shape must not cost
 * you the profile you entered months ago. Clearing data is what the Kitchen and
 * Settings pages are for, individually and on purpose.
 */
export function reopenSetup(userId: UserId): void {
  db.update(settings)
    .set({ setupComplete: false })
    .where(eq(settings.userId, userId))
    .run();
}
