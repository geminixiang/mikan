# Mikan repository review · 2027-01-02

## Scope and method

Baseline: `bc2bac07e348d26b098865bbb5aa2933aa1cf013`, not the developer's uncommitted experiments or OpenConnector. The inventory was built with `git ls-tree -r`. We checked each file against its Git blob, split large files at line boundaries and checked that reassembling each set of segments reproduced the exact bytes. This measures review input coverage, **not** correctness or release readiness.

| Baseline group                     | Files | Review method                             |
| ---------------------------------- | ----: | ----------------------------------------- |
| Runtime and source configuration   |   289 | 20 batches, two independent readings each |
| Tests and end-to-end fixtures      |   366 | 39 batches                                |
| Guides, decisions and text records |   206 | 11 batches                                |
| Automation and packaging           |    52 | 2 batches                                 |
| Other                              |     9 | Local checks below                        |

The two local-only test files cover desktop WebSockets and redaction. Both contain synthetic fixture values flagged by the secret scanner; neither was forwarded for batch review. The lock file had 891 HTTPS sources with integrity fields and one Git source pinned to a full commit. This is not a dependency audit. Four PNGs passed chunk length and CRC checks. We checked the SVG elements and references, the WOFF2 header and the adjacent Nunito license. These checks do not establish ownership of artwork.

We treated batch findings as hypotheses. For example, the enrollment outbox does not repeatedly select the first unacknowledged row: the actual cursor advances before returning it. A viewer request is not a native Slack command. The setup-notice bug was not a transport retry: it required following the failed acknowledgement into the persistent outbox. See [recovery decisions and tests](../adr/0063-recovery-and-delivery.md).

## Queue lifetime and burst cost

Local Apple M4, Node 26.15.1, medians of three baseline and five candidate processes. The first workload admits 100,000 distinct keys after one warm-up key, yielding every 1,000. The second queues 50,000 tiny jobs in one session and asserts FIFO completion. No platform calls or model work.

| Metric                    |     Baseline | Candidate |
| ------------------------- | -----------: | --------: |
| Keys retained after drain |      100,001 |         0 |
| Post-GC heap delta        | 18,883,224 B |  14,968 B |
| Close                     |      11.7 ms |   0.07 ms |
| Single-key burst          |       872 ms |      6 ms |

The heap delta includes runtime noise. The invariant is zero idle entries. Shifting the array can move about 1.25 billion references in this burst. At four bytes per reference that is roughly 5 GB of logical moves, versus one enqueue and dequeue per job. At the M4's nominal 120 GB/s, a single 5 GB memory pass would take about 42 ms; cache reuse and VM overhead make this a scale comparison, not a measured bandwidth result. The candidate costs about 120 ns per job including allocation, promise scheduling and the assertion. A second experiment clearing array slots and advancing a cursor took 7 ms median and kept growing the backing array until the queue emptied. Linked entries release consumed work while producers are still active.

## Recent Slack history

Only the opt-in auto-reply classifier needs this suffix. Full history sync still requests the entire log. With 30,000 generated rows (9,673,500 bytes), two warm-ups and nine samples, top-level median fell from 14.99 to 0.13 ms and the active thread from 14.02 to 0.11 ms. In the first reverse scan a missing thread **regressed** from 13.16 to 16.24 ms: it can require every row. We tried 4, 16, 64, 128 and 256 KiB reads. At 64 KiB the common case reads about 1/148 of the bytes. The read size is not a history limit: split UTF-8 and long rows are reconstructed before decoding. A second implementation skips JSON parsing only if a simple ASCII thread ID is absent as a quoted string and the row has no escape characters. All possible matches still go through the original parser and thread checks. No history cache or persistent index was added.

With three warm-ups and 17 samples rotating the original, reverse and filtered readers in one process, missing-thread medians were **13.20, 15.15 and 8.89 ms**. The six-match sparse case went from 10.78 to 6.86 ms (11.19 to 8.29 ms with 10% escaped rows). The filtered reader took 0.124 ms for top-level context and 0.090 ms for the active thread. These are local workload measurements, not latency guarantees.

## Reproduction

Use separate clean worktrees with the same Node version and dependencies. Copy the two scripts into the baseline worktree as needed. The recent-history experiment uses the normal test fixtures; only copy it into an unused path in a disposable worktree.

```sh
npm run build
node --expose-gc scripts/experiments/review/queue.mjs
cp -n scripts/experiments/review/recent.ts src/test/chat-local-bench.test.ts
npm test -- --maxWorkers=1 src/test/chat-local-bench.test.ts
```
