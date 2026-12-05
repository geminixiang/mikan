# src/adapters/discord

## Behavior notes

- Discord caps command and option descriptions at 100 characters and rejects the whole registration call when one is over, which fails silently until the next restart; `commands.test.ts` enforces that budget on the manifest.
