export class ComputerProvisioningFailure extends Error {
  static readonly notice =
    "This conversation's computer needs maintenance by the operator before it can run. The operator has been notified.";
  constructor(options: ErrorOptions) {
    super(ComputerProvisioningFailure.notice, options);
  }
}
