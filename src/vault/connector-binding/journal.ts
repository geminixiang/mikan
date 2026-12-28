import { Type } from "typebox";
import { Value } from "typebox/value";
import { bindOwnedFiles } from "../../infrastructure/owned-files.js";
import type { OwnedFileRead, OwnedFileWrite } from "../../infrastructure/types.js";

import { MintJournalFailure } from "../startup-diagnostic.js";

const MintJournalSchema = Type.Object({
  version: Type.Literal(2),
  issuerIdentity: Type.String(),
  endpoint: Type.String(),
  intents: Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()])),
});

const journalFiles = {
  public: "public-mint-intents.json",
  dm: "open-connector-mint-intents.json",
};
type MintClass = keyof typeof journalFiles;
export function pinMintJournals(root: string) {
  return bindOwnedFiles(
    root,
    Object.values(journalFiles).map((ref) => ({
      ref,
      modes: ["read", "writeAtomic"],
      maxBytes: 4 * 1024 * 1024,
    })),
  );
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
  const bytes = files.read(journalFiles[kind]);
  if (bytes === undefined) return new Map();
  const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (!Value.Check(MintJournalSchema, parsed)) {
    throw new MintJournalFailure("format", "Invalid OpenConnector mint journal");
  }
  if (parsed.issuerIdentity !== issuerIdentity || parsed.endpoint !== endpoint) {
    throw new MintJournalFailure("deployment", "Mismatched OpenConnector mint journal");
  }
  const intentPattern = new RegExp(`^mikan-${kind}:[0-9a-f-]{36}$`);
  const intents = new Map<string, string | null>();
  for (const [name, id] of Object.entries(parsed.intents)) {
    if (!intentPattern.test(name) || (id !== null && !isTokenId(id))) {
      throw new MintJournalFailure("format", "Invalid OpenConnector mint intent");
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
  } catch (error) {
    if (error instanceof MintJournalFailure) throw error;
    throw new MintJournalFailure(
      "unreadable",
      "OpenConnector mint journal could not be read for this deployment",
    );
  }

  function update(name: string, id: string | null | undefined): void {
    const next = new Map(intents);
    if (id === undefined) next.delete(name);
    else next.set(name, id);
    try {
      files.writeAtomic(
        journalFiles[kind],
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
