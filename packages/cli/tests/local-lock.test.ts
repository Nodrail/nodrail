import { execFile, spawn } from "node:child_process";
import {
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  readHostCredential,
  writeHostCredential,
} from "@nodrail/sdk/command-line";
import { holdProjectAsync } from "../src/project/store.ts";
import { expect, test } from "vitest";

const exec = promisify(execFile);
const contenders = 4;
const rounds = 20;
// Each contender takes part in every round. A round starts with an expired
// instance; every contender must see it before any of them goes on.
const worker = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { join } from "node:path";
  const [library, base, stale, id, contenders, rounds] = process.argv.slice(1);
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const waitFor = (ready, what) => {
    const deadline = Date.now() + 10_000;
    while (!ready()) {
      if (Date.now() > deadline) throw new Error(what);
      pause(2);
    }
  };
  const { existsSync, readdirSync, renameSync, statSync } = fs;
  let round = 0;
  let stalled = -1;
  const place = () => join(base, String(round));
  fs.statSync = (path, options) => {
    const observed = statSync(path, options);
    if (observed && path === join(place(), "enrollment.lock", stale)) {
      const seen = join(place(), "seen");
      fs.writeFileSync(join(seen, id), "");
      waitFor(() => readdirSync(seen).length === Number(contenders), "a contender did not inspect the expired instance");
      // A contender descheduled after its first look, longer than a winner
      // used to hold the lock, as a busy Windows runner does.
      if (round % 2 === 0 && round % Number(contenders) === Number(id) && stalled !== round) {
        stalled = round;
        pause(350);
      }
    }
    return observed;
  };
  // NTFS can't rename a directory over an existing one, even an empty one, and
  // Node reports EPERM. POSIX would replace an empty one, so follow Windows.
  fs.renameSync = (from, to) => {
    if (existsSync(to))
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    return renameSync(from, to);
  };
  syncBuiltinESMExports();
  const { holdProjectAsync } = await import(library);
  for (; round < Number(rounds); round++) {
    const outcomes = join(place(), "outcome");
    try {
      await holdProjectAsync(join(place(), "enrollment"), async () => {
        const critical = join(place(), "critical");
        fs.writeFileSync(critical, id, { flag: "wx" });
        fs.writeFileSync(join(outcomes, id), "acquired");
        // Hold until every contender has finished trying. One that gets in
        // only after this release is the next writer, not a second winner.
        waitFor(() => readdirSync(outcomes).length === Number(contenders), "a contender did not finish");
        fs.unlinkSync(critical);
      });
    } catch (error) {
      if (!String(error).includes("Another nodrail")) throw error;
      fs.writeFileSync(join(outcomes, id), "busy");
    }
  }
