import { randomUUID } from "node:crypto";
import { isRecord } from "../unknown-values.js";

const proxy = "http://127.0.0.1:17443";
const certificate = "/etc/mikan/github-egress.crt";
const install = `set -eu
real=$(command -v gh || true)
mkdir -p /etc/mikan /usr/local/lib/mikan
printf %s "$1" > "${certificate}.$2"
mv -f "${certificate}.$2" "${certificate}"
printf %s "$PATH"
test -n "$real" || exit 0
printf '%s\\n' '#!/bin/sh' "GH_TOKEN=mikan-inert GH_NO_UPDATE_NOTIFIER=1 HTTPS_PROXY=${proxy} https_proxy=${proxy} NO_PROXY= no_proxy= SSL_CERT_FILE=${certificate} exec $real \\"\\$@\\"" > "/usr/local/lib/mikan/gh.$2"
chmod 755 "/usr/local/lib/mikan/gh.$2"
mv -f "/usr/local/lib/mikan/gh.$2" /usr/local/lib/mikan/gh`;

export function githubGuestInstall(instance: string, cert: Buffer) {
  return ["exec", instance, "sh", "-c", install, "sh", cert.toString(), randomUUID()];
}

const reconnect =
  "!f() { if test \"$1\" = get; then echo 'Reconnect GitHub in your DM with mikan, then try again.' >&2; echo quit=true; fi; }; f";

export function githubGuestEnv(
  path: string,
  account: ReturnType<typeof githubGuestAccount>,
): Record<string, string> {
  const config = [
    ["http.https://github.com/.proxy", proxy],
    ["http.https://github.com/.sslCAInfo", certificate],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", reconnect],
    ...(account
      ? [
          ["user.name", account.name ?? account.login],
          ["user.email", `${account.id}+${account.login}@users.noreply.github.com`],
        ]
      : []),
  ];
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(config.length),
    PATH: `/usr/local/lib/mikan:${path}`,
  };
  for (const [index, [key, value]] of config.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key!;
    env[`GIT_CONFIG_VALUE_${index}`] = value!;
  }
  return env;
}

export function githubGuestAccount(status: number, body: Buffer) {
  if (status !== 200) return undefined;
  const user: unknown = JSON.parse(body.toString());
  if (
    !isRecord(user) ||
    typeof user.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    typeof user.login !== "string" ||
    !/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/.test(user.login)
  )
    return undefined;
  const name = typeof user.name === "string" ? user.name.replace(/[\p{Cc}<>]/gu, "").trim() : "";
  return { id: user.id, login: user.login, ...(name ? { name } : {}) };
}
