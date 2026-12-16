import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  allowedGitHubIds,
  identityConfig,
  IdentityConfigError,
  mayUseAi,
  ownerGitHubId,
  parseGitHubUsers,
} from "./identity";

/**
 * `GITHUB_USERS` decides who may sign in, who owns the old data and who may
 * spend the API key. Anything ambiguous must fail loudly rather than be
 * guessed at, and the three keys it replaced keep working while it is unset.
 */

const ENV_KEYS = ["GITHUB_USERS", "ALLOWED_GITHUB_ID", "OWNER_GITHUB_ID", "AI_GITHUB_IDS"];
beforeEach(() => {
  for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("parseGitHubUsers", () => {
  it("reads ids and roles", () => {
    expect(parseGitHubUsers("111:owner,222:ai,333")).toEqual({
      users: ["111", "222", "333"],
      owner: "111",
      ai: ["222"],
    });
  });

  it("ignores whitespace, blank entries and a trailing comma", () => {
    expect(parseGitHubUsers("  111 : owner ,, 222:ai , 333 ,")).toEqual({
      users: ["111", "222", "333"],
      owner: "111",
      ai: ["222"],
    });
  });

  it("strips the quotes a .env value may carry", () => {
    expect(parseGitHubUsers('"111:owner,222"').users).toEqual(["111", "222"]);
    expect(parseGitHubUsers("'111:owner'").owner).toBe("111");
  });

  it("takes roles in any case", () => {
    expect(parseGitHubUsers("111:OWNER,222:Ai")).toMatchObject({ owner: "111", ai: ["222"] });
  });

  it("allows no owner", () => {
    expect(parseGitHubUsers("111,222:ai").owner).toBeNull();
  });

  it("merges an id listed twice", () => {
    expect(parseGitHubUsers("111:owner,111:ai")).toEqual({
      users: ["111"],
      owner: "111",
      ai: ["111"],
    });
  });

  it("refuses two owners", () => {
    expect(() => parseGitHubUsers("111:owner,222:owner")).toThrow(/more than one owner/);
  });

  it("refuses an unknown role", () => {
    expect(() => parseGitHubUsers("111:admin")).toThrow(/unknown role "admin"/);
  });

  it.each(["octocat", "111:owner:ai", "111 222", ":owner", "-5"])(
    "refuses a malformed entry: %s",
    (value) => {
      expect(() => parseGitHubUsers(value)).toThrow(IdentityConfigError);
    },
  );
});

describe("identityConfig", () => {
  it("uses GITHUB_USERS when it is set", () => {
    vi.stubEnv("GITHUB_USERS", "111:owner,222:ai");
    expect(identityConfig()).toMatchObject({ source: "GITHUB_USERS", warnings: [] });
    expect(allowedGitHubIds()).toEqual(["111", "222"]);
    expect(ownerGitHubId()).toBe("111");
    expect(mayUseAi("111")).toBe(true);
    expect(mayUseAi("222")).toBe(true);
  });

  it("ignores the old keys when GITHUB_USERS is set, and says so", () => {
    vi.stubEnv("GITHUB_USERS", "111:owner");
    vi.stubEnv("ALLOWED_GITHUB_ID", "111,999");
    vi.stubEnv("OWNER_GITHUB_ID", "999");
    const config = identityConfig();
    expect(config.users).toEqual(["111"]);
    expect(config.owner).toBe("111");
    expect(config.warnings).toEqual([
      "GITHUB_USERS is set, so ALLOWED_GITHUB_ID, OWNER_GITHUB_ID are ignored; remove them.",
    ]);
  });

  it("falls back to the old keys while GITHUB_USERS is unset, with a deprecation", () => {
    vi.stubEnv("ALLOWED_GITHUB_ID", " 111 , 222 ,333");
    vi.stubEnv("OWNER_GITHUB_ID", "111");
    vi.stubEnv("AI_GITHUB_IDS", "222");
    const config = identityConfig();
    expect(config).toMatchObject({
      source: "legacy",
      users: ["111", "222", "333"],
      owner: "111",
      ai: ["222"],
    });
    expect(config.warnings[0]).toMatch(/deprecated; move to GITHUB_USERS/);
    expect(mayUseAi("111")).toBe(true);
    expect(mayUseAi("222")).toBe(true);
    expect(mayUseAi("333")).toBe(false);
  });

  it("treats a blank GITHUB_USERS as unset", () => {
    vi.stubEnv("GITHUB_USERS", "  ");
    vi.stubEnv("ALLOWED_GITHUB_ID", "111");
    expect(identityConfig().source).toBe("legacy");
    expect(allowedGitHubIds()).toEqual(["111"]);
  });

  it("denies everyone when nothing is set", () => {
    expect(allowedGitHubIds()).toEqual([]);
    expect(ownerGitHubId()).toBeNull();
    expect(mayUseAi("")).toBe(false);
  });

  it("throws on an invalid value, and every helper denies", () => {
    vi.stubEnv("GITHUB_USERS", "111:owner,222:owner");
    expect(() => identityConfig()).toThrow(IdentityConfigError);
    expect(allowedGitHubIds()).toEqual([]);
    expect(ownerGitHubId()).toBeNull();
    expect(mayUseAi("111")).toBe(false);
  });
});
