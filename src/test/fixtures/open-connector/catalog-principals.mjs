import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Credentials exist only in this process. Attribute requests at the synthetic upstream
// by its credential, not by connection alias, request arguments or the validator result.
export async function witnessPrincipals(load) {
  const routes = {
    gmail: "https://openidconnect.googleapis.com/v1/userinfo",
    googlecalendar: "https://www.googleapis.com/oauth2/v3/userinfo",
    googledrive: "https://openidconnect.googleapis.com/v1/userinfo",
    google_bigquery: "https://www.googleapis.com/oauth2/v3/userinfo",
    github: "https://api.github.com/user",
    sentry: "https://sentry.io/api/0/",
    metabase: "https://cards.example.com/api/user/current",
  };
  for (const [service, route] of Object.entries(routes)) {
    const { credentialValidators } = await load(`providers/${service}/executors.ts`);
    const keys = new Map([101, 202].map((id) => [randomUUID(), id]));
    const observed = [];
    const projections = [];
    for (const key of keys.keys()) {
      const fetcher = async (url, init) => {
        assert.equal(String(url), route);
        const h = new Headers(init.headers);
        const actor = keys.get(
          service === "metabase"
            ? h.get("x-api-key")
            : h.get("authorization")?.replace(/^Bearer /i, ""),
        );
        assert.ok(actor !== undefined, "unknown upstream actor");
        observed.push(actor);
        // Model reassignment of the same mutable email/login to a different upstream id.
        const profile = {
          sub: String(actor),
          id: actor,
          email: "same@example.com",
          login: "same-login",
          name: "Same label",
        };
        return Response.json(
          service === "sentry" ? { user: { ...profile, id: String(actor) } } : profile,
        );
      };
      const result =
        service === "metabase"
          ? await credentialValidators.apiKey(
              { apiKey: key, values: { instanceUrl: "https://cards.example.com" } },
              { fetcher },
            )
          : await credentialValidators.oauth2({ accessToken: key }, { fetcher });
      projections.push(result.profile.accountId);
    }
    assert.deepEqual(observed, [101, 202]);
    const expected =
      service === "sentry" || service === "metabase"
        ? ["101", "202"]
        : Array(2).fill(service === "github" ? "same-login" : "same@example.com");
    assert.deepEqual(projections, expected);
  }
}
