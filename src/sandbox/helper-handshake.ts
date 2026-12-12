import type { TransportEvents } from "@earendil-works/pi-env";
const sync = Buffer.from("PI-ENV \n");
const hello = Buffer.from(JSON.stringify({ op: "hello", protocol: 1 }));
export function stdinHandshake(token: string, events: TransportEvents) {
  if (!/^[0-9a-f]{32}$/.test(token)) throw Error("Invalid Sandbox bootstrap nonce");
  const pending = new Set<number>();
  const requests: Buffer[] = [];
  for (let part = 0; part < 8; part++) {
    const id = (part + 1) * 65536 + parseInt(token.slice(part * 4, part * 4 + 4), 16);
    pending.add(id);
    const header = Buffer.alloc(13);
    header.writeUInt32BE(9 + hello.length);
    header[4] = 1;
    header.writeUInt32BE(id, 5);
    header.writeUInt32BE(hello.length, 9);
    requests.push(header, hello);
  }
  let buffered = Buffer.alloc(0),
    started = false;
  return {
    request: Buffer.concat(requests),
    receive(chunk: Buffer) {
      if (!pending.size) {
        events.data(chunk);
        return true;
      }
      buffered = Buffer.concat([buffered, chunk]);
      if (!started) {
        const n = Math.min(buffered.length, sync.length);
        if (!buffered.subarray(0, n).equals(sync.subarray(0, n)))
          throw Error("Invalid Sandbox helper greeting");
        if (n < sync.length) return false;
        buffered = buffered.subarray(n);
        started = true;
      }
      while (buffered.length >= 4) {
        const length = buffered.readUInt32BE();
        if (length < 9 || length > 8192) throw Error("Invalid Sandbox bootstrap frame");
        if (buffered.length < length + 4) return false;
        const frame = buffered.subarray(4, length + 4);
        buffered = buffered.subarray(length + 4);
        if (frame[0] === 6) continue;
        if (frame[0] !== 2 || !pending.delete(frame.readUInt32BE(1)))
          throw Error("Unexpected Sandbox bootstrap response");
        if (!pending.size) {
          events.data(Buffer.from(`PI-ENV ${token}\n`));
          if (buffered.length) events.data(buffered);
          buffered = Buffer.alloc(0);
          return true;
        }
      }
      return false;
    },
  };
}
