import { describe, expect, test } from "vitest";
import type {
  BoundHostRecord,
  EdgeFacts,
  HostFacts,
  VerifiedInteraction,
} from "../identity/types.js";
import { identityFixture } from "./identity-fixture.js";
import { createOfficeAddress } from "../office/index.js";
import { isProductionFile, readRepositoryFile, scanSourceTree } from "./source-scan.js";

const DM = createOfficeAddress("slack", "D1");
const OTHER_DM = createOfficeAddress("slack", "D2");
const CHANNEL = createOfficeAddress("slack", "C1");

const fixture = identityFixture;

describe("Identity: verified interaction in, cause out", () => {
  test("the DM owner's own message is personal work for that owner and DM", () => {
    const { identity, interaction } = fixture();
    const cause = identity.attestDM(interaction());
    expect(identity.isPersonal(cause)).toBe(true);
    expect(identity.causeOffice(cause)).toEqual(DM);
    expect(identity.samePerson(identity.causeOwner(cause)!, identity.personOf(interaction()))).toBe(
      true,
    );
  });

  test.each([
    ["a channel message", { office: CHANNEL, kind: "shared" as const, peer: null }],
    ["a message whose sender is not the DM's peer", { user: "U2" }],
    ["a DM without a verified peer", { peer: null }],
    ["an app item", { origin: "app" as const }],
    ["a history item", { origin: "history" as const }],
    ["a platform action", { origin: "platform_action" as const }],
    ["the owner's own button, until commit 5 consumes it", { origin: "owner_action" as const }],
  ])("%s is not personal work", (_case, facts) => {
    const { identity, interaction } = fixture();
    const cause = identity.attestDM(interaction(facts));
    expect(identity.isPersonal(cause)).toBe(false);
    expect(identity.causeOwner(cause)).toBeUndefined();
  });

  test("the same native user on another installation or platform is another person", () => {
    const { identity, interaction } = fixture();
    const owner = identity.personOf(interaction());
    const otherInstallation = identity.personOf(interaction({ installation: "T2" }));
    const otherPlatform = identity.personOf(
      interaction({ office: createOfficeAddress("discord", "D1") }),
    );
    expect(identity.samePerson(owner, otherInstallation)).toBe(false);
    expect(identity.samePerson(owner, otherPlatform)).toBe(false);
  });

  test("a structural, copied, or spread handle is rejected outright", () => {
    const { identity, interaction } = fixture();
    const genuine = interaction();
    for (const forged of [
      Object.freeze({}) as VerifiedInteraction,
      { ...genuine } as VerifiedInteraction,
      structuredClone(genuine),
    ]) {
      expect(() => identity.attestDM(forged)).toThrow();
      expect(() => identity.personOf(forged)).toThrow();
    }
  });

  test("a cause or person from another Identity instance is rejected", () => {
    const first = fixture();
    const second = fixture();
    const cause = first.identity.attestDM(first.interaction());
    const person = first.identity.personOf(first.interaction());
    expect(() => second.identity.isPersonal(cause)).toThrow();
    expect(() => second.identity.persistenceFor(cause)).toThrow();
    expect(() => second.identity.samePerson(person, person)).toThrow();
  });

  test("causes and persons are frozen and expose no handle or callback", () => {
    const { identity, interaction } = fixture();
    const cause = identity.attestDM(interaction());
    const person = identity.personOf(interaction());
    expect(Object.isFrozen(cause)).toBe(true);
    expect(Object.isFrozen(person)).toBe(true);
    expect(Object.values(cause).some((value) => typeof value === "function")).toBe(false);
    expect(JSON.stringify(cause)).not.toContain("U1");
  });
});

