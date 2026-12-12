import { buildGithubConversationId } from "./index.js";
import { pinOfficeChat } from "./chat-file.js";
import type { GithubConversationRef, OfficeAddress, Workspace } from "./types.js";

interface GithubReceipt {
  installation: string;
  ref: GithubConversationRef;
  ts: string;
  text: string;
  user: string;
  date: string;
  bodyEvent: boolean;
  firstContact: boolean;
  skipLog: boolean;
  fetchBody(): Promise<{
    number: number;
    repository_url?: string;
    title: string;
    body: string | null;
    user: { login: string };
  }>;
}
type Binding = (office: OfficeAddress, installation: string) => (() => boolean) | undefined;
export function githubIntake(workspace: Workspace, bind: Binding) {
  return <H extends object>(lookup: (actual: H) => GithubReceipt | undefined) => {
    const spent = new WeakSet<H>();
    return async (actual: H) => {
      const receipt = lookup(actual);
      if (!receipt || spent.has(actual)) return false;
      spent.add(actual);
      const { ref, installation, ts, date, user, text } = receipt;
      const address = {
        platform: "github",
        conversationId: buildGithubConversationId(ref),
      } as const;
      const current = bind(address, installation);
      if (!current) return false;
      if (receipt.skipLog) return current();
      const office = workspace.office(address);
      office.ensure();
      const file = pinOfficeChat(workspace.root, address);
      const live = () => current() && lookup(actual) === receipt;
      try {
        if (!live()) return false;
        let header: string | undefined;
        if (receipt.firstContact && !file.read().trim()) {
          const issue = await receipt.fetchBody().catch(() => undefined);
          if (!live()) return false;
          const path =
            issue?.repository_url && URL.parse(issue.repository_url)?.pathname.toLowerCase();
          if (
            issue &&
            issue.number === ref.number &&
            path === `/repos/${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}` &&
            !file.read().trim()
          ) {
            header = JSON.stringify({
              date: new Date(
                (Number.isFinite(Date.parse(date)) ? Date.parse(date) : Date.now()) - 1_000,
              ).toISOString(),
              ts: "issue",
              user: issue.user.login,
              userName: issue.user.login,
              text: `# ${issue.title}\n\n${issue.body ?? ""}`.trim(),
              attachments: [],
              isMessagingBot: false,
            });
          }
        }
        const comment = receipt.bodyEvent
          ? undefined
          : JSON.stringify({
              date,
              ts,
              user,
              userName: user,
              text,
              attachments: [],
              isMessagingBot: false,
            });
        const lines = [header, comment].filter((value) => value !== undefined);
        if (lines.length) file.append(lines.join("\n") + "\n");
        return true;
      } finally {
        file.close();
      }
    };
  };
}
