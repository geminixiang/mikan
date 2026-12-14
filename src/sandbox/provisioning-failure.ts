export class ComputerProvisioningFailure extends Error {
  static readonly notice =
    "This conversation's computer needs maintenance by the operator before it can run. Tell the operator which platform you used and when this happened.";
  constructor(options: ErrorOptions) {
    super(ComputerProvisioningFailure.notice, options);
  }
}
