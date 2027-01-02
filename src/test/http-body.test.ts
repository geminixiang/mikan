import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, test } from "vitest";
import { readJsonBody, readRawBody } from "../adapters/web/portal-shell.js";

function makeReq(chunks: string[]): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  setImmediate(() => {
    for (const chunk of chunks) {
      req.push(Buffer.from(chunk));
    }
    req.push(null);
  });
  return req;
}

function makeRes(req: IncomingMessage): ServerResponse {
  return new ServerResponse(req);
}

describe("readRawBody", () => {
  test("resolves with concatenated chunks", async () => {
    const req = makeReq(["hel", "lo"]);
    const result = await readRawBody(req, makeRes(req), 1024);
    expect(result).toBe("hello");
  });

  test("resolves with empty string for empty body", async () => {
    const req = makeReq([]);
    const result = await readRawBody(req, makeRes(req), 1024);
    expect(result).toBe("");
  });

  test("returns null and sends 413 when body exceeds maxBytes", async () => {
    const req = makeReq(["a".repeat(100)]);
    const res = makeRes(req);

    const result = await readRawBody(req, res, 50);

    expect(result).toBeNull();
    expect(res.statusCode).toBe(413);
    expect(res.headersSent).toBe(true);
    expect(res.writableEnded).toBe(true);
    expect(req.destroyed).toBe(true);
  });

  test("rejects a partial request on stream error without throwing", async () => {
    const req = new IncomingMessage(new Socket());
    setImmediate(() => {
      req.push(Buffer.from("partial"));
      setImmediate(() => req.destroy(new Error("socket hang up")));
    });
    const result = await readRawBody(req, makeRes(req), 1024);
    expect(result).toBeNull();
  });

  test.each(["aborted", "close", "error"])(
    "does not accept a syntactically valid JSON prefix on %s",
    async (event) => {
      const req = new IncomingMessage(new Socket());
      const res = makeRes(req);
      const read = readJsonBody(req, res, 1024);
      req.emit("data", Buffer.from('{"text":"send"}'));
      req.emit(event);
      req.emit("end");
      expect(await read).toBeNull();
      expect(res.statusCode).toBe(400);
      expect(res.writableEnded).toBe(true);
    },
  );

  test("a close after end does not write a second response", async () => {
    const req = makeReq(["{}"]);
    const res = makeRes(req);
    expect(await readJsonBody(req, res, 1024)).toEqual({});
    req.emit("close");
    expect(res.headersSent).toBe(false);
  });

  test("decodes multi-byte UTF-8 sequences split across chunks", async () => {
    const emoji = Buffer.from("🍊你好");
    const req = new IncomingMessage(new Socket());
    setImmediate(() => {
      req.push(emoji.subarray(0, 2));
      req.push(emoji.subarray(2, 5));
      req.push(emoji.subarray(5));
      req.push(null);
    });
    const result = await readRawBody(req, makeRes(req), 1024);
    expect(result).toBe("🍊你好");
  });

  test("enforces maxBytes using byte length rather than UTF-16 code units", async () => {
    const req = makeReq(["你好嗎"]);
    const res = makeRes(req);

    const result = await readRawBody(req, res, 6);

    expect(result).toBeNull();
    expect(res.statusCode).toBe(413);
  });
});
