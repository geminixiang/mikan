---
name: mikan-architecture
description: Use when changing module boundaries or updating the architecture index and docs.
---

# Mikan Architecture

Choose the documentation level that owns the change:

- `architecture.toml` — shallow global topology, ownership, stable references.
- `src/*/README.md` — a module's contracts, and a cross-module invariant in the README of the module that owns it.
- `docs/adr/` — consequential decisions and trade-offs.
- `CONTEXT.md` — domain vocabulary.

Verify architectural claims against relevant source and tests. Keep affected documents consistent without expanding the index into an inventory of private helpers or hypothetical modules.

When editing `architecture.toml`, load [references/SCHEMA.md](references/SCHEMA.md) for what belongs in a record, and preserve IDs for continuous concepts. `src/test/architecture-index.test.ts` checks the records, references, paths, and anchors.
