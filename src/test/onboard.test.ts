import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { verifyWebhookSignature } from "../adapters/github/webhook.js";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  assertStateMigrated,
  beginOnboarding,
  loadMikanEnv,
  pinOperatorInstallation,
} from "../env-manifest.js";
import * as operatorView from "../office/operator-view.js";
import * as globalSettings from "../settings/index.js";
import * as prompts from "@clack/prompts";
import {
  onboardInstallation,
  runOnboardCommand,
  renderEnvFile,
  runOnboardWizard as onboard,
} from "../cli/onboard.js";
import type { OnboardIo } from "../cli/types.js";
import { slackAppApi, slackAppManifest } from "../adapters/slack/app-config.js";
import type { SlackAppApi } from "../adapters/slack/types.js";
import { settingsStore } from "./workspace-fixture.js";

vi.mock("@clack/prompts", async (original) => {
  const actual = await original<typeof import("@clack/prompts")>();
  return {
    ...actual,
    select: vi.fn(),
    confirm: vi.fn(),
    text: vi.fn(),
    password: vi.fn(),
    intro: vi.fn(),
    outro: vi.fn(),
    cancel: vi.fn(),
    log: { ...actual.log, info: vi.fn() },
  };
});
vi.mock("../adapters/slack/app-config.js", async (original) => ({
  ...(await original<typeof import("../adapters/slack/app-config.js")>()),
  slackAppApi: vi.fn(),
}));

