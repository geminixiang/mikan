import type { DatabaseSync } from "node:sqlite";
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
  return {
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
            marker(scope, family, version, "consent", body) !== signature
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
