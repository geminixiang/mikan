import * as disk from "../infrastructure/directory-descriptor.js";
import { fstatSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWritePrivateFile } from "../file-guards.js";
import {
  OfficeRegistry,
  isPlatformName,
  listRegisteredOffices,
  officeKey,
  workspaceFiles,
} from "./index.js";
import { SLACK_SLASH_SUBTYPE } from "./types.js";
import type { Workspace, OfficeAddress, BindInstallation, ConversationKind } from "./types.js";
import { storedOfficeRecords } from "./scope.js";
import { bindSchedulePublication, type scheduleDirectory } from "./registered-file.js";
import { nativeIntake } from "./native-intake.js";
import { nativeReceiptOffice } from "./native-receipt-office.js";
import { githubIntake } from "./github-intake.js";
import { slackIntakeChat } from "./intake-chat.js";
import { chatRows, pinOfficeChat } from "./chat-file.js";
import type { DirectFacts, GithubParticipationReceipt, SlackHistoryListing } from "./types.js";

interface PublicFacts {
  kind: ConversationKind;
  platform: string;
  conversation: string;
  installation: string;
  nativeId?: string;
}
interface Binding {
  kind: ConversationKind;
  office: OfficeAddress;
  installation: string;
}
function readBinding(path: string, key: string): Binding | undefined {
  return disk.withReaderIfPresent(join(path, key), (reader) => {
    const stat = fstatSync(reader);
    if (stat.size > 4096 || !disk.safeStateFile(stat, 0o077))
      throw new Error("Unsafe Office installation record");
    const record: Binding = JSON.parse(readFileSync(reader, "utf8"));
    if (officeKey(record.office) !== key || !record.installation.trim())
      throw new Error("Foreign Office installation record");
    return record;
  });
}
function bindFirst(path: string, key: string, record: Binding) {
  if (record.office.platform === "github") return false;
  if (!readBinding(path, key)) {
    disk.createIfMissing(() =>
      atomicWritePrivateFile(join(path, key), JSON.stringify(record), true),
    );
  }
  const saved = readBinding(path, key);
  return saved?.kind === record.kind && saved.installation === record.installation;
}
function ingressOffice(facts: DirectFacts | PublicFacts | undefined) {
  if (!facts?.installation.trim()) return undefined;
  const direct = "office" in facts;
  if (
    direct &&
    (facts.kind !== "direct" ||
      !(
        facts.origin === "own_message" ||
        (facts.origin === "human_file" && facts.office.platform === "slack") ||
        (facts.origin === "owner_action" &&
          facts.click?.channel === facts.office.conversationId &&
          facts.click.message &&
          facts.click.actionId &&
          facts.click.value)
      ) ||
      !facts.peer ||
      facts.peer !== facts.user)
  )
    return undefined;
  if (!(direct ? facts.occurrence : facts.nativeId)?.trim()) return undefined;
  const platform = direct ? facts.office.platform : facts.platform;
  if (!isPlatformName(platform)) return undefined;
  return { platform, conversationId: direct ? facts.office.conversationId : facts.conversation };
}
function pinRegistry(registry: string) {
  mkdirSync(registry, { mode: 0o700, recursive: true });
  const original = lstatSync(registry);
  if (!disk.safeStateEntry(original, "directory", 0o077))
    throw new Error("Unsafe Office installation registry");
  return () => {
    const now = lstatSync(registry);
    if (!now.isDirectory() || !disk.sameBinding(now, original))
      throw new Error("Stale office installation registry");
  };
}

