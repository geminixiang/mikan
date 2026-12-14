---
status: superseded
---

# Architecture and change approval

Superseded: maintaining the map and ledger slowed changes; tests at the actual isolation boundaries enforce the behavior.

**Approved by the owner on 2026-12-11 (spec v2).** Seven product blocks and one infrastructure block. A caller may carry an owned value; it may not reconstruct it. No new packages required. Paths cite `b36ac941`; **C** cites the credentials branch at `8ffea48f`.

**Split Pi from Run.** Run decides _whether, when and for whom_ work runs; Pi executes one accepted turn. Pi upgrades should change the driver and its contract tests, not intake, scheduling or authority. Keep jobs and schedules in Run: both deliver work, neither decides whose credentials it gets.

### Owners and contracts

Arrows point from consumer to contract owner; labels are proposed interfaces, not current function names. Edge’s `main.ts` wires implementations; only that composition root may import concrete implementations across blocks.

```mermaid
flowchart LR
 E[Edge] -->|submit / reply port| R[Run]
 E -->|attest| I[Identity]
 E -->|enroll / forget| V[Vault]
 E -->|edit settings| O[Office]
 R -->|restore cause| I
 R -->|open / project| O
 R -->|select| V
 V -->|Person / own-message proof| I
 R -->|foreground / unattended / signal| S[Sandbox]
 R -->|execute / cancel / inspect| P[Pi driver]
```

| Block → sole owner of                                                                                                                                                   | Consumers and limits                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Edge** (`adapters/**`, including web login/admin; `cli/**`, `main.ts`, `migrations/**`, docs-site code) → transport evidence, UI, boot, offline upgrade orchestration | No domain caller. Portals submit owner commands, never write vault files. Migration code may convert historical formats offline; no live policy or reverse imports.     |
| **Identity** (`identity/**`) → `Person(platform,user)`, sender authority, persisted cause codec                                                                         | Edge attests platform evidence; Run and Vault consume proof. A button identifies a person but is not their own message.                                                 |
| **Office** (`office/**`, `settings/**`) → conversation address, workspace projection, host settings                                                                     | Edge edits; Run consumes typed settings and paths. Office determines _where_, never _who_.                                                                              |
| **Run** (`runtime/**`, `events/**`, session routing/index) → turn admission, session binding, schedule/event and job records, deadlines and delivery                    | Edge submits; Run composes grants and leases, releases them in `finally`. A job stores an opaque Sandbox handle, not a PID.                                             |
| **Pi driver** (`harness/**` Pi-facing code, Pi-backed session storage) → model invocation, prompt, transcript access and streaming                                      | Run calls `execute(turn, tools, emit)`; driver emits output, not policy. Pi owns transcript format. No adapter, Vault or engine imports; tools arrive bound to a lease. |
| **Vault** (`vault/**`) → family schema, personal enrollment, signatures, verified material                                                                              | Edge enrolls via the owner’s DM; Run selects. No transport parsing, staging or container names.                                                                         |
| **Sandbox** (`sandbox/**`) → container identity, mounts, leases, process groups and cleanup                                                                             | Run supplies projection plus optional verified material. `unattended(office)` takes no credential argument. Sandbox never decides authorship.                           |
| **Infrastructure** (`file-guards`, `env-manifest`, `log`, `observability/**`, `package-version`, `unknown-values`) → safe I/O, deployment-env reader, diagnostics       | All may import it; it imports **no product block**, even for types. Inject typed configuration; domain modules do not read `process.env`.                               |

**Splits to fix, not parallel owners.** **C:** three sites build `platform/user` (`src/adapters/commands/login.ts:72`, `src/adapters/web/login/portal.ts:1141`, `src/harness/execution-resolver.ts:124`); authority and its decoder enumerate the same cases (`src/types.ts:61`, `src/sessions/session-store.ts:550`). Harness chooses a container and stages credentials (`src/harness/execution-resolver.ts:22–38,75–85`); Harness writes a process-group ID that the job monitor interprets (`src/harness/tools/bash-background.ts:17`, `src/events/jobs.ts:35,210–217`). On main, Office builds Run’s messages (`src/office/index.ts:124–143`); global `src/types.ts:198` defines settings read by `src/settings/index.ts:243,285`. Split the shared types by owner. Keep mikan’s session identity separate from Pi’s provider identity: Pi's provider `sessionId` is read from `ProviderDoc` and bound by mikan's conversation ID (`src/sessions/session-store.ts:463–470`, `src/test/office-sessions.test.ts:172–190`).

### One map, one rules page

