import { execFile, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { runLimitGate } from "../src/hook-run-limit.ts";
import { leaseStores, releaseAcross } from "../src/lease-stores.ts";
import { compilePolicies } from "../src/yaml.ts";

// Run limits across this machine (engine level 12): every clone of one
// repository on the machine shares their leases, kept under
// ~/.nodrail/leases, one folder per repository.

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);

const policy = (fields: string) => {
  const compiled = compile(`- required_engine_version: 12
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }
${fields}`);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return compiled.document;
};

const HEAVY = policy(`- run_limit: Two heavy suites on this machine
  id: heavy
  max_active_runs: 2
  count: calls
  across: machine
  command: { prefix: ./heavy.sh }`);

function folder() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-machine-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A clone with `origin` set, under a shared home. */
function clone(
  home: string,
  name: string,
  origin = "git@github.com:acme/app.git",
) {
  const root = join(home, name);
  mkdirSync(root);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root });
  if (git("init", "--quiet").status !== 0) throw new Error("git init failed");
  git("remote", "add", "origin", origin);
  return root;
}

const call = (
  cwd: string,
  session: string,
  id: string,
  command = "./heavy.sh",
) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: session,
    tool_use_id: id,
    cwd,
    tool_name: "Bash",
    tool_input: { command },
  });

const place = (home: string, document = HEAVY) => ({
  document,
  connected: false,
  env: { HOME: home },
  now: new Date("2026-01-01T00:00:00Z"),
  host: "claude-code",
});

