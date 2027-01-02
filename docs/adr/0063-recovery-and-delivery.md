---
status: accepted
---

# ADR 0063: Recover the original work without repeating a delivery

## Decision

A restart can interrupt the same Pi submission twice. The journal's accepted restart announcement means that the office accepted the notice, not that Pi finished the submission. Check the original submission and its bindings on every startup. Offer a still-current continuation once per scan, without announcing it again. A Session View submission stays in the transcript: identify it by the original host-issued request ID for that office, not by message text or a substring of a native action ID.

[ADR 0027](0027-interrupted-runs-continue-after-restart.md) lets unpinned work time out so unrelated sessions can proceed. A pinned plan cannot use that fallback. Pi starts one scheduler for the office. After a binding failure, even a new prompt in a different thread can wake an unbound task and turn a recoverable request into an unanswered one. Refuse the whole pinned plan on timeout or failed final verification. Keep that office paused across writer disposal until a verified replan or daemon restart. Inspection and other offices remain available. Resolve the binding problem and restart within the existing 24-hour scan window. Do not resubmit the original request as a recovery step.

On shutdown, intake and active conversations share five minutes. The maintained PM2 configuration allows six minutes for the whole process. Two successive five-minute waits could leave PM2 killing the process during work or credential cleanup. This is a trade-off: a long intake drain reduces the remaining conversation wait. After the deadline the existing session lifecycle cancels non-detachable work, allows five seconds for settlement and reports failure if work remains. Runs marked for detachment retain their existing recovery policy. Drain long work before planned maintenance; this is not a guarantee that every job will complete.

A setup-failure notice is a separate platform write. Record its attempt in the reply journal before calling Slack, Telegram or Discord. Release the attempt on a proven platform refusal, not on a disconnect, shutdown or missing acknowledgement. An unconfirmed delivery can leave someone without a notice. Sending it again could falsely suggest that another request failed.

## Compatibility

Keep reply IDs, thread destinations, Pi submission IDs and previous private and file-delivery records. No extra OAuth authority or new session format. The pinned rule narrows the timeout fallback in ADR 0027. It does not extend recovery eligibility.

## Migration

Stop the writers and back up state, workspace and the paired connector before upgrading. In the existing journal transaction, record the public notice feature and mark existing public setup replies as unconfirmed **before** promoting staged rows. Older replies do not distinguish lost acknowledgements from unsent notices. Rows still in staging could not have been sent. A failed transaction leaves the upgrade retryable. No released migration step changes.

On an unconfirmed setup notice warning, inspect the original conversation and the actual work outcome before advising the sender. A missing notice is not proof that the request never ran. Leave the delivery record in place.

## Rollback

Stop writers. Do not run an older sender against the new journal: it can ignore the attempt and resend. Restore the matched pre-upgrade backup and binaries only after reconciling deliveries and other external effects since that backup. A backup cannot undo a platform write.

## Evidence

- [Continuation tests](../../src/test/run-continuation.test.ts): repeated restart, viewer-only delivery, timeout, sibling admission and reopening a paused office.
- [Public occurrence tests](../../src/test/public-occurrence.test.ts): lost acknowledgements, interruption, proven refusal and first-open quarantine, including rollback of a failed promotion.
- [Live viewer tests](../../src/test/session-view-live-runs.test.ts): host-issued submission identity.

## Removal condition

None: an accepted announcement cannot prove that a submission finished, and a local journal cannot reconstruct a missing platform acknowledgement.
