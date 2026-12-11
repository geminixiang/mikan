import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  CREDENTIAL_FAMILIES,
  familyNamed,
  familyOfKey,
  forgetPersonalCredentials,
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
      SENTRY_AUTH_TOKEN: "shared-sentry",
      METABASE_API_KEY: "shared-metabase",
    });
    expect(run.files).toEqual([
      expect.objectContaining({ familyId: "google_cloud_sdk", content: '{"shared":true}' }),
    ]);
    expect(run.sources).toEqual({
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
      SENTRY_AUTH_TOKEN: "own-sentry",
      SENTRY_ORG: "example",
      METABASE_API_KEY: "own-metabase",
    });
    expect(run.files.map((file) => file.content)).toEqual(['{"own":true}']);
    expect(Object.values(run.sources)).toEqual(["sender", "sender", "sender", "sender"]);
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
      /SLACK_BOT_TOKEN/,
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

  test("shared profiles are never written by mikan", () => {
    expect(() => vault.upsertEnv(SHARED, { GH_TOKEN: "x" })).toThrow(/only on the host/);
    expect(() => vault.upsertFile(SHARED, "gws.json", "{}")).toThrow(/only on the host/);
  });
});
