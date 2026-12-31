import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { expect, onTestFinished, test, vi } from "vitest";
import * as files from "../file-guards.js";
import {
  createSlackApp,
  slackAppApi,
  slackBotApi,
  syncSlackApp,
  slackAppFailureReason,
} from "../adapters/slack/app-config.js";
import { runSlackCommand } from "../cli/slack.js";

const marker = randomUUID();
const tokens = { token: marker, refresh_token: marker };
function fileError(code: string) {
  return Object.assign(new Error(marker, { cause: Error(marker) }), { code });
}
function io(token: string | Error | undefined, manifest?: string | Error) {
  vi.spyOn(files, "readJsonSchemaFileIfExists").mockImplementation((path, schema, failure) => {
    const input = path.endsWith("slack-config-token.json") ? token : manifest;
    if (input instanceof Error) throw input;
    return input === undefined ? undefined : files.parseJsonSchemaValue(input, schema, failure);
  });
  const write = vi.spyOn(files, "atomicWritePrivateFile").mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  return write;
}
function ports() {
  return {
    stateDir: "/fixture",
    apps: {
      rotate: vi.fn(async () => ({ token: marker, refreshToken: marker, userId: "U1" })),
      export: vi.fn(async () => ({})),
      update: vi.fn(async () => ({ permissionsUpdated: true })),
      create: vi.fn(),
      delete: vi.fn(),
    },
    bot: {
      appId: vi.fn(async () => "A1"),
      scopes: vi.fn(async () => []),
      directMessage: vi.fn(async () => {}),
    },
  };
}

test.each(["syntax", "shape", "denied", "other"])(
  "initial configuration token failure still throws before rotation: %s",
  async (mode) => {
    const write = io(
      mode === "syntax"
        ? marker + "!"
        : mode === "shape"
          ? JSON.stringify({ token: marker })
          : fileError(mode === "denied" ? "EACCES" : marker),
    );
    const p = ports();
    const err: unknown = await syncSlackApp(p).catch((e: unknown) => e);
    expect(
      err instanceof Error &&
        !("cause" in err) &&
        !inspect(err, { showHidden: true }).includes(marker),
    ).toBe(true);
    expect(
      err instanceof Error &&
        err.message ===
          (mode === "syntax"
            ? "Invalid slack-config-token.json: invalid JSON"
            : mode === "shape"
              ? "Invalid slack-config-token.json: unexpected settings format"
              : "Could not read slack-config-token.json: " +
                (mode === "denied" ? "EACCES" : "details unavailable")),
    ).toBe(true);
    expect(p.apps.rotate).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  },
);
test("missing token still skips the SDK", async () => {
  io(undefined);
  const p = ports();
  expect(await syncSlackApp(p)).toEqual({ status: "no-token" });
  expect(p.apps.rotate).not.toHaveBeenCalled();
});
test.each(["name", "syntax", "foreign", "denied"])(
  "manifest file diagnostics: %s",
  async (mode) => {
    io(
      JSON.stringify(tokens),
      mode === "name"
        ? JSON.stringify({ display_information: { name: 42 } })
        : mode === "syntax"
          ? marker + "!"
          : mode === "foreign"
            ? JSON.stringify({ [marker]: marker })
            : fileError("EACCES"),
    );
    const p = ports();
    const result = await syncSlackApp(p);
    const reason =
      mode === "denied"
        ? "Could not read slack.json: EACCES"
        : "Invalid slack.json: " +
          (mode === "name"
            ? "/display_information/name"
            : mode === "syntax"
              ? "invalid JSON"
              : "unexpected settings format");
    expect(
      result.status === "failed" && result.reason === "read local manifest settings: " + reason,
    ).toBe(true);
    expect(p.apps.rotate).toHaveBeenCalledTimes(1);
    expect(p.apps.export).not.toHaveBeenCalled();
  },
);
test.each(["ENOSPC", "EACCES", "EIO", "EPERM", "EROFS"])(
  "token storage keeps only known errno %s",
  async (code) => {
    const write = io(JSON.stringify(tokens));
    write.mockImplementation(() => {
      throw fileError(code);
    });
    const p = ports();
    const result = await syncSlackApp(p);
    expect(result).toEqual({ status: "failed", reason: "store configuration token: " + code });
    expect(p.bot.appId).not.toHaveBeenCalled();
    let safe = false;
    vi.spyOn(console, "error").mockImplementation((line) => {
      safe = line === "Could not store the Slack configuration token: " + code + ".";
    });
    const stateDir = mkdtempSync(join(tmpdir(), "mikan-slack-write-"));
    onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
    expect(
      await runSlackCommand(["token"], {
        stateDir,
        apps: p.apps,
        readSecret: async () => marker,
      }),
    ).toBe(1);
    expect(safe).toBe(true);
    expect(p.apps.rotate).toHaveBeenCalledTimes(2);
  },
);
test("identify stage preserves the missing app ID without reporting any SDK reply", async () => {
  io(JSON.stringify(tokens));
  const p = ports();
  const call = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
    Response.json(
      String(input).endsWith("/auth.test")
        ? { ok: true, bot_id: "B1" }
        : { ok: true, bot: { name: marker } },
    ),
  );
  expect(await syncSlackApp({ ...p, bot: slackBotApi(marker, call) })).toEqual({
    status: "failed",
    reason: "identify Slack app: Slack did not return the app ID",
  });
  expect(call).toHaveBeenCalledTimes(2);
  expect(p.apps.export).not.toHaveBeenCalled();
});
test("channel_not_found refers to notification after a confirmed update", async () => {
  io(JSON.stringify(tokens));
  const p = ports();
  const bot = slackBotApi(marker, async () =>
    Response.json({
      ok: false,
      error: "channel_not_found",
      response_metadata: { warnings: [marker] },
    }),
  );
  const send = vi.fn(bot.directMessage);
  expect(await syncSlackApp({ ...p, bot: { ...p.bot, directMessage: send } })).toEqual({
    status: "failed",
    reason: "notify configuration token owner: channel_not_found",
  });
  expect(p.apps.update).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});
test.each(["invalid_manifest", "unrecognized"])("unconfirmed create: %s", async (code) => {
  const calls: string[] = [];
  const apps = slackAppApi(async (input) => {
    const method = new URL(String(input)).pathname.slice(5);
    calls.push(method);
    return Response.json(
      method === "tooling.tokens.rotate"
        ? { ok: true, ...tokens, user_id: "U1" }
        : {
            ok: false,
            error: code === "unrecognized" ? marker : code,
            response_metadata: { warnings: [marker] },
          },
    );
  });
  const err: unknown = await createSlackApp({
    apps,
    refreshToken: marker,
    customization: {},
  }).catch((e: unknown) => e);
  expect(
    err instanceof Error &&
      !("cause" in err) &&
      !inspect(err, { showHidden: true }).includes(marker),
  ).toBe(true);
  expect(
    err instanceof Error &&
      err.message ===
        `Slack app creation was not confirmed${code === "invalid_manifest" ? " (invalid_manifest)" : ""}. Check Your Apps in the intended workspace before deciding whether to create another app.`,
  ).toBe(true);
  expect(calls).toEqual(["tooling.tokens.rotate", "apps.manifest.create"]);
});
test("untrusted text and unknown code never become the reason", () => {
  expect(slackAppFailureReason(fileError(marker))).toBe("details unavailable");
  expect(slackAppFailureReason(Error("channel_not_found"))).toBe("details unavailable");
});
