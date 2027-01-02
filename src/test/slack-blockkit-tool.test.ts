import { describe, expect, expectTypeOf, onTestFinished, test, vi } from "vitest";
import { WebAPIPlatformError } from "@slack/web-api";
import { createSlackToolPack } from "../adapters/slack/tool-pack.js";
import { createSlackBlockKitTool } from "../adapters/slack/tools/blockkit.js";
import type { PlatformSlackOps, SlackBlockKitOps } from "../adapters/slack/types.js";
import type { PlatformInvocation, PlatformToolPack } from "../harness/tools/types.js";
import { errorMessage } from "../unknown-values.js";
import { callableTool } from "./tool-api.js";

interface BlockKitInput {
  text: string;
  buttons?: Array<{ text: string; value: string; style?: "primary" | "danger" }>;
  menu?: {
    placeholder: string;
    options: Array<{ text: string; value: string }>;
    multiple?: boolean;
  };
  update_ts?: string;
}

const BUTTONS = [
  { text: "Approve", value: "yes", style: "primary" as const },
  { text: "Reject", value: "no" },
];

function executeArgs(input: BlockKitInput) {
  return ["call-1", { label: "Ask", ...input }, undefined, undefined] as const;
}

function onlyTool(pack: PlatformToolPack) {
  const [tool] = pack.tools;
  if (!tool) throw new Error("expected the slack tool pack to provide a tool");
  return tool;
}

function boundTool(overrides: Partial<SlackBlockKitOps> = {}) {
  const { tool, setSlackBlockKitOps } = createSlackBlockKitTool();
  const ops = {
    postBlocks: vi.fn<SlackBlockKitOps["postBlocks"]>(
      overrides.postBlocks ?? (async () => ({ ts: "123.456" })),
    ),
    updateBlocks: vi.fn<SlackBlockKitOps["updateBlocks"]>(async () => {}),
    resolveMentions: overrides.resolveMentions ?? ((text: string) => text),
  };
  setSlackBlockKitOps(ops);
  return { tool: callableTool(tool), ops, raw: tool };
}

function platformOps(overrides: Partial<PlatformSlackOps> = {}): PlatformSlackOps {
  return {
    postBlocks: vi.fn(async () => ({ ts: "1.1" })),
    updateBlocks: vi.fn(async () => {}),
    resolveMentions: (text) => text,
    ...overrides,
  };
}

