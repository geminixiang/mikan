export class ProjectUnavailable extends Error {
  static readonly notice =
    "I couldn't open the SSH project for this DM. I didn't switch computers. Ask the operator to check the binding, host key and project directory.";
  constructor(options?: ErrorOptions) {
    super(ProjectUnavailable.notice, options);
  }
}
