import type { ActionsBlock, Button, SectionBlock } from "@slack/types";

export function plainSection(text: string): SectionBlock {
  return { type: "section", text: { type: "plain_text", text } };
}

export function plainButton(
  text: string,
  action_id: string,
  attributes: Pick<Button, "value" | "url" | "style">,
): Button {
  return { type: "button", text: { type: "plain_text", text }, action_id, ...attributes };
}

export function actionsBlock(...elements: Button[]): ActionsBlock {
  return { type: "actions", elements };
}

export function interactiveCard(
  { channel, thread }: { channel: string; thread: string | null },
  text: string,
  prompt: string,
  ...buttons: Button[]
) {
  return {
    channel,
    thread_ts: thread ?? undefined,
    text,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [plainSection(prompt), actionsBlock(...buttons)],
  };
}
