/**
 * Process bootstrap.
 *
 * Next calls `register()` once per server process, before any request is
 * handled — which makes it the right and only place to start things that must
 * exist exactly once: the OpenTelemetry SDK, the database migrations, and the
 * weekly scheduler's cron registration.
 *
 * Everything is guarded on the Node runtime. The same file is evaluated for the
 * edge runtime (which the middleware uses), where none of these modules can
 * load, so the guard is what keeps the edge build working.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Imported lazily so the edge bundle never pulls in native modules.
  const { startTelemetry } = await import("./server/otel-sdk");
  const { runMigrations } = await import("./server/db/migrate");
  const { seedDatabase } = await import("./server/db/seed");
  const { registerScheduler } = await import("./server/scheduler/cron");
  const { loggerFor } = await import("./server/logger");
  const { identityConfig } = await import("./server/identity");

  const log = loggerFor("bootstrap");

  // Who may sign in and who owns what, checked before anything touches the
  // database. An invalid GITHUB_USERS throws here and the process does not
  // start: the deploy's health check then fails loudly, instead of the app
  // running with an allowlist it had to guess at.
  const identity = identityConfig();
  for (const warning of identity.warnings) log.warn(warning);
  log.info(
    { source: identity.source, users: identity.users.length, owner: identity.owner, ai: identity.ai },
    "github users loaded",
  );

  startTelemetry();

  // Migrate before seeding, and seed before the scheduler can fire: a cron that
  // wakes to an empty database would log a failure for no reason.
  runMigrations();
  const seed = seedDatabase();
  log.info(
    {
      usedLocalSeed: seed.usedLocalSeed,
      recipesCreated: seed.recipesCreated,
      pantryCreated: seed.pantryCreated,
      usersSeeded: seed.usersSeeded,
      legacyRowsClaimed: seed.legacyRowsClaimed,
    },
    "database ready",
  );
  if (!identity.owner) {
    // Data from before per-user rows stays hidden until someone owns it.
    log.warn("no owner in GITHUB_USERS; any data from before per-user accounts stays unclaimed");
  }

  registerScheduler();
}