function githubRecord(stateDir: string, office: OfficeAddress) {
  return listRegisteredOffices(stateDir).find(
    (r) => r.platform === "github" && r.conversationId === office.conversationId,
  );
}
function githubParticipation(workspace: Workspace, check: () => void) {
  const { stateDir } = workspace;
  return <H extends object>(lookup: (receipt: H) => GithubParticipationReceipt | undefined) =>
    function inspect(receipt: H) {
      const facts = lookup(receipt);
      if (arguments.length !== 1 || !facts?.installation) return;
      check();
      const office = { platform: "github" as const, conversationId: facts.conversation };
      const id = Number(facts.installation);
      if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== facts.installation) return;
      const existing = githubRecord(stateDir, office);
      if (existing?.login && existing.installation !== id) return;
      return Object.freeze({
        participating: existing?.installation === id,
        admit() {
          if (arguments.length || lookup(receipt) !== facts) return false;
          check();
          if (facts.control) {
            const row = githubRecord(stateDir, office);
            return !row?.login || row.installation === id;
          }
          return OfficeRegistry.writable(stateDir, workspaceFiles(workspace).registry).bindGithub(
            office,
            id,
            facts.login,
          );
        },
      });
    };
}
function officeHistory(workspace: Workspace, registry: string, check: () => void) {
  function historyHandles(source: () => SlackHistoryListing | undefined, joined: boolean) {
    return async function* () {
      const listing = source();
      if (!listing?.installation) return;
      for (const channel of listing.channels) {
        const address = { platform: "slack", conversationId: channel.id } as const;
        const key = officeKey(address);
        function matches() {
          check();
          const binding = readBinding(registry, key);
          return binding?.installation === listing?.installation && binding?.kind === channel.kind;
        }
        if (joined) {
          check();
          if (
            !bindFirst(registry, key, {
              office: address,
              installation: listing.installation,
              kind: channel.kind,
            })
          )
            continue;
          workspace.office(address).ensure();
        }
        if (!matches()) continue;
        const file = pinOfficeChat(workspace, address);
        let active = true;
        try {
          yield Object.freeze({
            async appendFetched() {
              if (arguments.length || !active || !matches())
                throw new Error("Invalid history operation");
              active = false;
              const lines = await channel.fetch();
              if (!matches()) throw new Error("Stale history binding");
              const seen = new Set<string>();
              for (const { ts, subtype } of chatRows(file))
                if (typeof ts === "string" && subtype !== SLACK_SLASH_SUBTYPE) seen.add(ts);
              let count = 0;
              for (const entry of lines) {
                if (!entry.ts || seen.has(entry.ts)) continue;
                file.append(`${JSON.stringify(entry)}\n`);
                seen.add(entry.ts);
                count++;
              }
              return count;
            },
          });
        } finally {
          active = false;
          file.close();
        }
      }
    };
  }
  return {
    installHistory: (source: () => SlackHistoryListing | undefined) =>
      historyHandles(source, false),
    installJoinedHistory: (source: () => SlackHistoryListing | undefined) =>
      historyHandles(source, true),
  };
}

import { slackReplyTransport } from "./slack-reply.js";
export function officeInstallations(
  workspace: Workspace,
  install: Parameters<typeof storedOfficeRecords>[1],
  project?: (address: OfficeAddress) => boolean,
) {
  const registry = join(workspace.stateDir, "office-installations");
  const check = pinRegistry(registry);
  function githubBound(office: OfficeAddress, installation: string) {
    const id = githubRecord(workspace.stateDir, office)?.installation;
    return id !== undefined && String(id) === installation;
  }
  function matches(key: string, installation: string, kind: ConversationKind) {
    const saved = readBinding(registry, key);
    return saved?.kind === kind && saved.installation === installation;
  }
  const admit: BindInstallation = (office, installation, kind) => {
    check();
    const key = officeKey(office);
    if (!installation || !bindFirst(registry, key, { office, installation, kind }))
      return undefined;
    return () => {
      check();
      return matches(key, installation, kind);
    };
  };
  return {
    conflictsWithScheduledInstallation(office: OfficeAddress, installation: string | undefined) {
      check();
      const saved = readBinding(registry, officeKey(office));
      return saved !== undefined && saved.installation !== installation;
    },
    schedulePublications(open: typeof scheduleDirectory) {
      return bindSchedulePublication(
        workspace,
        (office, installation) => {
          check();
          return matches(officeKey(office), installation, "direct");
        },
        open,
      );
    },
    githubParticipation: githubParticipation(workspace, check),
    ...officeHistory(workspace, registry, check),
    installSlackReply: slackReplyTransport(workspace),
    installSlackIntake: slackIntakeChat(
      workspace,
      admit,
      storedOfficeRecords(workspace.stateDir, install),
      project,
    ),
    installTelegramIntake: nativeIntake("telegram", workspace, admit),
    isDiscordDirectChannel(installation: string, conversationId: string) {
      check();
      return matches(officeKey({ platform: "discord", conversationId }), installation, "direct");
    },
    installDiscordIntake: nativeIntake("discord", workspace, admit),
    installDiscordOffice: nativeReceiptOffice("discord", workspace, admit),
    installGithubIntake: githubIntake(workspace, (office, installation) => () => {
      check();
      return githubBound(office, installation);
    }),
    nativeIngress<H, F extends DirectFacts | PublicFacts>(lookup: (actual: H) => F | undefined) {
      return (actual: H) => {
        const facts = lookup(actual);
        const office = ingressOffice(facts);
        if (!office || !facts) return undefined;
        check();
        const kind = facts.kind === "direct" ? "direct" : "shared";
        const { installation } = facts;
        if ("office" in facts && facts.origin === "owner_action")
          return matches(officeKey(office), installation, "direct") ? facts : undefined;
        const accepted =
          office.platform === "github"
            ? githubBound(office, installation)
            : bindFirst(registry, officeKey(office), { office, kind, installation });
        return accepted ? facts : undefined;
      };
    },
    officeRecords: storedOfficeRecords(workspace.stateDir, install, workspace),
  };
}
