import { allowedGitHubIds } from "./identity";

/**
 * The session token on every request.
 *
 * Split out of `auth.ts` for the same reason as `auth-redirect.ts`: that module
 * pulls in `next-auth`, which does not resolve under the unit-test runner.
 */

interface Token {
  sub?: string;
  email?: string | null;
}

interface Profile {
  id?: string | number | null;
  email?: string | null;
}

/**
 * Auth.js's `jwt` callback.
 *
 * `token.sub` already carries the account id, set by Auth.js from the
 * provider's user mapping. The email is copied across only when there is one —
 * it is decoration rather than identity, and an account with a private address
 * has none.
 *
 * The allowlist is checked again here, not only at sign-in. This callback runs
 * on every `auth()` — middleware, layouts, tRPC and the stream route — so taking
 * someone off `ALLOWED_GITHUB_ID` ends their session on their next request
 * instead of when the 30-day JWT expires. Returning null makes Auth.js treat
 * the session as absent and clear the cookie.
 */
export function checkToken<T extends Token>(token: T, profile?: Profile | null): T | null {
  if (profile?.id) token.sub = String(profile.id);
  if (profile?.email) token.email = profile.email;
  if (!token.sub || !allowedGitHubIds().includes(token.sub)) return null;
  return token;
}
