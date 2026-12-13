import type { OwnedFileRead, OwnedFileWrite } from "../../infrastructure/types.js";
import { isRecord } from "../../unknown-values.js";

type MintClass = "dm" | "public";
function journalFile(kind: MintClass) {
  return kind === "dm" ? "open-connector-mint-intents.json" : "public-mint-intents.json";
}

export function isTokenId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
}

function readIntents(
  files: OwnedFileRead,
  endpoint: string,
  issuerIdentity: string,
  kind: MintClass,
): Map<string, string | null> {
  const bytes = files.read(journalFile(kind));
  if (bytes === undefined) return new Map();
  const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (
    !isRecord(parsed) ||
    parsed.version !== 2 ||
    parsed.issuerIdentity !== issuerIdentity ||
    parsed.endpoint !== endpoint ||
    !isRecord(parsed.intents)
  ) {
    throw new Error("Invalid or mismatched OpenConnector mint journal");
  }
  const intents = new Map<string, string | null>();
  for (const [name, id] of Object.entries(parsed.intents)) {
    if (
      !new RegExp(`^mikan-${kind}:[0-9a-f-]{36}$`).test(name) ||
      (id !== null && !isTokenId(id))
    ) {
      throw new Error("Invalid OpenConnector mint intent");
    }
    intents.set(name, id);
  }
  return intents;
}

export function mintJournal(
  files: OwnedFileRead & OwnedFileWrite,
  endpoint: string,
  issuerIdentity: string,
  kind: MintClass = "dm",
) {
  let intents: Map<string, string | null>;
  try {
    intents = readIntents(files, endpoint, issuerIdentity, kind);
  } catch {
    throw new Error("OpenConnector mint journal could not be read for this deployment");
  }

  function update(name: string, id: string | null | undefined): void {
    const next = new Map(intents);
    if (id === undefined) next.delete(name);
    else next.set(name, id);
    try {
      files.writeAtomic(
        journalFile(kind),
        Buffer.from(
          JSON.stringify({
            version: 2,
            endpoint,
            issuerIdentity,
            intents: Object.fromEntries(next),
          }),
        ),
      );
      intents = next;
    } catch {
      throw new Error("OpenConnector mint journal could not be written");
    }
  }

  return {
    entries: () => [...intents],
    record: (name: string, id: string | null) => update(name, id),
    forget: (name: string) => update(name, undefined),
  };
}
