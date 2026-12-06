# Integrate your own harness

The engine is what enforces a team's declarations in Nodrail, the open control plane for AI coding agents: its shapes, keys, gates, limits and rules. This page shows how to embed it from TypeScript: compile rule files, decide a call, and describe tool calls the way the hooks do.

```ts
import { simulate } from "@nodrail/sdk";
import { compilePolicies } from "@nodrail/sdk/yaml";

const compiled = compilePolicies([{ name: "rules.yaml", text }]);
if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));

const { outcome, matchedRuleId, explanation } = simulate({
  document: compiled.document,
  descriptor: {
    agentId: "support-agent",
    installationId: "support-dev",
    toolKey: "github",
    operationKey: "issues.update",
    resourceKind: "repository",
    resourceId: "acme/infra",
    params: {},
  },
  now: new Date(),
});
```

`outcome` is `allow`, `deny` or `none`. Treat everything except `allow` as blocked, and give the agent the `explanation`, so it can change course or meet what a gate or budget is missing and try again.

Read `outcome` for the decision and `matchedRuleId` for the rule that matched. When no rule matches, the outcome is `none` and `matchedRuleId` is `null`.

**Level 3 preview.** Run-aware builds can also return gate results, budget results and warnings. See [Run history in the library (preview)](runs.md#library).

| Import                   | Contains                                                                                                                      | Runs on                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `@nodrail/sdk`           | Evaluator, schemas, simulator, command judging, run history types and schemas (level 3 preview), and the control-plane client | Node; a browser bundler gets the engine alone, which runs in any JavaScript runtime |
| `@nodrail/sdk/yaml`      | `compilePolicies`, `renderPolicies`, `starterPacks`, `permissionChanges`, `renderPermissionChanges`                           | Any JavaScript runtime                                                              |
| `@nodrail/sdk/simulator` | `simulate` on its own                                                                                                         | Any JavaScript runtime                                                              |
| `@nodrail/sdk/actions`   | `describeToolCall`, `describeArguments`, `redact`                                                                             | Node                                                                                |
| `@nodrail/sdk/protocol`  | Canonical digests for the Nodrail runtime protocol                                                                            | Node                                                                                |
| `@nodrail/sdk/receipts`  | `parseReceipt`                                                                                                                | Node                                                                                |
| `@nodrail/sdk/hook-runs` | Level 3 preview. `runKey`, `receiptBlock`, `agentName`, with no zod or YAML                                                   | Node                                                                                |

## Connect a custom harness

A harness can read the same rules file as another integration when both map an operation to equivalent facts. In this example the harness exposes two named operations. Each maps to a fixed command. Its tool records a call in memory so you can see whether the integration actually invoked it.

Save this policy as `rules.yaml` in an empty directory.

```yaml
- required_engine_version: 2
- rule: Inspect the working tree
  command: git status
  effect: allow
- rule: Protect untracked files
  command: git clean -fd
  effect: deny
```

Install `@nodrail/sdk` with `pnpm add @nodrail/sdk`. Save the following as `demo.mjs` alongside `rules.yaml` and run `node demo.mjs` with Node.js 22 or later.

```js
import { readFileSync } from "node:fs";
import { compilePolicies } from "@nodrail/sdk/yaml";
import { simulate } from "@nodrail/sdk";

const text = readFileSync(new URL("./rules.yaml", import.meta.url), "utf8");
const compiled = compilePolicies([{ name: "rules.yaml", text }]);
if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));

// These two harness operations have fixed mappings to simple commands.
// The sample tool records an invocation in memory.
const invoked = [];
const commands = new Map([
  ["inspect", "git status"],
  ["clean", "git clean -fd"],
]);
function invoke(operation) {
  const command = commands.get(operation);
  if (!command) throw new Error("Unknown operation");
  const { outcome } = simulate({
    document: compiled.document,
    now: new Date(),
    descriptor: {
      agentId: "example-agent",
      installationId: "local-example",
      toolKey: "shell",
      operationKey: "command.run",
      resourceKind: "command",
      resourceId: command,
      params: {},
    },
  });
  if (outcome === "allow") invoked.push(operation);
  return outcome;
}
console.log(invoke("inspect"), invoke("clean"), invoked);
```

The decisions are `allow` and `deny`. Only `inspect` appears in the invocation list. This example exercises a custom wrapper using an in-memory tool. In a real adapter, derive the descriptor from the exact call you will execute and preserve the arguments and resource through invocation. For arbitrary shell input use the documented action-mapping helpers, which also handle compound commands. Block `deny`, `none`, invalid input and evaluation errors. Run-dependent gates and budgets also need the appropriate history.

[Compare integrations](https://nodrail.com/integrations) · [Evaluator test cases](https://github.com/Nodrail/nodrail/blob/main/packages/sdk/tests/fixtures/conformance-v1.json)

## Rule files

`compilePolicies` takes files in load order and returns `{ ok: true, document, rules, warnings }` or `{ ok: false, issues, warnings }`. Each issue has `file`, `line`, `column` and `message`. The line and column (from 1) are where the problem is written: an unknown key at that key, a bad value at that value, a duplicate at its name or `id`, and anything missing at the entry it belongs to, so an editor can underline it. `renderPolicies` turns a document back into YAML.

## Describing calls

```ts
import { describeToolCall } from "@nodrail/sdk/actions";

const action = describeToolCall("Bash", { command: "git status" });
// { tool: "shell", operation: "command.run", resource: { kind: "command", id: "git status" }, ... }
```

It returns `null` for a call it can't describe, which you should treat as blocked.

Its optional fourth argument names the host whose hook asks. Codex's own agent tools (`spawn_agent`, `send_input`, `wait_agent` and the rest, bare or in Codex's `collaboration` or `multi_agent_v<n>` namespace) are read as `codex` calls only with `"codex"` there: `describeToolCall("spawn_agent", input, cwd, "codex")`. Without it, such a name is described as any other tool.

## OTLP exports

The control plane reads OpenTelemetry exports with the same decoders, which the main entry exports: `decodeSpans` for traces, `decodeMetrics` for metrics (sum and gauge points, with their temporality) and `decodeLogs` for log records. Each takes the request body as a `Uint8Array` and its content type, `application/x-protobuf` or `application/json`, and throws on a body it can't read. `sessionRef(sessionId)` gives the hash Nodrail names a session by off the machine: the first 32 hex characters of its SHA-256.

```ts
import { decodeMetrics, sessionRef } from "@nodrail/sdk";

const exports = decodeMetrics(body, "application/x-protobuf");
const session = sessionRef("4f1c…");
```

## Behavior

- The simulator needs an explicit clock, and rejects an invalid clock, malformed input and parameters that aren't plain JSON.
- Evaluating never invokes a tool or changes anything.
- Agent and installation names are whatever the caller declares. They are not authenticated.

## Versioning

The package follows semantic versioning. The rule file format and the compiled policy document are versioned separately: rule files ask for an engine level with `required_engine_version` (levels 3 to 7 are in preview; 7 adds requirements with only `where` and receipts with no verdict role), and documents are `version: 1`, `version: 2` when they have gates or budgets, and up to `version: 5` when they use loop guards, run limits, path locks or telemetry budgets (engine level 6). See [Run-history versions (preview)](runs.md#versions). [`tests/fixtures/conformance-v1.json`](https://github.com/Nodrail/nodrail/blob/main/packages/sdk/tests/fixtures/conformance-v1.json) holds test vectors for anyone building a compatible evaluator.
