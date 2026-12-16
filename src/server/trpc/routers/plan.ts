import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "../init";
import {
  assignSlot,
  excludedLower,
  flaggedTags,
  getRecipe,
  getSlot,
  getWeekSlots,
  latestSchedulerRuns,
  listLeftovers,
  listRecipes,
  recentRecipeIds,
  setSlotMealSource,
  setSlotServings,
  weekIsPlanned,
  writeSlots,
} from "~/server/db/queries";
import { getProfile, getSettings } from "~/server/db/state";
import { getDietaryConfig } from "~/server/db/config";
import { runWeeklyGeneration } from "~/server/scheduler/run";
import { planWeekDeterministically } from "~/server/scheduler/deterministic";
import { deriveSlotRoles, eligibleMealTypes } from "~/server/scheduler/rules";
import { isAiAvailable } from "~/server/llm/availability";
import {
  addDays,
  dayOfWeekFor,
  daysBetween,
  todayInTimezone,
  weekDates,
  weekStartFor,
} from "~/lib/days";
import {
  computeMacroPlan,
  isTrainingDay,
  splitAcrossMeals,
} from "~/lib/macros";
import {
  isoDateSchema,
  mealSourceSchema,
  servingsCountSchema,
} from "~/lib/schemas";
import { defaultServingsFor, slotKey } from "~/lib/servings";
import { weekPortions } from "~/server/servings";

/**
 * The Today and Weekly plan views.
 *
 * Day *type* (training vs rest) comes from the profile; day *role* (cook,
 * leftover, assembly, quick) comes from the plan slot, which the scheduler
 * derived from settings. Both are overridable — the role by editing the slot,
 * the type by a client-side toggle passed in as `trainingOverride`, because a
 * one-off swapped gym day should not require editing the profile.
 */

/** Fridge portions are next-day food. Past that, the badge turns into a warning. */
export const FRIDGE_SAFE_DAYS = 1;

function guidanceFor(role: string): string {
  switch (role) {
    case "cook":
      return "Cook day: pick a cook recipe, double it, refrigerate the second portion promptly.";
    case "leftover":
      return "Leftover day: eat yesterday's refrigerated portion.";
    case "assembly":
      return "Assembly day: no cooking — put something together from what's in the house.";
    case "eat_out":
      return "Eating out: a restaurant, a party, someone else's table. Nothing to plan, nothing to buy — the targets stay as a reference, not a rule.";
    default:
      return "Quick day: 5-10 minutes, one pan.";
  }
}

