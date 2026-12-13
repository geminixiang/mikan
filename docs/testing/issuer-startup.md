# Start personal features under a supervisor

`mikan doctor` reads the last daemon observation and the blocked-computer records for the current service user's `~/.mikan`. It does not start mikan, contact the issuer, clear blocks, or confirm that a previously verified process is still running. Use the same HOME and installed version as the daemon. Check supervisor liveness separately. Doctor opens a private temporary copy of the run journal and its WAL, not the service database. If they change during the copy or cannot be read safely, blocked-office status is unknown; retry later. If the daemon reports that it could not save doctor status, the last observation may be stale: check disk space and private state-directory permissions. Find this version's guide at `$(npm root -g)/@geminixiang/mikan/docs/testing/issuer-startup.md` for a global npm install.

**Prerequisite: an independently trusted deployment observer.** Install an operator-reviewed executable (examples below: `/etc/mikan/observe-issuer`) outside the workspace and writable only by administrators. On **every invocation**, it must establish which approved binary and managed store are actually serving the canonical TLS origin, verify mandatory route authentication, and read the singleton store UUID from that very store (`instance_identity`, row 1). Keep routing, binary and store fixed for the lifetime of this service. Only then print one JSON object `{ "v": 1, "origin": "https://issuer.example.com", "storeId": "<observed UUID>" }` on stdout and exit zero. If the deployment cannot make that independent observation, stop: mikan cannot infer it from a URL. Never copy the pin, replay saved JSON, take a UUID from an environment variable, or query an arbitrary SQLite file. Never include credentials. The shipped wrapper transports the observation; it is not itself an attestor.

Set absolute paths for `PKG=$(npm root -g)/@geminixiang/mikan`, `NODE=$(command -v node)` and `OBS=/etc/mikan/observe-issuer`. For an approved **clean first install only**, pre-create the canonical private empty Vault directory, then pin once:

```sh
install -d -m 0700 "$HOME/.mikan/personal-vault"
bash "$PKG/scripts/with-issuer-observation.sh" "$OBS" "$NODE" "$PKG/dist/infrastructure/pin-issuer.js" "$HOME/.mikan/personal-vault" "$OPENCONNECTOR_ENDPOINT"
```

Never replace a pin after a mismatch. Verify the routed origin/store and restore the approved deployment. For dirty inventory freeze intake, reconcile exact journaled mints, and require zero outstanding tokens before startup. For unknown accounts follow `docs/testing/unattributed-connection.md`. For failed 401 checks, restore mandatory issuer authentication on MCP, actions and Git discovery before restart. For missing configuration set `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN` and the private enrollment link origin through the existing protected service configuration. Do not paste secrets into commands or logs.

**pm2** (POSIX, fork mode, one instance). Substitute actual absolute paths for `/opt/mikan/pkg` and `/usr/bin/node`, preserve the approved service account, environment, workspace argument and shutdown timeout. Do not set a fixed FD in the ecosystem; the wrapper creates it on each restart.

```js
module.exports = {
  apps: [
    {
      name: "mikan-2",
      script: "/bin/bash",
      interpreter: "none",
      args: [
        "/opt/mikan/pkg/scripts/with-issuer-observation.sh",
        "/etc/mikan/observe-issuer",
        "/usr/bin/node",
        "/opt/mikan/pkg/dist/main.js",
      ],
      exec_mode: "fork",
      instances: 1,
      kill_timeout: 360000,
    },
  ],
};
```

```sh
pm2 start /etc/mikan/ecosystem.config.cjs --only mikan-2
mikan doctor
```

**systemd:** in the approved service's `[Service]` section use the following `ExecStart` (clear the old `ExecStart=` first in a drop-in). Retain the approved `User`, `HOME`, protected `EnvironmentFile`, working directory and shutdown timeout.

```ini
ExecStart=/bin/bash /opt/mikan/pkg/scripts/with-issuer-observation.sh /etc/mikan/observe-issuer /usr/bin/node /opt/mikan/pkg/dist/main.js
```

Run `systemctl daemon-reload`, `systemctl restart mikan` and `mikan doctor` as the service user. Verify a new timestamp and verified observation after a supervised restart before reopening intake. A generic process-health success or a configured but unverified observation is not a cutover pass.
