const resource =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?\/repositories\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isGarRepositoryName(name: string): boolean {
  return resource.test(name);
}
