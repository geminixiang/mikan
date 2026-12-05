# src/adapters/telegram

## Behavior notes

- Telegram's response pipeline is HTML rather than the response-source Markdown other adapters pass through, so anything with structure (the tool checklist, tool results) is converted here before the shared renderer's sanitize pass.
- grammY retries network and server errors during long polling by itself, but ends polling on `401` (revoked token) and `409` (another process polls the same bot). The process would otherwise stay up while receiving nothing, so `start()` hands that failure to `onPollingFailure`; `main.ts` logs it and exits with code 1 for the process manager to restart.
- Suggested replies (ADR 0034): `suggested-replies.ts` owns the inline keyboard. A button's label is the line itself, because `callback_data` holds 64 bytes; the data carries the thread part of the session key, because a tap does not say which run wrote the tapped reply.
