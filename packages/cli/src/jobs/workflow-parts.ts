// What a job's workflow's jobs share: the pinned actions, and how each
// sets Node up and installs nodrail (and the agent's job, its host) in a
// folder of their own, outside the checkout.

/**
 * The actions the workflow uses, pinned by full commit, as this
 * repository's own workflows pin them (a test keeps them the same).
 */
export const WORKFLOW_ACTIONS = {
  checkout:
    "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  setupNode:
    "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
};

/** A string as YAML reads it: JSON's double-quoted form is YAML's too. */
export const quoted = (text: string) => JSON.stringify(text);

/** Where the workflow installs nodrail and the host, outside the checkout. */
export const INSTALLED = '"$RUNNER_TEMP/nodrail"';
/**
 * What puts them first on a step's PATH: a folder holding only `nodrail`
 * and the host, so no other package's command (installed with them) can
 * stand in for `git`, `gh` or anything else the agent runs.
 */
export const ON_PATH = 'export PATH="$RUNNER_TEMP/nodrail/bin:$PATH"';

/**
 * Installs nodrail and the host, before any secret is in the environment:
 * into a folder of their own, with no package's scripts run; then checks
 * every installed package's registry signature (npm can't for a global
 * install); then runs the host's own install script, which places its
 * native binary from a package just checked. Only the two packages named
 * are pinned: what they depend on resolves when it runs, as a workflow has
 * no lockfile of its own.
 */
export const installLines = (
  version: string,
  host: { name: string; version: string; bin: string } | null,
) => [
  `mkdir -p ${INSTALLED}/bin && cd ${INSTALLED}`,
  `echo '{"private":true}' > package.json`,
  `npm install --ignore-scripts --no-audit --no-fund @nodrail/cli@${version}${host ? ` ${host.name}@${host.version}` : ""}`,
  "npm audit signatures",
  ...(host ? [`npm rebuild ${host.name}`] : []),
  "ln -s ../node_modules/.bin/nodrail bin/nodrail",
  ...(host ? [`ln -s ../node_modules/.bin/${host.bin} bin/${host.bin}`] : []),
];

/** The steps that set Node up, then install nodrail (with the host, if named). */
export const setupSteps = (
  node: string,
  version: string,
  host: { name: string; version: string; bin: string } | null,
) => [
  "      - name: Set up Node",
  `        uses: ${WORKFLOW_ACTIONS.setupNode}`,
  "        with:",
  `          node-version: ${quoted(node)}`,
  `      - name: Install nodrail${host ? " and the host" : ""}`,
  `        # Only @nodrail/cli${host ? " and the host are" : " is"} pinned; what ${host ? "they depend" : "it depends"} on`,
  "        # resolves now. npm audit signatures checks every package's",
  `        # registry signature${host ? " before any package's script runs" : ""}.`,
  "        run: | # zizmor: ignore[adhoc-packages]",
  ...installLines(version, host).map((line) => `          ${line}`),
];

/** The checkout, keeping no credentials. */
export const CHECKOUT = [
  "      - name: Check out the repository",
  `        uses: ${WORKFLOW_ACTIONS.checkout}`,
  "        with:",
  "          persist-credentials: false",
];
