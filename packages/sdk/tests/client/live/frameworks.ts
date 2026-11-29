// Real frameworks against a real Nodrail, for the console's end-to-end suite
// (apps/web/e2e-app/agent-integrations.spec.ts), which starts the server and
// runs this. NODRAIL_URL and NODRAIL_CREDENTIAL come from the environment,
// as they would in an application. Prints one JSON line: each framework's
// allowed call and blocked call, and how many times the tool really ran.
import { tool as agentsTool } from "@openai/agents";
import { tool as aiTool } from "ai";
import { tool as langchainTool } from "langchain";
import { z } from "zod";
import { createNodrail } from "../../../src/client/index";
import { nodrailMiddleware } from "../../../src/client/langchain";
import { SDK_VERSION } from "../../../src/client/sdk";
import { runAiSdk, runLangChain, runOpenAiAgents } from "../support/agents";

const schema = z.object({ title: z.string() });
const input = { title: "Hello" };
const nodrail = createNodrail({
  adapterVersion: `typescript-sdk/${SDK_VERSION}`,
});

let ran: string[] = [];
const work = (label: string) => () => {
  ran.push(label);
  return `${label} ran`;
};

async function pair(label: string, drive: (name: string) => Promise<unknown>) {
  ran = [];
  const allowed = String(JSON.stringify(await drive("create_issue")));
  const allowedRan = ran.length;
  ran = [];
  const blocked = String(JSON.stringify(await drive("delete_repo")));
  return { label, allowed, allowedRan, blocked, blockedRan: ran.length };
}

const langchainTools = () =>
  ["create_issue", "delete_repo"].map((name) =>
    langchainTool(work("langchain"), { name, description: "x", schema }),
  );

const results = [
  await pair("langchain", (name) =>
    runLangChain(nodrail.guard(langchainTools()), name, input),
  ),
  await pair("langchain-middleware", (name) =>
    runLangChain(langchainTools(), name, input, [nodrailMiddleware()]),
  ),
  await pair("ai-sdk", (name) =>
    runAiSdk(
      nodrail.guard({
        create_issue: aiTool({
          inputSchema: schema,
          execute: work("ai-sdk"),
        }),
        delete_repo: aiTool({ inputSchema: schema, execute: work("ai-sdk") }),
      }),
      name,
      input,
    ),
  ),
  await pair("openai-agents", (name) =>
    runOpenAiAgents(
      nodrail.guard(
        ["create_issue", "delete_repo"].map((toolName) =>
          agentsTool({
            name: toolName,
            description: "x",
            parameters: schema,
            execute: work("openai-agents"),
          }),
        ),
      ),
      name,
      input,
    ),
  ),
];

console.log(JSON.stringify(results));
