/** An error whose message is safe to show: paths and names, never values. */
export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

export function fail(message: string): never {
  throw new MigrationError(message);
}
