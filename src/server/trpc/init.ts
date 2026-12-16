import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";
import { auth } from "~/server/auth";
import { ensureUser } from "~/server/db/seed";
import { loggerFor } from "~/server/logger";

/**
 * tRPC setup.
 *
 * superjson is the transformer so `Date` and `undefined` survive the wire
 * without every procedure hand-rolling serialisation.
 */

const log = loggerFor("trpc");

export async function createTRPCContext(opts: { headers: Headers }) {
  const session = await auth();

  return { session, headers: opts.headers };
}

export type Context = Awaited<ReturnType<typeof createTRPCContext>>;

const t = initTRPC.context<Context>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    const zodError = error.cause instanceof ZodError ? error.cause : null;

    // Input validation is rejected before the procedure body runs, so nothing
    // downstream ever sees it. Without this a rejected form is invisible on
    // the server: the wizard failed in production and the logs held no trace
    // of which field was at fault. Field paths and messages only — never the
    // values, which are the user's own data.
    if (zodError) {
      log.warn(
        {
          path: shape.data.path,
          issues: zodError.issues.map((issue) => ({
            field: issue.path.join("."),
            code: issue.code,
            message: issue.message,
          })),
        },
        "input rejected",
      );
    }

    return {
      ...shape,
      data: {
        ...shape.data,
        // Surface zod issues in a shape the client can render per-field.
        zodError: zodError ? zodError.flatten() : null,
      },
    };
  },
});

export const createCallerFactory = t.createCallerFactory;
export const router = t.router;

/** Logs slow procedures. Cheap, and the only tracing this layer needs. */
const timing = t.middleware(async ({ path, type, next }) => {
  const start = Date.now();
  const result = await next();
  const durationMs = Date.now() - start;
  if (durationMs > 500) {
    log.warn({ path, type, durationMs }, "slow procedure");
  }
  return result;
});

/**
 * Unauthenticated. Only used for things the middleware also lets through, and
 * deliberately rare — the middleware gates routes, this gates calls, and the
 * default for both is closed.
 */
export const publicProcedure = t.procedure.use(timing);

/**
 * The default for everything in this app. Even though the middleware already
 * rejects unauthenticated requests to `/api/trpc`, the check is repeated here
 * so a procedure invoked server-side or from a future non-HTTP caller cannot
 * bypass it.
 */
export const protectedProcedure = t.procedure
  .use(timing)
  .use(({ ctx, next }) => {
    // Keyed on the account id, not the email. GitHub discloses no address for an
    // account with a private one, so an email check here would reject a
    // perfectly valid session — see the allowlist note in `auth.ts`.
    if (!ctx.session?.user?.id) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Sign-in required.",
      });
    }
    // Every procedure below reads and writes only this user's rows. Creating
    // them here means a newly allowlisted person lands on an empty setup
    // wizard instead of a page with nothing to read.
    const userId = ctx.session.user.id;
    ensureUser(userId);
    return next({ ctx: { ...ctx, session: ctx.session, userId } });
  });
