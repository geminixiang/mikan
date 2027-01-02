# Google Cloud MCP discovery measurements

Node 26.15.1, Apple M4 (10 CPU cores), January 2, 2027. Run the scripts from an OpenConnector checkout with its dependencies installed. The baseline is `geminixiang/open-connector` at `6c5ad49b`. Use the same scripts for both trees. No cloud account, HTTP listener or Google traffic. These are not Slack or live Google latency measurements.

```sh
# Set lab to the absolute path of Mikan’s scripts/experiments/cloud-mcp directory.
node "$lab/discovery.mjs"           # baseline
node "$lab/discovery.mjs" candidate # paired revision
node "$lab/policy.mjs"              # either
node "$lab/config.mjs"              # paired revision, compares full and filtered reads
```

## One session, no cursor replay

The discovery probe invokes the provider handler with the real MCP SDK against an in-process transport. One schema per page, 128-byte description. Each row is the median wall sample of 41/15/11/9/5 runs respectively; CPU is process time on that sample. The zero-delay test includes SDK parsing, synthetic JSON response construction and the wire-size checks, not OAuth or policy setup.

| Pages | Added delay per exchange | List RPCs before → after | Wall ms before → after |
| ----- | ------------------------ | ------------------------ | ---------------------- |
| 1     | 0                        | 1 → 1                    | 0.20 → 0.21            |
| 8     | 0                        | 36 → 8                   | 2.76 → 0.52            |
| 32    | 0                        | 528 → 32                 | 14.01 → 1.56           |
| 64    | 0                        | 2,080 → 64               | 47.72 → 1.75           |
| 16    | 5 ms                     | 136 → 16                 | 1,070.95 → 118.75      |

At 64 pages, initialization count fell from 64 to 1, upstream JSON response bodies from 554,067 to 16,857 bytes and CPU time from 66.72 to 3.32 ms. No single-page speedup is claimed.

For N opaque sequential pages, the next cursor is unknown until a response arrives. Even 10 cores cannot reduce the lower bound below N list RPCs. Including initialize and initialized, 16 pages at 5 ms cost at least 90 ms. Actual timer waits totaled 110.79 ms out of 118.75 ms; only 7.96 ms was outside those waits. A target on page 2 of 64 took exactly two list calls. At 1 Gbit/s the 64-page JSON bodies alone would take at least 4.43 ms before and 0.135 ms after, ignoring headers, requests and latency.

An intermediate single-session implementation serialized a whole 128-page, 64 KiB-description catalog before switching to names only. Dropping retained schemas as soon as they no longer fit reduced local median from 11.29 to 8.84 ms (median of three runs of 11). Very large indexes return distinguishing prefixes. Each separately requested refinement scans again; no cursor crosses sessions and no result is cached.

## Configuration and policy

The in-memory SQLite + HTTP routing probe creates 100 synthetic services and 1,000 configured tool names. It measures response construction, body consumption and JSON decoding. After ten warmups, 100 reads:

| Shape             |   Bytes | p50 µs | p95 µs |
| ----------------- | ------: | -----: | -----: |
| All services      | 174,883 |    518 |    674 |
| Selected provider |  34,313 |    143 |    222 |
| Selected status   |     100 |     86 |    136 |

Policy parsing builds grants afresh, using the fixed endpoint catalog as an index and sets for distinct tools. For 679 servers × 8 grants (296,855 bytes), median time fell from 3,855 to 1,080 µs. For one server with 4,000 distinct tools it fell from 11,371 to 687 µs. The one-line case measured 1 µs in both. The policy probe reports server count, grants per server, input bytes, p50 and p95 in µs over 25 samples after seven warmups.

A parallel configuration/identity check was **rejected**. A provider subject change during the delayed configuration read let stale results through. Retain ordered checks and the regression in `src/test/vault-personal-kernel.test.ts`.
