# mikan global architecture index

[`architecture.toml`](../../../../architecture.toml) is a shallow index of mikan's architecture. Its schema is `src/test/architecture-index.test.ts`: record kinds, fields, enums, the ID grammar, typed references, paths, and anchors. Read the `schema` table there before adding a record and run the test after. This file holds what the test cannot decide.

## What belongs in the index

The index makes these globally discoverable: architecture modules, stable seams and their ownership, architecture-significant resources and their authority, major cross-module flow topology, cross-module invariants, and known deviations from the accepted model.

It is not an implementation inventory. Leave out private helpers and local types, exhaustive exports or import graphs, function-level call traces, algorithms and error handling, external SDK payload schemas, rendering details, operational tuning values, and rationale already owned by Markdown or an ADR.

## IDs

IDs are stable references:

- A source-file move or a display-name change keeps the ID.
- An ID is never reassigned to a different concept.
- A continuous concept keeps its ID through implementation refactors.
- Removing a record is better than keeping a misleading one; migrate its references in the same change.

IDs are scoped by record kind, but keep them unique across modules, seams, and resources, because `applies_to` and `affects` accept all three.

## Record kinds

- **Module**: has an interface understood across a meaningful seam, owns an architecture authority, fills an established adapter slot, or carries knowledge that must be understood together. Its `kind` is one of:
  - `entrypoint`: process composition or external invocation root;
  - `orchestrator`: coordinates a cross-module lifecycle or flow;
  - `core`: central domain execution machinery;
  - `authority`: single owner of an identity, state, or convention;
  - `policy`: resolves security or access policy;
  - `registry`: owns an extensible implementation inventory;
  - `adapter`: translates an external protocol or platform;
  - `infrastructure`: execution, storage, transport, or side facility;
  - `extension-host`: hosts trusted extension code and lifecycle.
- **Seam**: a stable caller relationship, not every TypeScript interface. It has one owner; `consumers` shows stable dependency direction, not every incidental caller.
- **Resource**: recorded when its ownership, lifecycle scope, or security class matters across modules. Its one authority owns its naming, convention, and lifecycle, and need not be its only reader or writer.
- **Flow**: the topology of a high-value path across modules. A module may repeat when the path leaves and re-enters it. Branches and function-level steps go in the linked Markdown.
- **Invariant**: a cross-module property intended to remain true. Owners are the modules responsible for preserving and documenting it, not its only enforcers; list an owner in `applies_to` when the invariant governs that owner too.
- **Deviation**: a current mismatch, limitation, or explicit exception to the accepted architecture, with its observation and disposition explained in the linked `docs` section. `open` means the implementation has not reached the accepted model; `accepted` means the exception is intentional with no planned convergence; `resolved` stays only until references have migrated. It needs an ADR only when the exception is difficult to reverse, surprising without context, and the result of a real trade-off.

## Where a record's contract is written

`docs` names the one place that states the record's contract: the owning module's README, an ADR, or the test file that holds it (`src/test/<name>.test.ts`). When a contract a test can hold has no test, write the test and point at it. Write a cross-module invariant no test can hold as one or two sentences in the README of the module that owns it; there is no system-level document beside the index.

## Schema evolution

`schema_version` is `major.minor`. Raise the major version when a previously valid document can become invalid: a record kind or field removed or redefined, a field type changed, an optional field made required, an enum narrowed, or ID or reference semantics changed. Raise the minor version for a backward-compatible addition: an optional field, an enum value, an optional record kind, or a reference target kind. Change the test, the version in `architecture.toml`, and this file in the same change.