describe("slack_blockkit tool", () => {
  test("posts the text rendered like any reply, with the buttons under it", async () => {
    const { tool, ops } = boundTool();

    const result = await tool.execute(
      ...executeArgs({
        text: "Deploy **v2**?\n\n| Env | State |\n| --- | --- |\n| stg | ok |",
        buttons: BUTTONS,
      }),
    );

    const posted = ops.postBlocks.mock.calls[0]![0];
    expect(posted.blocks.map((block) => (block as { type: string }).type)).toEqual([
      "markdown",
      "table",
      "actions",
    ]);
    expect(posted.blocks.at(-1)).toEqual({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "button_1",
          text: { type: "plain_text", text: "Approve" },
          value: "yes",
          style: "primary",
        },
        {
          type: "button",
          action_id: "button_2",
          text: { type: "plain_text", text: "Reject" },
          value: "no",
          style: undefined,
        },
      ],
    });
    expect(posted.text).toContain("Deploy v2?");
    expect((result.content[0] as { text: string }).text).toContain("123.456");
  });

  test.each([
    [false, "static_select"],
    [true, "multi_static_select"],
  ])("a menu with multiple=%s becomes a %s", async (multiple, type) => {
    const { tool, ops } = boundTool();

    await tool.execute(
      ...executeArgs({
        text: "Pick an environment",
        menu: {
          placeholder: "Environment",
          options: [
            { text: "Staging", value: "stg" },
            { text: "Production", value: "prod" },
          ],
          multiple,
        },
      }),
    );

    expect(ops.postBlocks.mock.calls[0]![0].blocks.at(-1)).toEqual({
      type: "actions",
      elements: [
        {
          type,
          action_id: "menu",
          placeholder: { type: "plain_text", text: "Environment" },
          options: [
            { text: { type: "plain_text", text: "Staging" }, value: "stg" },
            { text: { type: "plain_text", text: "Production" }, value: "prod" },
          ],
        },
      ],
    });
  });

  test("resolves mentions in the text as a normal reply does", async () => {
    const { tool, ops } = boundTool({
      resolveMentions: (text) => text.replace("<@alice>", "<@U0000000001>"),
    });

    await tool.execute(...executeArgs({ text: "<@alice> please confirm", buttons: BUTTONS }));

    expect(ops.postBlocks.mock.calls[0]![0].blocks[0]).toEqual({
      type: "markdown",
      text: "<@U0000000001> please confirm",
    });
  });

  test("refuses a message with nothing to click and says to reply normally", async () => {
    const { tool, ops } = boundTool();

    await expect(tool.execute(...executeArgs({ text: "| A |\n| - |\n| 1 |" }))).rejects.toThrow(
      /give `buttons` or `menu`.*reply normally/s,
    );
    expect(ops.postBlocks).not.toHaveBeenCalled();
  });

  test("refuses Block Kit JSON, which it took before, and says what to give instead", () => {
    const { raw } = boundTool();

    expect(() =>
      raw.prepareArguments?.({ label: "x", text: "t", blocks: [{ type: "markdown", text: "t" }] }),
    ).toThrow(/no longer takes Block Kit JSON.*`buttons` or `menu`/s);
    expect(raw.prepareArguments?.({ label: "x", text: "t", buttons: BUTTONS })).toEqual({
      label: "x",
      text: "t",
      buttons: BUTTONS,
    });
  });

  test("replaces a posted message, and without buttons removes them", async () => {
    const { tool, ops } = boundTool();

    const result = await tool.execute(
      ...executeArgs({ text: "Approved by the requester.", update_ts: "111.222" }),
    );

    expect(ops.updateBlocks).toHaveBeenCalledWith({
      ts: "111.222",
      text: "Approved by the requester.",
      blocks: [{ type: "markdown", text: "Approved by the requester." }],
    });
    expect(ops.postBlocks).not.toHaveBeenCalled();
    expect((result.content[0] as { text: string }).text).toContain("Updated");
  });

  test("refuses text too long to leave room for the buttons", async () => {
    const { tool, ops } = boundTool();
    const tables = Array.from({ length: 30 }, (_, i) => `t${i}\n\n| A |\n| - |\n| ${i} |`);

    await expect(
      tool.execute(...executeArgs({ text: tables.join("\n\n"), buttons: BUTTONS })),
    ).rejects.toThrow(/leaves no room for the buttons/);
    expect(ops.postBlocks).not.toHaveBeenCalled();
  });

  test("includes expanded headings in the block budget for actions", async () => {
    const { tool, ops } = boundTool();
    const text = "# Heading\n\n".repeat(50);
    await expect(tool.execute(...executeArgs({ text, buttons: BUTTONS }))).rejects.toThrow(
      /leaves no room for the buttons/,
    );
    expect(ops.postBlocks).not.toHaveBeenCalled();
    await tool.execute(...executeArgs({ text: "# Heading\n\n".repeat(49), buttons: BUTTONS }));
    expect(ops.postBlocks).toHaveBeenCalledOnce();
  });

  test("checks the final disclosed captions and placeholder before dispatch", async () => {
    const { tool, ops } = boundTool();
    const caption = `${"a".repeat(69)} oct_x`;
    for (const control of [
      { buttons: [{ text: caption, value: "yes" }] },
      { menu: { placeholder: "Pick", options: [{ text: caption, value: "yes" }] } },
      { menu: { placeholder: "a".repeat(75) + caption, options: BUTTONS } },
    ]) {
      await expect(tool.execute(...executeArgs({ text: "Choose", ...control }))).rejects.toThrow(
        /shorten.*(75|150)/i,
      );
    }
    expect(ops.postBlocks).not.toHaveBeenCalled();
  });

  test("fails with a helpful error when not bound to Slack", async () => {
    const { tool } = createSlackBlockKitTool();
    await expect(
      callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS })),
    ).rejects.toThrow("only available in Slack conversations");
  });

  describe.each(["post", "update"])("%s failure disclosure", (operation) => {
    test.each([
      [
        "transport Error",
        Object.assign(new Error("connection closed: oct_SYNTHETIC_ONLY"), {
          payload: "oct_SYNTHETIC_ONLY",
        }),
        "connection closed: [REDACTED]",
      ],
      [
        "Slack API data",
        {
          data: {
            error: "invalid_blocks oct_SYNTHETIC_ONLY",
            response_metadata: { messages: ["button too long", "Bearer synthetic.token"] },
          },
        },
        "Slack rejected the request: invalid_blocks [REDACTED]\nbutton too long\nBearer [REDACTED]",
      ],
      ["thrown string", "request timed out: oct_SYNTHETIC_ONLY", "request timed out: [REDACTED]"],
    ] as const)(
      "%s returns a clean error with actionable details",
      async (_kind, original, expected) => {
        const fail = async (): Promise<never> => {
          throw original;
        };
        const store = boundStore();
        store.confirmed("1.1");
        const pack = createSlackToolPack(
          platformOps({ postBlocks: fail, updateBlocks: fail }),
          () => ({ platformName: "slack", blockKit: store }),
        );
        pack.bindRun();
        const failure: unknown = await callableTool(onlyTool(pack))
          .execute(
            ...executeArgs({
              text: "Choose",
              buttons: BUTTONS,
              update_ts: operation === "update" ? "1.1" : undefined,
            }),
          )
          .then(
            () => undefined,
            (err: unknown) => err,
          );
        expect.assert(failure instanceof Error);
        expect.soft(failure).not.toBe(original);
        expect(failure).toHaveProperty("message", expected);
        expect(Object.keys(failure)).toEqual([]);
        expect(failure).not.toHaveProperty("cause");
        expect(failure.stack).not.toMatch(/oct_SYNTHETIC_ONLY|synthetic\.token/);
      },
    );
  });

  test("preparing a message cannot expose a transport error before dispatch", async () => {
    const { tool, ops } = boundTool({
      resolveMentions: () => {
        throw new Error("lookup failed: oct_SYNTHETIC_ONLY");
      },
    });
    await expect(
      tool.execute(...executeArgs({ text: "<@fixture>", buttons: BUTTONS })),
    ).rejects.toThrow(/^lookup failed: \[REDACTED\]$/);
    expect(ops.postBlocks).not.toHaveBeenCalled();
  });
  test("success receipts disclose only safe message references", async () => {
    const ts = "oct_SYNTHETIC_ONLY";
    const store = boundStore();
    const pack = createSlackToolPack(platformOps({ postBlocks: async () => ({ ts }) }), () => ({
      platformName: "slack",
      blockKit: store,
    }));
    pack.bindRun();
    for (const update_ts of [undefined, ts]) {
      const result = await callableTool(onlyTool(pack)).execute(
        ...executeArgs({ text: "Choose", buttons: BUTTONS, update_ts }),
      );
      expect(JSON.stringify(result.content)).not.toContain(ts);
    }
  });

  test("surfaces Slack's validation detail", async () => {
    const slackError = Object.assign(new Error("An API error occurred: invalid_blocks"), {
      data: {
        ok: false,
        error: "invalid_blocks",
        response_metadata: { messages: ["[ERROR] must be less than 76 characters"] },
      },
    });
    const { tool } = boundTool({
      postBlocks: vi.fn(async () => {
        throw slackError;
      }),
    });

    const failure = await tool
      .execute(...executeArgs({ text: "t", buttons: BUTTONS }))
      .then(() => undefined, errorMessage);

    expect(failure).toContain("invalid_blocks");
    expect(failure).toContain("must be less than 76 characters");
  });
});

