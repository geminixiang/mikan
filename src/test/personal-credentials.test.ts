import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  GITHUB_ENV_KEYS,
  GITHUB_LOGIN_ENV,
  githubEnvForRun,
  githubLoginEnv,
  githubLoginKey,
  githubLoginOwner,
  githubLoginToken,
} from "../vault/github-login.js";

const KEY = githubLoginKey("oauth-client-secret")!;
const DM = "v1-slack-d1-0000000000000000";
const SHARED = { GH_TOKEN: "shared-read-only" };

function linkedVault(owner: string, token: string, vaultKey = DM): Record<string, string> {
  return {
    GH_TOKEN: token,
    GITHUB_TOKEN: token,
    GITHUB_OAUTH_ACCESS_TOKEN: token,
    ...githubLoginEnv(KEY, { owner, vaultKey, token }),
  };
}

function githubValues(env: Record<string, string>): string[] {
  return GITHUB_ENV_KEYS.flatMap((key) => (env[key] === undefined ? [] : [env[key]]));
}

describe("GitHub login marker", () => {
  test("names its owner only for the vault, token, and daemon key it was issued with", () => {
    const env = linkedVault("slack/U1", "personal-token");

    expect(githubLoginOwner(KEY, env, DM)).toBe("slack/U1");
    expect(githubLoginOwner(KEY, env, "v1-slack-d2-0000000000000000")).toBeUndefined();
    expect(
      githubLoginOwner(KEY, { ...env, GITHUB_OAUTH_ACCESS_TOKEN: "copied" }, DM),
    ).toBeUndefined();
    expect(githubLoginOwner(githubLoginKey("rotated-secret"), env, DM)).toBeUndefined();
    expect(githubLoginOwner(undefined, env, DM)).toBeUndefined();
  });

  test("an edited owner or a marker computed from the token alone is not a login", () => {
    const env = linkedVault("slack/U1", "personal-token");
    const mac = env[GITHUB_LOGIN_ENV]!.split("#")[1];
    const digest = createHash("sha256").update("personal-token").digest("hex").slice(0, 16);

    expect(githubLoginOwner(KEY, { ...env, [GITHUB_LOGIN_ENV]: `slack/U2#${mac}` }, DM)).toBe(
      undefined,
    );
    expect(
      githubLoginOwner(KEY, { ...env, [GITHUB_LOGIN_ENV]: `slack/U1#${digest}` }, DM),
    ).toBeUndefined();
  });

  test("gives the token only to the owner the marker names", () => {
    const env = linkedVault("slack/U1", "personal-token");

    expect(githubLoginToken(KEY, env, { owner: "slack/U1", vaultKey: DM })).toBe("personal-token");
    expect(githubLoginToken(KEY, env, { owner: "slack/U2", vaultKey: DM })).toBeUndefined();
  });
});

describe("githubEnvForRun", () => {
  test("a verified sender token replaces every GitHub key of the conversation", () => {
    const result = githubEnvForRun({
      officeEnv: {
        GH_TOKEN: "channel-token",
        GITHUB_OAUTH_ACCESS_TOKEN: "channel-oauth",
        GITHUB_OAUTH_REFRESH_TOKEN: "channel-refresh",
        DATABASE_URL: "postgres://example.com/db",
      },
      senderToken: "personal-token",
      sharedEnv: () => SHARED,
    });

    expect(result).toEqual({
      env: {
        DATABASE_URL: "postgres://example.com/db",
        GH_TOKEN: "personal-token",
        GITHUB_TOKEN: "personal-token",
      },
      identity: "sender",
    });
  });

  test.each([
    ["a legacy unmarked personal login", linkedVaultWithoutMarker()],
    ["another person's verified login", linkedVault("slack/U1", "first-person-token")],
    [
      "a partial copy over a login",
      {
        ...linkedVault("slack/U1", "first-person-token"),
        GH_TOKEN: "copied-profile-token",
        GITHUB_OAUTH_REFRESH_TOKEN: "first-person-refresh",
      },
    ],
  ])("no provable sender gets only the shared token, never %s", (_case, officeEnv) => {
    const result = githubEnvForRun({ officeEnv, senderToken: undefined, sharedEnv: () => SHARED });

    expect(result.identity).toBe("shared");
    expect(githubValues(result.env).toSorted()).toEqual(["shared-read-only", "shared-read-only"]);
    expect(result.env).toEqual({ GH_TOKEN: "shared-read-only", GITHUB_TOKEN: "shared-read-only" });
  });

  test("without a shared profile no GitHub key reaches the run", () => {
    const result = githubEnvForRun({
      officeEnv: { ...linkedVaultWithoutMarker(), JINA_API_KEY: "kept" },
      senderToken: undefined,
      sharedEnv: () => undefined,
    });

    expect(result).toEqual({ env: { JINA_API_KEY: "kept" }, identity: "none" });
  });
});

function linkedVaultWithoutMarker() {
  return {
    GH_TOKEN: "personal-token",
    GITHUB_OAUTH_ACCESS_TOKEN: "personal-token",
    GITHUB_OAUTH_REFRESH_TOKEN: "personal-refresh",
  };
}
