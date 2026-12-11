---
name: mikan-architecture
description: Use when changing module boundaries or updating the architecture map and docs.
---

# Mikan Architecture

Follow the Architecture and change-approval sections of [CONTRIBUTING.md](../../../CONTRIBUTING.md). The map is [`architecture.toml`](../../../architecture.toml); [docs/architecture.md](../../../docs/architecture.md) is generated from it with `npm run architecture`, and `src/test/architecture-index.test.ts` checks both against the code. The decision is [ADR 0038](../../../docs/adr/0038-architecture-and-change-approval.md).
