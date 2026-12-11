import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  CREDENTIAL_FAMILIES,
  familyNamed,
  namesBuiltInFamily,
  familyOfKey,
  forgetPersonalCredentials,
  groupCredentialWrites,
  loginMarkerKey,
  selectRunCredentials,
  verifiedOwner,
  writePersonalCredentials,
} from "../vault/credentials.js";
import { FileVaultManager } from "../vault/index.js";
import type { CredentialFamily } from "../vault/types.js";

const DM = "v1-slack-d1-0000000000000000";
const OTHER_DM = "v1-slack-d2-0000000000000000";
const SHARED = "shared/team";
const family = (id: string) => CREDENTIAL_FAMILIES.find((entry) => entry.id === id)!;
const GITHUB = family("github");
const GOOGLE_CLOUD = family("google_cloud_sdk");
const SENTRY = family("sentry");

describe("credentials follow the sender, one rule for every service", () => {
  let stateDir: string;
  let vault: FileVaultManager;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-credentials-"));
    vault = new FileVaultManager(stateDir);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-host-only");
    const shared = join(stateDir, "vaults", "shared", "team");
    mkdirSync(shared, { recursive: true });
    writeFileSync(
      join(shared, "env"),
      "GH_TOKEN=shared-gh\nSENTRY_AUTH_TOKEN=shared-sentry\nMETABASE_API_KEY=shared-metabase\n",
    );
    writeFileSync(join(shared, "gcloud-adc.json"), '{"shared":true}');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function link(write: {
    family: CredentialFamily;
    env?: Record<string, string>;
    files?: Record<string, string>;
  }) {
    writePersonalCredentials(vault, {
      vaultKey: DM,
      owner: "slack/U1",
      family: write.family,
      env: write.env ?? {},
      files: write.files ?? {},
    });
  }

  const select = (sender?: { vaultKey: string; owner: string }) =>
    selectRunCredentials({ vault, sharedKey: SHARED, sender });

  test("a run without the sender's own login gets the shared entry of every service", () => {
    const run = select();

    expect(run.env).toEqual({
      GH_TOKEN: "shared-gh",
      ...GITHUB.runEnv,
      SENTRY_AUTH_TOKEN: "shared-sentry",
      METABASE_API_KEY: "shared-metabase",
    });
    expect(run.files).toEqual([
      expect.objectContaining({ familyId: "google_cloud_sdk", content: '{"shared":true}' }),
    ]);
    expect(Object.fromEntries(run.selected.map((entry) => [entry.label, entry.source]))).toEqual({
      GitHub: "shared",
      "Google Cloud": "shared",
      Sentry: "shared",
      METABASE_API_KEY: "shared",
    });
  });

  test("the sender's own login replaces the shared entry for OAuth, file, API-key, and ad-hoc services alike", () => {
    link({ family: GITHUB, env: { GH_TOKEN: "own-gh", GITHUB_OAUTH_ACCESS_TOKEN: "own-gh" } });
    link({ family: GOOGLE_CLOUD, files: { "gcloud-adc.json": '{"own":true}' } });
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry", SENTRY_ORG: "example" } });
    link({ family: familyOfKey("METABASE_API_KEY"), env: { METABASE_API_KEY: "own-metabase" } });

    const run = select({ vaultKey: DM, owner: "slack/U1" });

    expect(run.env).toEqual({
      GH_TOKEN: "own-gh",
      GITHUB_OAUTH_ACCESS_TOKEN: "own-gh",
      ...GITHUB.runEnv,
      SENTRY_AUTH_TOKEN: "own-sentry",
      SENTRY_ORG: "example",
      METABASE_API_KEY: "own-metabase",
    });
    expect(run.files.map((file) => file.content)).toEqual(['{"own":true}']);
    expect(run.selected.map((entry) => entry.source)).toEqual([
      "sender",
      "sender",
      "sender",
      "sender",
    ]);
    expect(run.personal).toBe(true);
  });

  test("another sender, an unverified copy, or a moved vault gets only the shared entries", () => {
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });
    const tampered = new FileVaultManager(stateDir);
    tampered.upsertEnv(OTHER_DM, vault.resolve(DM)!.env);
    link({ family: GITHUB, env: { GH_TOKEN: "own-gh" } });
    vault.upsertEnv(DM, { GH_TOKEN: "edited-after-login" });

    expect(select({ vaultKey: DM, owner: "slack/U2" }).env.SENTRY_AUTH_TOKEN).toBe("shared-sentry");
    expect(select({ vaultKey: OTHER_DM, owner: "slack/U1" }).env.SENTRY_AUTH_TOKEN).toBe(
      "shared-sentry",
    );
    expect(select({ vaultKey: DM, owner: "slack/U1" }).env).toMatchObject({
      GH_TOKEN: "shared-gh",
      SENTRY_AUTH_TOKEN: "own-sentry",
    });
  });

  test("a marker whose owner is edited, or written without the host secret, does not verify", () => {
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });
    const marker = vault.resolve(DM)!.env[loginMarkerKey(SENTRY)]!;
    vault.upsertEnv(DM, { [loginMarkerKey(SENTRY)]: marker.replace("slack/U1", "slack/U2") });

    expect(verifiedOwner(vault, DM, SENTRY)).toBeUndefined();
    vi.stubEnv("SLACK_BOT_TOKEN", "");
    expect(() => link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "x" } })).toThrow(
      /Cannot sign a Sentry login/,
    );
  });

  test("forgetting a service removes its keys, files, and marker in the sender's vault only", () => {
    link({ family: GOOGLE_CLOUD, files: { "gcloud-adc.json": '{"own":true}' } });
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });

    forgetPersonalCredentials(vault, DM, GOOGLE_CLOUD);

    expect(vault.readFile(DM, "gcloud-adc.json")).toBeUndefined();
    expect(verifiedOwner(vault, DM, GOOGLE_CLOUD)).toBeUndefined();
    expect(verifiedOwner(vault, DM, SENTRY)).toBe("slack/U1");
    expect(familyNamed("sentry")).toBe(SENTRY);
    expect(familyNamed("METABASE_API_KEY")).toEqual(familyOfKey("METABASE_API_KEY"));
  });

  test("a login signs only what it wrote, replacing stale and legacy members of the family", () => {
    vault.upsertEnv(DM, {
      GH_TOKEN: "seeded-shared-gh",
      GITHUB_OAUTH_REFRESH_TOKEN: "stale-refresh",
      SENTRY_AUTH_TOKEN: "unverified-old-token",
    });
    for (const write of groupCredentialWrites({ GITHUB_TOKEN: "own-gh", SENTRY_ORG: "example" })) {
      link(write);
    }

    const run = select({ vaultKey: DM, owner: "slack/U1" });
    expect(run.env).toMatchObject({
      GH_TOKEN: "own-gh",
      GITHUB_TOKEN: "own-gh",
      GITHUB_OAUTH_ACCESS_TOKEN: "own-gh",
      SENTRY_ORG: "example",
    });
    expect(vault.resolve(DM)!.env).not.toHaveProperty("GITHUB_OAUTH_REFRESH_TOKEN");
    expect(vault.resolve(DM)!.env).not.toHaveProperty("SENTRY_AUTH_TOKEN");
    expect(run.env).not.toHaveProperty("SENTRY_AUTH_TOKEN");
  });

  test("a login that cannot be signed leaves the existing login untouched", () => {
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });
    vi.stubEnv("SLACK_BOT_TOKEN", "");

    expect(() => link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "replacement" } })).toThrow();
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-host-only");
    expect(vault.resolve(DM)!.env.SENTRY_AUTH_TOKEN).toBe("own-sentry");
    expect(verifiedOwner(vault, DM, SENTRY)).toBe("slack/U1");
  });

  test("ad-hoc keys keep their exact name through save, select, and forget", () => {
    for (const write of groupCredentialWrites({ metabase_key: "lower", METABASE_KEY: "upper" })) {
      link(write);
    }

    expect(select({ vaultKey: DM, owner: "slack/U1" }).env).toMatchObject({
      metabase_key: "lower",
      METABASE_KEY: "upper",
    });
    forgetPersonalCredentials(vault, DM, familyNamed("metabase_key")!);
    expect(select({ vaultKey: DM, owner: "slack/U1" }).env).not.toHaveProperty("metabase_key");
    expect(select({ vaultKey: DM, owner: "slack/U1" }).env.METABASE_KEY).toBe("upper");
    expect(familyNamed("MIKAN_LOGIN_GITHUB")).toBeUndefined();
    expect(familyNamed("GOOGLE_APPLICATION_CREDENTIALS")).toBeUndefined();
  });

  test("a key spelled like a service id is refused for new logins, and an old one is forgotten as env:<KEY>", () => {
    expect(["github", "GitHub", "SENTRY", "google_cloud_sdk"].filter(namesBuiltInFamily)).toEqual([
      "github",
      "GitHub",
      "SENTRY",
      "google_cloud_sdk",
    ]);
    expect(namesBuiltInFamily("METABASE_API_KEY")).toBe(false);
    link({ family: GITHUB, env: { GH_TOKEN: "own-gh" } });
    link({ family: familyOfKey("github"), env: { github: "legacy" } });

    expect(familyNamed("github")).toBe(GITHUB);
    forgetPersonalCredentials(vault, DM, familyNamed("env:github")!);
    expect(select({ vaultKey: DM, owner: "slack/U1" }).env).not.toHaveProperty("github");
    expect(select({ vaultKey: DM, owner: "slack/U1" }).env.GH_TOKEN).toBe("own-gh");
    expect(familyNamed("env:MIKAN_LOGIN_GITHUB")).toBeUndefined();
  });

  test("shared profiles are never written by mikan, however the namespace is spelled", () => {
    for (const key of [SHARED, "Shared/team", "SHARED/team", "nested/key"]) {
      expect(() => vault.upsertEnv(key, { GH_TOKEN: "x" }), key).toThrow(/personal vault/);
      expect(() => vault.upsertFile(key, "gws.json", "{}"), key).toThrow(/personal vault/);
    }
  });
});
