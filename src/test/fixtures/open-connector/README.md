# OpenConnector dispatch fixture

Pinned OpenConnector revision: `632042fd6c8c3669707aedfb133cd5205e929aa9`.

- `dispatch.ts` is the always-run wire fixture. Upstream's [runtime token service](https://github.com/oomol-lab/open-connector/blob/632042fd6c8c3669707aedfb133cd5205e929aa9/src/server/storage/runtime-token-service.ts) resolves the bearer on each request; its [policy evaluator](https://github.com/oomol-lab/open-connector/blob/632042fd6c8c3669707aedfb133cd5205e929aa9/src/core/action-policy.ts) treats empty action/connection scopes as unrestricted and denies unmatched stable IDs. The [MCP handler](https://github.com/oomol-lab/open-connector/blob/632042fd6c8c3669707aedfb133cd5205e929aa9/src/mcp.ts) and [action runner](https://github.com/oomol-lab/open-connector/blob/632042fd6c8c3669707aedfb133cd5205e929aa9/src/server/actions/action-runner.ts) resolve the named/default connection and enforce policy before dispatch. The fixture models independent runtime auth and two credentialed connections. It omits public `no_auth` providers, discovery, proxy/trigger APIs, deployment deny layers and OAuth. Synthetic credential echoes and response errors exercise the host output boundary, not provider behavior.
- `verify-upstream.mjs` drives the real pinned `ConnectServer`, SQLite in-memory runtime/token/connection stores, auth middleware, MCP handler and `ActionRunner` with a local synthetic provider executor and two credentialed accounts. HTTP requests stay in process (no sockets and no provider network requests). The probe refuses startup without independent runtime auth, then checks actual provider dispatch with two enrolled stable IDs and verifies both a missing bearer and the last revoked bearer are rejected with bootstrap authentication still enabled. The always-run fixture covers journal recovery and alias remapping.

With that exact clean OpenConnector checkout and its lockfile dependencies installed, run from mikan:

```sh
npm run build
MIKAN_TEST_OPENCONNECTOR_CHECKOUT=/path/to/pinned/open-connector npm test -- src/test/vault-connector-binding-upstream.test.ts
```

The local upstream probe is optional for the default test gate; the checked-in fixture is not. Never point this probe at a deployment.
