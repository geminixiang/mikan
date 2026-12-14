import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  createSlackApp,
  slackAppApi,
  slackAppManifest,
  syncSlackApp,
} from "../adapters/slack/app-config.js";
import { runOnboardWizard } from "../cli/onboard.js";
import * as files from "../file-guards.js";

const rotate = "tooling.tokens.rotate",
  create = "apps.manifest.create",
  remove = "apps.manifest.delete",
  exportApp = "apps.manifest.export",
  update = "apps.manifest.update";
const unexpected = () => {
  throw new Error("Unexpected setup operation");
};
function issuer(mode: string) {
  const credential = randomUUID(),
    refresh = randomUUID(),
    detail = randomUUID(),
    methods: string[] = [];
  const containsMarker = (value: unknown) =>
    [credential, refresh, detail].some((marker) =>
      inspect(value, { showHidden: true }).includes(marker),
    );
  let logged = false;
  for (const level of ["debug", "info", "warn", "error", "log"] as const) {
    const sink = vi.spyOn(console, level).mockImplementation((...args) => {
      logged ||= containsMarker(args);
    });
    onTestFinished(() => {
      sink.mockRestore();
    });
  }
  const apps = slackAppApi(async (input, init) => {
    const method = new URL(String(input)).pathname.slice("/api/".length);
    methods.push(method);
    const body = new URLSearchParams(String(init?.body));
    expect(
      method === rotate ? body.get("refresh_token") === refresh : body.get("token") === credential,
    ).toBe(true);
    if ([remove, exportApp, update].includes(method))
      expect(body.get("app_id") === "A1").toBe(true);
    const response_metadata = {
      warnings: [method === rotate ? refresh : credential],
      messages: [`[ERROR] ${detail}`],
    };
    if (method === mode) return Response.json({ ok: false, error: detail, response_metadata });
    const data =
      method === rotate
        ? { token: credential, refresh_token: refresh, user_id: "U1" }
        : method === create
          ? { app_id: "A1", oauth_authorize_url: "https://example.invalid/install" }
          : method === exportApp
            ? { manifest: mode === "same" ? slackAppManifest({}) : {} }
            : method === update
              ? { permissions_updated: false }
              : method === remove
                ? {}
                : unexpected();
    return Response.json({ ok: true, ...data, response_metadata });
  });
  onTestFinished(() => {
    expect(logged).toBe(false);
  });
  return { apps, methods, credential, refresh, containsMarker };
}

test.each([rotate, create, "success"])("setup create: %s", async (mode) => {
  const r = issuer(mode),
    pending = createSlackApp({ apps: r.apps, refreshToken: r.refresh, customization: {} });
  if (mode === "success") {
    const result = await pending;
    expect([result.appId, result.installUrl]).toEqual(["A1", "https://example.invalid/install"]);
    expect(result.tokens.token === r.credential).toBe(true);
  } else {
    const error: unknown = await pending.catch((err: unknown) => err);
    expect(error instanceof Error && !("cause" in error) && !r.containsMarker(error)).toBe(true);
    expect(
      error instanceof Error &&
        error.message ===
          (mode === rotate
            ? "Configuration token rotation was not confirmed. This attempt did not request a new Slack app."
            : "Slack app creation was not confirmed. Check Your Apps in the intended workspace before deciding whether to create another app."),
    ).toBe(true);
  }
  expect(r.methods).toEqual(mode === rotate ? [rotate] : [rotate, create]);
});

test.each(
  ["decline", "throw"].flatMap((finish) => [true, false].map((rejected) => ({ finish, rejected }))),
)("setup cleanup $finish rejected=$rejected", async ({ finish, rejected }) => {
  const r = issuer(rejected ? remove : "success"),
    original = Error("fixture prompt failed");
  let deleted = 0,
    uncertain = 0,
    unsafe = false;
  const pending = runOnboardWizard(
    {
      stateDir: "/fixture",
      files: { read: unexpected, create: unexpected, writeAtomic: unexpected },
    },
    () => ({ exists: false, displayPath: "/fixture/settings" }),
    {
      select: async (q, labels) => {
        if (finish === "throw" && q === "Provider") throw original;
        return q === "Platform" ? labels.findIndex((v) => v.includes("Slack")) : 0;
      },
      ask: async () => "",
      askSecret: async () => r.refresh,
      confirm: async (q) => !q.startsWith("Save"),
      close: () => {},
      print: (line) => {
        unsafe ||= r.containsMarker(line);
        if (line.includes("Deleted the Slack app")) deleted++;
        if (line.includes("Slack app deletion was not confirmed")) uncertain++;
      },
    },
    undefined,
    { slackApps: r.apps },
  );
  if (finish === "throw") await expect(pending).rejects.toBe(original);
  else expect(await pending).toBe(1);
  expect({ deleted, uncertain, unsafe, methods: r.methods }).toEqual({
    deleted: +!rejected,
    uncertain: +rejected,
    unsafe: false,
    methods: [rotate, create, remove],
  });
});

test.each(["same", "changed", exportApp, update])("sync setup client: %s", async (mode) => {
  const r = issuer(mode);
  const read = vi
    .spyOn(files, "readJsonSchemaFileIfExists")
    .mockImplementation((path) =>
      path.endsWith("slack-config-token.json")
        ? { token: r.credential, refresh_token: r.refresh }
        : undefined,
    );
  const write = vi.spyOn(files, "atomicWritePrivateFile").mockImplementation(() => {});
  onTestFinished(() => {
    read.mockRestore();
    write.mockRestore();
  });
  const result = await syncSlackApp({
    apps: r.apps,
    stateDir: "/fixture",
    bot: { appId: async () => "A1", scopes: unexpected, directMessage: unexpected },
  });
  expect(result.status).toBe(
    mode === "same" ? "unchanged" : mode === "changed" ? "updated" : "failed",
  );
  expect(write).toHaveBeenCalledTimes(1);
  expect(r.methods).toEqual(
    mode === "same" || mode === exportApp ? [rotate, exportApp] : [rotate, exportApp, update],
  );
});
