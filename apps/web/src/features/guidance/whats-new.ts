/**
 * What changed in the product, newest first. Entries have no date: the order
 * says what is new. Add new ones at the top with an id never used before;
 * the Help menu shows a dot until a person has opened the list since.
 */
export type WhatsNewEntry = {
  id: string;
  title: string;
  body: string;
  /** Where to see it, as a page below the environment, such as `/activity`. */
  link?: { label: string; path: string };
};

export const whatsNew: readonly WhatsNewEntry[] = [
  {
    id: "one-console",
    title: "Cost, loops and parallel agents in one place",
    body: "Overview opens with spend today, cost per surviving PR, and the runs that are active, stuck or stopped. Each run has one page: its cost by model, budgets, loop guards, stop, live sessions, overlapping runs and pull request.",
    link: { label: "Open Overview", path: "/overview" },
  },
  {
    id: "pr-outcomes",
    title: "Cost per merged PR that survives",
    body: "A GitHub Actions job running nodrail outcome submit sends whether each merged PR was merged unmodified, reverted or soon rewritten, as counts only. Insights shows cost per merged and per surviving PR by agent, person, repo and model.",
    link: { label: "Open Insights", path: "/insights" },
  },
  {
    id: "telemetry-budgets",
    title: "Budgets on measured spend",
    body: "A budget can now limit what the agents' own telemetry measured, in dollars or tokens, per run or per day, for a run, the environment or a person. Once it is used up, further work is denied, and a lever can deny subagents on an expensive model first.",
    link: { label: "Open Budgets", path: "/policies/budgets" },
  },
  {
    id: "live-runs",
    title: "Agents working in parallel",
    body: "Activity → Live lists the runs working now, which sessions are idle, which runs changed the same files, and an order to merge them in. Run limits and path locks in your rules keep parallel agents apart.",
    link: { label: "Open Live", path: "/activity?view=live" },
  },
  {
    id: "loop-guards-stops",
    title: "Loop guards and stopping a run",
    body: "A loop guard denies the same call made again and again, or one that keeps failing, and can stop the run. Stop or resume a connected run from its row or its page; while it is stopped, each of its calls is denied with your reason.",
    link: { label: "Open runs", path: "/activity?view=runs" },
  },
  {
    id: "measured-usage",
    title: "What each run really cost",
    body: "Connected Claude Code projects send the agent's own usage telemetry, never prompts or tool content. Runs show their measured cost and tokens by model and agent, and Insights shows spend by model, person, repo and agent.",
    link: { label: "Open Insights", path: "/insights" },
  },
  {
    id: "control-plane",
    title: "Set up hosts from nodrail.yaml",
    body: "Declare the policy in nodrail.yaml and copy the command from Connect a project to sign in and review the plan. Apply publishes the policy here and installs the hook.",
    link: { label: "Connect a project", path: "/agents/connect" },
  },
  {
    id: "no-approvals",
    title: "Rules allow or deny",
    body: "A rule allows or denies. A gate or budget denies with what is missing until it is met, so the agent fixes it and tries again.",
    link: { label: "Open Policies", path: "/policies" },
  },
  {
    id: "gates-budgets-forms",
    title: "Gates and budgets, each in its own tab",
    body: "Policies now has Rules, Gates and Budgets tabs. Add, edit and remove gates and budgets in forms, like rules.",
    link: { label: "Open Gates", path: "/policies/gates" },
  },
  {
    id: "settings-menus",
    title: "Settings and your account, in the menus",
    body: "Workspace settings and members open from the workspace menu, top left. Notifications, API tokens and privacy are under your avatar.",
  },
  {
    id: "short-urls",
    title: "Shorter links",
    body: "Product pages drop /app from their address. Old links still work.",
  },
  {
    id: "new-overview",
    title: "A new Overview",
    body: "Overview opens with runs a gate holds, then health and the last 24 hours.",
    link: { label: "Open Overview", path: "/overview" },
  },
  {
    id: "insights",
    title: "Insights",
    body: "See what the rules decided, and which rules do the work.",
    link: { label: "Open Insights", path: "/insights" },
  },
  {
    id: "activity-export",
    title: "One Activity page, with export",
    body: "Events and runs share one page and one set of filters, and export to CSV or JSON.",
    link: { label: "Open Activity", path: "/activity" },
  },
  {
    id: "rules-yaml",
    title: "Rules as YAML",
    body: "Read and edit every rule as one YAML file, checked as you type.",
    link: { label: "Open the YAML view", path: "/policies/yaml" },
  },
];

/** Whether there is an entry newer than the last one this person read. */
export function hasUnread(lastRead: string | null | undefined) {
  const [latest] = whatsNew;
  return Boolean(latest && latest.id !== lastRead);
}