describe("Identity: admission binding", () => {
  test("an admission admits only the cause attested from its own actual occurrence", () => {
    const { identity, interaction } = fixture();
    const actual = interaction();
    const binding = identity.bindAdmission(actual);
    expect(binding.admits(identity.attestDM(actual))).toBe(true);
    const sameDmOtherTurn = identity.attestDM(interaction({ occurrence: "1700000009.000900" }));
    expect(binding.admits(sameDmOtherTurn)).toBe(false);
  });

  test("a foreign, structural, or cloned cause is not admitted", () => {
    const first = fixture();
    const second = fixture();
    const actual = first.interaction();
    const binding = first.identity.bindAdmission(actual);
    const cause = first.identity.attestDM(actual);
    expect(binding.admits(second.identity.attestDM(second.interaction()))).toBe(false);
    expect(binding.admits(structuredClone(cause))).toBe(false);
    expect(binding.admits(Object.freeze({}) as never)).toBe(false);
  });

  test("an admission cannot be bound to an unverified occurrence", () => {
    const { identity } = fixture();
    expect(() => identity.bindAdmission(Object.freeze({}) as VerifiedInteraction)).toThrow();
  });
});

describe("Identity: cause persistence and recovery", () => {
  const stored = (setup: ReturnType<typeof fixture>, facts: Partial<EdgeFacts> = {}) =>
    setup.identity.persistenceFor(setup.identity.attestDM(setup.interaction(facts))).encodeCause();
  const host = (encoded: string, facts: Partial<HostFacts> = {}): HostFacts => ({
    office: DM,
    installation: "T1",
    owner: "U1",
    peer: "U1",
    occurrence: "1700000000.000100",
    work: "turn-1",
    stored: encoded,
    ...facts,
  });

  test("the host record of the original turn restores the same owner and DM", () => {
    const setup = fixture();
    const cause = setup.identity.recoveryFor(setup.record(host(stored(setup)))).restoreCause();
    expect(setup.identity.isPersonal(cause)).toBe(true);
    expect(setup.identity.causeOffice(cause)).toEqual(DM);
  });

  test("a record and office substituted together do not restore personal work", () => {
    const setup = fixture();
    const record = setup.record(host(stored(setup), { office: OTHER_DM }));
    expect(() => setup.identity.recoveryFor(record).restoreCause()).toThrow();
  });

  test("a stored cause replayed into another work item of the same DM is rejected", () => {
    const setup = fixture();
    const record = setup.record(
      host(stored(setup), { work: "turn-2", occurrence: "1700000001.000200" }),
    );
    expect(() => setup.identity.recoveryFor(record).restoreCause()).toThrow();
  });

  test.each([
    ["owner", { owner: "U2" }],
    ["installation", { installation: "T2" }],
    ["peer", { peer: "U2" }],
  ])("a host record whose %s does not match the stored cause is rejected", (_case, facts) => {
    const setup = fixture();
    const record = setup.record(host(stored(setup), facts));
    expect(() => setup.identity.recoveryFor(record).restoreCause()).toThrow();
  });

  test("an unissued record, or a copy of an encoded cause, is rejected", () => {
    const setup = fixture();
    const encoded = stored(setup);
    expect(() => setup.identity.recoveryFor(Object.freeze({}) as BoundHostRecord)).toThrow();
    expect(() => Reflect.apply(setup.identity.recoveryFor, undefined, [encoded])).toThrow();
    expect(() =>
      setup.identity.recoveryFor(JSON.parse(JSON.stringify(setup.record(host(encoded))))),
    ).toThrow();
  });

  test("a stored nonpersonal cause restores as nonpersonal", () => {
    const setup = fixture();
    const encoded = stored(setup, { origin: "platform_action" });
    const cause = setup.identity.recoveryFor(setup.record(host(encoded))).restoreCause();
    expect(setup.identity.isPersonal(cause)).toBe(false);
  });

  test("a legacy run-cause entry restores no personal authority", () => {
    const setup = fixture();
    const legacy = JSON.stringify({ userId: "U1", authority: "own_message" });
    const cause = setup.identity.recoveryFor(setup.record(host(legacy))).restoreCause();
    expect(setup.identity.isPersonal(cause)).toBe(false);
  });
});

describe("no channel-to-DM lookup and no stray person constructors", () => {
  test("no production code looks up or carries a sender's DM", () => {
    const offenders = scanSourceTree()
      .filter((source) => isProductionFile(source.file))
      .filter((source) =>
        /directConversationIdOf|senderDirectConversationId/.test(readRepositoryFile(source.file)),
      )
      .map((source) => source.file);
    expect(offenders).toEqual([]);
  });
});
