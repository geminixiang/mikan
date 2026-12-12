import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function validateAttachment(content: Uint8Array, filename: string) {
  if (
    !(content instanceof Uint8Array) ||
    typeof filename !== "string" ||
    !filename ||
    filename === "." ||
    filename === ".." ||
    /[\\/\0:]/.test(filename)
  )
    throw new Error("Invalid turn attachment");
}

export async function withTurnAttachment(
  content: Uint8Array,
  filename: string,
  send: (path: string) => Promise<void>,
) {
  validateAttachment(content, filename);
  const dir = await mkdtemp(join(tmpdir(), "mikan-upload-"));
  try {
    const path = join(dir, filename);
    await writeFile(path, content, { mode: 0o600, flag: "wx" });
    await send(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
