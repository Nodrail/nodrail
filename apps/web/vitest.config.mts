import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const alias = {
  "@": fileURLToPath(new URL("./src", import.meta.url)),
  "server-only": fileURLToPath(new URL("./test/empty.ts", import.meta.url)),
};

/**
 * Backend files that change a shared table of the suite's database: a
 * policy, trigger or index on it takes a lock that queues every other
 * file's queries on that table, past the app's lock timeout (BUSY) or into
 * a deadlock. They run apart, one at a time, once the rest has finished.
 * A test that changes the schema itself uses a scratch database instead
 * (withScratchDatabase); one that changes the suite's own belongs here.
 */
const exclusive = [
  // The receipt scrub swaps a row security policy on four tables.
  "tests/backend/shared-fields.test.ts",
  // Triggers on nodrail.runs and nodrail.usage_alerts.
  "tests/backend/lifecycle.test.ts",
  "tests/backend/usage-alerts.test.ts",
];

const backend = {
  environment: "node",
  globalSetup: ["./tests/backend/global-setup.ts"],
  testTimeout: 20000,
} as const;

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          environment: "node",
          include: [
            "tests/**/*.test.ts",
            "../../packages/sdk/tests/client/**/*.test.ts",
            "../../packages/agent-plugins/tests/**/*.test.ts",
          ],
          exclude: ["tests/backend/**"],
        },
      },
      {
        resolve: { alias },
        test: {
          ...backend,
          name: "backend",
          include: ["tests/backend/**/*.test.ts"],
          exclude: exclusive,
        },
      },
      {
        resolve: { alias },
        test: {
          ...backend,
          name: "backend-exclusive",
          include: exclusive,
          fileParallelism: false,
          // After every other project's files, never beside them.
          sequence: { groupOrder: 1 },
        },
      },
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: "components",
          // Lets vi.mock replace Next modules such as next/script.
          server: { deps: { inline: ["next"] } },
          environment: "jsdom",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["./test/setup.ts"],
        },
      },
    ],
  },
});
