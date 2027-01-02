import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { resolve } from "node:path";
const { handlers } = await import(resolve("src/providers/google_cloud_mcp/runtime.ts"));
const server = "logging.googleapis.com";
const signal = new AbortController().signal;
let count, opens, bytes, size, delay, names, calls, wait;
const context = {
  servers: [
    {
      server,
      endpoint: "https://" + server + "/mcp",
      tools: process.argv[2] ? new Set(["tool_1"]) : ["tool_1"],
    },
  ],
  accessToken: "inert-test-only",
  signal,
  fetcher: async (_url, init) => {
    if (delay) {
      const t = performance.now();
      await new Promise((r) => setTimeout(r, delay));
      wait += performance.now() - t;
    }
    const { method, id, params } = JSON.parse(init.body);
    let result;
    if (method === "initialize") {
      opens++;
      result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "stub", version: "1" },
      };
    } else if (method === "notifications/initialized") return new Response(null, { status: 202 });
    else if (method === "tools/list") {
      count++;
      const index = params.cursor ? Number(params.cursor.split("-")[1]) : 0;
      if (params.cursor) assert.equal(params.cursor, opens + "-" + index);
      result = {
        tools: [
          { name: "tool_" + index, description: "x".repeat(size), inputSchema: { type: "object" } },
        ],
        nextCursor: index + 1 < names ? opens + "-" + (index + 1) : undefined,
      };
    } else throw Error("unexpected");
    const body = JSON.stringify({ jsonrpc: "2.0", id, result });
    bytes += Buffer.byteLength(body);
    return new Response(body, {
      headers: { "content-type": "application/json", "Mcp-Session-Id": String(opens) },
    });
  },
};
async function bench(n, ms, s, mode = "all") {
  wait = count = opens = bytes = calls = 0;
  names = n;
  delay = ms;
  size = s;
  let cursor;
  const output = [];
  const start = performance.now(),
    cpu = process.cpuUsage();
  do {
    const res = await handlers.list_tools(
      { server, cursor, ...(mode === "all" ? {} : { tool: "tool_1" }) },
      context,
    );
    calls++;
    output.push(...res.tools);
    cursor = res.nextCursor;
  } while (cursor);
  const use = process.cpuUsage(cpu);
  const wall = performance.now() - start;
  assert.equal(output.find((t) => t.name === "tool_1")?.enabled, n > 1 ? true : undefined);
  assert.equal(output.length, mode === "all" ? n : 1);
  assert.equal(output.at(-1).name, mode === "all" ? "tool_" + (n - 1) : "tool_1");
  return {
    n,
    ms,
    s,
    mode,
    wait: +wait.toFixed(2),
    wall: +wall.toFixed(2),
    cpu: +((use.user + use.system) / 1000).toFixed(2),
    count,
    opens,
    bytes,
    calls,
  };
}
for (let i = 0; i < 4; i++) await bench(3, 0, 128);
for (const [n, ms, s, k] of [
  [1, 0, 128, 41],
  [8, 0, 128, 15],
  [32, 0, 128, 11],
  [64, 0, 128, 9],
  [16, 5, 128, 5],
  [32, 0, 8192, 11],
]) {
  const samples = [];
  for (let i = 0; i < k; i++) samples.push(await bench(n, ms, s));
  console.log(JSON.stringify(samples.toSorted((a, b) => a.wall - b.wall)[k >> 1]));
}
if (process.argv[2]) console.log(JSON.stringify(await bench(64, 5, 128, "target")));