`;

test("reclaimers that saw the same expired instance cannot take each other's lock", async () => {
  const home = mkdtempSync(join(tmpdir(), "nodrail-reclaim-"));
  try {
    // A reused PID still exists, but this lease was never refreshed.
    const stale = `${process.pid}-deadbeef`;
    for (let round = 0; round < rounds; round++) {
      const place = join(home, String(round));
      mkdirSync(join(place, "enrollment.lock"), { recursive: true });
      mkdirSync(join(place, "seen"));
      mkdirSync(join(place, "outcome"));
      writeFileSync(join(place, "enrollment.lock", stale), "");
      utimesSync(join(place, "enrollment.lock", stale), 1, 1);
    }
    const library = new URL("../src/project/store.ts", import.meta.url).href;
    // A contender that fails stops the others, which would wait for it.
    const stop = new AbortController();
    const runs = await Promise.allSettled(
      Array.from({ length: contenders }, (_, id) =>
        exec(
          process.execPath,
          [
            "--import",
            import.meta.resolve("tsx"),
            "--input-type=module",
            "-e",
            worker,
            library,
            home,
            stale,
            String(id),
            String(contenders),
            String(rounds),
          ],
          {
            env: { ...process.env, HOME: home, USERPROFILE: home },
            signal: stop.signal,
            timeout: 50_000,
          },
        ).catch((error: unknown) => {
          stop.abort();
          throw error;
        }),
      ),
    );
    const failure = runs.find(
      (run): run is PromiseRejectedResult =>
        run.status === "rejected" &&
        (run.reason as Error).name !== "AbortError",
    );
    if (failure) throw failure.reason;
    const outcomes = Array.from({ length: rounds }, (_, round) => {
      const folder = join(home, String(round), "outcome");
      return readdirSync(folder)
        .map((id) => readFileSync(join(folder, id), "utf8"))
        .sort();
    });
    expect(outcomes).toEqual(
      Array.from({ length: rounds }, () => [
        "acquired",
        "busy",
        "busy",
        "busy",
      ]),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(process.platform === "win32")(
  "a suspended writer cannot rename its staged credential over the next generation",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "nodrail-stopped-"));
    const folder = join(home, "enrollment");
    const library = new URL("../src/project/store.ts", import.meta.url).href;
    const engine = import.meta.resolve("@nodrail/sdk/command-line");
    const previous = {
      origin: "https://nodrail.example",
      workspace: "acme",
      environment: "development",
      projectId: "project",
      installationId: "installation",
      credential: `ndr_123456789abc_${"X".repeat(43)}`,
    };
    const next = {
      ...previous,
      credential: `ndr_123456789abd_${"Y".repeat(43)}`,
    };
    await writeHostCredential(home, previous);
    const child = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "-e",
        `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const [library, engine, folder, home, raw] = process.argv.slice(1);
    const open = fs.openSync;
    const close = fs.closeSync;
    let staged;
    fs.openSync = (path, ...args) => {
      const fd = open(path, ...args);
      if (String(path).startsWith(home + "/.nodrail/hosts/") && String(path).endsWith(".tmp")) staged = fd;
      return fd;
    };
    fs.closeSync = (fd) => {
      close(fd);
      if (fd === staged) {
        const deadline = Date.now() + 8_000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        process.stdout.write("staged");
        // Freeze this writer, including its heartbeat, until the replacement
        // finishes. The resume file cannot arrive before the wait is armed.
        while (!fs.existsSync(folder + ".resume")) {
          if (Date.now() >= deadline) throw new Error("replacement did not resume the writer");
          Atomics.wait(wait, 0, 0, 5);
        }
      }
    };
    syncBuiltinESMExports();
    const { holdProjectAsync } = await import(library);
    const { writeHostCredential } = await import(engine);
    try {
      await holdProjectAsync(folder, (lock) => writeHostCredential(home, {
        ...JSON.parse(raw),
        credential: "ndr_123456789abe_" + "Z".repeat(43),
      }, { commit: lock.commit, previousGeneration: "123456789abc" }));
      process.exitCode = 1;
    } catch (error) {
      if (!String(error).includes("local write lock expired")) throw error;
    }
    `,
        library,
        engine,
        folder,
        home,
        JSON.stringify(previous),
      ],
      { env: { ...process.env, HOME: home, USERPROFILE: home } },
    );
    const exits = once(child, "close");
    try {
      const [data] = await once(child.stdout, "data", {
        signal: AbortSignal.timeout(5_000),
      });
      expect(data.toString()).toBe("staged");
      const [marker] = readdirSync(`${folder}.lock`);
      utimesSync(join(`${folder}.lock`, marker!), 1, 1);
      await holdProjectAsync(folder, (lock) =>
        writeHostCredential(home, next, {
          commit: lock.commit,
          previousGeneration: "123456789abc",
        }),
      );
      writeFileSync(`${folder}.resume`, "");
      await expect(exits).resolves.toEqual([0, null]);
      expect(await readHostCredential(home, next)).toEqual(next);
      const hosts = join(home, ".nodrail", "hosts");
      const [record] = readdirSync(hosts);
      expect(JSON.parse(readFileSync(join(hosts, record!), "utf8"))).toEqual(
        next,
      );
    } finally {
      child.kill("SIGKILL");
      await exits;
      rmSync(home, { recursive: true, force: true });
    }
  },
  12_000,
);