async function runOnboardWizard(
  dir: string,
  io: OnboardIo,
  paths?: { envFilePath: string },
  deps?: { slackApps: SlackAppApi },
) {
  const root = operatorView.operatorInstallation(dir, pinOperatorInstallation);
  try {
    return await onboard(settingsStore(dir), root.inspectSettings, io, paths, deps);
  } finally {
    root.close();
  }
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-onboard-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function scriptedIo(answers: string[]): OnboardIo & { transcript: string[] } {
  const queue = [...answers];
  const transcript: string[] = [];
  const next = async (query: string) => {
    transcript.push(query);
    const answer = queue.shift();
    if (answer === undefined) throw new Error(`Ran out of answers at: ${query}`);
    return answer;
  };
  return {
    ask: next,
    askSecret: next,
    select: async (query, labels) => {
      transcript.push(...labels);
      const index = Number(await next(query)) - 1;
      if (index < 0 || index >= labels.length) throw new Error("Invalid scripted selection");
      return index;
    },
    confirm: async () => true,
    print: (line) => transcript.push(line),
    close: () => {},
    transcript,
  };
}

function slackApps(): SlackAppApi {
  return {
    rotate: vi.fn(async () => ({
      token: "xoxe.xoxp-new",
      refreshToken: "xoxe-1-new",
      userId: "U0OWNER",
    })),
    export: vi.fn(),
    update: vi.fn(),
    create: vi.fn(async () => ({
      appId: "A0123456789",
      installUrl: "https://slack.com/oauth/v2/authorize?client_id=1.2",
    })),
    delete: vi.fn(async () => {}),
  };
}

describe("renderEnvFile", () => {
  test("appends new vars to an empty file", () => {
    expect(renderEnvFile(undefined, { A: "1", B: "2" })).toBe("A=1\nB=2\n");
  });

  test("updating duplicate assignments replaces the effective value", () => {
    const state = join(dir, ".mikan");
    mkdirSync(state);
    const file = join(state, "mikan.env");
    const next = renderEnvFile(
      "A=first\nKEEP=other\nQUOTE='\n A = stale\nSLACK_BOT_TOKEN = old\nexport SLACK_BOT_TOKEN=ignored\n",
      { A: "new # value", SLACK_BOT_TOKEN: "new", B: '"foo"' },
    );
    writeFileSync(file, next);
    const env = {};
    loadMikanEnv(file, env);
    expect(env).toMatchObject({
      A: "new # value",
      KEEP: "other",
      QUOTE: "'",
      SLACK_BOT_TOKEN: "new",
      B: '"foo"',
    });
    expect(next).not.toContain("stale");
    const pm2 = execFileSync(
      process.execPath,
      ["-p", 'JSON.stringify(require("./deploy/pm2/ecosystem.config.cjs").apps[0].env)'],
      { env: { HOME: dir }, encoding: "utf8" },
    );
    expect(JSON.parse(pm2)).toEqual(env);
  });

  test("updates existing keys in place and keeps unrelated lines", () => {
    const existing = "# comment\nA=old\nKEEP=x\n";
    expect(renderEnvFile(existing, { A: "new", C: "3" })).toBe("# comment\nA=new\nKEEP=x\nC=3\n");
  });
});

describe("first installation", () => {
  beforeEach(() => {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    vi.mocked(prompts.select).mockImplementation(
      async ({ options }) =>
        (options.find((option) => option.label === "Telegram") ?? options[0]!).value,
    );
    vi.mocked(prompts.password).mockResolvedValue("synthetic input");
    vi.mocked(prompts.confirm).mockResolvedValue(true);
    vi.mocked(prompts.log.info).mockClear();
    return () => {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
    };
  });

  test("a failed settings pin releases the installation and onboarding lock", async () => {
    const state = join(dir, ".mikan");
    const workspace = join(dir, "work");
    const close = vi.fn();
    vi.spyOn(operatorView, "operatorInstallation").mockReturnValueOnce({ close });
    vi.spyOn(globalSettings, "pinGlobalSettings").mockImplementationOnce(() => {
      throw new Error("unavailable");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await onboardInstallation(state, workspace)).toBe(1);
    expect(close).toHaveBeenCalledOnce();
    expect(await onboardInstallation(state, workspace)).toBe(0);
  });

  test.each([
    ".onboarding.lock/team",
    "migrations.json",
    "settings.json/sub",
    "mikan.env",
    "slack.json",
    "slack-config-token.json",
    "ssh-projects.json",
    "run-credentials/work",
    ".office-registry.lock",
    "slack-blockkit",
  ])("rejects a workspace colliding with %s before creating any state", async (path) => {
    const state = join(dir, ".mikan");
    expect(await onboardInstallation(state, join(state, path))).toBe(1);
    expect(existsSync(state)).toBe(false);
    expect(await onboardInstallation(state, join(state, "workspace"))).toBe(0);
  });
  test.each([
    ".MIKAN/settings.json",
    ".mikan/ſettings.json",
    ".MIKAN",
    ".MIKAN/.onboarding.lock/team",
  ])("rejects case-ambiguous state overlap at %s without creating either path", async (path) => {
    const state = join(dir, ".mikan");
    expect(await onboardInstallation(state, join(dir, path))).toBe(1);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(join(dir, path))).toBe(false);
  });
  test("cancelling the first prompt leaves an external workspace ready to retry", async () => {
    const state = join(dir, ".mikan");
    const workspace = join(dir, "work");
    vi.mocked(prompts.select).mockResolvedValueOnce(prompts.CANCEL_SYMBOL);
    expect(await onboardInstallation(state, workspace)).toBe(1);
    expect(existsSync(join(state, "settings.json"))).toBe(false);
    expect(await onboardInstallation(state, workspace)).toBe(0);
    assertStateMigrated(state, workspace, () => []).close();
  });

  test.each(["workspace", "nested/workspace", "../external/workspace"])(
    "cancelling before save lets a first-time user retry and start with %s",
    async (path) => {
      const state = join(dir, ".mikan");
      const workspace = join(state, path);
      vi.mocked(prompts.confirm).mockResolvedValueOnce(false);
      expect(await onboardInstallation(state, workspace)).toBe(1);
      expect(existsSync(join(state, "settings.json"))).toBe(false);
      expect(existsSync(join(state, "mikan.env"))).toBe(false);
      assertStateMigrated(state, workspace, () => []).close();
      const before = readFileSync(join(state, "migrations.json"));
      expect(await onboardInstallation(state, workspace)).toBe(0);
      expect(readFileSync(join(state, "migrations.json"))).toEqual(before);
      assertStateMigrated(state, workspace, () => []).close();
    },
  );

  test.each(["state", "workspace"])(
    "refuses a pre-existing %s before asking for credentials",
    async (target) => {
      const state = join(dir, ".mikan");
      const workspace = join(dir, "work");
      const existing = target === "state" ? state : workspace;
      mkdirSync(existing, { mode: 0o700 });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(prompts.select).mockClear();
      expect(await onboardInstallation(state, workspace)).toBe(1);
      expect(prompts.select).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining(target === "state" ? "not migrated" : "upgrade guide"),
      );
      expect(existsSync(existing)).toBe(true);
      expect(existsSync(join(state, "settings.json"))).toBe(false);
      expect(existsSync(join(state, "migrations.json"))).toBe(false);
      expect(existsSync(join(state, ".onboarding.lock"))).toBe(false);
      if (target === "workspace") expect(existsSync(state)).toBe(false);
    },
  );

  test("rejects a different installation's workspace before prompting", async () => {
    const state = join(dir, "a");
    const other = join(dir, "b");
    for (const path of [state, other]) {
      const setup = beginOnboarding(path, join(path, "workspace"));
      setup.recordFreshBaseline();
      setup.release();
    }
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(prompts.select).mockClear();
    expect(await onboardInstallation(state, join(other, "workspace"))).toBe(1);
    expect(prompts.select).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("does not belong"));
    expect(existsSync(join(state, "settings.json"))).toBe(false);
  });

  test("a workspace replaced during confirmation cannot receive settings", async () => {
    const state = join(dir, ".mikan");
    const workspace = join(state, "workspace");
    const setup = beginOnboarding(state, workspace);
    setup.recordFreshBaseline();
    setup.release();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(prompts.confirm).mockImplementationOnce(async () => {
      renameSync(workspace, workspace + "-old");
      mkdirSync(workspace, { mode: 0o700 });
      return true;
    });
    expect(await onboardInstallation(state, workspace)).toBe(1);
    expect(existsSync(join(state, "settings.json"))).toBe(false);
    expect(existsSync(join(state, "mikan.env"))).toBe(false);
  });

  test("foreground and PM2 start with the same explicit workspace", async () => {
    const state = join(dir, ".mikan");
    const workspace = join(dir, "team's $HOME");
    expect(await onboardInstallation(state, workspace)).toBe(0);
    const command = vi
      .mocked(prompts.log.info)
      .mock.calls.find(([line]) => line.startsWith("mikan --env-file"))![0];
    const argv = execFileSync("sh", ["-c", `set -- ${command}; printf '%s' "$5"`], {
      env: { HOME: dir },
      encoding: "utf8",
    });
    expect(argv).toBe(workspace);
    const args = execFileSync(
      process.execPath,
      ["-p", 'JSON.stringify(require("./.mikan/ecosystem.config.cjs").apps[0].args)'],
      {
        cwd: dir,
        env: { HOME: dir },
        encoding: "utf8",
      },
    );
    expect(JSON.parse(args)).toEqual(["--sandbox=oci", workspace]);
    assertStateMigrated(state, argv, () => []).close();
  });
});

