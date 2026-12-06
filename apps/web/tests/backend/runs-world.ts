import { randomBytes, randomUUID } from "node:crypto";
import type { ActionStatus } from "@nodrail/sdk/protocol";
import { expect } from "vitest";
import {
  withRuntime,
  withWorkspace,
  type RuntimeContext,
  type RuntimeScope,
} from "@/server/db/context";
import {
  applyPolicyFile,
  previewPolicyFile,
} from "@/server/modules/policies/rule-files";
import { requestPermit, submitAction } from "@/server/modules/runtime";
import { recordStep } from "@/server/modules/runs/steps";
import {
  createAgent,
  createWorkspace,
  issueToken,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

export const ENV = "development";

export const RULES = `- required_engine_version: 3

- list: builders
  items: [dev, infra]

- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow

- gate: Review before the pull request
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: exact, value: github }
  requires:
    - { agent: qa, verdict: pass, since: { list: builders } }
    - { agent: reviewer, verdict: [ship, ship_with_debt], since: { list: builders } }
  otherwise: deny

- gate: QA before a deploy
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: exact, value: deploy }
  requires:
    - { agent: qa, verdict: pass }
  otherwise: deny

- budget: Builder step
  step_agent: dev
  per: step
  tool_calls: 2
  otherwise: deny
`;

export async function publish(w: TestWorkspace, text = RULES) {
  return withWorkspace(w.owner, w.id, async (context) => {
    const preview = await previewPolicyFile(context, ENV, text);
    expect(preview.issues).toEqual([]);
    return applyPolicyFile(context, ENV, text, {
      revision: preview.policyRevision,
      fileDigest: preview.fileDigest,
    });
  });
}

/** A workspace with an agent's token and the rules above published. */
export async function rig() {
  const { w, token } = await workspaceWithToken();
  await publish(w);
  return { w, token };
}

export const call = <T>(
  token: string,
  scope: RuntimeScope,
  run: (context: RuntimeContext) => Promise<T>,
) => withRuntime(token, scope, run);

/** Asks for a submitted call's permit, with a fresh nonce. */
export const permit = (token: string, action: ActionStatus) =>
  call(token, "permits:request", (context) =>
    requestPermit(context, action.action_id, {
      action_digest: action.action_digest,
      nonce: randomBytes(16).toString("hex"),
    }),
  );

export type Run = { key: string; step?: { id: string; agent: string } };

/** The main agent, or a step, starting a subagent. */
export const dispatch = (token: string, target: string, run?: Run) =>
  call(token, "actions:submit", (context) =>
    submitAction(context, randomUUID(), {
      tool: "claude-code",
      operation: "agent",
      resource: { kind: "agent", id: target },
      params: { subagent_type: target },
      ...(run ? { run } : {}),
    }),
  );

export const step = (token: string, body: object) =>
  call(token, "actions:submit", (context) => recordStep(context, body));

/** A whole step: started, then finished with this verdict and spend. */
export async function work(
  token: string,
  key: string,
  agent: string,
  verdict?: string,
  spend?: { usd: number; tokens: number },
) {
  const id = `${agent}-${randomUUID().slice(0, 8)}`;
  const usage = spend ? `\nusd: ${spend.usd}\ntokens: ${spend.tokens}` : "";
  await step(token, { run: { key }, step: { id, agent }, event: "started" });
  await step(token, {
    run: { key },
    step: { id, agent },
    event: "finished",
    ...(verdict
      ? {
          receipt: {
            text: `\`\`\`nodrail-receipt\nverdict: ${verdict}${usage}\n\`\`\``,
          },
        }
      : {}),
  });
  return id;
}

/** Two runs a gate holds (a deploy and a pull request), and one quiet run. */
export async function runsWorkspace() {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  const other = await createAgent(w, "other");
  await publish(w);
  const token = await issueToken(w, bot);
  await work(token, "feat/held", "dev", "done");
  await dispatch(token, "deploy", { key: "feat/held" });
  await work(token, "feat/waiting", "qa", "fail");
  await dispatch(token, "github", { key: "feat/waiting" });
  await work(token, "feat/quiet", "qa", "pass");
  return { w, bot, other, token };
}

export const expectCode = async (
  pending: Promise<{ code: string }>,
  code: string,
) => expect((await pending).code).toBe(code);

/** The five runs of the report fixture, driven through the API in order. */
export async function seedFixture(w: TestWorkspace, token: string) {
  await work(token, "feat/a", "dev", "done", { usd: 1.5, tokens: 1000 });
  await work(token, "feat/a", "qa", "fail", { usd: 0.5, tokens: 200 });
  await expectCode(dispatch(token, "github", { key: "feat/a" }), "DENIED");
  await work(token, "feat/a", "dev", "done");
  await work(token, "feat/a", "qa", "pass");
  await work(token, "feat/a", "qa", "fail");
  await work(token, "feat/a", "dev", "done");
  await work(token, "feat/a", "qa", "pass");
  await work(token, "feat/a", "reviewer", "ship");
  await expectCode(dispatch(token, "github", { key: "feat/a" }), "READY");

  const b = { key: "feat/b", step: { id: "dev-b", agent: "dev" } };
  await work(token, b.key, "qa", "pass");
  await step(token, { run: { key: b.key }, step: b.step, event: "started" });
  await expectCode(dispatch(token, "helper", b), "READY");
  await expectCode(dispatch(token, "helper", b), "READY");
  await expectCode(dispatch(token, "helper", b), "DENIED");
  await step(token, { run: { key: b.key }, step: b.step, event: "finished" });
  // Deployed while qa's latest receipt is its pass: a later fail closes the
  // gate again (the latest receipt counts).
  await expectCode(dispatch(token, "deploy", { key: b.key }), "READY");
  await work(token, b.key, "qa", "fail");
  await expectCode(dispatch(token, "github", { key: b.key }), "DENIED");

  await work(token, "feat/c", "qa", "fail");
  await work(token, "feat/c", "dev", "done", { usd: 2, tokens: 3000 });
  await work(token, "feat/c", "qa", "PASS");
  await work(token, "feat/c", "reviewer", "ship_with_debt");
  await expectCode(dispatch(token, "github", { key: "feat/c" }), "READY");

  await expectCode(dispatch(token, "deploy", { key: "feat/d" }), "DENIED");
  await step(token, {
    run: { key: "feat/d" },
    step: { id: "infra-d", agent: "infra" },
    event: "started",
  });

  await expectCode(dispatch(token, "helper", { key: "feat/e" }), "READY");
}