`architecture.toml` is the editable current-state map: file membership, concepts, contract symbols, owner, allowed consumers, invariant tests. Generate **`docs/architecture.md`** (diagram and concept-owner table) from it; CI regenerates and diffs. Every production file, including root files, must match **exactly one** block. Use disjoint file lists for mixed directories like `sessions/` until moved; no catch-all or shared-types exemption. Reject missing/overlapping membership, forbidden imports (including type-only), duplicate identity constructors and deployment-env reads outside Infrastructure. Extend existing index, AST, fact-owner and env checks (`src/test/architecture-index.test.ts:364`, `source-guards.boundaries.test.ts:199`, `source-guards.fact-owners.test.ts:421`, `env-manifest.test.ts:88,118`). Test authority behavior separately: changing a sandbox-writable file must not grant access or alter host settings.

Merge CONTEXT terms into the map. Module READMEs keep local usage only; ADRs keep dated decisions, rationale and rejected alternatives. `CONTRIBUTING.md` holds the single working-rules page. `AGENTS.md` becomes a pointer plus three safety rules: isolate shared-checkout work, never expose credentials, obtain owner approval for external actions. Move style/workflow to `CONTRIBUTING.md` or encode it in CI; the architecture skill links rather than repeats.

### Dispatch, review, stop

Before dispatch the **manager** names changed blocks/contracts (or “none”), the defining module, consumers, negative test and upgrade cost in **every worker brief**. Owner approves contract, scope and trust changes before code. Review ownership and interfaces first, behavior second, details last. At the **second finding with the same architectural cause**, the manager stops patching and revises the design. Any mid-flight scope change goes back to the owner **before more code**. No compatibility layer by default.

### First application: credentials, in four commits

1. Identity: replace the three constructors and cause decoder; pin own-message, resume, link and action cases.
2. Vault: separate enrollment/storage from verified selection internally. Keep one family table; remove caller-side policy.
3. Sandbox: move lease selection, staging, cleanup and process handles behind foreground/unattended interfaces. Prove two senders and a job are isolated with synthetic secrets in real containers.
4. Run/Pi: compose once, pass bound tools to the driver, delete displaced paths. Update the map and generated view with each move; no general Pi rewrite in this series.

Planning estimate **against the credentials tip**: 150–250 production lines removed, 120–200 added (exclude pure moves, generated docs and tests). Not a deletion quota: if the estimate or contract no longer fits, stop and rebrief. **Must not change:** personal-only grants on the sender’s own message; per-conversation/per-sender credentialed containers; no personal credentials for jobs, schedules, events, buttons or session links; manual stop → remove managed containers → start upgrade. No rollout in this work.

### Amendment 2026-12-11: Milestone C

The owner approved two changes to the sequencing:

- Phase A includes pure mechanical moves of misplaced declarations.
- Milestone C follows Phase B.

Every cross-block import or environment read that the rules reject when Phase A lands is listed in `src/test/architecture-ledger.ts`. Each entry names its consumer file, defining module, symbol, reason, accountable block, and removal milestone. A B1–B4 milestone appears only where that credentials commit owns the fix; everything else is Milestone C. CI fails on a new entry and on a stale one. Milestone C is done when the ledger holds no entry; it has no unscheduled or permanent exceptions.

### Amendment 2026-12-11: contracts are caller-specific operations

The owner approved the contract design after review stopped the first map, which had promoted broad existing surfaces (the vault store, runner options, the model catalog) to contracts.

- **What a contract is:** a block's contract is the operation each named caller needs. An existing function that grants exactly that authority is listed by its real symbol. A type whose fields expose a store, a provisioner, or unrestricted configuration is not narrow.
- **Planned operations:** an approved operation without a symbol yet is recorded as planned in `architecture.toml` and grants no import.
- **What is ruled out:** no enrollment-proof class, DM-lookup port, or sealed credential material. The authenticated DM-only command, the expiring link-store binding, `bot.directConversationIdOf`, and Vault's marker verification stay as they are.
- **The environment:** only Infrastructure's config reader reads the process environment. A helper with an ambient default, or one that reads indirectly, is a reader too: it is callable only by Infrastructure and the composition root, and other callers pass their lookup explicitly.
- **The ledger:** it groups exceptions by cause. Each cause has one reason, lead, and exit, with its exact keys under it. Milestones are B1 to B4, then C1 (config and Infrastructure), C2 (Edge, Office, and Run), and C3 (Pi), in that order.
- **The scanner gate:** real temporary modules go through the scanner, covering every import and environment spelling it must reject or accept (`src/test/architecture-scanner.test.ts`).

## Removal condition

None: this records how mikan's code is owned and how changes are approved; it adds no feature.
