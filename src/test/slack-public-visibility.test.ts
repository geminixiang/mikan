import { expect, test, vi } from "vitest";
import { slackPublicVisibility } from "../adapters/slack/public-visibility.js";

function transport() {
  const channel = {
    id: "C1",
    context_team_id: "T1",
    is_channel: true,
    is_member: true,
    is_private: false,
  };
  const info = vi.fn(async (_input: { channel: string }) => ({ ok: true, channel }));
  const auth = vi.fn(async () => ({ ok: true, team_id: "T1", user_id: "Ubot" }));
  return {
    channel,
    auth,
    info,
    connect: () => slackPublicVisibility({ auth: { test: auth }, conversations: { info } }),
  };
}

test("only a positive lookup of the installed Slack channel authorizes capture and publication", async () => {
  const { info, connect } = transport();
  const verifier = await connect();
  expect(await verifier.capture("T2", "C1")).toBeUndefined();
  expect(info).not.toHaveBeenCalled();
  const capture = await verifier.capture("T1", "C1");
  if (!capture || capture === "excluded") throw Error("Expected capture");
  expect(await capture.publishable()).toBe(true);
  expect(info.mock.calls).toEqual([[{ channel: "C1" }], [{ channel: "C1" }]]);
});

test("channel kinds come only from the matching installation list and expire on changes", async () => {
  const { auth, info } = transport();
  const web = { auth: { test: auth }, conversations: { info } };
  const channels = new Map([["C1", { id: "C1", name: "public", isPrivate: false }]]);
  const wrong = await slackPublicVisibility(web, { installation: "other", channels });
  expect(wrong.listedKind("C1")).toBeUndefined();
  const verifier = await slackPublicVisibility(web, { installation: "T1", channels });
  verifier.connection(true);
  expect(verifier.listedKind("C1")).toBe("public_channel");
  expect(verifier.listedKind("D-unknown")).toBeUndefined();
  verifier.invalidate();
  expect(verifier.listedKind("C1")).toBeUndefined();
});

test("a membership change during capture invalidates even after the source is public again", async () => {
  const { connect } = transport();
  const verifier = await connect();
  const capture = await verifier.capture("T1", "C1");
  verifier.invalidate();
  if (!capture || capture === "excluded") throw Error("Expected capture");
  expect(await capture.publishable()).toBe(false);
  const next = await verifier.capture("T1", "C1");
  if (!next || next === "excluded") throw Error("Expected fresh capture");
  expect(await next.publishable()).toBe(true);
});

test("wrong channel, private channel, wrong team, absent membership and API errors deny publication", async () => {
  const { channel, info, connect } = transport();
  const verifier = await connect();
  for (const override of [
    { id: "C2" },
    { is_private: true },
    { context_team_id: "T2" },
    { is_member: false },
  ]) {
    const capture = await verifier.capture("T1", "C1");
    info.mockResolvedValueOnce({ ok: true, channel: { ...channel, ...override } });
    if (!capture || capture === "excluded") throw Error("Expected capture");
    expect(await capture.publishable()).toBe(false);
  }
  info.mockRejectedValueOnce(new Error("unavailable"));
  expect(await verifier.capture("T1", "C1")).toBeUndefined();
});
