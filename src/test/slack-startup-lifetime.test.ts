import { SocketModeClient } from "@slack/socket-mode";
import { expect, onTestFinished, test, vi } from "vitest";
import type { SlackSocketConnection } from "../adapters/slack/types.js";
import * as log from "../log.js";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import { fakeSlack } from "./fixtures/fake-slack.js";

function startup(transport?: SlackSocketConnection) {
  const slack = fakeSlack();
  const socket = {
    on: vi.fn(),
    start: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
  };
  const connectLive = vi.fn(async () => {});
  const backfill = vi.fn(async function* () {});
  const bot = new SlackMessagingBot(
    {
      isRunning: () => false,
      getRunningSessions: () => [],
      handleEvent: vi.fn(),
      handleStop: vi.fn(),
      forceStop: vi.fn(),
    },
    {
      appToken: "test",
      botToken: "test",
      fetch: slack.fetch,
      receiptJournal: { open: vi.fn() },
      socket: transport ?? socket,
      connectLive,
      installHistory: () => backfill,
    },
  );
  return { bot, socket, connectLive, backfill, slack };
}

function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    wait() {
      enter();
      return pending;
    },
  };
}

test("stopping during live intake setup prevents a subsequent socket start", async () => {
  const { bot, socket, connectLive, backfill } = startup();
  const setup = gate();
  connectLive.mockImplementation(setup.wait);
  const started = bot.start();
  await setup.entered;
  await bot.stop();
  socket.on.mockClear();
  setup.release();
  await started;
  expect(socket.on).not.toHaveBeenCalled();
  expect(socket.start).not.toHaveBeenCalled();
  expect(socket.disconnect).toHaveBeenCalledOnce();
  expect(backfill).not.toHaveBeenCalled();
});

test("a transport with a private socket closes the connection opened after stop", async () => {
  const { bot, socket, backfill } = startup();
  const url = gate();
  let open = false;
  socket.start.mockImplementation(async () => {
    await url.wait();
    open = true;
  });
  socket.disconnect.mockImplementation(async () => {
    open = false;
  });
  const started = bot.start();
  await url.entered;
  await bot.stop();
  url.release();
  await started;
  expect(open).toBe(false);
  expect(backfill).not.toHaveBeenCalled();
});

test("stopping during receipt authentication prevents connecting the live source", async () => {
  const { bot, slack, socket, connectLive } = startup();
  const auth = slack.hold("auth.test");
  const started = bot.start();
  await auth.entered;
  const receipts = slack.hold("auth.test");
  auth.release();
  await receipts.entered;
  await bot.stop();
  receipts.release();
  await started;
  expect(connectLive).not.toHaveBeenCalled();
  expect(socket.start).not.toHaveBeenCalled();
  expect(socket.disconnect).toHaveBeenCalledOnce();
});

test.each(["waiting for URL", "handshaking", "connected"])(
  "Slack SDK disconnect while %s closes each transport once",
  async (phase) => {
    const url = gate();
    const handshaking = gate();
    const client = new SocketModeClient({
      appToken: "test",
      clientOptions: {
        retryConfig: { retries: 0 },
        adapter: async (config) => {
          await url.wait();
          return {
            config,
            request: { path: config.url },
            status: 200,
            statusText: "OK",
            headers: {},
            data: { ok: true, url: "fake-ws" },
          };
        },
      },
    });
    const closed = vi.fn();
    client.on("close", closed);
    client.on("connecting", () => {
      if (!client.websocket) throw Error("SDK did not create a transport");
      vi.spyOn(client.websocket, "connect").mockImplementation(() => {
        if (phase === "handshaking") handshaking.release();
        else client.emit("connected");
      });
    });
    const disconnect = vi.spyOn(client, "disconnect");
    const { bot, backfill } = startup(client);
    const started = bot.start();
    await url.entered;
    let stopping: Promise<void> | undefined;
    if (phase === "waiting for URL") {
      await bot.stop();
    } else {
      client.once("connected", () => {
        stopping = bot.stop();
      });
    }
    url.release();
    if (phase === "handshaking") {
      await handshaking.wait();
      await bot.stop();
    }
    await started;
    await stopping;
    expect(closed).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledTimes(phase === "waiting for URL" ? 2 : 1);
    expect(backfill).not.toHaveBeenCalled();
  },
);

test("uninterrupted startup connects live intake, starts the socket and begins backfill", async () => {
  const { bot, socket, connectLive, backfill } = startup();
  await bot.start();
  expect(connectLive).toHaveBeenCalledBefore(socket.start);
  expect(socket.start).toHaveBeenCalledBefore(backfill);
  expect(backfill).toHaveBeenCalledOnce();
  expect(socket.disconnect).not.toHaveBeenCalled();
  await bot.stop();
  expect(socket.disconnect).toHaveBeenCalledOnce();
});

test.each([
  ["intake", "live"],
  ["intake", "stopped"],
  ["socket", "live"],
  ["socket", "stopped"],
])("%s setup failure while %s", async (phase, state) => {
  const { bot, socket, connectLive, backfill } = startup();
  const setup = gate();
  const failure = Error("setup failed");
  const start = phase === "intake" ? connectLive : socket.start;
  start.mockImplementation(async () => {
    await setup.wait();
    throw failure;
  });
  const started = bot.start();
  await setup.entered;
  if (state === "stopped") await bot.stop();
  setup.release();
  if (state === "stopped") await expect(started).resolves.toBeUndefined();
  else await expect(started).rejects.toBe(failure);
  expect(socket.disconnect).toHaveBeenCalledTimes(state === "stopped" ? 1 : 0);
  expect(backfill).not.toHaveBeenCalled();
});

test("a failed late disconnect is reported without restarting the stopped bot", async () => {
  const warning = vi.spyOn(log, "logWarning");
  onTestFinished(() => warning.mockRestore());
  const { bot, socket, backfill } = startup();
  const opening = gate();
  socket.start.mockImplementation(opening.wait);
  const started = bot.start();
  await opening.entered;
  await bot.stop();
  socket.disconnect.mockRejectedValueOnce(Error("late transport error"));
  opening.release();
  await expect(started).resolves.toBeUndefined();
  expect(warning).toHaveBeenCalledWith("Could not disconnect a Slack socket opened after shutdown");
  expect(socket.disconnect).toHaveBeenCalledTimes(2);
  expect(backfill).not.toHaveBeenCalled();
});
