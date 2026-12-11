import { mkdtempSync, rmSync } from "node:fs";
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
  ownsLogin,
  writePersonalCredentials,
} from "../vault/credentials.js";
import { FileVaultManager } from "../vault/index.js";
import type { CredentialFamily } from "../vault/types.js";
import type { Person } from "../identity/types.js";
import { identityFixture } from "./identity-fixture.js";

const people = identityFixture();
const OWNER = people.person("slack", "U1");
const STRANGER = people.person("slack", "U2");

const DM = "v1-slack-d1-0000000000000000";
const OTHER_DM = "v1-slack-d2-0000000000000000";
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
      owner: OWNER,
      family: write.family,
      env: write.env ?? {},
      files: write.files ?? {},
    });
  }

  const select = (sender?: { vaultKey: string; owner: Person }) =>
    selectRunCredentials({ vault, sender });

  test("without the sender's own login a run gets no credentials, even from keys copied into the vault", () => {
    vault.upsertEnv(DM, { GH_TOKEN: "copied-team-token", METABASE_API_KEY: "copied" });
    vault.upsertFile(DM, "gcloud-adc.json", '{"copied":true}');

    for (const run of [select(), select({ vaultKey: DM, owner: OWNER })]) {
      expect(run).toEqual({ env: {}, files: [], selected: [] });
    }
  });

  test("the sender's own login supplies OAuth, file, API-key, and ad-hoc services alike", () => {
    link({ family: GITHUB, env: { GH_TOKEN: "own-gh", GITHUB_OAUTH_ACCESS_TOKEN: "own-gh" } });
    link({ family: GOOGLE_CLOUD, files: { "gcloud-adc.json": '{"own":true}' } });
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry", SENTRY_ORG: "example" } });
    link({ family: familyOfKey("METABASE_API_KEY"), env: { METABASE_API_KEY: "own-metabase" } });

    const run = select({ vaultKey: DM, owner: OWNER });

    expect(run.env).toEqual({
      GH_TOKEN: "own-gh",
      GITHUB_OAUTH_ACCESS_TOKEN: "own-gh",
      ...GITHUB.runEnv,
      SENTRY_AUTH_TOKEN: "own-sentry",
      SENTRY_ORG: "example",
      METABASE_API_KEY: "own-metabase",
    });
    expect(run.files.map((file) => file.content)).toEqual(['{"own":true}']);
    expect(run.selected.map((entry) => entry.label).toSorted()).toEqual([
      "GitHub",
      "Google Cloud",
      "METABASE_API_KEY",
      "Sentry",
    ]);
  });

  test("another sender, a moved vault, or an edited value gets nothing of that service", () => {
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });
    new FileVaultManager(stateDir).upsertEnv(OTHER_DM, vault.resolve(DM)!.env);
    link({ family: GITHUB, env: { GH_TOKEN: "own-gh" } });
    vault.upsertEnv(DM, { GH_TOKEN: "edited-after-login" });

    expect(select({ vaultKey: DM, owner: STRANGER }).env).toEqual({});
    expect(select({ vaultKey: OTHER_DM, owner: OWNER }).env).toEqual({});
    expect(select({ vaultKey: DM, owner: OWNER }).env).toEqual({
      SENTRY_AUTH_TOKEN: "own-sentry",
    });
  });

  test("a legacy owner#mac marker never authorizes; the owner runs /login again", () => {
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });
    const [, , mac] = vault.resolve(DM)!.env[loginMarkerKey(SENTRY)]!.split(".");
    vault.upsertEnv(DM, { [loginMarkerKey(SENTRY)]: `slack/U1#${mac}` });

    expect(ownsLogin(vault, DM, SENTRY, OWNER)).toBe(false);
    expect(select({ vaultKey: DM, owner: OWNER }).env).toEqual({});
  });

  test("the same native user on another installation does not own the login", () => {
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });
    expect(ownsLogin(vault, DM, SENTRY, people.person("slack", "U1", "T2"))).toBe(false);
  });

  test("owner tuples that collide when joined naively stay distinct", () => {
    const joined = people.person("slack", "U1/T1", "T1");
    const split = people.person("slack", "T1", "T1/U1");
    writePersonalCredentials(vault, {
      vaultKey: DM,
      owner: joined,
      family: SENTRY,
      env: { SENTRY_AUTH_TOKEN: "own-sentry" },
      files: {},
    });
    expect(ownsLogin(vault, DM, SENTRY, joined)).toBe(true);
    expect(ownsLogin(vault, DM, SENTRY, split)).toBe(false);
  });

  test("a marker whose owner is edited, or written without the host secret, does not verify", () => {
    link({ family: SENTRY, env: { SENTRY_AUTH_TOKEN: "own-sentry" } });
    const marker = vault.resolve(DM)!.env[loginMarkerKey(SENTRY)]!;
    const [version, , mac] = marker.split(".");
    const forgedOwner = Buffer.from(JSON.stringify(["slack", "T1", "U2"])).toString("base64url");
    vault.upsertEnv(DM, { [loginMarkerKey(SENTRY)]: [version, forgedOwner, mac].join(".") });

    expect(ownsLogin(vault, DM, SENTRY, OWNER)).toBe(false);
    expect(ownsLogin(vault, DM, SENTRY, STRANGER)).toBe(false);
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
    expect(ownsLogin(vault, DM, GOOGLE_CLOUD, OWNER)).toBe(false);
    expect(ownsLogin(vault, DM, SENTRY, OWNER)).toBe(true);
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

    const run = select({ vaultKey: DM, owner: OWNER });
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
    expect(ownsLogin(vault, DM, SENTRY, OWNER)).toBe(true);
  });

  test("ad-hoc keys keep their exact name through save, select, and forget", () => {
    for (const write of groupCredentialWrites({ metabase_key: "lower", METABASE_KEY: "upper" })) {
      link(write);
    }

    expect(select({ vaultKey: DM, owner: OWNER }).env).toMatchObject({
      metabase_key: "lower",
      METABASE_KEY: "upper",
    });
    forgetPersonalCredentials(vault, DM, familyNamed("metabase_key")!);
    expect(select({ vaultKey: DM, owner: OWNER }).env).not.toHaveProperty("metabase_key");
    expect(select({ vaultKey: DM, owner: OWNER }).env.METABASE_KEY).toBe("upper");
    expect(familyNamed("MIKAN_LOGIN_GITHUB")).toBeUndefined();
    expect(familyNamed("GOOGLE_APPLICATION_CREDENTIALS")).toBeUndefined();
  });

  test("a key spelled like a service id is refused, so a forget name always means one service", () => {
    expect(["github", "GitHub", "SENTRY", "google_cloud_sdk"].filter(namesBuiltInFamily)).toEqual([
      "github",
      "GitHub",
      "SENTRY",
      "google_cloud_sdk",
    ]);
    expect(namesBuiltInFamily("METABASE_API_KEY")).toBe(false);
    expect(familyNamed("github")).toBe(GITHUB);
  });

  test("mikan writes only a top-level personal vault", () => {
    for (const key of ["shared/team", "nested/key", "a\\b"]) {
      expect(() => vault.upsertEnv(key, { GH_TOKEN: "x" }), key).toThrow(/personal vault/);
      expect(() => vault.upsertFile(key, "gws.json", "{}"), key).toThrow(/personal vault/);
    }
  });
});
