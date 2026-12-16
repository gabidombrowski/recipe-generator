import { afterEach, describe, expect, it, vi } from "vitest";

const settings = { aiEnabled: true };
vi.mock("~/server/db/state", () => ({ getSettings: () => settings }));

const { aiStatus } = await import("./availability");

const OWNER = "1001";
const FRIEND = "2002";
const STRANGER = "3003";

describe("aiStatus", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    settings.aiEnabled = true;
  });

  const configure = (env: Record<string, string>) => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    process.env.GITHUB_USERS = `${OWNER}:owner,${FRIEND},${STRANGER}`;
    Object.assign(process.env, env);
  };

  it("is available to the owner with a key and AI switched on", () => {
    configure({});
    expect(aiStatus(OWNER)).toEqual({ available: true, reason: null });
  });

  it("says the key is missing first", () => {
    configure({ ANTHROPIC_API_KEY: "" });
    settings.aiEnabled = false;
    expect(aiStatus(OWNER).reason).toMatch(/ANTHROPIC_API_KEY/);
  });

  it("is unavailable when switched off, even with a key", () => {
    configure({});
    settings.aiEnabled = false;
    expect(aiStatus(OWNER)).toEqual({
      available: false,
      reason: "AI generation is turned off in Settings",
    });
  });

  it("refuses anyone the owner has not listed", () => {
    configure({});
    expect(aiStatus(STRANGER)).toEqual({
      available: false,
      reason: "AI is not enabled for your account",
    });
  });

  it("allows someone marked :ai", () => {
    configure({ GITHUB_USERS: `${OWNER}:owner, ${FRIEND}:ai , ${STRANGER}` });
    expect(aiStatus(FRIEND).available).toBe(true);
    expect(aiStatus(STRANGER).available).toBe(false);
  });

  it("does not let an unset owner id match an empty one", () => {
    configure({ GITHUB_USERS: `${FRIEND}` });
    expect(aiStatus("").available).toBe(false);
  });
});
