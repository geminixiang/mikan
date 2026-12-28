# Verify retirement of a prototype file outbox

This applies to pre-release `file_replies` rows without a digest, not to released 1.8.0 session data. The 1.8.0 source had no file delivery outbox; a Pi submission is not a delivery receipt. The [source and prototype evidence](https://github.com/geminixiang/mikan/blob/0a85d2f7871aba57e837fb2c081240fb74ab60dd/docs/testing/file-outbox-upgrade.md) does not establish what any deployment contains.

```sh
npm test -- src/test/file-outbox-upgrade.test.ts
```

The synthetic fixtures check that prototype rows cannot acknowledge a modern Pi task, trigger a resend, or authorize a notice from a hash or shared route alone. The original admission must match the complete route and the bytes must verify the prototype hash before retirement can stage a notice. Missing bytes can leave work blocked across task IDs and restarts, including pending files on the same shared route; independent work remains usable.

If the daemon reports that legacy delivery requires reconciliation, check the original conversation. Do not resend or remove the review records to bypass the block. Keep the outbox and turn journal together for offline review. An unconfirmed notice remains an attempted delivery, not permission to send again.
