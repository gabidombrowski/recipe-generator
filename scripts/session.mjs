import { readFileSync } from "node:fs";
import { encode } from "next-auth/jwt";

/**
 * The shared half of local session minting: `dev-session.mjs` prints one for
 * hand-pasting, `dev-signed-in.mjs` serves one from a helper URL. Both sign a
 * real Auth.js JWT with the project's own `AUTH_SECRET`, so the middleware
 * validates it exactly as it would a genuine sign-in — no bypass, no
 * `SKIP_AUTH` flag, nothing that could accidentally ship. Holding
 * `AUTH_SECRET` is the precondition, which means this grants nothing you
 * could not already grant yourself.
 */

export function readEnv() {
  const env = {};
  try {
    for (const line of readFileSync(".env", "utf8").split("\n")) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (match) env[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
    }
  } catch {
    // No .env is fine if the values are already exported.
  }
  return { ...env, ...process.env };
}

/** Exits with a readable remedy rather than throwing a stack trace. */
export async function mintSession() {
  const env = readEnv();

  const secret = env.AUTH_SECRET;
  if (!secret) {
    console.error("AUTH_SECRET is not set. Add it to .env first:\n");
    console.error('  echo "AUTH_SECRET=$(openssl rand -base64 32)" >> .env\n');
    process.exit(1);
  }

  // The ids from GITHUB_USERS (roles dropped), or from the old
  // ALLOWED_GITHUB_ID while GITHUB_USERS is unset — the same precedence as
  // `src/server/identity.ts`, which validates the value properly at startup.
  const unquote = (v) => v.trim().replace(/^(["'])(.*)\1$/, "$2");
  const users = unquote(env.GITHUB_USERS ?? "");
  const key = users ? "GITHUB_USERS" : "ALLOWED_GITHUB_ID";
  const allowed = (users || unquote(env.ALLOWED_GITHUB_ID ?? ""))
    .split(",")
    .map((entry) => entry.split(":")[0].trim())
    .filter(Boolean);
  if (allowed.length === 0) {
    console.error("GITHUB_USERS is not set in .env — the allowlist would reject every identity.");
    process.exit(1);
  }
  // `DEV_AS=<id>` signs in as another listed person, to check that each sees
  // only their own data. The default is the first id, as before.
  const accountId = env.DEV_AS?.trim() || allowed[0];
  if (!allowed.includes(accountId)) {
    console.error(`DEV_AS=${accountId} is not in ${key}; sign-in would be refused.`);
    process.exit(1);
  }

  const authUrl = env.AUTH_URL ?? "http://localhost:3000";
  const cookieName = authUrl.startsWith("https://")
    ? "__Secure-authjs.session-token"
    : "authjs.session-token";

  const token = await encode({
    // `sub` is the identity the session is keyed on; see `auth.ts`.
    token: { name: "Local dev", sub: accountId },
    secret,
    salt: cookieName,
    maxAge: 60 * 60 * 24 * 7,
  });

  return { accountId, authUrl, cookieName, token };
}
