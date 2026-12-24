import type { SlackWebApi, SlackChannel } from "./types.js";

interface VisibilityTransport {
  auth: SlackWebApi["auth"];
  conversations: Pick<SlackWebApi["conversations"], "info">;
}

interface InstalledChannelList {
  installation: string | null;
  channels: ReadonlyMap<string, SlackChannel>;
}
export async function slackPublicVisibility(
  web: VisibilityTransport,
  listed?: InstalledChannelList,
) {
  const auth = await web.auth.test();
  if (!auth.ok || !auth.team_id || !auth.user_id)
    throw new Error("Cannot verify Slack installation");
  const installation = auth.team_id;
  const kinds = new Map<string, "im" | "private_channel" | "public_channel" | "external">();
  if (listed?.installation === installation)
    for (const [id, c] of listed.channels) {
      if (c.peer) kinds.set(id, "im");
      else if (c.isExternallyShared) kinds.set(id, "external");
      else if (c.isPrivate !== undefined)
        kinds.set(id, c.isPrivate ? "private_channel" : "public_channel");
    }
  let generation = 0;
  let connected = true;
  async function visibility(channel: string) {
    try {
      const result = await web.conversations.info({ channel });
      const actual = result.channel;
      if (result.ok !== true || actual?.id !== channel || actual.context_team_id !== installation)
        return "unknown";
      if (
        actual.is_private === true ||
        actual.is_member === false ||
        actual.is_archived ||
        actual.is_ext_shared
      )
        return "excluded";
      return actual.is_channel === true && actual.is_private === false && actual.is_member === true
        ? "public"
        : "unknown";
    } catch {
      return "unknown";
    }
  }
  return Object.freeze({
    installation,
    listedKind: (channel: string) =>
      connected && generation === 0 ? kinds.get(channel) : undefined,
    connection(active: boolean) {
      if (connected === active) return;
      connected = active;
      generation++;
    },
    invalidate() {
      generation++;
    },
    async capture(expectedInstallation: string, channel: string) {
      const before = generation;
      if (!connected || expectedInstallation !== installation || !channel.trim()) return undefined;
      const status = await visibility(channel);
      if (!connected || generation !== before || status === "unknown") return undefined;
      if (status === "excluded") return "excluded" as const;
      return Object.freeze({
        current: () => connected && generation === before,
        publishable: async () =>
          connected &&
          generation === before &&
          (await visibility(channel)) === "public" &&
          generation === before,
      });
    },
  });
}
