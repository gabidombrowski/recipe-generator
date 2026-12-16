import { db, vectorSearchAvailable } from "~/server/db/index";
import { toRecipe } from "~/server/db/recipes";
import { recipes as recipesTable } from "~/server/db/schema";
import { runMigrations } from "~/server/db/migrate";
import { embeddingsAvailable, upsertRecipeEmbedding } from "./index";

/**
 * Embeds every recipe that needs it.
 *
 * Incremental by content hash, so re-running is cheap. Invoked by
 * `npm run embeddings:backfill` and by the library page the first time a
 * semantic search is attempted.
 */
export async function backfillEmbeddings(): Promise<{
  available: boolean;
  embedded: number;
  total: number;
}> {
  // Every user's recipes: embedding is maintenance on the shared index, and
  // each vector is still only ever searched within its owner's rows.
  const recipes = db.select().from(recipesTable).all().map(toRecipe);

  if (!(await embeddingsAvailable())) {
    return { available: false, embedded: 0, total: recipes.length };
  }

  let embedded = 0;
  for (const recipe of recipes) {
    if (await upsertRecipeEmbedding(recipe)) embedded += 1;
  }

  return { available: true, embedded, total: recipes.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMigrations();
  const result = await backfillEmbeddings();
  if (!result.available) {
    console.error(
      vectorSearchAvailable()
        ? "Embedding model could not be loaded; nothing was embedded."
        : "sqlite-vec is not loaded; nothing was embedded.",
    );
    process.exit(1);
  }
  console.log(`Embedded ${result.embedded} of ${result.total} recipe(s).`);
}
