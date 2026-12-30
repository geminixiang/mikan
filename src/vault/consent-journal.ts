import type { DatabaseSync } from "node:sqlite";
import { equalHexDigest } from "./private-database.js";
import type { GrantMarker, Intent, NoticeDestination, Owner } from "./types.js";
interface Consent {
  intent: Intent;
  destination: NoticeDestination;
  redeemed: boolean;
  unlinked?: boolean;
}
export function consentJournal(db: DatabaseSync, marker: GrantMarker) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS consents(version TEXT PRIMARY KEY,scope TEXT NOT NULL,family TEXT NOT NULL,body TEXT NOT NULL,signature TEXT NOT NULL)",
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS consents_owner ON consents(json_extract(scope,'$[0]'), json_extract(scope,'$[1]'), json_extract(scope,'$[2]'))`,
  );
  return {
    has(version: string) {
      return !!db.prepare("SELECT 1 FROM consents WHERE version=?").get(version);
    },
    pendingFor(owner: Owner) {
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
          const { intent, destination, redeemed, unlinked }: Consent = JSON.parse(body);
          return { scope, intent, destination, redeemed, unlinked };
        });
    },
    forget(version: string) {
      db.prepare("DELETE FROM consents WHERE version=?").run(version);
    },
  };
}
