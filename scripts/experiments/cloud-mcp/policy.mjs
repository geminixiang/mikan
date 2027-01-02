import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
const m = "src/providers/google_cloud_mcp/";
const { googleCloudMcpServers: all } = await import(resolve(m + "servers.ts"));
const { allowedServers } = await import(resolve(m + "policy.ts"));
const credential = {
  profile: { accountId: "alice" },
  metadata: { oauthClientId: "test", providerAccountVerified: true },
  verifiedAccount: { subject: "alice", email: "alice@example.invalid" },
};
for (const [n, k] of [
  [1, 1],
  [32, 8],
  [679, 1],
  [679, 8],
  [1, 4000],
]) {
  const text = all
    .slice(0, n)
    .flatMap(({ server }) => Array.from({ length: k }, (_, i) => server + " tool_" + i))
    .join("\n");
  const context = { oauthClient: { clientId: "test", extra: { mcpTools: text } } };
  const data = [];
  for (let j = 0; j < 32; j++) {
    const t = performance.now();
    const x = allowedServers(context, credential);
    const ms = performance.now() - t;
    assert.equal(x.length, n);
    assert.equal(x[0].tools.size ?? x[0].tools.length, k);
    if (j >= 7) data.push(ms);
  }
  data.sort((a, b) => a - b);
  console.log(
    n,
    k,
    Buffer.byteLength(text),
    Math.round(data[12] * 1000),
    Math.round(data[23] * 1000),
  );
}
