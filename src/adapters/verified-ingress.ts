import type { EdgeFacts, VerifiedInteraction } from "../identity/types.js";
import type { IngressAdmission, IngressIdentity } from "./types.js";

export class VerifiedIngress {
  private readonly issued = new WeakMap<VerifiedInteraction, EdgeFacts>();
  private readonly admissions = new WeakMap<object, IngressAdmission>();

  constructor(private readonly identity: IngressIdentity | undefined) {}

  admit(occurrence: object, facts: EdgeFacts): void {
    if (!this.identity || facts.origin !== "own_message") return;
    const handle = Object.freeze({}) as VerifiedInteraction;
    this.issued.set(
      handle,
      Object.freeze({ ...facts, office: Object.freeze({ ...facts.office }) }),
    );
    this.admissions.set(
      occurrence,
      Object.freeze({
        cause: this.identity.attestDM(handle),
        binding: this.identity.bindAdmission(handle),
      }),
    );
  }

  carry(from: object, to: object): void {
    const admission = this.admissions.get(from);
    if (!admission) return;
    this.admissions.delete(from);
    this.admissions.set(to, admission);
  }

  admissionOf(occurrence: object): IngressAdmission | undefined {
    return this.admissions.get(occurrence);
  }

  facts(handle: VerifiedInteraction): EdgeFacts | undefined {
    return this.issued.get(handle);
  }
}
