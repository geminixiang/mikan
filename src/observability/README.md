# src/observability

## Contracts

- Platform conversation, session, message, thread, and user identifiers are exported as raw operational IDs so traces can be mapped directly back to the source conversation. Human-readable usernames, channel names, and workspace names remain excluded.
- Because direct Sentry OTLP ingestion drops span events, run-ending attributes summarize retry, compaction, budget, LLM, tool, attachment, and content-size counters on the root agent span.
