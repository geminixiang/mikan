import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
const hint = "Set SANDBOX_NETWORK_POOL to a non-overlapping RFC1918 IPv4 CIDR (/16 through /28).";
function ipv4(text: string) {
  return text.split(".").reduce((n, s) => n * 256 + Number(s), 0);
}
function address(n: number) {
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");
}
function range(text: string) {
  const match = /^([^/]+)\/(\d{1,2})$/.exec(text);
  if (!match || !isIPv4(match[1]!)) return;
  const bits = Number(match[2]),
    start = ipv4(match[1]!),
    size = 2 ** (32 - bits);
  if (bits > 32 || start % size !== 0) return;
  return { start, end: start + size, bits, size };
}
export function bridgeSubnets(pool = "10.240.0.0/16") {
  const r = range(pool);
  if (
    !r ||
    r.bits < 16 ||
    r.bits > 28 ||
    !["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].some((p) => {
      const x = range(p)!;
      return r.start >= x.start && r.end <= x.end;
    })
  )
    throw Error(hint);
  return async function allocate(
    key: string,
    create: (subnet: string) => Promise<void>,
    occupied: () => Promise<string[]>,
  ) {
    const slots = r.size / 16,
      offset = createHash("sha256").update(key).digest().readUInt32BE() % slots;
    let known: NonNullable<ReturnType<typeof range>>[] | undefined;
    for (let i = 0; i < slots; i++) {
      const start = r.start + ((offset + i) % slots) * 16;
      if (known?.some((n) => start < n.end && start + 16 > n.start)) continue;
      try {
        await create(address(start) + "/28");
        return;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !/pool overlaps|subnet (?:already in use|overlaps)/i.test(error.message)
        )
          throw error;
        known ??= (await occupied()).flatMap((s) => range(s) ?? []);
      }
    }
    throw Error(`No unused /28 in sandbox pool ${pool}. ${hint}`);
  };
}
