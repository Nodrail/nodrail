import { compilePolicies, readsQueries } from "@nodrail/sdk/yaml";
import { GATE_QUERY_FEATURE } from "@nodrail/sdk/protocol";
import type { LiveRules, NodrailApi } from "../api.ts";

/**
 * Why this control plane can't be given the effective policy, or null: it
 * uses something the server must decide itself and the server doesn't list
 * in its `features`. Publishing it anyway would leave the hosts the server
 * decides for with a gate it can't read.
 */
export async function unservedFeature(
  yaml: string,
  live: () => Promise<Pick<LiveRules, "features">>,
): Promise<string | null> {
  const compiled = compilePolicies([{ name: "effective.yaml", text: yaml }]);
  // The server is asked only when the policy needs something of it.
  if (!compiled.ok || !readsQueries(compiled.document)) return null;
  const features = new Set((await live()).features ?? []);
  if (!features.has(GATE_QUERY_FEATURE))
    return `A gate here requires a saved query (requires[].query), which this control plane can't decide: it doesn't list ${GATE_QUERY_FEATURE}. Each machine's hook decides it from its own run ledger; to publish it, upgrade the control plane once it does, or keep the gate out of the policy you publish.`;
  return null;
}

/** Who signs in and the live rules, or why this server can't take the policy. */
export async function whoAndLive(
  api: NodrailApi,
  workspace: string,
  yaml: string,
): Promise<
  | { problem: string }
  | { me: Awaited<ReturnType<NodrailApi["me"]>>; live: LiveRules }
> {
  const me = await api.me();
  if (me.workspace.slug !== workspace)
    return {
      problem: `Sign in with access to workspace ${workspace} at ${api.url}.`,
    };
  const live = await api.liveRules();
  const unserved = await unservedFeature(yaml, async () => live);
  return unserved ? { problem: unserved } : { me, live };
}
