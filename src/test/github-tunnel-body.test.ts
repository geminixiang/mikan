import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { gzipSync } from "node:zlib";
import { expect, test, vi } from "vitest";
import { receive } from "../sandbox/github-tunnel.js";
import { requestGate } from "../sandbox/socket-lease.js";

vi.mock("node:tls", () => ({ TLSSocket: Socket }));

function upload() {
  const req = new IncomingMessage(new Socket());
  req.headersDistinct = { host: ["api.github.com"] };
  req.headers = { host: "api.github.com", "content-encoding": "gzip" };
  const res = new ServerResponse(req);
  const gate = requestGate();
  const leave = vi.spyOn(gate, "leave");
  const dispatch = vi.fn(async () => ({ status: 200, body: Buffer.alloc(0) }));
  const done = receive({ dispatch }, gate, "api.github.com:443", req, res);
  return { req, res, leave, dispatch, done };
}

test("an interrupted gzip upload releases the GitHub request slot without dispatch", async () => {
  const { req, leave, dispatch, done } = upload();
  req.push(gzipSync("partial").subarray(0, -5));
  await vi.waitFor(() => expect(req.readableFlowing).toBe(true));
  req.destroy(Error("client disconnected"));
  await vi.waitFor(() => expect(leave).toHaveBeenCalledOnce());
  await done;
  expect(dispatch).not.toHaveBeenCalled();
});

test("a complete gzip upload dispatches the decoded GitHub request once", async () => {
  const { req, leave, dispatch, done } = upload();
  req.complete = true;
  req.push(gzipSync("complete"));
  req.push(null);
  await done;
  expect(leave).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: Buffer.from("complete") }),
  );
});

test("truncated gzip gets guidance without dispatch or a stuck slot", async () => {
  const { req, res, leave, dispatch, done } = upload();
  req.complete = true;
  req.push(gzipSync("partial").subarray(0, -5));
  req.push(null);
  await done;
  expect(res.statusCode).toBe(502);
  expect(leave).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
});
