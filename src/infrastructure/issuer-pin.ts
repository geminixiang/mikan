import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { resolve } from "node:path";
import { atomicWritePrivateFile, pinDirectoryNoFollow } from "../file-guards.js";
import { isRecord } from "../unknown-values.js";
const MAX = 1024;
function issuer(endpoint: string, text: string) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || endpoint !== url.origin + "/mcp")
    throw Error("Expected canonical HTTPS issuer endpoint");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw Error("Missing or malformed issuer identity");
  }
  if (
    !isRecord(data) ||
    Object.keys(data).length !== 3 ||
    data.v !== 1 ||
    data.origin !== url.origin ||
    typeof data.storeId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(data.storeId)
  )
    throw Error("Invalid issuer identity");
  return { v: 1, origin: url.origin, storeId: data.storeId };
}
function privateRoot(root: string) {
  const stat = lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    realpathSync(root) !== resolve(root)
  )
    throw Error("Expected private canonical Vault root");
  return pinDirectoryNoFollow(root);
}
function boundedText(fd: number) {
  const buf = Buffer.alloc(MAX + 1);
  let n = 0;
  while (n < buf.length) {
    const count = readSync(fd, buf, n, buf.length - n, null);
    if (!count) return buf.subarray(0, n).toString("utf8");
    n += count;
  }
  throw Error("Oversize issuer identity");
}
export function launcherObservation(descriptor: string | undefined) {
  if (
    !descriptor ||
    !/^[1-9][0-9]*$/.test(descriptor) ||
    Number(descriptor) < 3 ||
    !Number.isSafeInteger(Number(descriptor))
  )
    throw Error("Missing launcher observation pipe");
  const fd = Number(descriptor),
    stat = fstatSync(fd);
  if (!stat.isFIFO() && !stat.isSocket()) throw Error("Expected launcher observation pipe");
  try {
    return boundedText(fd);
  } finally {
    closeSync(fd);
  }
}
export function pinCleanIssuer(root: string, endpoint: string, observed: string) {
  const pin = issuer(endpoint, observed),
    dir = privateRoot(root);
  try {
    if (dir.entries().length) throw Error("Explicit pin requires an empty Vault directory");
    atomicWritePrivateFile(dir.pathOf("issuer-pin.json"), JSON.stringify(pin), true);
  } finally {
    dir.close();
  }
}
export function verifyIssuerPin(root: string, endpoint: string, observed: string) {
  const fresh = issuer(endpoint, observed),
    dir = privateRoot(root);
  try {
    const fd = openSync(
      dir.pathOf("issuer-pin.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o077 ||
        stat.nlink !== 1
      )
        throw Error("Expected private issuer pin");
      let pin;
      try {
        pin = issuer(endpoint, boundedText(fd));
      } catch {
        throw Error("Invalid saved issuer pin");
      }
      if (fresh.storeId !== pin.storeId) throw Error("Issuer store changed");
      return JSON.stringify(["oc-issuer-v1", pin.origin, pin.storeId]);
    } finally {
      closeSync(fd);
    }
  } finally {
    dir.close();
  }
}
