import { describe, expect, test } from "vitest";
import { getOAuthServices, resolveOAuthService } from "../adapters/web/login/oauth.js";
import { SECRET_PRESETS } from "../adapters/web/login/portal.js";
import { CREDENTIAL_FAMILIES, familyOfKey } from "../vault/credentials.js";

describe("OAuth services", () => {
  test("resolveOAuthService returns known services and aliases", () => {
    expect(resolveOAuthService("github")?.id).toBe("github");
    expect(resolveOAuthService("github_oauth")?.id).toBe("github");
    expect(resolveOAuthService("gws")?.id).toBe("google_workspace_cli");
    expect(resolveOAuthService("gcloud")?.id).toBe("google_cloud_sdk");
    expect(resolveOAuthService("gcp")?.id).toBe("google_cloud_sdk");
    expect(resolveOAuthService("unknown")).toBeUndefined();
  });

  test("every OAuth service has exactly one credential family, which owns its outputs", () => {
    for (const service of getOAuthServices()) {
      const families = CREDENTIAL_FAMILIES.filter((entry) => entry.oauthServiceId === service.id);
      expect(families, service.id).toHaveLength(1);
      const [family] = families;
      const outputs =
        family!.values.filter((value) => value.oauth).length + (family!.files?.length ?? 0);
      expect(outputs, service.id).toBeGreaterThan(0);
    }
  });
});

describe("login presets", () => {
  test("every preset field is a key of the credential family with the preset's id", () => {
    for (const preset of SECRET_PRESETS) {
      const family = CREDENTIAL_FAMILIES.find((entry) => entry.id === preset.id);
      expect(family, preset.id).toBeDefined();
      for (const field of preset.fields) {
        expect(familyOfKey(field.envKey), `${preset.id} ${field.envKey}`).toBe(family);
      }
    }
  });
});
