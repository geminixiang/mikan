import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
interface OwnerIdentity {
  platform: string;
  installation: string;
  user: string;
}
const ownerKey = (o: OwnerIdentity) => {
  if (!o.platform || !o.installation || !o.user) throw Error("Missing verified owner");
  return JSON.stringify([o.platform, o.installation, o.user]);
};
export function ownerScopes(db: DatabaseSync, key: Uint8Array, issuer: string) {
  if (key.length < 32 || !issuer.trim()) throw Error("Missing issuer or installation identity");
  db.exec(
    "CREATE TABLE IF NOT EXISTS owner_scopes(issuer TEXT NOT NULL, owner TEXT NOT NULL, scope TEXT NOT NULL UNIQUE, signature BLOB NOT NULL, PRIMARY KEY(issuer,owner))",
  );
  const sign = (owner: string, scope: string) =>
    createHmac("sha256", key)
      .update(JSON.stringify(["owner-scope-v1", issuer, owner, scope]))
      .digest();
  function lookup(owner: string) {
    const row = db
      .prepare("SELECT scope,signature FROM owner_scopes WHERE issuer=? AND owner=?")
      .get(issuer, owner);
    if (!row) return;
    const { scope, signature } = row;
    if (
      typeof scope !== "string" ||
      !/^p2:[0-9a-f]{64}$/.test(scope) ||
      !(signature instanceof Uint8Array) ||
      signature.byteLength !== 32 ||
      !timingSafeEqual(signature, sign(owner, scope))
    )
      throw Error("Invalid signed owner scope");
    return scope;
  }

  return {
    existing: (o: OwnerIdentity) => lookup(ownerKey(o)),
    enroll(o: OwnerIdentity) {
      const owner = ownerKey(o);
      db.exec("BEGIN IMMEDIATE");
      try {
        let scope = lookup(owner);
        if (!scope) {
          scope = "p2:" + randomBytes(32).toString("hex");
          db.prepare("INSERT INTO owner_scopes VALUES(?,?,?,?)").run(
            issuer,
            owner,
            scope,
            sign(owner, scope),
          );
        }
        db.exec("COMMIT");
        return scope;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