describe("runOnboardWizard", () => {
  test("slack + anthropic writes settings and env file", async () => {
    const envFile = join(dir, "mikan.env");
    const io = scriptedIo(["1", "2", "xapp-123", "xoxb-456", "1", "sk-ant-789", "1"]);
    const code = await runOnboardWizard(dir, io, { envFilePath: envFile });
    expect(code).toBe(0);

    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf-8"));
    expect(settings.llm.provider).toBe("anthropic");
    expect(settings.llm.model).toBe("claude-sonnet-4-6");
    expect(settings.llm.autoReply).toBeUndefined();

    const envContent = readFileSync(envFile, "utf-8");
    expect(envContent).toContain("SLACK_APP_TOKEN=xapp-123");
    expect(envContent).toContain("SLACK_BOT_TOKEN=xoxb-456");
    expect(envContent).toContain("ANTHROPIC_API_KEY=sk-ant-789");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "migrations.json"))).toBe(false);
  });

  test("uses the provider's default model and the published image without asking", async () => {
    const io = scriptedIo(["1", "2", "xapp-123", "xoxb-456", "1", "sk-ant-789", "1"]);
    await runOnboardWizard(dir, io, { envFilePath: join(dir, "mikan.env") });

    const transcript = io.transcript.join("\n");
    expect(transcript).not.toMatch(/Model \[|Image \[/);
    expect(transcript).not.toContain("cloudflare");
    expect(transcript).not.toMatch(/\bhost —/);
    expect(transcript).toContain("mikan --env-file ~/.mikan/mikan.env --sandbox=oci\n");
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf-8")).llm.model).toBe(
      "claude-sonnet-4-6",
    );
  });

  test("writes the maintained pm2 ecosystem file next to settings", async () => {
    const io = scriptedIo(["1", "2", "xapp-123", "xoxb-456", "1", "sk-ant-789", "1"]);
    expect(await runOnboardWizard(dir, io, { envFilePath: join(dir, "mikan.env") })).toBe(0);

    const ecosystemFile = join(dir, "ecosystem.config.cjs");
    expect(readFileSync(ecosystemFile, "utf-8")).toBe(
      readFileSync(join(process.cwd(), "deploy", "pm2", "ecosystem.config.cjs"), "utf-8"),
    );
    expect(io.transcript.join("\n")).not.toMatch(/pm2 start|source /);
  });

  test("a custom image goes into the ecosystem file and the next steps", async () => {
    const io = scriptedIo([
      "1",
      "2",
      "xapp-123",
      "xoxb-456",
      "1",
      "sk-ant-789",
      "3",
      "acme/sandbox:1",
    ]);
    expect(await runOnboardWizard(dir, io, { envFilePath: join(dir, "mikan.env") })).toBe(0);

    expect(readFileSync(join(dir, "ecosystem.config.cjs"), "utf-8")).toContain(
      'args: "--sandbox=oci:acme/sandbox:1",',
    );
    expect(io.transcript.join("\n")).toContain(
      "mikan --env-file ~/.mikan/mikan.env --sandbox=oci:acme/sandbox:1",
    );
  });

  test("offers the minimal Debian image as a menu choice", async () => {
    const io = scriptedIo(["1", "2", "xapp-123", "xoxb-456", "1", "sk-ant-789", "2"]);
    expect(await runOnboardWizard(dir, io, { envFilePath: join(dir, "mikan.env") })).toBe(0);

    expect(readFileSync(join(dir, "ecosystem.config.cjs"), "utf-8")).toContain(
      'args: "--sandbox=oci:debian:trixie-slim",',
    );
  });

  test("keeps an existing ecosystem file", async () => {
    const ecosystemFile = join(dir, "ecosystem.config.cjs");
    writeFileSync(ecosystemFile, "module.exports = { apps: [] };\n");
    const io = scriptedIo(["1", "2", "xapp-123", "xoxb-456", "1", "sk-ant-789", "1"]);
    expect(await runOnboardWizard(dir, io, { envFilePath: join(dir, "mikan.env") })).toBe(0);
    expect(readFileSync(ecosystemFile, "utf-8")).toBe("module.exports = { apps: [] };\n");
  });

  test("ends by listing only the variables that are set", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    const io = scriptedIo(["1", "2", "xapp-123", "xoxb-456", "1", "sk-ant-789", "1"]);
    await runOnboardWizard(dir, io, { envFilePath: join(dir, "mikan.env") });

    const transcript = io.transcript.join("\n");
    expect(transcript).toMatch(/SLACK_APP_TOKEN\s+Socket-mode app token/);
    expect(transcript).toContain("ANTHROPIC_API_KEY");
    expect(transcript).not.toContain("TELEGRAM_BOT_TOKEN");
    expect(transcript).not.toContain("unset");
    expect(transcript).toContain("mikan env");
    expect(transcript).not.toContain("xapp-123");
  });

  test("requires a usable first model", async () => {
    const io = scriptedIo(["2", "chat", "3", "", "http://localhost:8080/v1", "", ", ,", "m1", "1"]);
    expect(await runOnboardWizard(dir, io)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).llm.model).toBe("m1");
  });

  test("a pasted line break cannot add a variable and literal quotes survive startup", async () => {
    const io = scriptedIo(["2", "1", "1"]);
    io.askSecret = scriptedIo(["bad\nOTHER=added", "good", "'example'"]).askSecret;
    expect(await runOnboardWizard(dir, io)).toBe(0);
    const env = {};
    loadMikanEnv(join(dir, "mikan.env"), env);
    expect(env).toEqual({ TELEGRAM_BOT_TOKEN: "good", ANTHROPIC_API_KEY: "'example'" });
  });

  test("custom endpoint writes models.json and points settings at it", async () => {
    const envFile = join(dir, "mikan.env");
    const modelsFile = join(dir, "models.json");
    const io = scriptedIo([
      "2",
      "tg-token",
      "3",
      "agent-model",
      "http://10.0.0.1:8080/v1",
      "gw-key",
      "chatgpt, gpt-5.6-sol",
      "1",
    ]);
    const code = await runOnboardWizard(dir, io, { envFilePath: envFile });
    expect(code).toBe(0);

    const models = JSON.parse(readFileSync(modelsFile, "utf-8"));
    expect(models.providers["agent-model"]).toMatchObject({
      api: "openai-completions",
      baseUrl: "http://10.0.0.1:8080/v1",
      apiKey: "gw-key",
      models: [{ id: "chatgpt" }, { id: "gpt-5.6-sol" }],
    });

    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf-8"));
    expect(settings.llm.provider).toBe("agent-model");
    expect(settings.llm.model).toBe("chatgpt");
    expect(settings.llm.autoReply).toBeUndefined();
  });

  test("an existing 1.8 webhook secret verifies the same delivery under PM2 and --env-file", () => {
    const state = join(dir, ".mikan");
    mkdirSync(state);
    const file = join(state, "mikan.env");
    const secret = "example#synthetic=token";
    writeFileSync(file, "# saved by 1.8\nGITHUB_WEBHOOK_SECRET=example#synthetic=token\n");
    const pm2 = execFileSync(
      process.execPath,
      [
        "-e",
        'process.stdout.write(require("./deploy/pm2/ecosystem.config.cjs").apps[0].env.GITHUB_WEBHOOK_SECRET)',
      ],
      { env: { HOME: dir }, encoding: "utf8" },
    );
    const body = Buffer.from("{}");
    const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    expect(verifyWebhookSignature(pm2, body, signature)).toBe(true);
    const env: NodeJS.ProcessEnv = {};
    loadMikanEnv(file, env);
    expect(verifyWebhookSignature(env.GITHUB_WEBHOOK_SECRET!, body, signature)).toBe(true);
  });

  test("literal values, duplicate keys and inherited variables follow the saved-file rules", () => {
    const file = join(dir, "mikan.env");
    expect(() => loadMikanEnv(file, {})).toThrow(/ENOENT/);
    writeFileSync(
      file,
      [
        "  # comment=ignored",
        "A=first",
        " A = 'last # value' ",
        'B="a\\nb"',
        "C=from file",
        "D=from file",
        "E=#prefix",
      ].join("\r\n"),
    );
    const env = { C: "inherited", D: "" };
    loadMikanEnv(file, env);
    expect(env).toEqual({ A: "last # value", B: "a\\nb", C: "inherited", D: "", E: "#prefix" });
  });

  test("github adapter asks the agent token, webhook secret, and repositories", async () => {
    const envFile = join(dir, "mikan.env");
    const io = scriptedIo([
      "4",
      "github_pat_x",
      "hush",
      ", ,",
      "acme/*, tools/cli",
      "2",
      "sk-oai",
      "1",
    ]);
    const code = await runOnboardWizard(dir, io, { envFilePath: envFile });
    expect(code).toBe(0);
    const envContent = readFileSync(envFile, "utf-8");
    expect(envContent).toContain("GITHUB_AGENT_TOKEN=github_pat_x");
    expect(envContent).toContain("GITHUB_WEBHOOK_SECRET=hush");
    expect(envContent).not.toContain("GITHUB_REPOS");
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf-8"));
    expect(settings.llm.provider).toBe("openai");
    expect(settings.github).toEqual({ repos: ["acme/*", "tools/cli"] });
  });

  test("re-prompts on empty required answers", async () => {
    const envFile = join(dir, "mikan.env");
    const io = scriptedIo(["3", "", "dc-token", "1", "sk-ant", "1"]);
    expect(await runOnboardWizard(dir, io, { envFilePath: envFile })).toBe(0);
    expect(readFileSync(envFile, "utf-8")).toContain("DISCORD_BOT_TOKEN=dc-token");
  });

  test("declining confirmation leaves all files untouched and hides secrets", async () => {
    const io = scriptedIo(["2", "tg-secret", "1", "api-secret", "1"]);
    io.confirm = async () => false;
    expect(await runOnboardWizard(dir, io)).toBe(1);
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
    expect(existsSync(join(dir, "mikan.env"))).toBe(false);
    expect(existsSync(join(dir, "migrations.json"))).toBe(false);
    expect(io.transcript.join("\n")).not.toContain("api-secret");
    expect(io.transcript.join("\n")).not.toContain("tg-secret");
  });

  test("existing models file aborts without writing or printing credentials", async () => {
    const modelsFile = join(dir, "models.json");
    writeFileSync(modelsFile, "{}");
    const io = scriptedIo([
      "2",
      "tg-secret",
      "3",
      "custom",
      "https://example.com/v1",
      "api-secret",
      "model",
      "1",
    ]);
    expect(await runOnboardWizard(dir, io)).toBe(1);
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
    expect(existsSync(join(dir, "mikan.env"))).toBe(false);
    expect(readFileSync(modelsFile, "utf8")).toBe("{}");
    expect(io.transcript.join("\n")).not.toContain("api-secret");
  });

  test("refuses to overwrite existing settings.json", async () => {
    writeFileSync(join(dir, "settings.json"), "{}");
    const io = scriptedIo([]);
    expect(await runOnboardWizard(dir, io, { envFilePath: join(dir, "mikan.env") })).toBe(1);
  });

  test("preserves unrelated vars in an existing env file", async () => {
    const envFile = join(dir, "mikan.env");
    writeFileSync(envFile, "SENTRY_DSN=https://x@sentry.io/1\nSLACK_BOT_TOKEN=stale\n");
    const io = scriptedIo(["1", "2", "xapp-new", "xoxb-new", "1", "sk-ant", "1"]);
    expect(await runOnboardWizard(dir, io, { envFilePath: envFile })).toBe(0);
    const envContent = readFileSync(envFile, "utf-8");
    expect(envContent).toContain("SENTRY_DSN=https://x@sentry.io/1");
    expect(envContent).toContain("SLACK_BOT_TOKEN=xoxb-new");
    expect(envContent).not.toContain("stale");
  });

  const CREATE_ANSWERS = ["1", "1", "xoxe-1-given", "acme-bot", "", "xoxb-made", "xapp-made"];

  test("creates the Slack app from mikan's manifest and saves its configuration token and name", async () => {
    const apps = slackApps();
    const envFile = join(dir, "mikan.env");
    const io = scriptedIo([...CREATE_ANSWERS, "1", "sk-ant", "1"]);

    expect(await runOnboardWizard(dir, io, { envFilePath: envFile }, { slackApps: apps })).toBe(0);

    expect(apps.rotate).toHaveBeenCalledWith("xoxe-1-given");
    expect(apps.create).toHaveBeenCalledWith(
      "xoxe.xoxp-new",
      slackAppManifest({ display_information: { name: "acme-bot" } }),
    );
    const transcript = io.transcript.join("\n");
    expect(transcript).toContain("https://slack.com/oauth/v2/authorize?client_id=1.2");
    expect(transcript).toContain("https://api.slack.com/apps/A0123456789/general");
    expect(transcript).not.toContain("xoxe-1-given");
    const env = readFileSync(envFile, "utf-8");
    expect(env).toContain("SLACK_BOT_TOKEN=xoxb-made");
    expect(env).toContain("SLACK_APP_TOKEN=xapp-made");
    expect(JSON.parse(readFileSync(join(dir, "slack.json"), "utf-8"))).toEqual({
      display_information: { name: "acme-bot" },
    });
    const tokenFile = join(dir, "slack-config-token.json");
    expect(JSON.parse(readFileSync(tokenFile, "utf-8")).refresh_token).toBe("xoxe-1-new");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  });

  test.each([
    ["SLACK_BOT_TOKEN", "cancel"],
    ["SLACK_APP_TOKEN", "cancel"],
    ["SLACK_BOT_TOKEN", "io-error"],
    ["SLACK_APP_TOKEN", "io-error"],
    ["TELEGRAM_BOT_TOKEN", "cancel"],
    ["TELEGRAM_BOT_TOKEN", "io-error"],
  ] as const)("%s prompt: %s", async (stopAt, kind) => {
    const slack = stopAt !== "TELEGRAM_BOT_TOKEN";
    const apps = slackApps();
    vi.mocked(slackAppApi).mockReturnValue(apps);
    vi.mocked(prompts.select).mockImplementation(async ({ options }) => {
      const label = slack ? "Slack" : "Telegram";
      return (options.find((option) => option.label === label) ?? options[0]!).value;
    });
    vi.mocked(prompts.confirm).mockResolvedValue(true);
    vi.mocked(prompts.text).mockResolvedValue("");
    const error = Object.assign(new Error("fixture read failure"), { code: "EIO" });
    const stops: string[] = [];
    vi.mocked(prompts.password).mockImplementation(async ({ message }) => {
      if (!message.startsWith(stopAt)) return "synthetic input";
      stops.push(stopAt);
      if (kind === "io-error") throw error;
      return prompts.CANCEL_SYMBOL;
    });
    const info = vi.mocked(prompts.log.info).mockClear();
    const cancel = vi.mocked(prompts.cancel).mockClear();
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    try {
      const run = runOnboardCommand(settingsStore(dir), () => ({
        exists: false,
        displayPath: join(dir, "settings.json"),
      }));
      if (kind === "io-error") await expect(run).rejects.toBe(error);
      else expect(await run).toBe(1);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
    }
    expect(stops).toEqual([stopAt]);
    expect(cancel).toHaveBeenCalledTimes(Number(kind === "cancel"));
    const lines = info.mock.calls.map(([line]) => line);
    expect(lines.some((line) => line.includes("verify that app in Slack"))).toBe(
      slack && kind === "cancel",
    );
    if (!slack)
      expect([...lines, ...cancel.mock.calls.map(([line]) => line)].join("\n")).not.toMatch(
        /Slack|Your Apps/i,
      );
    expect(lines.join("\n")).not.toContain("synthetic input");
    expect(apps.create).toHaveBeenCalledTimes(Number(slack));
    expect(apps.rotate).toHaveBeenCalledTimes(Number(slack));
    expect(apps.delete).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
    if (slack && kind === "cancel") {
      const next = scriptedIo(["1", "2", "xapp-made", "xoxb-made", "1", "llm-fixture", "1"]);
      expect(await runOnboardWizard(dir, next, undefined, { slackApps: apps })).toBe(0);
      expect(apps.create).toHaveBeenCalledTimes(1);
      expect(apps.rotate).toHaveBeenCalledTimes(1);
      expect(apps.delete).not.toHaveBeenCalled();
    }
  });

  test.each([false, true])(
    "an unconfirmed create (accepted: %s) is not a retry instruction",
    async (accepted) => {
      const apps = slackApps();
      const remote: string[] = [];
      vi.mocked(apps.create).mockImplementation(async () => {
        if (accepted) remote.push("A1");
        throw new Error("private diagnostic canary");
      });
      const io = scriptedIo(CREATE_ANSWERS.slice(0, 5));
      await expect(runOnboardWizard(dir, io, undefined, { slackApps: apps })).rejects.toThrow(
        /^Slack app creation was not confirmed\. Check Your Apps in the intended workspace before deciding whether to create another app\.$/,
      );
      expect(io.transcript.join("\n")).not.toContain("Created Slack app");
      expect(io.transcript.join("\n")).not.toContain("private diagnostic canary");
      expect(apps.create).toHaveBeenCalledTimes(1);
      expect(apps.delete).not.toHaveBeenCalled();
      expect(remote).toHaveLength(Number(accepted));
      expect(existsSync(join(dir, "settings.json"))).toBe(false);
    },
  );

  test("declining to create the Slack app creates nothing and writes nothing", async () => {
    const apps = slackApps();
    const io = scriptedIo(CREATE_ANSWERS.slice(0, 5));
    io.confirm = async () => false;

    expect(await runOnboardWizard(dir, io, undefined, { slackApps: apps })).toBe(1);

    expect(apps.create).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
  });

  test.each([
    ["decline", false],
    ["decline", true],
    ["write error", false],
    ["write error", true],
  ] as const)("%s with unconfirmed cleanup (remote deleted: %s)", async (reason, deleted) => {
    const apps = slackApps();
    let remoteExists = true;
    vi.mocked(apps.delete).mockImplementation(async () => {
      if (deleted) remoteExists = false;
      throw new Error("private-delete-diagnostic", { cause: "private-delete-cause" });
    });
    const io = scriptedIo([...CREATE_ANSWERS, "1", "sk-ant", "1"]);
    const confirms = [true, reason !== "decline"];
    io.confirm = async () => confirms.shift() ?? false;
    const store = settingsStore(dir);
    const primary = Object.assign(new Error("fixture write failed"), { code: "EIO" });
    const run = onboard(
      {
        stateDir: store.stateDir,
        files: {
          ...store.files,
          writeAtomic: () => {
            throw primary;
          },
        },
      },
      () => ({ exists: false, displayPath: join(dir, "settings.json") }),
      io,
      undefined,
      { slackApps: apps },
    );
    if (reason === "decline") expect(await run).toBe(1);
    else await expect(run).rejects.toBe(primary);
    expect(apps.delete).toHaveBeenCalledTimes(1);
    expect(apps.delete).toHaveBeenCalledWith("xoxe.xoxp-new", "A0123456789");
    expect(remoteExists).toBe(!deleted);
    expect(
      io.transcript.filter(
        (line) =>
          line ===
          "Slack app deletion was not confirmed. Check the app ID shown above in Your Apps before taking further action.",
      ),
    ).toHaveLength(1);
    expect(io.transcript.join("\n")).not.toMatch(
      /Deleted the Slack app|private-delete-(diagnostic|cause)/,
    );
  });

  test("declining to save after the app was created deletes that app", async () => {
    const apps = slackApps();
    const io = scriptedIo([...CREATE_ANSWERS, "1", "sk-ant", "1"]);
    const confirms = [true, false];
    io.confirm = async () => confirms.shift() ?? false;

    expect(await runOnboardWizard(dir, io, undefined, { slackApps: apps })).toBe(1);

    expect(apps.delete).toHaveBeenCalledWith("xoxe.xoxp-new", "A0123456789");
    expect(existsSync(join(dir, "slack-config-token.json"))).toBe(false);
    expect(existsSync(join(dir, "slack.json"))).toBe(false);
  });
});
