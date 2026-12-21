import type { DatabaseSync } from "node:sqlite";
import { equalHexDigest } from "./private-database.js";
import type { NoticeDestination } from "./types.js";
import type { openConnectionIntents } from "./connection-intents.js";
type Intent = Parameters<ReturnType<typeof openConnectionIntents>["bind"]>[0];
interface Consent {
  intent: Intent;
  destination: NoticeDestination;
  redeemed: boolean;
  unlinked?: boolean;
}
export function consentJournal(
  db: DatabaseSync,
  marker: (scope: string, family: string, version: string, phase: string, body: string) => string,
) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS consents(version TEXT PRIMARY KEY,scope TEXT NOT NULL,family TEXT NOT NULL,body TEXT NOT NULL,signature TEXT NOT NULL)",
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS consents_owner ON consents(json_extract(scope,'$[0]'), json_extract(scope,'$[1]'), json_extract(scope,'$[2]'))`,
  );
  return {
    pendingFor(owner: Pick<Intent, "platform" | "installation" | "user">) {
      return !!db
        .prepare(
          `SELECT 1 FROM consents WHERE json_extract(scope,'$[0]')=? AND json_extract(scope,'$[1]')=? AND json_extract(scope,'$[2]')=? LIMIT 1`,
        )
        .get(owner.platform, owner.installation, owner.user);
    },
    record(scope: string, consent: Consent) {
      const { nonce, family } = consent.intent,
        body = JSON.stringify(consent);
      db.prepare("INSERT OR REPLACE INTO consents VALUES(?,?,?,?,?)").run(
        nonce,
        scope,
        family,
        body,
        marker(scope, family, nonce, "consent", body),
      );
    },
    entries() {
      return db
        .prepare("SELECT * FROM consents")
        .all()
        .map(({ scope, family, version, body, signature }) => {
          if (
            typeof scope !== "string" ||
            typeof family !== "string" ||
            typeof version !== "string" ||
            typeof body !== "string" ||
            !equalHexDigest(signature, marker(scope, family, version, "consent", body))
          )
            throw Error("Invalid signed consent journal");
          const consent: Consent = JSON.parse(body);
          return {
            scope,
            intent: consent.intent,
            destination: consent.destination,
            redeemed: consent.redeemed,
            unlinked: consent.unlinked,
          };
        });
    },
    forget(version: string) {
      db.prepare("DELETE FROM consents WHERE version=?").run(version);
    },
  };
}
