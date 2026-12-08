// The reporting jobs of a connected project's job workflow (J3). The job
// that runs the agent gets no OIDC token: anything there can read its
// runner's environment and memory, so a token it could ask for would let
// the agent speak for the job, or for anything that trusts the
// repository's tokens. Two small jobs hold `id-token: write` instead, and
// run only nodrail from npm, never the project's code:
//
// - `started` runs first, under the job's filter: it reads nodrail.yaml
//   and its lock from the checkout to name the run as `nodrail job run`
//   will, and sends the attempt's start.
// - `finished` runs after the agent's job, whatever its result: it sends
//   GitHub's result for that job (`needs.run.result`), which the agent
//   can't write, with the outcome and exit code that job reported, which
//   the control plane keeps only when they agree with the result.
import { quoted, CHECKOUT, ON_PATH, setupSteps } from "./workflow-parts.ts";

/** How long a reporting job may take: one request, with its retries. */
const REPORT_MINUTES = 10;

/** What the start's job tells the jobs after it. */
const STARTED_OUTPUTS = ["run", "trigger", "url", "environment"];

/** The job that runs the agent, as the reporting jobs name it. */
export const AGENT_JOB = "run";

/**
 * One reporting job: `started` (under the job's filter `condition`) or
 * `finished`, each with an OIDC token and nothing else the job declares.
 */
export function reportingJob(
  which: "started" | "finished",
  input: {
    name: string;
    condition: string | null;
    node: string;
    version: string;
  },
) {
  const started = which === "started";
  const command = started
    ? `nodrail job report started ${input.name} --event "$GITHUB_EVENT_PATH" --github-event "$GITHUB_EVENT_NAME"`
    : `nodrail job report finished ${input.name}`;
  const fromStart = (output: string) =>
    `\${{ needs.started.outputs.${output} }}`;
  return [
    `  ${which}:`,
    `    name: ${quoted(`nodrail job ${input.name}: report ${which === "started" ? "the start" : "the end"}`)}`,
    ...(started
      ? input.condition
        ? [`    if: ${quoted(input.condition)}`]
        : []
      : [
          `    needs: [started, ${AGENT_JOB}]`,
          // After the agent's job whatever its result, if the start named a run.
          `    if: ${quoted("always() && needs.started.outputs.run != ''")}`,
        ]),
    // One per GitHub run attempt: a report never waits for another run's.
    "    concurrency:",
    `      group: ${quoted(`nodrail-job-${input.name}-${which}-\${{ github.run_id }}-\${{ github.run_attempt }}`)}`,
    "      cancel-in-progress: false",
    "    runs-on: ubuntu-latest",
    `    timeout-minutes: ${REPORT_MINUTES}`,
    "    permissions:",
    ...(started
      ? [
          "      contents: read # nodrail.yaml and its lock, to name the run; no code of the project runs",
        ]
      : []),
    `      id-token: write # this job's OIDC token, which sends the ${which === "started" ? "start" : "end"}; the agent's job has none`,
    ...(started
      ? [
          "    outputs:",
          ...STARTED_OUTPUTS.map(
            (output) =>
              `      ${output}: \${{ steps.report.outputs.${output} }}`,
          ),
        ]
      : []),
    "    steps:",
    ...(started ? CHECKOUT : []),
    ...setupSteps(input.node, input.version, null),
    `      - name: Report the ${started ? "start" : "end"}`,
    ...(started ? ["        id: report"] : []),
    "        env:",
    // The workspace's id, which the OIDC token's audience names.
    "          NODRAIL_WORKSPACE: ${{ vars.NODRAIL_WORKSPACE }}",
    ...(started
      ? []
      : [
          `          NODRAIL_RUN: ${fromStart("run")}`,
          `          NODRAIL_JOB_TRIGGER: ${fromStart("trigger")}`,
          `          NODRAIL_URL: ${fromStart("url")}`,
          `          NODRAIL_ENVIRONMENT: ${fromStart("environment")}`,
          // GitHub's own result for the agent's job: the authority.
          `          NODRAIL_JOB_RESULT: \${{ needs.${AGENT_JOB}.result }}`,
          // What the agent's job reported: hints, checked against it.
          `          NODRAIL_JOB_OUTCOME: \${{ needs.${AGENT_JOB}.outputs.outcome }}`,
          `          NODRAIL_JOB_EXIT_CODE: \${{ needs.${AGENT_JOB}.outputs.exit_code }}`,
        ]),
    "        run: |",
    `          ${ON_PATH}`,
    `          ${command}`,
  ];
}