describe("a run limit across this machine", () => {
  test("needs engine level 12", () => {
    const old = compile(`- required_engine_version: 11
- run_limit: Two sessions here
  max_active_runs: 2
  count: sessions
  across: machine`);
    expect(old.ok).toBe(false);
    expect(JSON.stringify(old)).toContain(
      "across: machine needs required_engine_version: 12",
    );
  });

  test("two clones of one repository share its slots; another repository doesn't", () => {
    const home = folder();
    const a = clone(home, "a");
    const b = clone(home, "b");
    const other = clone(home, "other", "https://github.com/acme/other.git");
    expect(
      runLimitGate(call(a, "s1", "t1"), place(home)).refusal,
    ).toBeUndefined();
    expect(
      runLimitGate(call(b, "s2", "t2"), place(home)).refusal,
    ).toBeUndefined();
    const third = runLimitGate(call(a, "s3", "t3"), place(home));
    expect(third.refusal).toContain(
      "run limit heavy: 2 of 2 calls are active in machine",
    );
    expect(third.refusal).toMatch(/--confirm-ended --machine`/);
    expect(
      runLimitGate(call(other, "s4", "t4"), place(home)).refusal,
    ).toBeUndefined();
    // Kept at home, one folder per repository; the clones' own stores hold none.
    expect(readdirSync(join(home, ".nodrail", "leases"))).toHaveLength(2);
  });

  test("a store that can't be read refuses every call it counts, never lets one through", () => {
    const home = folder();
    const a = clone(home, "a");
    runLimitGate(call(a, "s1", "t1"), place(home));
    const [repository] = readdirSync(join(home, ".nodrail", "leases"));
    writeFileSync(
      join(home, ".nodrail", "leases", repository!, "leases.json"),
      '{"leases": "forged"}',
    );
    const refused = runLimitGate(call(a, "s2", "t2"), place(home));
    expect(refused.refusal).toContain("can't count this call");
    expect(refused.refusal).toContain("can't be read");
  });

  test("outside git a limit across the machine can't name the repository, so it blocks", () => {
    const home = folder();
    const loose = join(home, "loose");
    mkdirSync(loose);
    expect(
      runLimitGate(call(loose, "s1", "t1"), place(home)).refusal,
    ).toContain("isn't in a Git repository");
  });

  test("a call refused across the machine gives back what it took in the clone", () => {
    const home = folder();
    const a = clone(home, "a");
    const document = policy(`- run_limit: One per issue here
  id: solo
  max_active_runs: 1
  per: key.issue
- run_limit: One heavy suite on this machine
  id: heavy
  max_active_runs: 1
  count: calls
  across: machine
  command: { prefix: ./heavy.sh }`);
    const b = clone(home, "b");
    const issue = (n: string) => ({
      ...place(home, document),
      env: { HOME: home, NODRAIL_ISSUE: n },
    });
    expect(
      runLimitGate(call(b, "s1", "t1"), issue("ENG-1")).refusal,
    ).toBeUndefined();
    const refused = runLimitGate(call(a, "s2", "t2"), issue("ENG-2"));
    expect(refused.refusal).toContain("run limit heavy");
    // Its session's place on ENG-2 was taken, then given back: none left.
    const store = join(a, ".git", "nodrail", "leases.json");
    expect(
      existsSync(store) ? JSON.parse(readFileSync(store, "utf8")).leases : [],
    ).toEqual([]);
  });
});

describe("which repository a clone counts in", () => {
  const leasesIn = (home: string) => {
    const root = join(home, ".nodrail", "leases");
    return existsSync(root) ? readdirSync(root) : [];
  };
  const sh = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };

  test("its first root commit names it, so no remote setting moves its slots", () => {
    const home = folder();
    const seed = join(home, "seed");
    mkdirSync(seed);
    sh(seed, "init", "--quiet");
    sh(
      seed,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "root",
    );
    sh(home, "clone", "--quiet", seed, "a");
    sh(home, "clone", "--quiet", seed, "b");
    const a = join(home, "a");
    const b = join(home, "b");
    // An agent points its clone's origin somewhere else: same repository.
    sh(b, "remote", "set-url", "origin", "git@github.com:someone/else.git");
    expect(
      runLimitGate(call(a, "s1", "t1"), place(home)).refusal,
    ).toBeUndefined();
    expect(
      runLimitGate(call(b, "s2", "t2"), place(home)).refusal,
    ).toBeUndefined();
    expect(runLimitGate(call(b, "s3", "t3"), place(home)).refusal).toContain(
      "2 of 2 calls are active in machine",
    );
    expect(leasesIn(home)).toHaveLength(1);
    // A repository with its own history counts apart.
    const other = clone(home, "other");
    sh(
      other,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "another root",
    );
    expect(
      runLimitGate(call(other, "s4", "t4"), place(home)).refusal,
    ).toBeUndefined();
    expect(leasesIn(home)).toHaveLength(2);
  });

  test("before its first commit, origin names it, ignoring case on hosts that do", () => {
    const home = folder();
    const a = clone(home, "a", "git@github.com:Acme/App.git");
    const b = clone(home, "b", "https://github.com/acme/app");
    runLimitGate(call(a, "s1", "t1"), place(home));
    runLimitGate(call(b, "s2", "t2"), place(home));
    expect(leasesIn(home)).toHaveLength(1);
  });
});

describe("giving back across stores", () => {
  const BOTH = policy(`- run_limit: One per issue here
  id: solo
  max_active_runs: 1
  per: key.issue
- run_limit: One heavy suite on this machine
  id: heavy
  max_active_runs: 1
  count: calls
  across: machine
  command: { prefix: ./heavy.sh }`);
  const clonePlaces = (a: string) => {
    const store = join(a, ".git", "nodrail", "leases.json");
    return existsSync(store)
      ? (
          JSON.parse(readFileSync(store, "utf8")) as {
            leases: { run: string }[];
          }
        ).leases
      : [];
  };
  const issued = (home: string) => ({
    ...place(home, BOTH),
    env: { HOME: home, NODRAIL_ISSUE: "ENG-1" },
  });

  test("a store that throws after another took a place gives that place back, and the call is refused", () => {
    const home = folder();
    const a = clone(home, "a");
    const b = clone(home, "b");
    runLimitGate(call(b, "s0", "t0"), issued(home));
    runLimitGate(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s0",
        tool_use_id: "t0",
        cwd: b,
        tool_name: "Bash",
        tool_input: { command: "./heavy.sh" },
      }),
      issued(home),
    );
    const [repository] = readdirSync(join(home, ".nodrail", "leases"));
    writeFileSync(
      join(home, ".nodrail", "leases", repository!, "leases.json"),
      "not json",
    );
    const refused = runLimitGate(call(a, "s1", "t1"), issued(home));
    expect(refused.refusal).toContain("can't be read");
    // The clone's store took s1's place on ENG-1 first; it was given back.
    expect(clonePlaces(a)).toEqual([]);
  });

  test("a stopped run's leases are given back in the machine's store too", () => {
    const home = folder();
    const a = clone(home, "a");
    runLimitGate(call(a, "s1", "t1"), place(home));
    const [repository] = readdirSync(join(home, ".nodrail", "leases"));
    const file = join(home, ".nodrail", "leases", repository!, "leases.json");
    const [lease] = (
      JSON.parse(readFileSync(file, "utf8")) as { leases: { run: string }[] }
    ).leases;
    releaseAcross(leaseStores(a, { HOME: home }, "existing"), {
      run: lease!.run,
    });
    expect(
      existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).leases : [],
    ).toEqual([]);
  });
});

describe("parallel hooks across the machine", () => {
  const gate = fileURLToPath(
    new URL("../src/hook-run-limit.ts", import.meta.url),
  );
  const yaml = fileURLToPath(new URL("../src/yaml.ts", import.meta.url));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const run = promisify(execFile);

  test("eight hook processes in two clones race for three slots: exactly three get one", async () => {
    const home = folder();
    const a = clone(home, "a");
    const b = clone(home, "b");
    const script = join(home, "gate.mts");
    writeFileSync(
      script,
      `import { runLimitGate } from ${JSON.stringify(pathToFileURL(gate).href)};
import { compilePolicies } from ${JSON.stringify(pathToFileURL(yaml).href)};
const [cwd, session, home] = process.argv.slice(2);
const compiled = compilePolicies([{ name: "rules.yaml", text: \`- required_engine_version: 12
- run_limit: Three heavy suites on this machine
  id: heavy
  max_active_runs: 3
  count: calls
  across: machine
  command: { prefix: ./heavy.sh }\` }]);
if (!compiled.ok) throw new Error("policy");
const answer = runLimitGate(JSON.stringify({ hook_event_name: "PreToolUse", session_id: session, tool_use_id: session + "-t", cwd, tool_name: "Bash", tool_input: { command: "./heavy.sh" } }), { document: compiled.document, connected: false, env: { HOME: home }, now: new Date(), host: "claude-code" });
console.log(answer.refusal ? "refused" : "admitted");
`,
    );
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        run(process.execPath, [
          "--import",
          tsx,
          script,
          index % 2 ? a : b,
          `s${index}`,
          home,
        ]),
      ),
    );
    const said = answers.map(({ stdout }) => stdout.trim());
    expect(said.filter((each) => each === "admitted")).toHaveLength(3);
    expect(said.filter((each) => each === "refused")).toHaveLength(5);
    const [repository] = readdirSync(join(home, ".nodrail", "leases"));
    const store = JSON.parse(
      readFileSync(
        join(home, ".nodrail", "leases", repository!, "leases.json"),
        "utf8",
      ),
    );
    expect(store.leases).toHaveLength(3);
  }, 120_000);
});
