import { describe, expect, test } from "vitest";
import {
  GITHUB_LOGIN_ENV,
  githubEnvForRun,
  githubLoginEnv,
  githubLoginOwner,
} from "../vault/index.js";

const SHARED = { GH_TOKEN: "shared-read-only", GITHUB_OAUTH_ACCESS_TOKEN: "shared-read-only" };

function personalVault(owner: string, token: string, extra: Record<string, string> = {}) {
  return {
    GH_TOKEN: token,
    GITHUB_OAUTH_ACCESS_TOKEN: token,
    ...githubLoginEnv(owner, token),
    ...extra,
  };
}

describe("GitHub login marker", () => {
  test("names its owner only while it still describes the stored token", () => {
    const env = personalVault("slack/U1", "personal-token");

    expect(githubLoginOwner(env)).toBe("slack/U1");
    expect(githubLoginOwner({ ...env, GH_TOKEN: "copied-shared-token" })).toBeUndefined();
    expect(githubLoginOwner(SHARED)).toBeUndefined();
  });

  test("does not reveal the token it fingerprints", () => {
    const marker = githubLoginEnv("slack/U1", "personal-token")[GITHUB_LOGIN_ENV];

    expect(marker).not.toContain("personal-token");
  });
});

describe("githubEnvForRun", () => {
  test("layers only the sender's GitHub token over a channel's vault", () => {
    const result = githubEnvForRun({
      officeEnv: { ...SHARED, DATABASE_URL: "postgres://example.com/db" },
      senderEnv: personalVault("slack/U1", "personal-token", { JINA_API_KEY: "dm-only" }),
      sender: "slack/U1",
      sharedEnv: () => SHARED,
    });

    expect(result.identity).toBe("sender");
    expect(result.env).toEqual({
      DATABASE_URL: "postgres://example.com/db",
      GH_TOKEN: "personal-token",
      GITHUB_TOKEN: "personal-token",
    });
  });

  test("keeps the conversation's GitHub keys when the sender never linked GitHub", () => {
    const result = githubEnvForRun({
      officeEnv: SHARED,
      senderEnv: SHARED,
      sender: "slack/U1",
      sharedEnv: () => SHARED,
    });

    expect(result).toEqual({ env: SHARED, identity: "conversation" });
  });

  test("never lends one person's login to another sender", () => {
    const result = githubEnvForRun({
      officeEnv: personalVault("slack/U1", "first-person-token"),
      senderEnv: undefined,
      sender: "slack/U2",
      sharedEnv: () => SHARED,
    });

    expect(result).toEqual({ env: SHARED, identity: "conversation" });
  });

  test("a run without a human sender falls back to the shared profile in a linked DM", () => {
    const result = githubEnvForRun({
      officeEnv: personalVault("slack/U1", "personal-token", { JINA_API_KEY: "kept" }),
      senderEnv: undefined,
      sender: "slack/EVENT",
      sharedEnv: () => undefined,
    });

    expect(result).toEqual({ env: { JINA_API_KEY: "kept" }, identity: "none" });
  });

  test("never injects the login marker into the sandbox", () => {
    const own = personalVault("slack/U1", "personal-token");
    const result = githubEnvForRun({
      officeEnv: own,
      senderEnv: own,
      sender: "slack/U1",
      sharedEnv: () => SHARED,
    });

    expect(result.identity).toBe("sender");
    expect(result.env).not.toHaveProperty(GITHUB_LOGIN_ENV);
  });

  test("reports no GitHub identity when no GitHub key is present", () => {
    expect(
      githubEnvForRun({
        officeEnv: { FOO: "bar" },
        senderEnv: undefined,
        sender: "slack/U1",
        sharedEnv: () => SHARED,
      }),
    ).toEqual({ env: { FOO: "bar" }, identity: "none" });
  });
});
