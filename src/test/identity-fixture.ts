import { createIdentity } from "../identity/index.js";
import type {
  BoundHostRecord,
  EdgeFacts,
  HostFacts,
  Person,
  VerifiedInteraction,
} from "../identity/types.js";
import { createOfficeAddress } from "../office/index.js";
import type { PlatformName } from "../office/types.js";

export function identityFixture() {
  const interactions = new Map<VerifiedInteraction, EdgeFacts>();
  const records = new Map<BoundHostRecord, HostFacts>();
  const identity = createIdentity({
    evidence: (handle) => interactions.get(handle),
    hostRecords: (handle) => records.get(handle),
    clock: () => 1_700_000_000_000,
  });
  const interaction = (facts: Partial<EdgeFacts> = {}): VerifiedInteraction => {
    const handle = Object.freeze({}) as VerifiedInteraction;
    interactions.set(
      handle,
      Object.freeze({
        office: createOfficeAddress("slack", "D1"),
        installation: "T1",
        user: "U1",
        peer: "U1",
        kind: "direct",
        occurrence: "1700000000.000100",
        origin: "own_message",
        ...facts,
      }),
    );
    return handle;
  };
  const record = (facts: HostFacts): BoundHostRecord => {
    const handle = Object.freeze({}) as BoundHostRecord;
    records.set(handle, Object.freeze(facts));
    return handle;
  };
  const person = (platform: PlatformName, user: string, installation = "T1"): Person =>
    identity.personOf(
      interaction({ office: createOfficeAddress(platform, "D1"), user, installation, peer: user }),
    );
  return {
    identity,
    interaction,
    record,
    person,
    evidence: (handle: VerifiedInteraction) => interactions.get(handle),
  };
}
