// A committed folder connected to a control plane as `nodrail apply` leaves
// it: the manifest, the lock and the hook's connect.json, for hook tests.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Connects `repo`, whose rules are `rules`, and answers where the hook reads it. */
export function connectFolder(
  repo: string,
  rules: string,
  enforce: "on" | "watch" = "on",
) {
  const digest = sha256(rules);
  const workspace = "a".repeat(64);
  const destination = {
    url: "https://nodrail.example",
    decide: "cloud",
    enforce,
    workspace: "acme",
    environment: "development",
    credential: { fromEnv: "HOST_TOKEN" },
  };
  const manifest = stringify({ connect: destination });
  writeFileSync(join(repo, "nodrail.yaml"), manifest);
  writeFileSync(
    join(repo, "nodrail.lock.yaml"),
    stringify({
      manifest: { sha256: sha256(manifest) },
      effective: { sha256: digest },
      workspace: { sha256: workspace },
    }),
  );
  const config = join(repo, ".git", "connect.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...destination,
      lock: "../nodrail.lock.yaml",
      workspace_revision: workspace,
      policy_digest: digest,
    }),
  );
  return { config, digest, workspace, destination };
}