export const planRouter = router({
  today: protectedProcedure
    .input(
      z.object({
        /** Overrides the profile's training-day detection for today only. */
        trainingOverride: z.boolean().nullable().default(null),
        /** Lets the UI preview another date. */
        date: isoDateSchema.optional(),
      }),
    )
    .query(({ ctx, input }) => {
      const profile = getProfile(ctx.userId);
      const settings = getSettings(ctx.userId);
      const date = input.date ?? todayInTimezone(settings.timezone);
      const day = dayOfWeekFor(date);

      const training = input.trainingOverride ?? isTrainingDay(profile, day);
      const plan = computeMacroPlan(profile);
      const targets = training ? plan.training : plan.rest;

      // One entry per planned meal. The derived roles are the fallback for any
      // meal the scheduler has not written a slot for yet.
      const derived = deriveSlotRoles(
        weekStartFor(date, settings.generationDay),
        profile,
        { meals: settings.plannedMeals, mainMeal: settings.mainMeal },
      ).filter((s) => s.date === date);

      const meals = settings.plannedMeals.map((meal) => {
        const slot = getSlot(ctx.userId, date, meal);
        const role =
          slot?.mealSource ??
          derived.find((d) => d.meal === meal)?.mealSource ??
          "quick";
        const mealRecipe = slot?.recipeId ? getRecipe(ctx.userId, slot.recipeId) : null;
        return {
          meal,
          isMain: meal === settings.mainMeal,
          role,
          guidance: guidanceFor(role),
          recipe: mealRecipe,
          eligibleMealTypes: eligibleMealTypes(role),
        };
      });

      // The main meal still drives the page's headline state, so existing
      // callers keep working while the UI grows a per-meal view.
      const main = meals.find((m) => m.isMain) ?? meals[0];
      const role = main?.role ?? "quick";
      const recipe = main?.recipe ?? null;

      const leftovers = listLeftovers(ctx.userId).map((item) => {
        const ageDays = daysBetween(item.cookedDate, date);
        return {
          ...item,
          ageDays,
          // Freezer items never warn; fridge items warn the day after cooking.
          atRisk: item.storage === "fridge" && ageDays > FRIDGE_SAFE_DAYS,
          dueToday: item.storage === "fridge" && ageDays === FRIDGE_SAFE_DAYS,
        };
      });

      return {
        date,
        day,
        training,
        trainingIsOverridden: input.trainingOverride !== null,
        role,
        guidance: guidanceFor(role),
        targets,
        recipe,
        meals,
        mainMeal: settings.mainMeal,
        /** Each planned meal's share of the day, split evenly. */
        mealTargets: splitAcrossMeals(targets, settings.meals),
        // Today's exposure to whatever the user's guidelines limit, counted
        // from what is actually planned.
        flaggedTags: flaggedTags(ctx.userId),
        flaggedIngredients:
          recipe?.ingredients
            .filter((i) =>
              i.tags.some((t) => flaggedTags(ctx.userId).includes(t.toLowerCase())),
            )
            .map((i) => i.name) ?? [],
        leftovers,
        yesterdayWasCookDay:
          getSlot(ctx.userId, addDays(date, -1), settings.mainMeal)?.mealSource === "cook",
      };
    }),

  /**
   * The next day that still needs a recipe, starting from today.
   *
   * This is what "use it for my next meal" resolves to. Leftover days are
   * skipped because they are eaten from the fridge and never hold a recipe —
   * queueing into one would look like it worked and change nothing.
   *
   * Searches two weeks: the current one and the next, so the answer does not
   * become "nothing" merely because today is Saturday.
   */
  nextOpenSlot: protectedProcedure.query(({ ctx }) => {
    const profile = getProfile(ctx.userId);
    const settings = getSettings(ctx.userId);
    const today = todayInTimezone(settings.timezone);
    const thisWeek = weekStartFor(today, settings.generationDay);

    const options = {
      meals: settings.plannedMeals,
      mainMeal: settings.mainMeal,
    };
    const candidates = [
      ...deriveSlotRoles(thisWeek, profile, options),
      ...deriveSlotRoles(addDays(thisWeek, 7), profile, options),
    ].filter((slot) => slot.date >= today);

    for (const { date, meal, mealSource: derivedRole } of candidates) {
      const slot = getSlot(ctx.userId, date, meal);
      const role = slot?.mealSource ?? derivedRole;
      if (role === "leftover") continue;
      if (slot?.recipeId) continue;
      return { date, meal, day: dayOfWeekFor(date), mealSource: role };
    }
    return null;
  }),

  week: protectedProcedure
    .input(z.object({ weekStart: isoDateSchema.optional() }))
    .query(({ ctx, input }) => {
      const profile = getProfile(ctx.userId);
      const settings = getSettings(ctx.userId);
      const today = todayInTimezone(settings.timezone);
      const weekStart =
        input.weekStart ?? weekStartFor(today, settings.generationDay);

      const macroPlan = computeMacroPlan(profile);
      const slots = getWeekSlots(ctx.userId, weekStart);
      // Keyed on date *and* meal. A `date -> slot` map silently kept whichever
      // slot happened to come last once a day could hold more than one.
      const byKey = new Map(slots.map((s) => [`${s.date}|${s.meal}`, s]));
      const derived = deriveSlotRoles(weekStart, profile, {
        meals: settings.plannedMeals,
        mainMeal: settings.mainMeal,
      });
      const portions = weekPortions(ctx.userId, weekStart, profile, settings);

      /** What a leftover slot is eating: the cook day's recipe, by name. */
      const cookedRecipeName = (date: string, meal: string) => {
        const cookSlot = getSlot(ctx.userId, date, meal);
        return cookSlot?.recipeId
          ? (getRecipe(ctx.userId, cookSlot.recipeId)?.name ?? null)
          : null;
      };

      const days = weekDates(weekStart).map((date) => {
        const training = isTrainingDay(profile, dayOfWeekFor(date));
        const targets = training ? macroPlan.training : macroPlan.rest;

        const meals = derived
          .filter((d) => d.date === date)
          .map(({ meal, mealSource }) => {
            const slot = byKey.get(`${date}|${meal}`);
            const role = slot?.mealSource ?? mealSource;
            const portion = portions.get(slotKey(date, meal));
            return {
              meal,
              /** People eating this slot, override or default. */
              servings: portion?.eat ?? 1,
              /** The slot's own override, null when it uses the default. */
              servingsOverride: slot?.servings ?? null,
              defaultServings: defaultServingsFor(meal, settings.mealServings),
              /** Extra portions a cook day makes for the leftover days below. */
              leftoverServings: portion?.leftover ?? 0,
              leftoverDays: (portion?.leftoverDates ?? []).map(dayOfWeekFor),
              /** For a leftover slot: the cook day it eats from. */
              leftoverOf: portion?.cookedOn
                ? {
                    date: portion.cookedOn,
                    day: dayOfWeekFor(portion.cookedOn),
                    recipeName: cookedRecipeName(portion.cookedOn, meal),
                  }
                : null,
              isMain: meal === settings.mainMeal,
              mealSource: role,
              derivedMealSource: mealSource,
              recipe: slot?.recipeId ? getRecipe(ctx.userId, slot.recipeId) : null,
              eligibleMealTypes: eligibleMealTypes(role),
            };
          });

        // The main meal's values stay at the top level so the grid, the
        // generator's day picker and the e2e selectors keep working while the
        // per-meal view is `meals`.
        const main = meals.find((m) => m.isMain) ?? meals[0];

        return {
          date,
          day: dayOfWeekFor(date),
          isToday: date === today,
          training,
          targets,
          mealTargets: splitAcrossMeals(targets, settings.meals),
          meals,
          mealSource: main?.mealSource ?? "quick",
          derivedMealSource: main?.derivedMealSource ?? "quick",
          recipe: main?.recipe ?? null,
          eligibleMealTypes: main?.eligibleMealTypes ?? [],
        };
      });

      return {
        weekStart,
        exists: weekIsPlanned(ctx.userId, weekStart),
        days,
        flaggedTags: flaggedTags(ctx.userId),
        plannerMode: settings.plannerMode,
        llmConfigured: isAiAvailable(ctx.userId),
        aiNovelRecipesPerWeek: settings.aiNovelRecipesPerWeek,
        lastRuns: latestSchedulerRuns(ctx.userId, 5),
      };
    }),

  assign: protectedProcedure
    .input(
      z.object({
        date: isoDateSchema,
        /** Defaults to the main meal, so existing callers keep working. */
        meal: z.string().min(1).max(40).optional(),
        recipeId: z.number().int().positive().nullable(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const settings = getSettings(ctx.userId);
      const meal = input.meal ?? settings.mainMeal;

      // Checked before the slot is created, so a bad id leaves nothing behind.
      if (input.recipeId !== null && !getRecipe(ctx.userId, input.recipeId)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No such recipe." });
      }

      // Create the slot if the scheduler has not been here yet, so a user can
      // plan a week by hand without waiting for Sunday.
      if (!getSlot(ctx.userId, input.date, meal)) {
        const profile = getProfile(ctx.userId);
        const role =
          deriveSlotRoles(
            weekStartFor(input.date, settings.generationDay),
            profile,
            {
              meals: settings.plannedMeals,
              mainMeal: settings.mainMeal,
            },
          ).find((s) => s.date === input.date && s.meal === meal)?.mealSource ??
          "quick";
        writeSlots(
          ctx.userId,
          [{ date: input.date, meal, mealSource: role, recipeId: null }],
          true,
        );
      }
      assignSlot(ctx.userId, input.date, meal, input.recipeId);
      return { ok: true };
    }),

  setMealSource: protectedProcedure
    .input(
      z.object({
        date: isoDateSchema,
        /** Defaults to the main meal, which is what the Today page edits. */
        meal: z.string().min(1).max(40).optional(),
        mealSource: mealSourceSchema,
      }),
    )
    .mutation(({ ctx, input }) => {
      setSlotMealSource(
        ctx.userId,
        input.date,
        input.meal ?? getSettings(ctx.userId).mainMeal,
        input.mealSource,
      );
      return { ok: true };
    }),

  /**
   * How many people eat one slot. `null` returns it to the meal's default.
   *
   * On a leftover day this is what makes the cook day before it cook more: the
   * grocery list and the Week page both read the run of leftover days.
   */
  setServings: protectedProcedure
    .input(
      z.object({
        date: isoDateSchema,
        meal: z.string().min(1).max(40),
        servings: servingsCountSchema.nullable(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const settings = getSettings(ctx.userId);
      // The role to create the slot with, if it does not exist yet: whatever
      // the week would derive, exactly as `assign` does.
      const role =
        getSlot(ctx.userId, input.date, input.meal)?.mealSource ??
        deriveSlotRoles(
          weekStartFor(input.date, settings.generationDay),
          getProfile(ctx.userId),
          { meals: settings.plannedMeals, mainMeal: settings.mainMeal },
        ).find((s) => s.date === input.date && s.meal === input.meal)
          ?.mealSource ??
        "quick";
      setSlotServings(ctx.userId, input.date, input.meal, role, input.servings);
      return { ok: true };
    }),

  /** "Generate week now" — the same code path the cron takes. */
  generateWeek: protectedProcedure
    .input(
      z.object({
        weekStart: isoDateSchema.optional(),
        force: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      runWeeklyGeneration({
        userId: ctx.userId,
        weekStart: input.weekStart,
        force: input.force,
        trigger: "manual",
      }),
    ),

  /** Re-picks a single slot, leaving the rest of the week untouched. */
  regenerateSlot: protectedProcedure
    .input(
      z.object({
        date: isoDateSchema,
        meal: z.string().min(1).max(40).optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const profile = getProfile(ctx.userId);
      const settings = getSettings(ctx.userId);
      const weekStart = weekStartFor(input.date, settings.generationDay);

      // Everything else in the week counts as "recently used" so the swap
      // cannot duplicate a dish already on the board.
      const meal = input.meal ?? settings.mainMeal;
      const used = new Set(
        getWeekSlots(ctx.userId, weekStart)
          .filter(
            (s) =>
              !(s.date === input.date && s.meal === meal) &&
              s.recipeId !== null,
          )
          .map((s) => s.recipeId!),
      );
      for (const id of recentRecipeIds(ctx.userId, weekStart, settings.repeatWindowWeeks)) {
        used.add(id);
      }

      const current = getSlot(ctx.userId, input.date, meal);
      if (current?.recipeId) used.add(current.recipeId);

      const plan = planWeekDeterministically({
        weekStart,
        profile,
        settings,
        recipes: listRecipes(ctx.userId),
        excludedLower: excludedLower(ctx.userId),
        recentRecipeIds: used,
        config: getDietaryConfig(ctx.userId),
      });

      const replacement = plan.slots.find(
        (s) => s.date === input.date && s.meal === meal,
      );
      if (!replacement || replacement.recipeId === null) {
        return {
          ok: false as const,
          message: "No other recipe fits this slot.",
        };
      }

      assignSlot(ctx.userId, input.date, meal, replacement.recipeId);
      return { ok: true as const, recipeId: replacement.recipeId };
    }),

  schedulerRuns: protectedProcedure.query(({ ctx }) => latestSchedulerRuns(ctx.userId, 20)),
});
