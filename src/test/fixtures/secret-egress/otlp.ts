import { createServer } from "node:http";
import { once } from "node:events";
import { gunzipSync, inflateSync, brotliDecompressSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import type { Capture } from "./oracle.js";
// OTLP wire types: numeric fields remain lossless; length-delimited fields retain their original bytes as well as decoded children.
function fields(data: Buffer, depth = 0): unknown[] {
  if (depth > 32) throw Error("OTLP nesting limit");
  let pos = 0;
  const values: unknown[] = [];
  const integer = () => {
    let n = 0n;
    for (let i = 0; i < 10 && pos < data.length; i++) {
      const b = data[pos++]!;
      n |= BigInt(b & 127) << BigInt(7 * i);
      if (b < 128) return n;
    }
    throw Error("invalid OTLP varint");
  };
  const slice = (n: number) => {
    if (!Number.isSafeInteger(n) || pos + n > data.length) throw Error("invalid OTLP length");
    const b = data.subarray(pos, pos + n);
    pos += n;
    return b;
  };
  while (pos < data.length) {
    const tag = Number(integer()),
      number = Math.floor(tag / 8),
      wire = tag % 8;
    if (!number || number > 0x1fffffff) throw Error("invalid OTLP field");
    let value: unknown;
    if (wire === 0) value = integer().toString();
    else if (wire === 1 || wire === 5) value = slice(wire === 1 ? 8 : 4).toString("hex");
    else if (wire === 2) {
      const bytes = slice(Number(integer()));
      let nested: unknown[] | undefined;
      try {
        nested = fields(bytes, depth + 1);
      } catch {
        /* strings and byte fields are not nested messages */
      }
      value = { text: bytes.toString(), hex: bytes.toString("hex"), nested };
    } else throw Error("invalid OTLP wire type");
    values.push({ number, value });
  }
  return values;
}
export async function collector(records: Capture[]) {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const wire = Buffer.concat(chunks);
      const sink =
        req.url === "/v1/traces"
          ? "otlp-traces"
          : req.url === "/v1/metrics"
            ? "otlp-metrics"
            : undefined;
      if (!sink || !req.headers["content-type"]?.includes("protobuf")) throw Error();
      const encoding = req.headers["content-encoding"];
      const bytes =
        encoding === "gzip"
          ? gunzipSync(wire)
          : encoding === "deflate"
            ? inflateSync(wire)
            : encoding === "br"
              ? brotliDecompressSync(wire)
              : wire;
      records.push(
        { sink: sink + "-headers", value: req.rawHeaders },
        { sink: sink + "-wire", value: wire },
        { sink: sink + "-payload", value: bytes },
        { sink, value: fields(bytes) },
      );
      res.writeHead(200, { "content-type": "application/x-protobuf" });
      res.end();
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
