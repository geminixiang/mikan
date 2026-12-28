import type { OwnedFileAppend, OwnedFileRead, OwnedFileWrite } from "../infrastructure/types.js";
import type { Office } from "./types.js";

type OfficeStateFiles = OwnedFileRead & OwnedFileWrite & OwnedFileAppend;

export interface OfficeFiles {
  readonly state: OfficeStateFiles;
  readonly attachments: Pick<OwnedFileWrite, "create">;
  readonly slackBlockKit: OfficeStateFiles;
}

const officeStorage = new WeakMap<Office, OfficeFiles>();

export function bindOfficeFiles(office: Office, files: OfficeFiles) {
  if (officeStorage.has(office)) throw new Error("Office storage is already bound");
  officeStorage.set(office, Object.freeze(files));
}

export function officeFiles(office: Office) {
  const files = officeStorage.get(office);
  if (!files) throw new Error("Office storage is not bound");
  return files;
}
