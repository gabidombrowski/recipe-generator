/**
 * Who may sign in, who owns the pre-multi-user data, and who may spend the
 * API key.
 *
 * Every id here is a GitHub numeric account id, the identity the session is
 * keyed on (see `auth.ts` for why an id and not an email or username).
 *
 * Kept free of database and Node-only imports: `auth.ts` uses it, and that is
 * pulled into the edge middleware.
 */

/** A GitHub numeric account id, as a string. The key on every user-owned row. */
export type UserId = string;

function idList(value: string | undefined): UserId[] {
  return (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/** `ALLOWED_GITHUB_ID`: everyone who may sign in. Empty denies everyone. */
export function allowedGitHubIds(): UserId[] {
  return idList(process.env.ALLOWED_GITHUB_ID);
}

/**
 * `OWNER_GITHUB_ID`: the person the app's data belonged to before it had more
 * than one user, and the only one `seed.local.json` and the old notes file
 * apply to.
 *
 * Named explicitly rather than taken as the first allowlisted id: reordering
 * the allowlist would otherwise hand the existing data to someone else. Unset,
 * that data stays unassigned (and invisible) rather than guessed at.
 */
export function ownerGitHubId(): UserId | null {
  const id = process.env.OWNER_GITHUB_ID?.trim();
  return id ? id : null;
}

/**
 * Whether this user may make Claude API calls on the app's key.
 *
 * The key is the owner's, so its cost is too: the owner always may, and
 * anyone else only when listed in `AI_GITHUB_IDS`. This sits above each user's
 * own "Use AI" switch: the switch can turn AI off for yourself, never on past
 * this gate.
 */
export function mayUseAi(userId: UserId): boolean {
  return userId === ownerGitHubId() || idList(process.env.AI_GITHUB_IDS).includes(userId);
}
