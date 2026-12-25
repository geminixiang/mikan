import type { DatabaseSync } from "node:sqlite";
import { equalHexDigest, withImmediateTransaction } from "./private-database.js";
import type { NoticeDestination } from "./types.js";

interface Options {
  db: DatabaseSync;
  current(): boolean;
  clock(): number;
  row(scope: string, family: string, phase: string): { version: string; body: string } | undefined;
  marker(scope: string, family: string, version: string, phase: string, body: string): string;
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
  return { stage, pending, valid, approval: githubApproval(options) };
}

function githubApproval({ db, current, clock, row, marker }: Options) {
  return function approval(version: string, d: NoticeDestination) {
    const scope = JSON.stringify([d.platform, d.installation, d.peer, d.office]);
    const prior = row(scope, "github", "confirmation");
    if (!prior || prior.version !== version) return;
    const data = JSON.parse(prior.body);
    const destination: NoticeDestination = data.destination;
    if (
      !destination.githubWork ||
      destination.thread !== d.thread ||
      destination.occurrence !== d.occurrence ||
      !data.identity ||
      clock() >= data.until ||
      data.message
    )
      return;
    const account: string = data.identity;
    let priorBody = prior.body;
    function record(message: string | null) {
      if (!current() || clock() >= data.until) return false;
      const body = JSON.stringify({ ...data, message });
      const result = db
        .prepare(
          "UPDATE families SET body=?,marker=? WHERE version=? AND phase='confirmation' AND body=?",
        )
        .run(body, marker(scope, "github", version, "confirmation", body), version, priorBody);
      priorBody = body;
      return result.changes === 1;
    }
    return {
      account,
      version,
      claim: () => data.message === undefined && record(null),
      posted: (message: string) => record(message),
    };
  };
}
