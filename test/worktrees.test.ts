import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CloveWorktrees, type Runner } from "../worktrees.ts";

function config(root: string) {
  return {
    root,
    allowCopiedFiles: false,
    runSetup: false,
    configFile: "",
    executable: "",
    branch: "",
    remote: "upstream",
    expectedUrl: "https://git.example.org/team/tools.git",
  };
}

test("dashboard can inspect an uninitialized repo without running setup or scanning worktrees", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clove-dashboard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = {
    root,
    base: "upstream/release/stable",
    backend: null,
    freshness: null,
    golden: null,
    trash: { entries: 0, bytes: 0, disk_low: false },
  };
  const commands: string[][] = [];
  const worktrees = new CloveWorktrees(config(root), async (command, args, cwd) => {
    assert.equal(cwd, root);
    commands.push([command, ...args]);
    return JSON.stringify(
      args.includes("status")
        ? { ...status, state: join(root, "uninitialized"), steps: ["private setup command"] }
        : [],
    );
  });
  assert.deepEqual(await worktrees.dashboard(new AbortController().signal), {
    status,
    clones: [],
    disk: null,
  });
  assert.deepEqual(commands, [
    ["clove", "--json", "status"],
    ["clove", "--json", "list", "--fast"],
  ]);
});

test("creates once, reconciles a retry and removes only the corresponding clean, idle clone", async () => {
  const state = await mkdtemp(join(tmpdir(), "bb-clove-test-"));
  const source = join(state, "monorepo"),
    cloneRoot = join(state, "pool");
  const abort = new AbortController().signal;
  type Clone = { name: string; id: string; path: string; branch: string };
  const clones = new Map<string, Clone>();
  const calls: string[][] = [];
  let copied: string[] = [];
  let allowSetup = false;
  let busy = false,
    dirty = false,
    tip = "older";
  const runner: Runner = async (cmd, argv, cwd) => {
    const [, verb, ...args] = argv;
    calls.push([cmd, String(verb), ...args]);
    if (cmd === "git") {
      if (verb === "remote") return args.length ? "git@git.example.org:team/tools.git" : "upstream";
      if (verb === "symbolic-ref") return "release/stable";
      if (verb === "rev-parse")
        return args[0] === "--show-toplevel"
          ? cwd
          : args[0] === "refs/remotes/upstream/release/stable"
            ? "new"
            : tip;
      if (verb === "merge") tip = "new";
      if (verb === "status" && cwd !== source && dirty) return "?? local-file";
      return "";
    }
    switch (verb) {
      case "status":
        return JSON.stringify({
          root: source,
          clone_root: cloneRoot,
          base: "upstream/release/stable",
          backend: "btrfs",
          golden: {},
          copy: copied,
        });
      case "list":
        return JSON.stringify([...clones.values()]);
      case "new": {
        const name = args[args.indexOf("--name") + 1]!;
        assert.equal(args.includes("--no-setup"), !allowSetup);
        assert.ok(args.includes("--no-fetch"));
        const clone = {
          name,
          path: join(cloneRoot, name, "monorepo"),
          branch: args.at(-1)!,
          id: "clone-id",
        };
        clones.set(name, clone);
        return JSON.stringify(clone);
      }
      case "ps":
        assert.equal(args[0], "--");
        return JSON.stringify(
          busy
            ? { [args[1]!]: [{ pid: 123, command: "node", ports: [4242], args: "private" }] }
            : {},
        );
      case "rm":
        assert.ok(args.includes("--keep-branch") && !args.includes("--force"));
        clones.delete(args.at(-1)!);
        return "{}";
      default:
        throw Error("Unexpected command");
    }
  };
  const wt = new CloveWorktrees(config(source), runner);
  try {
    const launch = { pathKey: "thread-1", branch: "bb/foo", restore: false };
    copied = ["shared-cache"];
    assert.match((await wt.readiness(config(source), abort, state)).message, /Allow copied files/);
    assert.equal(
      (await wt.readiness({ ...config(source), allowCopiedFiles: true }, abort, state)).ready,
      true,
    );
    copied = [];
    assert.match(
      (await wt.readiness({ ...config(source), branch: "different" }, abort, state)).message,
      /base must match/,
    );
    const [first, second] = await Promise.all([
      wt.create(state, launch, config(source), abort),
      wt.create(state, launch, config(source), abort),
    ]);
    assert.deepEqual(first, second);
    assert.equal(calls.filter((c) => c[1] === "new").length, 1);
    assert.equal(tip, "new");
    assert.equal(first.base, "upstream/release/stable");
    assert.ok(
      calls.some((c) =>
        c.includes("refs/heads/release/stable:refs/remotes/upstream/release/stable"),
      ),
    );
    const removal = { pathKey: launch.pathKey, path: first.clone.path, resource: first.clone };
    await assert.rejects(
      CloveWorktrees.remove(state, { ...removal, path: source }, abort, runner),
      /ownership/,
    );
    await assert.rejects(
      CloveWorktrees.remove(state, { ...removal, pathKey: "unknown" }, abort, runner),
      /ownership/,
    );
    busy = true;
    await assert.rejects(CloveWorktrees.remove(state, removal, abort, runner), /busy/);
    dirty = true;
    busy = false;
    await assert.rejects(CloveWorktrees.remove(state, removal, abort, runner), /uncommitted/);
    dirty = false;
    assert.deepEqual(await CloveWorktrees.remove(state, removal, abort, runner), { removed: true });
    assert.deepEqual(await CloveWorktrees.remove(state, removal, abort, runner), {
      removed: false,
    });
    allowSetup = true;
    await wt.create(
      state,
      { ...launch, pathKey: "new-key" },
      { ...config(source), runSetup: true },
      abort,
    );
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("wrong remote and a missing golden image stop provisioning", async () => {
  const source = "/repo";
  let correct = false;
  const wt = new CloveWorktrees(config(source), async (cmd, args) => {
    if (cmd === "clove")
      return JSON.stringify({
        root: source,
        clone_root: "/pool",
        base: "upstream/release/stable",
        backend: null,
        golden: null,
        copy: [],
      });
    if (args.includes("remote"))
      return correct
        ? "https://git.example.org/team/tools.git"
        : "https://git.example.org/other/tools.git";
    if (args.includes("symbolic-ref")) return "release/stable";
    return source;
  });
  const signal = new AbortController().signal;
  assert.match(
    (await wt.readiness(config(source), signal, "/unused")).message,
    /remote does not match/,
  );
  correct = true;
  await assert.rejects(
    wt.create(
      "/unused",
      { pathKey: "task", branch: "bb/foo", restore: false },
      config(source),
      signal,
    ),
    /Initialize Clove/,
  );
});

test("setup diagnostics show checks and script phases, omitting environment and raw CLI errors", async () => {
  const cfg = config("/src/example");
  const commands: string[] = [];
  const runner: Runner = async (cmd, argv) => {
    assert.equal(cmd, "clove");
    commands.push(argv.join(" "));
    switch (argv[1]) {
      case "doctor":
        return JSON.stringify([
          { name: "mount", level: "fail", detail: "Mount failed", fix: "Check the pool" },
        ]);
      case "config":
        return JSON.stringify({
          base: "origin/main",
          copy: null,
          env: { TOKEN: "sensitive" },
          steps: [
            {
              name: "deps",
              warm: "npm ci",
              setup: "npm install",
              watch: ["package-lock.json"],
              env: { TOKEN: "sensitive" },
            },
          ],
        });
      case "status":
        throw new Error("sensitive config text");
      default:
        throw new Error("unexpected command");
    }
  };
  const result = await new CloveWorktrees(cfg, runner).diagnostics(
    cfg,
    new AbortController().signal,
  );
  assert.deepEqual(commands.sort(), ["--json config", "--json doctor", "--json status"]);
  assert.equal(result.checks?.[0]?.level, "fail");
  assert.equal(result.image, null);
  assert.match(result.errors[0]!, /clove status/);
  assert.equal(result.plan?.steps[0]?.warm, "npm ci");
  assert.equal(result.runSetup, false);
  assert.ok(!JSON.stringify(result).includes("sensitive"));
});

test("disk usage distinguishes older CLIs, estimates, zero bytes and missing attribution", async () => {
  const cfg = config("/src/example");
  const signal = new AbortController().signal;
  let output: unknown;
  const host = new CloveWorktrees(cfg, async (_cmd, args) => {
    assert.deepEqual(args, ["--json", "du"]);
    if (output instanceof Error) throw output;
    return JSON.stringify(output);
  });
  for (const split of ["approximate", "exact", "unknown"]) {
    const usage = {
      split,
      root: cfg.root,
      total_bytes: 300,
      items: [
        { kind: "clone", name: "topic", bytes: 100, freed_bytes: 0 },
        { kind: "shared", name: "shared", bytes: 200, freed_bytes: null },
      ],
    };
    output = usage;
    assert.deepEqual(await host.diskUsage(signal), { supported: true, usage });
  }
  output = Object.assign(new Error("CLI failed"), {
    stderr: "error: unrecognized subcommand 'du'",
  });
  assert.deepEqual(await host.diskUsage(signal), { supported: false });
  output = Object.assign(new Error("CLI failed"), { stderr: "pool unavailable" });
  await assert.rejects(host.diskUsage(signal), /Couldn’t measure/);
  output = { split: "exact", root: "/different", total_bytes: 0, items: [] };
  await assert.rejects(host.diskUsage(signal), /different source/);
});

test("process diagnostics scope lookup to the listed clone and omit command-line arguments", async () => {
  const cfg = config("/src/example");
  const signal = new AbortController().signal;
  const calls: string[][] = [];
  const host = new CloveWorktrees(cfg, async (_cmd, args) => {
    calls.push(args);
    if (args[1] === "list")
      return JSON.stringify([{ name: "topic", path: "/clones/topic", branch: "topic" }]);
    return JSON.stringify({
      topic: [{ pid: 9, command: "node", ports: [3000], args: "private", env: "private" }],
    });
  });
  await assert.rejects(host.processes("other", signal), /no longer listed/);
  assert.equal(calls.length, 1);
  assert.deepEqual(await host.processes("topic", signal), [
    { command: "node", pid: 9, ports: [3000] },
  ]);
  assert.deepEqual(calls.at(-1), ["--json", "ps", "--", "topic"]);
});

test("version checks report installed Clove through offline, current and update-available cases", async () => {
  const signal = new AbortController().signal;
  const installed = "0.1.46";
  let check: unknown;
  const runner: Runner = async (cmd, args, cwd) => {
    assert.equal(cwd, homedir());
    assert.equal(cmd, "clove");
    if (args.length === 1 && args[0] === "--version") return "clove " + installed;
    assert.deepEqual(args, ["--json", "upgrade", "--check"]);
    if (check instanceof Error) throw check;
    return JSON.stringify(check);
  };
  for (const [latest, available] of [
    [installed, false],
    ["0.1.47", true],
  ] as const) {
    check = { current: installed, latest: { version: latest }, available, error: null };
    assert.deepEqual(await CloveWorktrees.version("", signal, runner), {
      installed,
      latest,
      updateAvailable: available,
    });
  }
  for (check of [
    new Error("unsupported command"),
    { current: installed, latest: null, available: false },
    { current: installed, latest: { version: installed }, available: false, error: "offline" },
  ]) {
    assert.deepEqual(await CloveWorktrees.version("", signal, runner), {
      installed,
      latest: null,
      updateAvailable: null,
    });
  }
});

test(
  "cancelling an active allocation lets it finish, serializes its cleanup, and leaves other checkouts available",
  { timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "clove-cancel-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const first = config(join(dir, "first"));
    const second = config(join(dir, "second"));
    const controller = new AbortController();
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const release = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const clones = new Map<string, { id: string; name: string; path: string; branch: string }>();
    const runner: Runner = async (cmd, args, cwd, signal) => {
      if (cmd === "git") {
        if (args.includes("--show-toplevel")) return cwd;
        if (args.includes("get-url")) return first.expectedUrl;
        if (args.includes("symbolic-ref")) return "main";
        return "";
      }
      switch (args[1]) {
        case "status":
          return JSON.stringify({
            root: cwd,
            base: "upstream/main",
            backend: "test",
            golden: {},
            copy: [],
            clone_root: cwd + "-pool",
          });
        case "list":
          return JSON.stringify(clones.has(cwd) ? [clones.get(cwd)] : []);
        case "new": {
          assert.equal(signal, undefined);
          if (cwd === first.root) {
            start();
            await release;
          }
          const name = args[args.indexOf("--name") + 1]!;
          const clone = { id: name, name, path: join(cwd + "-pool", name), branch: args.at(-1)! };
          clones.set(cwd, clone);
          return JSON.stringify(clone);
        }
        case "ps":
          return "{}";
        case "rm":
          assert.equal(signal, undefined);
          clones.delete(cwd);
          return "{}";
        default:
          throw Error("unexpected command");
      }
    };
    const safe = new AbortController().signal;
    const launch = { pathKey: "first", branch: "one", restore: false };
    const pendingCreate = new CloveWorktrees(first, runner).create(
      dir,
      launch,
      first,
      controller.signal,
    );
    await started;
    controller.abort();
    const rejected = assert.rejects(pendingCreate, { name: "AbortError" });
    const cleanup = CloveWorktrees.remove(
      dir,
      { pathKey: "first", path: null, resource: null },
      safe,
      runner,
    );
    try {
      await new CloveWorktrees(second, runner).create(
        dir,
        { ...launch, pathKey: "second" },
        second,
        safe,
      );
      assert.equal(clones.has(first.root), false);
    } finally {
      finish();
    }
    await rejected;
    assert.deepEqual(await cleanup, { removed: true });
    assert.deepEqual([...clones.keys()], [second.root]);
  },
);

test("golden refresh uses the selected checkout, coalesces requests and reports the outcome after the caller leaves", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bb-golden-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = config(root);
  const status = {
    root,
    state: root,
    base: "upstream/main",
    backend: "btrfs",
    golden: { generation: 1, commit: "abc", created_at: 1, behind: 10 },
    freshness: {
      refreshing: null as number | null,
      stale: true,
      reason: "10 commits behind upstream/main",
    },
    trash: { entries: 0, bytes: 0, disk_low: false },
  };
  let copy: string[] | null = [];
  let calls = 0;
  let finish!: (output: string) => void;
  let reject!: (error: Error) => void;
  const runner: Runner = async (cmd, args, cwd, signal) => {
    assert.equal(cwd, root);
    if (cmd === "git") {
      if (args.includes("get-url")) return cfg.expectedUrl;
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("symbolic-ref")) return "main";
      if (args.includes("check-ref-format") || args.includes("status")) return "";
    }
    if (cmd === "clove" && args[0] === "--json") {
      if (args[1] === "status") return JSON.stringify(status);
      if (args[1] === "list") return "[]";
      if (args[1] === "config") return JSON.stringify({ copy });
      if (args[1] === "refresh") {
        assert.deepEqual(args, ["--json", "refresh"]);
        assert.equal(signal, undefined);
        calls++;
        return new Promise<string>((resolve, fail) => {
          finish = resolve;
          reject = fail;
        });
      }
    }
    throw new Error("Unexpected command: " + cmd + " " + args.join(" "));
  };
  const wt = new CloveWorktrees(cfg, runner);
  const controller = new AbortController();
  const signal = new AbortController().signal;
  let released!: () => void;
  const retain = () => ({ dispose: async () => released() });
  const start = () => wt.refreshGolden(cfg, 1, signal, retain);
  assert.equal(await wt.refreshGolden(cfg, 0, signal, retain), "changed");
  status.freshness.refreshing = 5;
  assert.equal(await start(), "running");
  status.freshness.refreshing = null;
  for (copy of [null, [".env"]]) await assert.rejects(start(), /Allow copied files/);
  assert.equal(calls, 0);
  copy = [];
  const firstRelease = new Promise<void>((resolve) => {
    released = resolve;
  });
  assert.deepEqual(
    await Promise.all([wt.refreshGolden(cfg, 1, controller.signal, retain), start()]),
    ["started", "running"],
  );
  controller.abort();
  assert.equal((await wt.dashboard(signal)).refreshJob, "running");
  assert.equal(calls, 1);
  reject(new Error("private command output"));
  await firstRelease;
  assert.equal((await wt.dashboard(signal)).refreshJob, "failed");
  const secondRelease = new Promise<void>((resolve) => {
    released = resolve;
  });
  assert.equal(await start(), "started");
  status.golden.generation = 2;
  finish(JSON.stringify(status.golden));
  await secondRelease;
  assert.equal((await wt.dashboard(signal)).refreshJob, undefined);
  assert.equal(await start(), "changed");
  assert.equal(calls, 2);
});
