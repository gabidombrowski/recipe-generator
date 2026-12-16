/**
 * Who may sign in, who owns the pre-multi-user data, and who may spend the
 * API key — all from one setting:
 *
 *   GITHUB_USERS=111111:owner,222222:ai,333333
 *
 * Each entry is a GitHub numeric account id, optionally with a role:
 *
 * - every listed id may sign in;
 * - `:owner` (at most one) claims the data from before per-user rows, gets
 *   `seed.local.json`, and may always use AI;
 * - `:ai` may use the API key, which is the owner's and so is their cost.
 *
 * An id and not an email or username: see `auth.ts`.
 *
 * A malformed value is never guessed at. Two owners, an unknown role or an
 * entry that is not an id makes startup fail (`identityConfig` throws, and
 * `instrumentation.ts` calls it), and every helper below denies meanwhile.
 *
 * Kept free of database and Node-only imports: `auth.ts` uses it, and that is
 * pulled into the edge middleware.
 */

/** A GitHub numeric account id, as a string. The key on every user-owned row. */
export type UserId = string;

export interface IdentityConfig {
  /** Everyone who may sign in. Empty denies everyone. */
  users: UserId[];
  /** Owner of the pre-multi-user data, or null for none. */
  owner: UserId | null;
  /** Besides the owner, who may use the API key. */
  ai: UserId[];
  /** Which settings it came from. */
  source: "GITHUB_USERS" | "legacy";
  /** One-line notes for the startup log, such as a deprecation. */
  warnings: string[];
}

export class IdentityConfigError extends Error {
  override name = "IdentityConfigError";
}

const ROLES = new Set(["owner", "ai"]);

/** Old keys, read only while `GITHUB_USERS` is unset. Remove after a release. */
const LEGACY_KEYS = ["ALLOWED_GITHUB_ID", "OWNER_GITHUB_ID", "AI_GITHUB_IDS"] as const;

/** A value as it may arrive from a `.env` file: surrounding quotes removed. */
function unquote(value: string): string {
  const v = value.trim();
  const q = v[0];
  if ((q === '"' || q === "'") && v.length >= 2 && v.at(-1) === q) return v.slice(1, -1).trim();
  return v;
}

function idList(value: string | undefined): UserId[] {
  return unquote(value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/** "are"/"is" and "them"/"it" for a list of keys. */
function keys(list: readonly string[]): { names: string; verb: string; pronoun: string } {
  const many = list.length > 1;
  return { names: list.join(", "), verb: many ? "are" : "is", pronoun: many ? "them" : "it" };
}

/** Parses a `GITHUB_USERS` value. Throws `IdentityConfigError` on anything off. */
export function parseGitHubUsers(value: string): Pick<IdentityConfig, "users" | "owner" | "ai"> {
  const users: UserId[] = [];
  const ai: UserId[] = [];
  const owners: UserId[] = [];

  for (const raw of unquote(value).split(",")) {
    const entry = raw.trim();
    if (!entry) continue;

    const [id = "", role, ...rest] = entry.split(":").map((part) => part.trim());
    if (!/^\d+$/.test(id) || rest.length > 0) {
      throw new IdentityConfigError(
        `GITHUB_USERS: "${entry}" is not an entry. Use a GitHub numeric id, optionally ` +
          `with :owner or :ai (find an id with: curl -s https://api.github.com/users/<name> | jq .id).`,
      );
    }
    const normalized = role?.toLowerCase();
    if (normalized !== undefined && !ROLES.has(normalized)) {
      throw new IdentityConfigError(
        `GITHUB_USERS: unknown role "${role}" on ${id}. The roles are owner and ai.`,
      );
    }

    if (!users.includes(id)) users.push(id);
    if (normalized === "owner" && !owners.includes(id)) owners.push(id);
    if (normalized === "ai" && !ai.includes(id)) ai.push(id);
  }

  if (owners.length > 1) {
    throw new IdentityConfigError(
      `GITHUB_USERS: more than one owner (${owners.join(", ")}). Mark exactly one id :owner.`,
    );
  }
  return { users, owner: owners[0] ?? null, ai };
}

/**
 * The current configuration, read from the environment on every call so a
 * restart with `--update-env` (or a test's stub) takes effect.
 *
 * `GITHUB_USERS` wins when set to anything but blank. While it is unset, the
 * three keys it replaced still work exactly as before, with a deprecation
 * warning.
 */
export function identityConfig(): IdentityConfig {
  const value = process.env.GITHUB_USERS;
  const legacy = LEGACY_KEYS.filter((key) => process.env[key]?.trim());
  const { names, verb, pronoun } = keys(legacy);

  if (value !== undefined && unquote(value) !== "") {
    return {
      ...parseGitHubUsers(value),
      source: "GITHUB_USERS",
      warnings:
        legacy.length > 0 ? [`GITHUB_USERS is set, so ${names} ${verb} ignored; remove ${pronoun}.`] : [],
    };
  }

  return {
    users: idList(process.env.ALLOWED_GITHUB_ID),
    owner: unquote(process.env.OWNER_GITHUB_ID ?? "") || null,
    ai: idList(process.env.AI_GITHUB_IDS),
    source: "legacy",
    warnings:
      legacy.length > 0
        ? [`${names} ${verb} deprecated; move to GITHUB_USERS (see .env.example).`]
        : [],
  };
}

/** The configuration, or null when it is invalid: every caller then denies. */
function safeConfig(): IdentityConfig | null {
  try {
    return identityConfig();
  } catch {
    return null;
  }
}

/** Everyone who may sign in. Empty (or invalid) denies everyone. */
export function allowedGitHubIds(): UserId[] {
  return safeConfig()?.users ?? [];
}

/**
 * The person the app's data belonged to before it had more than one user, and
 * the only one `seed.local.json` and the old notes file apply to.
 *
 * Named explicitly rather than taken as the first listed id: reordering the
 * list would otherwise hand the existing data to someone else. Unset, that
 * data stays unassigned (and invisible) rather than guessed at.
 */
export function ownerGitHubId(): UserId | null {
  return safeConfig()?.owner ?? null;
}

/**
 * Whether this user may make Claude API calls on the app's key.
 *
 * The owner always may, and anyone else only when marked `:ai`. This sits
 * above each user's own "Use AI" switch: the switch can turn AI off for
 * yourself, never on past this gate.
 */
export function mayUseAi(userId: UserId): boolean {
  const config = safeConfig();
  if (!config || !userId) return false;
  return userId === config.owner || config.ai.includes(userId);
}
