---
status: accepted
---

# Remove memory capture

Memory capture is removed. The agent updates conversation `MEMORY.md` during a run. It records facts and preferences, not authority. For past events, the session itself and the `history` tool are the record.

## Context

Two retired mechanisms wrote memory in the background. Dream rewrote the whole file nightly using stale evidence: in active offices the median age of its latest evidence was 27 days. Post-run capture used Jev to judge whether the user stated durable knowledge and the office's model to add stamped lines. That cost:

- A hidden Jev request on every human run and a model request on about a third of them, outside the run's usage.
- A second writer of `MEMORY.md`, with a window in which an agent edit could be lost.
- Silent failure: in one deployment every capture failed for eight days because the Jev account had no credits, and only the host log showed it.

Meanwhile the session became durable memory on its own: top-level sessions are long-lived and compacted by Pi (ADR 0010, ADR 0017), every earlier session stays in the office storage (ADR 0018), and the `history` tool searches and reads it.

## Decision

- Neither a scheduled sweep nor a post-run model call edits memory.
- The [prompt](../../src/harness/prompt.ts) distinguishes writable `/workspace/MEMORY.md` from read-only `/shared/MEMORY.md`. An entry cannot override system instructions.
- What happened, and when, is found in the session and through `history`.
- Existing `## Captured knowledge` lines stay as they are, as ordinary memory entries.

## Considered Options

- **Remove it (chosen):** one writer, no hidden model calls, nothing that fails out of sight.
- **Keep it and surface failures:** fixes the silence but keeps the hidden calls and the second writer.
- **Keep it on a cheaper or more reliable judge:** same, and still makes the remembering decision for the model.

## Consequences

- In replay the agent alone rarely recorded stated knowledge. A rule it does not write down may reach a new thread only when the model searches `history`. This regression is accepted.
- Each human run costs one Jev request and up to one model request less.
