# Private package streaming lab

Offline research harness for streaming private packages through Mikan and OpenConnector (OC)—not a product.

## Prerequisites

- **Host:** macOS arm64 (`sandbox-exec`), Node 26.15.1, `python3`, OpenSSL 3, and local Unix-socket Docker only.
- **Mikan:** clean trusted checkout built with `npm ci` then `npm run build`.
- **OC fork:** clean separate clone of `https://github.com/geminixiang/open-connector`, branch `experiment/provider-download-stream`, pinned to commit [678af238](https://github.com/geminixiang/open-connector/commit/678af23885af60528856b2c88585923d464def71) (exact hash in [oc-revision.txt](../../../scripts/experiments/gar-stream-lab/oc-revision.txt)), prepared with `npm ci` and `npm run generate:catalog`.
- **Sandbox image:** prebuilt trusted Mikan sandbox image (no volumes, tag passed as 3rd argument) with Debian 13, Node 24.24, npm 11.21.3, Python 3.13, and uv 0.9.30.

## Run

From the Mikan repository root:

```bash
lab="$PWD/scripts/experiments/gar-stream-lab"
oc=/absolute/path/to/open-connector
bash "$lab/run.sh" "$oc" YOUR_LOCAL_DOCKER_CONTEXT mikan-sandbox:local
(cd "$oc" && for mib in 20 128 512; do node --expose-gc "$lab/bench.mjs" "$mib"; done)
```

## Scope and limits

Runs offline with no access to external registries and temporary host-only TLS keys. Uses synthetic OAuth and upstream servers with provider DNS validation disabled (no real GAR, IAM, or Slack). Exercises locally modified OC (Node/Hono), Mikan stdio TLS, HTTP `CONNECT` (not `pnpm`), and native `npm`/`uv` cold installs against unchanged lockfiles plus a public dependency with scripts disabled.

## Observed results (one offline run, 2026-12-26)

The host received the first npm chunk when the source had offered 131,072 bytes. The guest sent no observed authorization headers. One synthetic OAuth refresh; no runtime grants remained. Sizes and timing vary. See [the recorded counters](observations.jsonl).

- **npm:** `lock` (`rc=0`); `cold` (`rc=0`, 41 MiB in 5,250 chunks, SHA-512 verified).
- **uv:** `lock` (`rc=0`, `HEAD` returns `405` then falls back to `GET`, 975 B, 1 chunk, verified); `cold` (`rc=0`, 975 B, SHA-256 verified).
- **Negative cases:** disallowed JSON and cross-connection requests return `403` (`upstream=0`). Revoked runtime grants return `401` or `403` (`rc=1`, `denied=1`, `upstream=0`) for both `npm` and `uv`; revocation applies to new requests, not in-flight transfers. The `pub` counter counts public downloads during a phase, including parallel downloads that may finish even if a private request fails. `publicIndex` and `publicTls` are cumulative.
- **Cancellation:** cancelling after 64 KiB (65,536 B) aborts cleanly (`abort=1`, `closed=1`, `stable=true`); in-flight buffers may drain (the source stopped after offering 1,638,400 B).

## Benchmark

Run from the clean pinned OC checkout (the script checks HEAD, not local edits). Single-process OC + HTTP client over a Unix socket (no guest), synthetic API key, 2 transfers per size, SHA-256 verified, 1 run per size; peak RSS sampled at chunks after a GC baseline (MiB), including both endpoints. Timings include a 110 ms reader pause. These are not production estimates:

| Size (MiB) | Base → Peak (Delta) | Time (ms) | Verified |
| ---------- | ------------------- | --------- | -------- |
| 20         | 150 → 175 (+25)     | 188       | yes      |
| 128        | 150 → 219 (+69)     | 408       | yes      |
| 512        | 151 → 219 (+68)     | 1137      | yes      |
