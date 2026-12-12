import type { SlackWebApi } from "./types.js";

interface VisibilityTransport {
  auth: SlackWebApi["auth"];
  conversations: Pick<SlackWebApi["conversations"], "info">;
}

export async function slackPublicVisibility(web: VisibilityTransport) {
  const auth = await web.auth.test();
  if (!auth.ok || !auth.team_id || !auth.user_id)
    throw new Error("Cannot verify Slack installation");
  const installation = auth.team_id;
  let generation = 0;
  let connected = true;
  async function isPublic(channel: string) {
    try {
      const result = await web.conversations.info({ channel });
      const actual = result.channel;
      return (
        result.ok === true &&
        actual?.id === channel &&
        actual.context_team_id === installation &&
        actual.is_channel === true &&
        actual.is_private === false &&
        actual.is_member === true &&
        !actual.is_archived &&
        !actual.is_ext_shared
      );
    } catch {
      return false;
    }
  }
  return Object.freeze({
    installation,
    connection(active: boolean) {
      connected = active;
      generation++;
    },
    invalidate() {
      generation++;
    },
    async capture(expectedInstallation: string, channel: string) {
      const before = generation;
      if (
        !connected ||
        expectedInstallation !== installation ||
        !channel.trim() ||
        !(await isPublic(channel)) ||
        generation !== before
      )
        return undefined;
      return Object.freeze({
        current: () => connected && generation === before,
        publishable: async () =>
          connected && generation === before && (await isPublic(channel)) && generation === before,
      });
    },
  });
}
