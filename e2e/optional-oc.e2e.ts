import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

async function linkPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) =>
    server.on("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw Error("Missing local TCP port");
  return String(address.port);
}

test.each(["empty", "links only", "unused Git settings", "incomplete setup", "unreachable"])(
  "Telegram /login without OC: %s",
  async (mode) => {
    const home = mkdtempSync(
      join(realpathSync(process.env.MIKAN_TEST_FIXTURE_ROOT ?? process.cwd()), ".mikan-basic-"),
    );
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const env = {
      HOME: home,
      LINK_URL: mode === "empty" ? undefined : "https://bot.example.com",
      LINK_PORT: mode === "empty" ? undefined : await linkPort(),
      OPENCONNECTOR_ENDPOINT:
        mode === "incomplete setup"
          ? "https://oc.example.com/mcp"
          : mode === "unreachable"
            ? "http://127.0.0.1:0/mcp"
            : undefined,
      OPENCONNECTOR_ADMIN_TOKEN: mode === "unreachable" ? "example-admin-secret" : undefined,
      PATH: process.env.PATH,
      TELEGRAM_BOT_TOKEN: "42:example",
      ANTHROPIC_API_KEY: "example",
      CONTAINER_ENGINE: process.env.CONTAINER_ENGINE,
      DOCKER_HOST: process.env.DOCKER_HOST,
    };
    const run = (...args: string[]) =>
      execFileSync(process.execPath, args, { env, encoding: "utf8", timeout: 30_000 });
    run("dist/main.js", "onboard");
    if (mode === "unused Git settings") mkdirSync(join(home, ".mikan", "github-egress"));
    const image = process.env.MIKAN_TEST_SANDBOX_IMAGE ?? "mikan-sandbox:local-arm64";
    const output = run(
      "--import",
      "./e2e/telegram-login.mjs",
      "dist/main.js",
      "--sandbox=oci:" + image,
    );
    expect(output).toContain("Telegram bot started");
    if (mode === "unreachable") {
      expect(output).toContain("Check the OpenConnector /mcp endpoint");
      expect(output).toContain("DM reply: 7 Personal accounts are unavailable.");
      expect(output).not.toContain("example-admin-secret");
      return;
    }
    if (mode === "incomplete setup") {
      expect(output).toContain("OPENCONNECTOR_ADMIN_TOKEN");
      expect(output).toContain("DM reply: 7 Personal accounts are unavailable.");
    } else {
      expect(output).toContain("DM reply: 7 Personal accounts are not enabled here.");
      expect(output).not.toMatch(/issuer|preflight|OpenConnector|personal features stay off/i);
    }
    expect(readdirSync(join(home, ".mikan"))).not.toContainEqual(
      expect.stringMatching(/issuer|personal-vault/),
    );
  },
);
