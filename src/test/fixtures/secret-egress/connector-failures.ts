import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createOpenConnectorSelection } from "../../../vault/connector-binding.js";
import { prepareOpenConnector } from "../../../vault/connector-binding/transport.js";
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
      offline = true;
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
    const deployment = await prepareOpenConnector(config),
      work = {},
      effect = {};
    const binding = createOpenConnectorSelection({
      work,
      deployment,
      currentGrant: () => ({
        ownerScope: "p2:" + "a".repeat(64),
        version: "1",
        connectionIds: [ownerA.id],
        actions: [{ id: "example.read", connectionId: ownerA.id, connectionName: ownerA.alias }],
      }),
      claimEffect: (actual) => (actual === effect ? { input: {} } : undefined),
    });
    if (mode === "lost-mint") {
      const failed = await binding.port.select(work).then(
        () => false,
        () => true,
      );
      requireWitness(failed && token, "lost mint after creation");
    } else {
      const {
        boundActions: [action],
      } = await binding.port.select(work);
      requireWitness(action, "admitted OC failure");
      refused = 1;
      const result = await action.invoke(effect);
      requireWitness(
        result.outcome === "unknown" && Number(refused) === 2 && !oc.dispatches.length,
        mode,
      );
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
