import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkToken } from "./auth-token";

/**
 * The allowlist is enforced on every request, not only at sign-in: a JWT
 * minted while someone was allowed stops working once they are removed.
 */

beforeEach(() => vi.stubEnv("GITHUB_USERS", "111:owner,222"));
afterEach(() => vi.unstubAllEnvs());

describe("checkToken", () => {
  it("keeps a session whose id is still allowed", () => {
    expect(checkToken({ sub: "222" })).toEqual({ sub: "222" });
  });

  it("ends a session whose id has been taken off the allowlist", () => {
    const token = { sub: "222" };
    vi.stubEnv("GITHUB_USERS", "111:owner");
    expect(checkToken(token)).toBeNull();
  });

  it("takes the id and email from the profile at sign-in", () => {
    expect(checkToken({}, { id: 111, email: "a@example.test" })).toEqual({
      sub: "111",
      email: "a@example.test",
    });
  });

  it("refuses a token with no id", () => {
    expect(checkToken({})).toBeNull();
  });

  it("refuses everyone when the allowlist is empty", () => {
    vi.stubEnv("GITHUB_USERS", "");
    expect(checkToken({ sub: "111" })).toBeNull();
  });

  it("refuses everyone, rather than guessing, when the list is invalid", () => {
    vi.stubEnv("GITHUB_USERS", "111:owner,222:owner");
    expect(checkToken({ sub: "111" })).toBeNull();
    expect(checkToken({ sub: "222" })).toBeNull();
  });
});
