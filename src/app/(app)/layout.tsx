import { redirect } from "next/navigation";
import { Nav } from "~/components/organisms/nav";
import { auth } from "~/server/auth";
import { ensureUser } from "~/server/db/seed";
import { getSettings } from "~/server/db/state";

/**
 * The signed-in shell.
 *
 * `/setup` sits outside this route group precisely so this gate cannot redirect
 * to itself. Every page inside it can assume setup is done and a profile
 * exists.
 */

/**
 * Never prerendered. This layout reads the database to decide whether setup is
 * complete, which is runtime state — and a build that needs a populated
 * database is a build that fails on a fresh checkout, in CI, and in any
 * container that builds before the volume is mounted.
 */
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Middleware has already turned away anyone signed out; this is the
  // defence-in-depth copy, and the id whose setup state decides the redirect.
  const userId = (await auth())?.user?.id;
  if (!userId) redirect("/signin");
  ensureUser(userId);
  if (!getSettings(userId).setupComplete) redirect("/setup");

  return (
    <>
      <Nav />
      {/* `id` is the skip link's target; `tabIndex={-1}` so focus actually
          lands here rather than skipping to the first link inside. */}
      <main id="main" tabIndex={-1} className="mx-auto max-w-5xl px-4 py-6">
        {children}
      </main>
    </>
  );
}
