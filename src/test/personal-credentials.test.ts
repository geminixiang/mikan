import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  PERSONAL_CREDENTIALS,
  credentialEnvForRun,
  loginEnv,
  loginKey,
  loginOwner,
  loginToken,
  personalCredential,
} from "../vault/personal-credentials.js";

const GITHUB = personalCredential((entry) => entry.id === "github")!;
const KEY = loginKey(GITHUB, "oauth-client-secret")!;
const DM = "v1-slack-d1-0000000000000000";
const SHARED = { GH_TOKEN: "shared-read-only" };

function linkedVault(owner: string, token: string): Record<string, string> {
  return {
    GH_TOKEN: token,
    GITHUB_TOKEN: token,
    GITHUB_OAUTH_ACCESS_TOKEN: token,
    ...loginEnv(GITHUB, KEY, { owner, vaultKey: DM, token }),
  };
}

const lookup = (env: Record<string, string>, vaultKey = DM, key: Buffer | null = KEY) => ({
  credential: GITHUB,
  key: key ?? undefined,
  env,
  vaultKey,
});

function credentialValues(env: Record<string, string>): string[] {
  return PERSONAL_CREDENTIALS.flatMap((entry) => entry.envKeys).flatMap((key) =>
    env[key] === undefined ? [] : [env[key]],
  );
}

describe("personal login marker", () => {
  test("names its owner only for the vault, token, and daemon key it was issued with", () => {
    const env = linkedVault("slack/U1", "personal-token");

    expect(loginOwner(lookup(env))).toBe("slack/U1");
    expect(loginOwner(lookup(env, "v1-slack-d2-0000000000000000"))).toBeUndefined();
    expect(loginOwner(lookup({ ...env, GITHUB_OAUTH_ACCESS_TOKEN: "copied" }))).toBeUndefined();
    expect(loginOwner(lookup(env, DM, loginKey(GITHUB, "rotated-secret")!))).toBeUndefined();
    expect(loginOwner(lookup(env, DM, null))).toBeUndefined();
  });

  test("an edited owner or a marker computed from the token alone is not a login", () => {
    const env = linkedVault("slack/U1", "personal-token");
    const mac = env.GITHUB_LOGIN!.split("#")[1];
    const digest = createHash("sha256").update("personal-token").digest("hex").slice(0, 16);

    expect(loginOwner(lookup({ ...env, GITHUB_LOGIN: `slack/U2#${mac}` }))).toBeUndefined();
    expect(loginOwner(lookup({ ...env, GITHUB_LOGIN: `slack/U1#${digest}` }))).toBeUndefined();
  });

  test("gives the token only to the owner the marker names", () => {
    const env = linkedVault("slack/U1", "personal-token");

    expect(loginToken(lookup(env), "slack/U1")).toBe("personal-token");
    expect(loginToken(lookup(env), "slack/U2")).toBeUndefined();
  });
});

describe("credentialEnvForRun", () => {
  test("a verified sender token replaces every key of its family in the conversation", () => {
    const result = credentialEnvForRun({
      officeEnv: {
        GH_TOKEN: "channel-token",
        GITHUB_OAUTH_ACCESS_TOKEN: "channel-oauth",
        GITHUB_OAUTH_REFRESH_TOKEN: "channel-refresh",
        DATABASE_URL: "postgres://example.com/db",
      },
      senderToken: () => "personal-token",
      sharedEnv: () => SHARED,
    });

    expect(result).toEqual({
      env: {
        DATABASE_URL: "postgres://example.com/db",
        GH_TOKEN: "personal-token",
        GITHUB_TOKEN: "personal-token",
      },
      identities: { github: "sender" },
    });
  });

  test.each([
    [
      "a legacy unmarked personal login",
      {
        GH_TOKEN: "personal",
        GITHUB_OAUTH_ACCESS_TOKEN: "personal",
        GITHUB_OAUTH_REFRESH_TOKEN: "r",
      },
    ],
    ["another person's verified login", linkedVault("slack/U1", "first-person-token")],
    [
      "a partial copy over a login",
      { ...linkedVault("slack/U1", "first"), GH_TOKEN: "copied", GITHUB_OAUTH_REFRESH_TOKEN: "r" },
    ],
  ])("no provable sender gets only the shared token, never %s", (_case, officeEnv) => {
    const result = credentialEnvForRun({
      officeEnv,
      senderToken: () => undefined,
      sharedEnv: () => SHARED,
    });

    expect(result.identities).toEqual({ github: "shared" });
    expect(credentialValues(result.env)).toEqual(["shared-read-only", "shared-read-only"]);
    expect(result.env).toEqual({ GH_TOKEN: "shared-read-only", GITHUB_TOKEN: "shared-read-only" });
  });

  test("without a shared profile no credential key reaches the run", () => {
    const result = credentialEnvForRun({
      officeEnv: { GH_TOKEN: "personal", JINA_API_KEY: "kept" },
      senderToken: () => undefined,
      sharedEnv: () => undefined,
    });

    expect(result).toEqual({ env: { JINA_API_KEY: "kept" }, identities: { github: "none" } });
  });
});
