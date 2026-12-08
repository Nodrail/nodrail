import {
  backendTestDatabase,
  createTestDatabase,
  provisionTestDatabase,
} from "../support/local-stack";

// Both backend projects name this file and Vitest runs it once for each, in
// one process: the database is made and migrated once per run, not once
// per project.
const made = Symbol.for("nodrail.backendTestDatabase");
const once = globalThis as { [made]?: Promise<void> };

export default async function setup() {
  once[made] ??= (async () => {
    const { database, appRole, own } = backendTestDatabase();
    if (own) await createTestDatabase(database, appRole);
    else await provisionTestDatabase(database, appRole);
  })();
  await once[made];
}
