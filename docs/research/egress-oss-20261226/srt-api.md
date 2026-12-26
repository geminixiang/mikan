# Anthropic sandbox-runtime 0.0.84 — pilot `srt proxy`, not the manager

**Artifact evidence (static only).** [npm metadata](https://registry.npmjs.org/@anthropic-ai%2fsandbox-runtime) reported `latest` = `0.0.84` (2026-12-18 UTC), Apache-2.0, Node >=22.12.0. Downloaded the [published tarball](https://registry.npmjs.org/@anthropic-ai/sandbox-runtime/-/sandbox-runtime-0.0.84.tgz), matched SHA-512 to `dist.integrity`, inspected `package.json`, `dist/index.{js,d.ts}`, `dist/cli.js:264–272` and relevant `dist/sandbox` implementations against [tagged source](https://github.com/anthropics/sandbox-runtime/tree/v0.0.84). No install, execution or integration test. Test links below are upstream cases, not local results.

## Library boundary

The [ESM root](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/index.ts) exports `SandboxManager`, CA helpers and filter types, **not** a standalone proxy factory. No `exports` map blocks a deep import of the shipped `dist/sandbox/proxy-only.js` ([`startProxyOnly` returns ready/close](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/proxy-only.ts#L78-L118)), but that is an internal path requiring decider streams, not a public per-owner JS API.

Minimal public lifecycle sketch (deny-only, one isolated host process; no wrapped child):

```ts
import { SandboxManager as m } from "@anthropic-ai/sandbox-runtime";
await m.initialize({
  filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
  network: {
    allowedDomains: ["example.org"],
    deniedDomains: [],
    tlsTerminate: {},
    refuseOpaqueTunnels: true,
    requireHostMatch: true,
    filterRequest: async () => ({ action: "deny" }),
  },
});
try {
  const port = m.getProxyPort(),
    publicCA = m.getMitmCA()?.certPem;
  // Host adapter would authenticate with m.getProxyAuthToken(); never log it.
} finally {
  await m.reset();
}
```

[Initialization](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/sandbox-manager.ts#L1237-L1327) shares module state: conflicting concurrent starts can throw; a subsequent start can simply reuse A's initialization. [Reset is global](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/sandbox-manager.ts#L3778-L3903). Even without wrapping, it [starts authenticated HTTP/SOCKS infrastructure](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/sandbox-manager.ts#L1845-L1904) and on Linux a [socat bridge](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/linux-sandbox-utils.ts#L1513-L1535). **Counterexample:** replacing A's callback with a deny via [`updateConfig`](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/sandbox-manager.ts#L3638-L3642) is not revocation: the [listener captures the original callback](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/sandbox-manager.ts#L1051-L1099). A stable [async filter](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/request-filter.ts#L25-L120) can consult live state per parsed HTTP/terminated HTTPS request, deny on failure and edit headers; it cannot rewrite response bodies.

## Supported independent process

[Documented CLI and protocol](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/docs/srt-proxy.md#L13-L60), using npm's `srt` bin, not a separately built binary:

```sh
srt proxy --lifeline-fd 3 --listen-fd 4 --decider-fd 5 --ca-fd 6 --strip-response-header set-cookie set-cookie2
```

- **Host per owner:** inherited private listening Unix socket (4), duplex decider socket (5), life pipe (3), PEM key + cert to EOF (6; root `generateCa()` supplies both). Only the public CA goes into guest client trust alongside ordinary roots. No CA means no CONNECT. Node's split decider pipes are documented to fail `ENOTCONN`. FDs are not Docker stdio: bridge each authenticated owner's existing raw relay to that owner's socket; never expose the unauthenticated listener, CA key or decider to guests. No sandbox replacement or automatic enforcement against direct egress.
- **Control:** [protocol v1](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/docs/srt-proxy.md#L119-L222) uses length-prefixed JSON, startup hello domain lists, then per-request verdicts, not JS callbacks. Restart that owner for new hello lists/CA; change grants in the host decider. Recheck live personal OAuth and repo authorization before each allow, even on reused tunnels; deny stale/unknown state. Only exact authorized TLS reads receive `cred` + `credential` (default Bearer); public dependencies get no injected auth. Require matching SNI, target, port and authority; no scheme field. Never enable plaintext sets. Reauthorize redirects. No built-in GAR authorization or revocation discovery. [Decider death](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/test/proxy-cli.test.ts#L90-L159) or lifeline EOF stops that process; not retroactive cancellation of delivered requests.
- **Streaming:** [TLS response relay](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/src/sandbox/tls-terminate-proxy.ts#L1428-L1480) applies backpressure; no artifact-sized JSON response. [Optional `need_body`](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/docs/srt-proxy.md#L330-L361) buffers one Base64 request sample up to 32 MiB; avoid it for reads. [Upstream tests](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/test/sandbox/proxy-only.test.ts#L185-L393) cover credential replacement, plaintext refusal and timeout.

**Decision gate (inference).** Prefer this bounded pilot over writing TLS forwarding. A naive `/project/repo/` prefix accepts [raw encoded traversal](https://github.com/anthropics/sandbox-runtime/blob/v0.0.84/test/sandbox/proxy-only.test.ts#L1048-L1060); prove GAR-specific route semantics, including scoped package escapes, before injecting anything. Reject if native npm/pnpm/uv/pip with original config and locks cannot trust/connect through the actual relay (especially Node 24.24.0 + pnpm 10.34.10), if credentials can be reflected, or if revoking A on keep-alive permits another A read or interrupts B. Test public transitive dependencies, large slow downloads, wrong repo and decider loss. If CONNECT itself fails, evaluate a client-compatible registry adapter separately; no proxy API proves client compatibility.