function boundStore(channel = "C123", thread?: string) {
  const owned = new Set<string>();
  return {
    installation: "T1",
    channel,
    thread,
    confirmed: vi.fn((ts: string) => {
      owned.add(ts);
    }),
    owns: vi.fn((ts: string) => owned.has(ts)),
  };
}

let invocation: PlatformInvocation | undefined;

describe("slack tool pack", () => {
  test.each(["post", "update"])(
    "an unconfirmed %s cannot be repeated in this run",
    async (operation) => {
      const store = boundStore();
      store.confirmed("1.1");
      const ops = platformOps();
      const dispatch = operation === "post" ? ops.postBlocks : ops.updateBlocks;
      vi.mocked(dispatch).mockRejectedValueOnce(new Error("timeout"));
      const pack = createSlackToolPack(ops, () => ({ platformName: "slack", blockKit: store }));
      pack.bindRun();
      const tool = callableTool(onlyTool(pack));
      const send = (buttons = BUTTONS) =>
        tool.execute(
          ...executeArgs({
            text: "Choose",
            buttons,
            update_ts: operation === "update" ? "1.1" : undefined,
          }),
        );
      await expect(send()).rejects.toThrow("timeout");
      await send([{ text: "Later", value: "later" }]);
      await expect(send()).rejects.toThrow(/unconfirmed/i);
      expect(dispatch).toHaveBeenCalledTimes(2);
      pack.bindRun();
      await send();
      expect(dispatch).toHaveBeenCalledTimes(3);
    },
  );

  test("only an outstanding or unconfirmed post prevents an identical write", async () => {
    const store = boundStore();
    const ops = platformOps();
    vi.mocked(ops.postBlocks).mockRejectedValueOnce(
      new WebAPIPlatformError({ ok: false, error: "invalid_blocks" }),
    );
    const pack = createSlackToolPack(ops, () => ({ platformName: "slack", blockKit: store }));
    pack.bindRun();
    const tool = callableTool(onlyTool(pack));
    const send = () => tool.execute(...executeArgs({ text: "Choose", buttons: BUTTONS }));
    await expect(send()).rejects.toThrow("invalid_blocks");
    const pending = send();
    await expect(send()).rejects.toThrow(/unconfirmed/i);
    await pending;
    expect(ops.postBlocks).toHaveBeenCalledTimes(2);
    await send();
    expect(ops.postBlocks).toHaveBeenCalledTimes(3);
  });

  test("declares slack_blockkit as a final-response tool", () => {
    const pack = createSlackToolPack(platformOps(), () => invocation);

    expect(pack.finalResponseTools).toEqual(["slack_blockkit"]);
    expect(pack.tools.map((tool) => tool.name)).toEqual(["slack_blockkit"]);
  });

  test("posts only to the admitted store's destination and is unavailable without one", async () => {
    const ops = platformOps();
    const pack = createSlackToolPack(ops, () => invocation);
    const tool = onlyTool(pack);
    const store = boundStore("C123", "10.0");

    invocation = { platformName: "slack", blockKit: store };
    pack.bindRun();
    await callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS }));
    expect(ops.postBlocks).toHaveBeenCalledWith(store, expect.objectContaining({ text: "t" }));
    expect(store.confirmed).toHaveBeenCalledWith("1.1");

    invocation = { platformName: "slack" };
    pack.bindRun();
    await expect(
      callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS })),
    ).rejects.toThrow("only available in Slack conversations");
    for (const platformName of ["discord", "telegram"]) {
      invocation = { platformName, blockKit: store };
      pack.bindRun();
      await expect(
        callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS })),
      ).rejects.toThrow("only available in Slack conversations");
    }
    expect(ops.postBlocks).toHaveBeenCalledTimes(1);

    invocation = { platformName: "slack", blockKit: store };
    pack.bindRun();
    await callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS }));
    expect(ops.postBlocks).toHaveBeenCalledTimes(2);
  });

  test.each(["post", "update"])(
    "%s discloses fallback, blocks and controls like a final reply",
    async (operation) => {
      vi.stubEnv("OPENAI_API_KEY", "example-configured-secret");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const ops = platformOps();
      const store = boundStore();
      store.confirmed("1.1");
      const pack = createSlackToolPack(ops, () => ({ platformName: "slack", blockKit: store }));
      pack.bindRun();
      await callableTool(onlyTool(pack)).execute(
        ...executeArgs({
          text: "Answer oct_SYNTHETIC_ONLY",
          buttons: [{ text: "Use example-configured-secret", value: "run:one" }],
          menu: {
            placeholder: "Pick Bearer fixture.token",
            options: [{ text: "Open mikan_link_deadbeef", value: "open:two" }],
          },
          update_ts: operation === "update" ? "1.1" : undefined,
        }),
      );
      const calls =
        operation === "update"
          ? vi.mocked(ops.updateBlocks).mock.calls
          : vi.mocked(ops.postBlocks).mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toMatchObject({
        text: "Answer [REDACTED]",
        blocks: [
          { type: "markdown", text: "Answer [REDACTED]" },
          {
            type: "actions",
            elements: [
              { text: { text: "Use [SECRET:OPENAI_API_KEY]" }, value: "run:one" },
              {
                placeholder: { text: "Pick Bearer [REDACTED]" },
                options: [{ text: { text: "Open [link]" }, value: "open:two" }],
              },
            ],
          },
        ],
      });
      expect(JSON.stringify(calls[0]![1])).not.toMatch(
        /oct_SYNTHETIC_ONLY|example-configured-secret|fixture\.token|mikan_link_deadbeef/,
      );
    },
  );

  test.each(["post", "update"])(
    "%s refuses a sensitive action value before sending, without echoing it",
    async (operation) => {
      const ops = platformOps(),
        store = boundStore();
      store.confirmed("1.1");
      const pack = createSlackToolPack(ops, () => ({ platformName: "slack", blockKit: store }));
      pack.bindRun();
      const secret = "oct_SYNTHETIC_ONLY";
      for (const control of [
        { buttons: [{ text: "Choose", value: secret }] },
        { menu: { placeholder: "Pick", options: [{ text: "Choose", value: secret }] } },
      ]) {
        const result = await callableTool(onlyTool(pack))
          .execute(
            ...executeArgs({
              text: "Choose",
              ...control,
              update_ts: operation === "update" ? "1.1" : undefined,
            }),
          )
          .then(() => "", errorMessage);
        expect.soft(result).toMatch(/sensitive.*value/i);
        expect.soft(result).not.toContain(secret);
      }
      expect(ops.postBlocks).not.toHaveBeenCalled();
      expect(ops.updateBlocks).not.toHaveBeenCalled();
    },
  );

  test("bindRun's signature accepts no arguments", () => {
    expectTypeOf<PlatformToolPack["bindRun"]>().parameters.toEqualTypeOf<[]>();
  });

  test("bindRun takes no selector; only the admitted invocation activates the tool", async () => {
    const ops = platformOps();
    const pack = createSlackToolPack(ops, () => invocation);
    const tool = onlyTool(pack);
    const bind = pack.bindRun as (selector: unknown) => void;
    invocation = undefined;
    bind({ platformName: "slack", blockKit: boundStore() });
    await expect(
      callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS })),
    ).rejects.toThrow("only available in Slack conversations");
    invocation = { platformName: "slack", blockKit: boundStore() };
    bind({ platformName: "slack", blockKit: boundStore("C666") });
    await expect(
      callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS })),
    ).rejects.toThrow("only available in Slack conversations");
    expect(ops.postBlocks).not.toHaveBeenCalled();
  });

  test("updates only messages the admitted store owns", async () => {
    const ops = platformOps({ postBlocks: vi.fn(async () => ({ ts: "owned-message" })) });
    const pack = createSlackToolPack(ops, () => invocation);
    const tool = onlyTool(pack);
    const store = boundStore();
    invocation = { platformName: "slack", blockKit: store };
    pack.bindRun();

    await expect(
      callableTool(tool).execute(...executeArgs({ text: "t", update_ts: "foreign-message" })),
    ).rejects.toThrow("can only update messages posted by this tool");

    await callableTool(tool).execute(...executeArgs({ text: "t", buttons: BUTTONS }));
    await callableTool(tool).execute(
      ...executeArgs({ text: "updated", update_ts: "owned-message" }),
    );
    expect(ops.updateBlocks).toHaveBeenCalledWith(
      store,
      expect.objectContaining({ ts: "owned-message", text: "updated" }),
    );

    invocation = {
      platformName: "slack",
      blockKit: boundStore("C123", "new-thread"),
    };
    pack.bindRun();
    await expect(
      callableTool(tool).execute(...executeArgs({ text: "t", update_ts: "owned-message" })),
    ).rejects.toThrow("can only update messages posted by this tool");
  });
});
