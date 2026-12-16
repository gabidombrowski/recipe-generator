import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "../init";
import {
  deleteRecipe,
  excludedLower,
  getRecipe,
  listRecipes,
  setFavorite,
} from "~/server/db/queries";
import { deleteRecipeEmbedding } from "~/server/embeddings/index";
import { backfillEmbeddings } from "~/server/embeddings/backfill";
import { embeddingsAvailable, semanticSearch } from "~/server/embeddings/index";
import { recipeHasExcluded } from "~/server/scheduler/rules";
import { getSettings } from "~/server/db/state";
import { isSaved } from "~/lib/library";
import { mealTypeSchema, type Recipe } from "~/lib/schemas";

/**
 * The recipe library: filtering, search, and favourites.
 *
 * Filtering happens in memory. With a library measured in dozens that is
 * faster than round-tripping SQL, and it keeps the "fits remaining macros"
 * filter — which is arithmetic, not a query — in the same place as the rest.
 */

const filterSchema = z.object({
  cuisine: z.string().optional(),
  mealType: mealTypeSchema.optional(),
  maxCookMinutes: z.number().int().positive().optional(),
  favoritesOnly: z.boolean().default(false),
  /**
   * Defaults to true: the library is what you kept, not everything generated.
   * Turning it off is how you find an AI recipe you have not saved yet.
   */
  savedOnly: z.boolean().default(true),
  hideExcluded: z.boolean().default(false),
  /** Plain keyword match over name, cuisine and ingredients. */
  keyword: z.string().optional(),
  /**
   * "Fits remaining macros": what has been eaten so far today. A recipe fits
   * when it fits in what is left, with a little headroom.
   */
  eaten: z
    .object({
      kcal: z.number().nonnegative(),
      proteinG: z.number().nonnegative(),
      dayKcalTarget: z.number().positive(),
      dayProteinTarget: z.number().positive(),
    })
    .optional(),
});

/** A recipe fits if it does not overshoot remaining calories by more than 10%. */
const FIT_TOLERANCE = 1.1;

function matchesKeyword(recipe: Recipe, keyword: string): boolean {
  const needle = keyword.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    recipe.name,
    recipe.cuisine,
    ...recipe.ingredients.map((i) => i.name),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export const recipesRouter = router({
  list: protectedProcedure.input(filterSchema).query(async ({ ctx, input }) => {
    const excluded = excludedLower(ctx.userId);
    let recipes = listRecipes(ctx.userId);

    // Excluded recipes are always *flagged*; hiding them is the user's choice.
    const flagged = recipes.map((recipe) => ({
      recipe,
      hasExcluded: recipeHasExcluded(recipe, excluded),
    }));

    let result = flagged;
    if (input.savedOnly) result = result.filter((r) => isSaved(r.recipe));
    if (input.hideExcluded) result = result.filter((r) => !r.hasExcluded);
    if (input.favoritesOnly) result = result.filter((r) => r.recipe.favorite);
    if (input.mealType) result = result.filter((r) => r.recipe.mealType === input.mealType);
    if (input.cuisine) {
      result = result.filter(
        (r) => r.recipe.cuisine.toLowerCase() === input.cuisine!.toLowerCase(),
      );
    }
    if (input.maxCookMinutes) {
      result = result.filter((r) => r.recipe.cookMinutes <= input.maxCookMinutes!);
    }
    if (input.keyword) {
      result = result.filter((r) => matchesKeyword(r.recipe, input.keyword!));
    }
    if (input.eaten) {
      const remainingKcal = input.eaten.dayKcalTarget - input.eaten.kcal;
      const remainingProtein = input.eaten.dayProteinTarget - input.eaten.proteinG;
      result = result.filter(
        (r) =>
          r.recipe.macrosPerServing.kcal <= remainingKcal * FIT_TOLERANCE &&
          r.recipe.macrosPerServing.proteinG <= remainingProtein * FIT_TOLERANCE,
      );
    }

    recipes = result.map((r) => r.recipe);
    const excludedIds = new Set(
      flagged.filter((r) => r.hasExcluded).map((r) => r.recipe.id),
    );

    return {
      recipes,
      excludedRecipeIds: [...excludedIds],
      // The configured palette *and* whatever the library actually contains.
      // Configured-only would hide a cuisine on an existing recipe the moment
      // it was removed from the list; library-only was the old behaviour, where
      // the dropdown could never offer a cuisine you had not already cooked.
      cuisines: [
        ...new Set([
          ...getSettings(ctx.userId).cuisines,
          ...listRecipes(ctx.userId).map((r) => r.cuisine),
        ]),
      ].sort(),
    };
  }),

  byId: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(({ ctx, input }) => getRecipe(ctx.userId, input.id)),

  /**
   * Natural-language search. Falls back to keyword matching when the embedding
   * model or sqlite-vec is unavailable, so the search box always does
   * *something* rather than silently returning nothing.
   */
  semanticSearch: protectedProcedure
    .input(
      z.object({
        query: z.string().min(1).max(200),
        limit: z.number().int().min(1).max(50).default(12),
        /** Matches the library's default, so search and browse agree. */
        savedOnly: z.boolean().default(true),
      }),
    )
    .query(async ({ ctx, input }) => {
      const all = input.savedOnly ? listRecipes(ctx.userId).filter(isSaved) : listRecipes(ctx.userId);

      if (!(await embeddingsAvailable())) {
        return {
          mode: "keyword" as const,
          recipes: all.filter((r) => matchesKeyword(r, input.query)),
        };
      }

      // Cheap when everything is already embedded; covers recipes added since.
      await backfillEmbeddings();

      // The vector index covers every embedded recipe, including unsaved AI
      // ones, so filtering the hits afterwards would let them consume the limit
      // and return fewer results than asked for. Over-fetch, then trim.
      const hits = await semanticSearch(
        ctx.userId,
        input.query,
        input.savedOnly ? Math.min(input.limit * 3, 50) : input.limit,
      );
      const byId = new Map(all.map((r) => [r.id, r]));
      return {
        mode: "semantic" as const,
        recipes: hits
          .map((h) => byId.get(h.recipeId))
          .filter((r): r is Recipe => r !== undefined)
          .slice(0, input.limit),
      };
    }),

  setFavorite: protectedProcedure
    .input(z.object({ id: z.number().int().positive(), favorite: z.boolean() }))
    .mutation(({ ctx, input }) => setFavorite(ctx.userId, input.id, input.favorite)),

  remove: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(({ ctx, input }) => {
      // Ownership first: the embedding is keyed by recipe id alone, so deleting
      // it for someone else's id would quietly break their search.
      if (!getRecipe(ctx.userId, input.id)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No such recipe." });
      }
      deleteRecipeEmbedding(input.id);
      deleteRecipe(ctx.userId, input.id);
      return { ok: true };
    }),
});
