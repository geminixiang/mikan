type PlatformName = "slack" | "discord" | "telegram" | "github";
type ConversationKind = "direct" | "shared";
type OfficeAddress = Readonly<{ platform: PlatformName; conversationId: string }>;

declare const personBrand: unique symbol;
declare const ingressBrand: unique symbol;
declare const hostRecordBrand: unique symbol;
declare const causeBrand: unique symbol;

export type Person = Readonly<{
  platform: PlatformName;
  installation: string;
  user: string;
  [personBrand]: true;
}>;
export type VerifiedInteraction = Readonly<{ [ingressBrand]: true }>;
export type BoundHostRecord = Readonly<{ [hostRecordBrand]: true }>;
export type Cause = Readonly<{ [causeBrand]: true }>;
export type StoredCause = string;

export type EdgeFacts = Readonly<{
  office: Readonly<OfficeAddress>;
  installation: string;
  user: string;
  peer: string | null;
  kind: ConversationKind;
  click?: Readonly<{ channel: string; message: string; actionId: string; value: string }>;
  occurrence: string;
  origin: "own_message" | "human_file" | "owner_action" | "platform_action" | "history" | "app";
}>;

export type HostFacts = Readonly<{
  office: Readonly<OfficeAddress>;
  installation: string;
  owner: string;
  peer: string;
  occurrence: string;
  work: string;
  stored: StoredCause;
}>;

export type IdentityDeps = Readonly<{
  evidence(handle: VerifiedInteraction): EdgeFacts | undefined;
  hostRecords(handle: BoundHostRecord): HostFacts | undefined;
  clock(): number;
}>;

type AdmissionPersistence = Readonly<{ encodeCause(): StoredCause }>;
type RecoveryPersistence = Readonly<{ restoreCause(): Cause }>;
type AdmissionBinding = Readonly<{ admits(cause: Cause): boolean }>;

export type Identity = Readonly<{
  personOf(interaction: VerifiedInteraction): Person;
  attestDM(interaction: VerifiedInteraction): Cause;
  samePerson(a: Person, b: Person): boolean;
  isPersonal(cause: Cause): boolean;
  causeOwner(cause: Cause): Person | undefined;
  causeOffice(cause: Cause): Readonly<OfficeAddress>;
  persistenceFor(cause: Cause): AdmissionPersistence;
  recoveryFor(record: BoundHostRecord): RecoveryPersistence;
  bindAdmission(actual: VerifiedInteraction): AdmissionBinding;
}>;
