# Office isolation verification

A mount-list unit test is not proof of isolation, so the office architecture is tested in layers. The unit layers are `src/test/office-visibility.test.ts`, `src/test/workspace-projection.test.ts`, and `src/test/execution-resolver.test.ts`; the last layer runs against a real Docker daemon and kernel mount namespace:

```bash
npm run test:office:docker
```

It needs a reachable Docker daemon, `alpine:3.21` already pulled (the script never pulls; set `MIKAN_OFFICE_TEST_IMAGE` to another local image with `sh`), and outbound HTTPS. Run it from the repository root, because `scripts/verify-office-docker.mjs` creates its temporary offices under `.workspace/` in the current directory.

It is separate from `npm test` because unit CI environments do not always provide Docker. A release or deployment pipeline that claims office isolation runs both.
