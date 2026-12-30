import type { DatabaseSync } from "node:sqlite";
import { equalHexDigest, withImmediateTransaction } from "./private-database.js";
import type { GrantMarker, NoticeDestination } from "./types.js";

interface Options {
  db: DatabaseSync;
  current(): boolean;
  row(scope: string, family: string, phase: string): { version: string; body: string } | undefined;
  marker: GrantMarker;
}
export function githubContinuations(options: Options) {
  const { db, current, row, marker } = options;
  db.exec(
    "CREATE TABLE IF NOT EXISTS github_resumes(version TEXT PRIMARY KEY,scope TEXT NOT NULL,body TEXT NOT NULL,signature TEXT NOT NULL)",
  );
  function valid(scope: string, version: string) {
    return current() && row(scope, "github", "confirmed")?.version === version;
  }
  function stage(scope: string, version: string, destination: NoticeDestination) {
    const body = JSON.stringify(destination);
    db.prepare("INSERT INTO github_resumes VALUES(?,?,?,?)").run(
      version,
      scope,
      body,
      marker(scope, "github", version, "resume", body),
    );
  }
  function pending(
    installation: string,
    unsafe: (version: string, d: NoticeDestination) => void,
    retry: () => void,
  ) {
    if (!current()) return [];
    return db
      .prepare("SELECT * FROM github_resumes")
      .all()
      .flatMap(({ scope, version, body, signature }) => {
        if (
          typeof scope !== "string" ||
          typeof version !== "string" ||
          typeof body !== "string" ||
          !equalHexDigest(signature, marker(scope, "github", version, "resume", body))
        )
          return [];
        const done = () => {
          if (current()) db.prepare("DELETE FROM github_resumes WHERE version=?").run(version);
        };
        if (!valid(scope, version)) {
          done();
          return [];
        }
        const d: NoticeDestination = JSON.parse(body);
        if (d.platform !== "slack" || !d.githubWork || d.installation !== installation) return [];
        return [
          {
            version,
            installation,
            office: d.office,
            peer: d.peer,
            thread: d.thread,
            occurrence: d.occurrence,
            work: d.githubWork,
            done(outcome: "accepted" | "unsafe") {
              if (!current()) return;
              const warn = outcome === "unsafe" && valid(scope, version);
              withImmediateTransaction(db, () => {
                if (warn) unsafe(version, d);
                done();
              });
              if (warn) retry();
            },
          },
        ];
      });
  }
  return { stage, pending, valid };
}
