import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { bindOwnedFiles } from "./owned-files.js";

const registry = "issued-link-digests";
const prefix = "mikan_link_";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function openHostLinkTokens(stateDir: string) {
  const storage = bindOwnedFiles(realpathSync(stateDir), [
    { ref: registry, modes: ["read", "append"], maxBytes: 64 * 1024 * 1024 },
  ]);
  try {
    const bytes = storage.files.read(registry);
    const fingerprints = new Set<string>();
    if (bytes) {
      const records = Buffer.from(bytes).toString("utf8").split("\n");
      if (records.pop() !== "") throw Error("Incomplete host link registry");
      for (const record of records) {
        if (!/^[0-9a-f]{64}$/.test(record)) throw Error("Invalid host link registry");
        fingerprints.add(record);
      }
    }
    return {
      close: storage.close,
      issue() {
        const token = prefix + randomBytes(32).toString("hex");
        const id = digest(token);
        storage.files.append(registry, Buffer.from(id + "\n"));
        fingerprints.add(id);
        return token;
      },
      redact(line: string) {
        return line.replace(/mikan_link_[a-f0-9]{64}/g, (token) =>
          fingerprints.has(digest(token)) ? "[link]" : token,
        );
      },
    };
  } catch (error) {
    storage.close();
    throw error;
  }
}
