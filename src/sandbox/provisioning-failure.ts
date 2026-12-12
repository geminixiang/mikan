export const computerMaintenanceNotice =
  "This conversation's computer needs maintenance by the operator before it can run. The operator has been notified.";
export class ComputerProvisioningFailure extends Error {
  constructor(options: ErrorOptions) {
    super(computerMaintenanceNotice, options);
  }
}
