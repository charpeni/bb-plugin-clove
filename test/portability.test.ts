import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { selectSource, type RepoConfig } from "../configuration.ts";
import { CloveWorktrees, type Runner } from "../worktrees.ts";

test("project selection uses the registered checkout and fails closed for ambiguous machines", () => {
  const first = { hostId: "dev", path: "/code/lib", isDefault: false };
  const second = { hostId: "build", path: "/work/lib", isDefault: true };
  assert.equal(selectSource([first, second], ""), second);
  assert.equal(selectSource([first, second], "dev"), first);
  assert.equal(selectSource([first], ""), first);
  assert.throws(() => selectSource([first], "missing"), /selected machine/);
  assert.throws(
    () => selectSource([first, { ...second, isDefault: false }], ""),
    /default machine/,
  );
});

async function temporaryCheckout(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "bb clove git "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, "publisher");
  const root = join(dir, "source");
  const pool = join(dir, "pool");
  const bare = join(dir, "remote.git");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(dir, "init", "--bare", "--initial-branch=release/live", bare);
  git(dir, "clone", bare, repo);
  git(repo, "commit", "--allow-empty", "-m", "first");
  git(repo, "push", "origin", "HEAD");
  git(dir, "clone", "--origin", "shared", bare, root);
  git(root, "config", "core.hooksPath", join(root, ".git", "hooks"));
  const hook = join(root, ".git", "hooks", "post-merge");
  await writeFile(hook, "#!/bin/sh\ntouch .git/hook-ran\n", { mode: 0o700 });
  git(repo, "commit", "--allow-empty", "-m", "second");
  git(repo, "push", "origin", "HEAD");
  const tip = git(repo, "rev-parse", "HEAD");
  const config: RepoConfig = {
    root,
    expectedUrl: bare,
    remote: "shared",
    branch: "",
    allowCopiedFiles: false,
    runSetup: false,
    configFile: join(dir, "local.toml"),
    executable: join(dir, "test-clove"),
  };
  // Only Clove is substituted. Git fetch, fast-forward, branch collision checks and checkout run on disk.
  await writeFile(
    config.executable,
    `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), {execFileSync} = require("node:child_process");
const args = process.argv.slice(2), root = process.cwd(), dir = path.dirname(root), pool = path.join(dir,"pool");
if (process.env.CLOVE_CONFIG !== path.join(dir,"local.toml") || process.env.CLOVE_NO_AGENT_HOOKS !== "1") process.exit(3);
const record = path.join(dir,"record");
let result;
if (args[1] === "status") result = {root,base:"shared/release/live",clone_root:pool,backend:"test",golden:{},copy:[]};
else if (args[1] === "list") result = fs.existsSync(record) ? [JSON.parse(fs.readFileSync(record))] : [];
else if (args[1] === "new") {
  const name=args[args.indexOf("--name")+1], branch=args.at(-1), target=path.join(pool,name);
  if (!args.includes("--no-fetch")) process.exit(4);
  const existing = require("node:child_process").spawnSync("git",["show-ref","--verify","--quiet","refs/heads/"+branch]).status === 0;
  execFileSync("git",existing ? ["worktree","add",target,branch] : ["worktree","add","-b",branch,target,args[args.indexOf("--base")+1]]);
  result={id:name,name,branch,path:target,failed_steps:!args.includes("--no-setup") && fs.existsSync(path.join(dir,"fail-setup")) ? ["build"] : []}; fs.writeFileSync(record,JSON.stringify(result));
} else if (args[1] === "ps") result = {};
else if (args[1] === "rm") {
  const {path:target}=JSON.parse(fs.readFileSync(record));
  execFileSync("git",["worktree","remove",target]); fs.unlinkSync(record); result={};
} else process.exit(5);
console.log(JSON.stringify(result));
`,
    { mode: 0o700 },
  );
  const signal = new AbortController().signal;
  const wt = new CloveWorktrees(config);
  const data = join(dir, "host-data");
  const launch = {
    pathKey: "key",
    threadId: "thread",
    projectId: "project",
    branch: "topic/demo",
    restore: false,
  };
  return { dir, root, pool, git, tip, config, signal, wt, data, launch };
}

test("a renamed remote and nested branch fast-forward without running the source checkout hook", async (t) => {
  const { root, pool, git, tip, config, signal, wt, data, launch } = await temporaryCheckout(t);
  const result = await wt.create(data, launch, config, signal);
  assert.equal(result.base, "shared/release/live");
  assert.equal(git(root, "rev-parse", "HEAD"), tip);
  assert.equal(git(result.clone.path, "rev-parse", "HEAD"), tip);
  assert.equal(git(result.clone.path, "branch", "--show-current"), launch.branch);
  assert.equal(result.clone.path.startsWith(pool + "/"), true);
  await assert.rejects(
    wt.create(data, { ...launch, pathKey: "other" }, config, signal),
    /already exists/,
  );
  await assert.rejects(readFile(join(root, ".git", "hook-ran")), { code: "ENOENT" });
});

