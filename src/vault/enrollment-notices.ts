import { cloudMcpConsent } from "../cloud-mcp-consent.js";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { DatabaseSync } from "node:sqlite";
import type { GrantMarker, NoticeDestination } from "./types.js";
const storedNotice = Type.Object({
  position: Type.Number(),
  id: Type.String(),
  text: Type.String(),
  platform: Type.String(),
  installation: Type.String(),
  office: Type.String(),
  peer: Type.String(),
  thread: Type.Union([Type.String(), Type.Null()]),
  occurrence: Type.String(),
});
const confirmationSchema = Type.Object({
  destination: Type.Object({
    platform: Type.String(),
    installation: Type.String(),
    office: Type.String(),
    peer: Type.String(),
    thread: Type.Union([Type.String(), Type.Null()]),
    occurrence: Type.String(),
    githubWork: Type.Optional(Type.String()),
    proactive: Type.Optional(Type.Boolean()),
  }),
  binding: Type.Tuple([Type.String(), Type.String(), Type.String(), Type.String()]),
  until: Type.Number(),
  identity: Type.Optional(Type.String()),
  garComputer: Type.Optional(Type.String()),
  cloudMcp: Type.Optional(Type.Literal(cloudMcpConsent)),
  message: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

export function readConfirmation(body: string) {
  try {
    const data: unknown = JSON.parse(body);
    return Value.Check(confirmationSchema, data) ? data : undefined;
  } catch {
    return undefined;
  }
}

interface Options {
  db: DatabaseSync;
  current(): boolean;
  clock(): number;
  generation(
    version: string,
    phase: string,
  ): { scope: string; family: string; body: string } | undefined;
  marker: GrantMarker;
}
export function confirmationLabel(
  service: string,
  identity: string | undefined,
  principal: unknown,
) {
  if (service === "sentry" && typeof principal === "string" && /^[0-9]{1,32}$/.test(principal))
    return `Sentry user ID ${principal}`;
  return identity;
}

function loginApprovals({ db, current, clock, generation, marker }: Options) {
  function confirmation(version: string) {
    if (!current()) return;
    const prior = generation(version, "confirmation");
    if (!prior) return;
    const data = readConfirmation(prior.body);
    if (!data) return;
    const { destination } = data;
    if (
      destination.platform !== "slack" ||
      clock() >= data.until ||
      !(prior.family === "github" ? destination.githubWork : destination.proactive)
    )
      return;
    return { ...prior, destination, data };
  }
  function approval(version: string, d: NoticeDestination) {
    const prior = confirmation(version);
    if (!prior) return;
    const { scope, family: service, destination, data } = prior;
    if (
      scope !== JSON.stringify([d.platform, d.installation, d.peer, d.office]) ||
      destination.thread !== d.thread ||
      destination.occurrence !== d.occurrence ||
      data.message
    )
      return;
    let priorBody = prior.body;
    function record(message: string | null) {
      if (!current() || clock() >= data.until) return false;
      const body = JSON.stringify({ ...data, message });
      const result = db
        .prepare(
          "UPDATE families SET body=?,marker=? WHERE version=? AND phase='confirmation' AND body=?",
        )
        .run(body, marker(scope, service, version, "confirmation", body), version, priorBody);
      priorBody = body;
      return result.changes === 1;
    }
    return {
      account: confirmationLabel(service, data.identity, data.binding[3]),
      version,
      service,
      claim: () => data.message === undefined && record(null),
      posted: (message: string) => record(message),
    };
  }
  return { confirmation, approval };
}
export function enrollmentNotices(options: Options) {
  const { db, current, generation } = options;
  const { confirmation, approval } = loginApprovals(options);
  db.exec(
    `CREATE TABLE IF NOT EXISTS enrollment_notices(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,office TEXT NOT NULL,peer TEXT NOT NULL,thread TEXT,occurrence TEXT NOT NULL,text TEXT NOT NULL)`,
  );
  const next = db.prepare(
    "SELECT rowid AS position,* FROM enrollment_notices WHERE rowid>? ORDER BY rowid LIMIT 1",
  );
  const remove = db.prepare("DELETE FROM enrollment_notices WHERE id=?");
  let position = 0;
  const delivery = Object.freeze({
    next() {
      if (!current()) return;
      const row = next.get(position);
      if (!row) {
        position = 0;
        return;
      }
      if (!Value.Check(storedNotice, row)) throw new Error("Invalid stored enrollment notice");
      position = row.position;
      const { id, text, platform, installation, office, peer, thread, occurrence } = row;
      const destination = Object.freeze({
        platform,
        installation,
        office,
        peer,
        thread,
        occurrence,
      });
      const version = /^(?:github|login):(.+)$/.exec(id)?.[1];
      const login = version ? approval(version, destination) : undefined;
      return Object.freeze({
        login,
        id,
        text,
        current: () =>
          current() &&
          (!version || Boolean(login && approval(version, destination))) &&
          (!id.startsWith("unsafe:") || !!generation(id.slice(7), "confirmed")) &&
          (!id.startsWith("ended:") || !!generation(id.slice(6), "pending")) &&
          (!text.startsWith("Connected to ") ||
            (id.startsWith("ready:") && !!generation(id.slice(6), "confirmed"))),
        destination,
      });
    },
    ack(id: string) {
      if (current() && typeof id === "string") remove.run(id);
    },
  });
  return {
    delivery,
    confirmation,
    enqueue(id: string, d: NoticeDestination, text: string) {
      db.prepare(
        "INSERT INTO enrollment_notices(id,platform,installation,office,peer,thread,occurrence,text) VALUES(?,?,?,?,?,?,?,?)",
      ).run(id, d.platform, d.installation, d.office, d.peer, d.thread, d.occurrence, text);
    },
  };
}
