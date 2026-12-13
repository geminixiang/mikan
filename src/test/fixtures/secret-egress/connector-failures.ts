import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { bindOwnerMcp, prepareOpenConnector } from "../../../vault/connector-binding/transport.js";
import {
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
  ownerA,
  rawAction,
} from "../open-connector/dispatch.js";
import { requireWitness, seed, type Seed } from "./oracle.js";
export async function connectorFailures(root: string, seeds: Seed[]) {
  for (const mode of ["lost-mint", "call-refused", "call-timeout"]) {
    const state = mkdtempSync(join(root, "oc-")),
      admin = "admin_" + randomUUID();
    seeds.push(seed("admin-" + mode, admin));
    let token = "",
      failedDelete = 0,
      refused = 0,
      offline = mode === "lost-mint";
    const oc = openConnectorFixture(true, {
      admin,
      nextBearer: () => {
        token = "oct_" + randomUUID();
        seeds.push(seed("bearer-" + mode, token));
        return token;
      },
    });
    const peer: typeof fetch = async (url, init) => {
      if (init?.method === "DELETE" && offline) {
        failedDelete++;
        return new Response(admin, { status: 503 });
      }
      if (String(url) === endpoint && refused === 1) {
        refused++;
        if (mode === "call-timeout") throw new DOMException(token, "TimeoutError");
        return new Response(token, { status: 503 });
      }
      const response = await oc.fetch(url, init);
      if (
        String(url).endsWith("/api/runtime-tokens") &&
        init?.method === "POST" &&
        mode === "lost-mint"
      )
        throw Error(token, { cause: Error(admin) });
      return response;
    };
    const config = {
      endpoint,
      adminToken: admin,
      issuerIdentity: "test-issuer",
      journalFiles: fixtureJournalFiles(state),
      fetch: peer,
    };
    const deployment = await prepareOpenConnector(config);
    oc.settings.apps = (scope) => [{ scope, id: ownerA.id, service: "example", status: "active" }];
    const open = () =>
      bindOwnerMcp(
        deployment,
        "p2:" + "a".repeat(64),
        () => true,
        new AbortController().signal,
        (apps) => apps.map((app) => app.id),
      );
    if (mode === "lost-mint") {
      const failed = await open().then(
        () => false,
        () => true,
      );
      requireWitness(failed && token, "lost mint after creation");
    } else {
      const binding = await open();
      requireWitness(binding, "admitted OC failure");
      refused = 1;
      offline = true;
      const failed = await binding
        .post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))
        .then(
          () => false,
          () => true,
        );
      requireWitness(failed && Number(refused) === 2 && !oc.dispatches.length, mode);
      requireWitness(
        await binding.revoke().then(
          () => false,
          () => true,
        ),
        "OC revoke failed",
      );
    }
    requireWitness(failedDelete > 0, "issuer unavailable at revoke");
    offline = false;
    await prepareOpenConnector({ ...config, journalFiles: fixtureJournalFiles(state) });
    requireWitness(
      (await rawAction(oc.fetch, token, {
        actionId: "example.read",
        connectionName: ownerA.alias,
      })) === 401,
      "restart reconciled pending mint",
    );
  }
}