test("a relocated executable cleans up a legacy launch and restore retains its user commits", async (t) => {
  const { dir, root, git, config, signal, wt, data, launch } = await temporaryCheckout(t);
  const result = await wt.create(data, launch, config, signal);
  git(result.clone.path, "commit", "--allow-empty", "-m", "user work");
  const userCommit = git(result.clone.path, "rev-parse", "HEAD");
  const newConfig = { ...config, executable: join(dir, "new-clove") };
  await rename(config.executable, newConfig.executable);
  // Simulate a pre-upgrade receipt, which has no persisted project or thread ID.
  const receiptFile = join(
    data,
    "clove-ownership",
    createHash("sha256").update(launch.pathKey).digest("hex") + ".json",
  );
  const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
  delete receipt.projectId;
  delete receipt.threadId;
  await writeFile(receiptFile, JSON.stringify(receipt));
  const checkouts = [{ projectId: launch.projectId, root, executable: newConfig.executable }];
  const removed = await CloveWorktrees.remove(
    data,
    { pathKey: launch.pathKey, path: result.clone.path, resource: result.clone, checkouts },
    signal,
  );
  assert.equal(removed.removed, true);
  assert.equal(git(root, "rev-parse", launch.branch), userCommit);
  const upgraded = new CloveWorktrees(newConfig);
  const restored = await upgraded.create(
    data,
    { ...launch, pathKey: "restored", restore: true },
    newConfig,
    signal,
  );
  assert.equal(git(restored.clone.path, "rev-parse", "HEAD"), userCommit);
  await CloveWorktrees.remove(
    data,
    { pathKey: "restored", path: restored.clone.path, resource: restored.clone },
    signal,
  );
});

test("a fresh launch key recovers only the verified branch of the same failed thread", async (t) => {
  const { dir, root, git, tip, config, signal, wt, data, launch } = await temporaryCheckout(t);
  const retry = { ...launch, branch: "topic/retry", pathKey: "failed" };
  const setup = { ...config, runSetup: true };
  await writeFile(join(dir, "fail-setup"), "");
  await assert.rejects(wt.create(data, retry, setup, signal), /setup failed/);
  const failed = JSON.parse(await readFile(join(dir, "record"), "utf8"));
  git(failed.path, "commit", "--allow-empty", "-m", "preserve even after setup failure");
  const savedCommit = git(failed.path, "rev-parse", "HEAD");
  await assert.rejects(wt.create(data, retry, setup, signal), /setup failed/);
  const removal = { pathKey: retry.pathKey, path: null, resource: null };
  const localChanges = join(failed.path, "user-file");
  await writeFile(localChanges, "work in progress");
  await assert.rejects(CloveWorktrees.remove(data, removal, signal), /uncommitted/);
  assert.equal(await readFile(localChanges, "utf8"), "work in progress");
  await rm(localChanges);
  await CloveWorktrees.remove(data, removal, signal);
  await rm(join(dir, "fail-setup"));
  const next = { ...retry, pathKey: "new-attempt" };
  await assert.rejects(
    wt.create(data, { ...next, threadId: "other" }, setup, signal),
    /already exists/,
  );
  git(root, "branch", "-f", retry.branch, tip);
  await assert.rejects(wt.create(data, next, setup, signal), /already exists/);
  git(root, "branch", "-f", retry.branch, savedCommit);
  const recovered = await wt.create(data, next, setup, signal);
  assert.equal(git(recovered.clone.path, "rev-parse", "HEAD"), savedCommit);
});

test("legacy cleanup keeps the original machine-local source after settings change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clove-legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = join(dir, "clove-ownership");
  await mkdir(folder);
  const key = "existing-launch";
  const name = "bb-00000000-0000-4000-8000-000000000001";
  const clone = { name, id: "existing", path: join(dir, "old-pool", name) };
  const file = join(folder, createHash("sha256").update(key).digest("hex") + ".json");
  const receipt = JSON.stringify({ name, branch: "work", clone });
  await writeFile(file, receipt);
  const original: RepoConfig = {
    root: join(dir, "old"),
    configFile: "",
    executable: "",
    remote: "up",
    branch: "stable",
    expectedUrl: null,
    runSetup: false,
    allowCopiedFiles: false,
  };
  const other = { ...original, root: join(dir, "new") };
  let exists = true;
  const run: Runner = async (cmd, args, cwd) => {
    if (cmd === "git" && args.includes("--show-toplevel")) return cwd;
    if (cmd === "git" && args.includes("symbolic-ref")) return "stable";
    if (cmd === "git") return "";
    if (args[1] === "status")
      return JSON.stringify({
        root: cwd,
        base: "up/stable",
        backend: "test",
        golden: {},
        copy: [],
        clone_root: cwd + "-pool",
      });
    assert.equal(cwd, original.root);
    if (args[1] === "list") return JSON.stringify(exists ? [{ ...clone, branch: "work" }] : []);
    if (args[1] === "rm") exists = false;
    return "{}";
  };
  const signal = new AbortController().signal;
  await new CloveWorktrees(other, run).readiness(other, signal, dir);
  await assert.rejects(readFile(join(dir, "clove-v2-location.json")), { code: "ENOENT" });
  assert.equal(
    (await new CloveWorktrees(original, run).readiness(original, signal, dir)).ready,
    true,
  );
  await new CloveWorktrees(other, run).readiness(other, signal, dir);
  assert.equal(
    (
      await CloveWorktrees.remove(
        dir,
        { pathKey: key, path: clone.path, resource: clone },
        signal,
        run,
      )
    ).removed,
    true,
  );
  assert.equal(await readFile(file, "utf8"), receipt);
});
