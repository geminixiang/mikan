import { X509Certificate, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const hosts = [
  "github.com",
  "api.github.com",
  "uploads.github.com",
  "raw.githubusercontent.com",
] as const;

function der(tag: number, ...parts: Uint8Array[]) {
  const body = Buffer.concat(parts);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const sequence = (...parts: Uint8Array[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const yes = der(0x01, Buffer.from([0xff]));

function utcTime(date: Date) {
  const text = date.toISOString().replace(/[-:T]/g, "").slice(2, 14);
  return der(0x17, Buffer.from(`${text}Z`));
}

export function createGithubLeaf(now = new Date()) {
  const end = new Date(now);
  end.setUTCFullYear(end.getUTCFullYear() + 5);
  return selfSigned(hosts, "mikan GitHub egress", now, end);
}
export function createRelayLeaf(host: string, now = new Date()) {
  const end = new Date(now);
  end.setUTCDate(end.getUTCDate() + 1);
  return selfSigned([host], "mikan install relay", now, end);
}
function selfSigned(dnsNames: readonly string[], commonName: string, now: Date, end: Date) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = sequence(oid("2a8648ce3d040302"));
  const name = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from(commonName)))));
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - 1);
  const names = sequence(...dnsNames.map((host) => der(0x82, Buffer.from(host))));
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    name,
    sequence(utcTime(start), utcTime(end)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(
      0xa3,
      sequence(
        sequence(oid("551d13"), yes, der(0x04, sequence())),
        sequence(oid("551d0f"), yes, der(0x04, der(0x03, Buffer.from([7, 0x80])))),
        sequence(oid("551d25"), der(0x04, sequence(oid("2b06010505070301")))),
        sequence(oid("551d11"), der(0x04, names)),
      ),
    ),
  );
  const signature = sign("sha256", body, privateKey);
  const raw = sequence(body, algorithm, der(0x03, Buffer.from([0]), signature));
  return {
    cert: Buffer.from(new X509Certificate(raw).toString()),
    key: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })),
  };
}
