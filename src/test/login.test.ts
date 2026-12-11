import { describe, expect, test } from "vitest";
import { getOAuthServices, resolveOAuthService } from "../adapters/web/login/oauth.js";
import { CREDENTIAL_FAMILIES } from "../vault/credentials.js";

describe("OAuth services", () => {
  test("resolveOAuthService returns known services and aliases", () => {
    expect(resolveOAuthService("github")?.id).toBe("github");
    expect(resolveOAuthService("github_oauth")?.id).toBe("github");
    expect(resolveOAuthService("gws")?.id).toBe("google_workspace_cli");
    expect(resolveOAuthService("gcloud")?.id).toBe("google_cloud_sdk");
    expect(resolveOAuthService("gcp")?.id).toBe("google_cloud_sdk");
    expect(resolveOAuthService("unknown")).toBeUndefined();
  });

  test("every OAuth service stores into a credential family, and only that family's keys", () => {
    for (const service of getOAuthServices()) {
      const family = CREDENTIAL_FAMILIES.find((entry) => entry.oauthServiceId === service.id);
      const keys = [...(service.accessTokenEnvKeys ?? []), service.refreshTokenEnvKey ?? []].flat();
      expect(family, service.id).toBeDefined();
      for (const key of keys) expect(family?.envKeys, `${service.id} ${key}`).toContain(key);
    }
  });
});
