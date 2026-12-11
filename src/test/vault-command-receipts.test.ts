import { expect, test } from "vitest";
import { vaultCommandReceipts } from "../runtime/vault-command-receipts.js";

test("only the actual receipt can enroll and receive the link, even for two genuine owner DMs", async () => {
  const a = {},
    b = {};
  const replies: string[] = [];
  const inputs = new Map([
    [a, "one"],
    [b, "two"],
  ]);
  let swapped = false;
  let listener!: (actual: object) => Promise<void>;
  const office = (user: string) => ({ platform: "slack", conversationId: `dm-${user}` });
  const kernel = vaultCommandReceipts({
    install(receive) {
      listener = receive;
    },
    delivery(actual) {
      const user = inputs.get(actual);
      return user
        ? {
            thread: null,
            command: "enroll",
            family: "example",
            reply: async (link: string) => {
              replies.push(`${user}:${link}`);
            },
          }
        : undefined;
    },
    evidence(actual) {
      const user = inputs.get(actual);
      return user
        ? {
            office: office(user),
            origin: "own_message",
            kind: "direct",
            occurrence: user,
            peer: user,
            user,
            installation: "acme",
          }
        : undefined;
    },
    attestDM(actual) {
      return swapped ? b : actual;
    },
    bindAdmission(actual) {
      return { admits: (candidate: object) => candidate === actual };
    },
    causeOwner(cause) {
      const user = inputs.get(cause);
      return user ? { platform: "slack", installation: "acme", user } : undefined;
    },
    causeOffice(cause) {
      return office(inputs.get(cause)!);
    },
  });
  let retained: object | undefined;
  kernel.installReceipt(async (actual) => {
    retained = actual;
    return kernel.readReceipt(actual)?.person.user;
  });
  await listener(a);
  expect(kernel.readReceipt(retained!)).toBeUndefined();
  swapped = true;
  await listener(a);
  await listener(b);
  expect(replies).toEqual(["one:one", "two:two"]);
});
