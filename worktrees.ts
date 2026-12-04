import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { doctorChecks, setupPlan, imageInspection, processes, repoUsage } from "./inspection.ts";
import { dashboardClones, imageStatus } from "./dashboard.ts";

import { queue } from "./operation-queue.ts";
import { location, type Location, type RepoConfig } from "./configuration.ts";

const exec = promisify(execFile);
const refreshJobs = new Map<string, { state: "running" | "failed"; generation: number }>();
const cloneSchema = z.object({
  name: z.string(),
  id: z.string().min(1).nullish(),
  path: z.string(),
  branch: z.string().nullable(),
  failed_steps: z.array(z.string()).optional(),
});
type Clone = z.infer<typeof cloneSchema>;
type Owned = { name: string; id: string; path: string };
type Create = {
  pathKey: string;
  branch: string;
  restore: boolean;
  threadId?: string;
  projectId?: string;
};
type Remove = {
  pathKey: string;
  path: string | null;
  resource: Owned | null;
  checkouts?: { projectId: string; root: string; executable: string }[];
};
const receiptSchema = z.object({
  location: location.optional(),
  base: z.string().optional(),
  threadId: z.string().optional(),
  projectId: z.string().optional(),
  setupFailure: z.string().optional(),
  name: z.string().regex(/^bb-[a-f0-9-]{36}$/),
  branch: z.string(),
  clone: z.object({ id: z.string(), path: z.string(), name: z.string() }).nullable(),
});
type Receipt = z.infer<typeof receiptSchema>;
const retryBranch = z.object({
  projectId: z.string(),
  root: z.string(),
  configFile: z.string(),
  base: z.string(),
  clone: z.object({ name: z.string(), id: z.string() }),
  branch: z.string(),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
});
const repoStatus = z.object({
  root: z.string(),
  base: z.string(),
  backend: z.string().nullable(),
  clone_root: z.string(),
  golden: z.object({}).nullable(),
  copy: z.array(z.string()),
});

export type Runner = (
  cmd: string,
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
) => Promise<string>;
function hostPath(path: string) {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}
function runnerFor(config: Location): Runner {
  return async (cmd, args, cwd, signal) => {
    const configIndex = Number(process.env.GIT_CONFIG_COUNT || 0);
    const result = await exec(
      cmd === "clove" && config.executable ? hostPath(config.executable) : cmd,
      args,
      {
        cwd,
        // Mutations finish once started. Reads can be cancelled or timed out.
        ...(signal && { signal, timeout: 240_000 }),
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          ...(config.configFile && { CLOVE_CONFIG: hostPath(config.configFile) }),
          CLOVE_NO_AGENT_HOOKS: "1",
          CLOVE_NO_AUTO_REFRESH: "1",
          GIT_TERMINAL_PROMPT: "0",
          // Also covers Git commands launched by Clove during checkout.
          GIT_CONFIG_COUNT: String(configIndex + 1),
          [`GIT_CONFIG_KEY_${configIndex}`]: "core.hooksPath",
          [`GIT_CONFIG_VALUE_${configIndex}`]: "/dev/null",
        },
      },
    );
    return result.stdout.trim();
  };
}

// Hosted remotes commonly use different SSH and HTTPS spellings in BB and Git.
// Local paths, custom transports and explicit ports must match exactly.
function repositoryIdentity(value: string) {
  const scp = /^(?:[^@/:]+@)?([\w.-]+):([^/].*)$/.exec(value);
  if (scp && !value.includes("://"))
    return (
      "hosted:" + scp[1]!.toLowerCase() + "/" + scp[2]!.replace(/\/?$/, "").replace(/\.git$/, "")
    );
  try {
    const url = new URL(value);
    if (
      !["ssh:", "https:", "http:", "git:"].includes(url.protocol) ||
      url.port ||
      url.search ||
      url.hash
    )
      return value;
    return (
      "hosted:" +
      url.hostname.toLowerCase() +
      url.pathname.replace(/\/?$/, "").replace(/\.git$/, "")
    );
  } catch {
    return value;
  }
}

function missing(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}
async function readReceipt(file: string) {
  try {
    return receiptSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (missing(error, "ENOENT")) return null;
    throw error;
  }
}
async function writeRecord(
  file: string,
  value: Receipt | Location | z.infer<typeof retryBranch>,
  exclusive: boolean,
) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  try {
    if (exclusive) await link(tmp, file);
    else await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((e) => {
      if (!missing(e, "ENOENT")) throw e;
    });
  }
}
function receiptPath(dir: string, key: string) {
  return join(dir, "clove-ownership", createHash("sha256").update(key).digest("hex") + ".json");
}
function sameClone(a: Owned, b: Clone) {
  return a.id === b.id && a.path === b.path && a.name === b.name;
}

function retryPath(dir: string, threadId: string) {
  return join(dir, "clove-retries", createHash("sha256").update(threadId).digest("hex") + ".json");
}

function inside(root: string, path: string) {
  const child = relative(root, path);
  return !!child && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

const legacyFile = "clove-v2-location.json";
async function readLegacy(dir: string) {
  try {
    return location.parse(JSON.parse(await readFile(join(dir, legacyFile), "utf8")));
  } catch (error) {
    if (missing(error, "ENOENT")) return null;
    throw error;
  }
}

// v0.2 managed one checkout per machine and stored only clone identities in its receipts.
// Bind that old format once after matching its recorded clone paths to the actual pool.
const inspected = new Set<string>();
async function rememberLegacy(dir: string, config: Location, cloneRoot: string) {
  if (inspected.has(dir)) return;
  if (await readLegacy(dir)) {
    inspected.add(dir);
    return;
  }
  const folder = join(dir, "clove-ownership");
  const files = await readdir(folder).catch((error: unknown) => {
    if (missing(error, "ENOENT")) return [];
    throw error;
  });
  const receipts = await Promise.all(
    files.filter((f) => f.endsWith(".json")).map((f) => readReceipt(join(folder, f))),
  );
  const old = receipts.filter((r): r is Receipt => r !== null && !r.location);
  if (old.length) {
    const paths = old.flatMap((r) => (r.clone ? [r.clone.path] : []));
    if (!paths.length || !paths.every((path) => inside(cloneRoot, path))) return;
    try {
      await writeRecord(join(dir, legacyFile), location.parse(config), true);
    } catch (error) {
      if (!missing(error, "EEXIST")) throw error;
    }
  }
  inspected.add(dir);
}

export class CloveWorktrees {
  private readonly root: string;
  private readonly run: Runner;
  private readonly location: Location;
  constructor(config: Location, run: Runner = runnerFor(config)) {
    this.location = location.parse(config);
    this.root = config.root;
    this.run = run;
  }
  private git(args: string[], signal: AbortSignal | undefined) {
    return this.run("git", ["--no-optional-locks", ...args], this.root, signal);
  }
  private async clove(args: string[], signal: AbortSignal | undefined): Promise<unknown> {
    try {
      return JSON.parse(await this.run("clove", ["--json", ...args], this.root, signal));
    } catch (error) {
      if (!missing(error, "ENOENT")) throw error;
      throw new Error(
        "Couldn’t start Clove. Confirm the checkout exists on its BB machine and the Clove CLI is installed there. Run clove --version on that machine. If it works in your shell, enter its full path under Settings → Plugins → Clove → Clove executable.",
        { cause: error },
      );
    }
  }
  private async clones(signal: AbortSignal) {
    return z.array(cloneSchema).parse(await this.clove(["list", "--fast"], signal));
  }
  static async version(executable: string, signal: AbortSignal, runner?: Runner) {
    const cwd = homedir();
    const run = runner ?? runnerFor({ root: cwd, executable, configFile: "" });
    const output = await run("clove", ["--version"], cwd, signal);
    const installed = /^clove\s+([^\s]+)$/.exec(output.trim())?.[1];
    if (!installed) throw new Error("The configured executable did not report a Clove version.");
    try {
      const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
      const release = z
        .object({
          current: z.string(),
          latest: z.object({ version: z.string().min(1) }),
          available: z.boolean(),
          error: z.null().optional(),
        })
        .parse(JSON.parse(await run("clove", ["--json", "upgrade", "--check"], cwd, checkSignal)));
      if (release.current === installed)
        return { installed, latest: release.latest.version, updateAvailable: release.available };
    } catch {
      signal.throwIfAborted();
    }
    // Older CLIs and offline machines can still report their installed version.
    return { installed, latest: null, updateAvailable: null };
  }
  async diagnostics(config: RepoConfig, signal: AbortSignal) {
    // Project config and CLI parse errors may contain environment values. Return only the selected fields.
    const [checks, plan, image] = await Promise.allSettled([
      this.clove(["doctor"], signal).then((value) => doctorChecks.parse(value)),
      this.clove(["config"], signal).then((value) => setupPlan.parse(value)),
      this.clove(["status"], signal).then((value) => imageInspection.parse(value)),
    ]);
    signal.throwIfAborted();
    if (image.status === "fulfilled" && image.value.root !== this.root)
      throw new Error("Clove reported a different source checkout.");
    const errors: string[] = [];
    for (const [command, result] of [
      ["doctor", checks],
      ["config", plan],
      ["status", image],
    ] as const) {
      if (result.status === "rejected")
        errors.push(
          `Couldn’t read clove ${command}. Check the CLI path and run clove --json ${command} in the source checkout for details.`,
        );
    }
    return {
      checks: checks.status === "fulfilled" ? checks.value : null,
      plan: plan.status === "fulfilled" ? plan.value : null,
      image: image.status === "fulfilled" ? image.value : null,
      errors,
      runSetup: config.runSetup,
      allowCopiedFiles: config.allowCopiedFiles,
    };
  }
  async diskUsage(signal: AbortSignal) {
    let raw: unknown;
    try {
      raw = await this.clove(["du"], signal);
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof Error &&
        "stderr" in error &&
        /unrecognized subcommand ['`]du['`]/i.test(String(error.stderr))
      )
        return { supported: false as const };
      throw new Error(
        "Couldn’t measure project disk usage. Check clove --json du on the checkout machine.",
      );
    }
    const usage = repoUsage.parse(raw);
    if (usage.root !== this.root) throw new Error("Clove reported a different source checkout.");
    return { supported: true as const, usage };
  }
  private async processList(name: string, signal: AbortSignal) {
    const groups = z
      .record(z.string(), processes)
      .parse(await this.clove(["ps", "--", name], signal));
    // Clove keys this result by resolved clone name. Refuse a mismatched resolution during cleanup.
    if (Object.keys(groups).some((key) => key !== name))
      throw new Error("Clove reported a different workspace.");
    return Object.values(groups)[0] ?? [];
  }
  async processes(name: string, signal: AbortSignal) {
    if (!(await this.clones(signal)).some((clone) => clone.name === name))
      throw new Error("This clone is no longer listed for the project.");
    return this.processList(name, signal);
  }
  async dashboard(signal: AbortSignal) {
    const [rawStatus, rawClones] = await Promise.all([
      this.clove(["status"], signal),
      this.clove(["list", "--fast"], signal),
    ]);
    const { state, ...status } = imageStatus.extend({ state: z.string() }).parse(rawStatus);
    if (status.root !== this.root) throw new Error("Clove reported a different source checkout.");
    const volume = await statfs(state).catch((error: unknown) => {
      if (missing(error, "ENOENT")) return null;
      throw error;
    });
    const refresh = refreshJobs.get(this.root);
    const showRefresh =
      refresh && (refresh.state === "running" || refresh.generation === status.golden?.generation);
    return {
      status,
      ...(showRefresh && { refreshJob: refresh.state }),
      clones: dashboardClones.parse(rawClones),
      disk: volume && {
        available: volume.bavail * volume.bsize,
        total: volume.blocks * volume.bsize,
      },
    };
  }
  private async checkSource(config: RepoConfig, signal: AbortSignal) {
    const remoteUrl = await this.git(["remote", "get-url", "--", config.remote], signal);
    if (
      config.expectedUrl &&
      repositoryIdentity(remoteUrl) !== repositoryIdentity(config.expectedUrl)
    )
      throw new Error(
        "The source remote does not match the Git repository registered for this BB project.",
      );
    if ((await this.git(["rev-parse", "--show-toplevel"], signal)) !== this.root)
      throw new Error("The configured checkout must be the root of the Git repository.");
  }
  private async checkBranch(branch: string, signal: AbortSignal) {
    if ((await this.git(["symbolic-ref", "--short", "HEAD"], signal)) !== branch)
      throw new Error(`The registered source checkout must be on ${branch}.`);
  }
  private async checkBase(config: RepoConfig, base: string, signal: AbortSignal) {
    const prefix = config.remote + "/";
    const branch = config.branch || base.slice(prefix.length);
    if (!branch || branch.startsWith("-") || base !== prefix + branch)
      throw new Error(
        "Clove’s base must match the Git remote and source branch in plugin settings.",
      );
    await this.git(["check-ref-format", "refs/heads/" + branch], signal);
    await this.checkBranch(branch, signal);
    return branch;
  }

  async refreshGolden(
    config: RepoConfig,
    generation: number,
    signal: AbortSignal,
    retainWorker: () => { dispose(): Promise<void> },
  ) {
    // Serialize admission only. Clove builds a new generation while clones can use the current one.
    return queue("refresh:" + this.root, async () => {
      signal.throwIfAborted();
      if (refreshJobs.get(this.root)?.state === "running") return "running" as const;
      await this.checkSource(config, signal);
      const status = imageStatus.parse(await this.clove(["status"], signal));
      if (status.root !== this.root) throw new Error("Clove reported a different source checkout.");
      if (status.refresh || status.freshness?.refreshing != null) return "running" as const;
      if (!status.golden)
        throw new Error("Build the first golden image with clove init in the trusted checkout.");
      if (status.golden.generation !== generation) return "changed" as const;
      await this.checkBase(config, status.base, signal);
      await this.checkCleanSource(signal);
      if (!config.allowCopiedFiles) {
        // status.copy describes the previous build. Check what the next one can copy.
        const plan = z
          .object({ copy: z.array(z.string()).nullable() })
          .parse(await this.clove(["config"], signal));
        if (plan.copy?.length !== 0)
          throw new Error(
            "Set copy = [] in Clove’s config or enable Allow copied files for this project before refreshing.",
          );
      }
      signal.throwIfAborted();
      const lease = retainWorker();
      refreshJobs.set(this.root, { state: "running", generation });
      // A closed dashboard must not interrupt a build. The worker lease covers the CLI's lifetime.
      void this.clove(["refresh"], undefined)
        .then(
          () => {
            refreshJobs.delete(this.root);
          },
          () => {
            refreshJobs.set(this.root, { state: "failed", generation });
          },
        )
        .finally(() => lease.dispose())
        .catch(() => {});
      return "started" as const;
    });
  }
  private async inspectSource(config: RepoConfig, signal: AbortSignal, dir: string) {
    await this.checkSource(config, signal);
    const status = repoStatus.parse(await this.clove(["status"], signal));
    if (status.root !== this.root) throw new Error("Clove reported a different source checkout.");
    if (!status.backend || !status.golden)
      throw new Error(
        "Initialize Clove only in a trusted checkout. Run clove doctor, then review the setup commands shown by clove init before approving the build.",
      );
    if (status.copy.length && !config.allowCopiedFiles)
      throw new Error(
        "The image contains local files. Rebuild it with copy = [] or enable Allow copied files in Clove settings.",
      );
    const branch = await this.checkBase(config, status.base, signal);
    await rememberLegacy(dir, this.location, status.clone_root);
    return { base: status.base, branch, cloneRoot: status.clone_root };
  }
  async readiness(config: RepoConfig, signal: AbortSignal, dir: string) {
    try {
      await this.inspectSource(config, signal, dir);
      await this.checkCleanSource(signal);
      return { ready: true, message: "" };
    } catch (error) {
      if (signal.aborted) throw error;
      return {
        ready: false,
        message: missing(error, "ENOENT")
          ? "Cannot find the checkout, Git or Clove. Check the machine and executable in Clove settings."
          : String(error instanceof Error ? error.message : error).slice(0, 700),
      };
    }
  }
  private async checkCleanSource(signal: AbortSignal) {
    if (await this.git(["status", "--porcelain"], signal))
      throw new Error("The source checkout has local changes. Preserve them before continuing.");
  }
  private async updateSource(
    config: RepoConfig,
    branch: string,
    base: string,
    signal: AbortSignal,
  ) {
    await this.checkCleanSource(signal);
    await this.git(
      ["fetch", "--no-tags", "--", config.remote, `refs/heads/${branch}:refs/remotes/${base}`],
      signal,
    );
    const trackingRef = "refs/remotes/" + base;
    const tip = await this.git(["rev-parse", trackingRef], signal);
    const head = await this.git(["rev-parse", "HEAD"], signal);
    if (head === tip) return;
    await this.git(["merge-base", "--is-ancestor", head, tip], signal);
    signal.throwIfAborted();
    await this.git(["merge", "--ff-only", "--no-overwrite-ignore", tip], undefined);
    await this.checkSource(config, signal);
    await this.checkBranch(branch, signal);
    if (
      (await this.git(["rev-parse", "HEAD"], signal)) !==
      (await this.git(["rev-parse", trackingRef], signal))
    )
      throw new Error("The source changed during update.");
  }
  private async canRetry(dir: string, input: Create, base: string, signal: AbortSignal) {
    if (!input.threadId || !input.projectId) return false;
    let record;
    try {
      record = retryBranch.parse(
        JSON.parse(await readFile(retryPath(dir, input.threadId), "utf8")),
      );
    } catch (error) {
      if (missing(error, "ENOENT")) return false;
      throw error;
    }
    if (
      record.projectId !== input.projectId ||
      record.root !== this.root ||
      record.configFile !== this.location.configFile ||
      record.base !== base ||
      record.branch !== input.branch
    )
      return false;
    const tip = await this.git(["rev-parse", "refs/heads/" + input.branch], signal);
    if (record.commit !== tip) return false;
    return !(await this.clones(signal)).some(
      (clone) => clone.id === record.clone.id || clone.name === record.clone.name,
    );
  }

  create(dir: string, input: Create, config: RepoConfig, signal: AbortSignal) {
    const file = receiptPath(dir, input.pathKey);
    return queue(file, () =>
      queue("checkout:" + this.root, async () => {
        signal.throwIfAborted();
        const { base, branch, cloneRoot } = await this.inspectSource(config, signal, dir);
        const existing = await readReceipt(file);
        const receipt: Receipt = existing ?? {
          threadId: input.threadId,
          projectId: input.projectId,
          location: this.location,
          base,
          name: "bb-" + randomUUID(),
          branch: input.branch,
          clone: null,
        };
        const original = receipt.location ?? (await readLegacy(dir));
        if (
          !original ||
          original.root !== this.root ||
          original.configFile !== this.location.configFile ||
          (receipt.base && receipt.base !== base)
        )
          throw new Error(
            "The launch key belongs to a different or unverified Clove configuration.",
          );
        if (
          (receipt.threadId && receipt.threadId !== input.threadId) ||
          (receipt.projectId && receipt.projectId !== input.projectId)
        )
          throw new Error("The launch key belongs to a different project or thread.");
        if (receipt.setupFailure) throw new Error(receipt.setupFailure);
        if (receipt.branch !== input.branch)
          throw new Error("The launch key belongs to a different branch.");
        let clone = existing
          ? (await this.clones(signal)).find((c) => c.name === receipt.name)
          : undefined;
        if (receipt.clone) {
          if (!clone || !sameClone(receipt.clone, clone))
            throw new Error("The recorded Clove workspace has changed.");
          return { clone: receipt.clone, base };
        }
        if (clone && config.runSetup && !clone.failed_steps)
          throw new Error(`Setup could not be verified for ${clone.path}. Retry after cleanup.`);
        if (!clone) {
          await this.git(["check-ref-format", "--branch", input.branch], signal);
          await this.updateSource(config, branch, base, signal);
          const remoteNames = (await this.git(["remote"], signal)).split("\n").filter(Boolean);
          const refs = await this.git(
            [
              "for-each-ref",
              "--format=%(refname)",
              "--",
              "refs/heads/" + input.branch,
              ...remoteNames.map((name) => `refs/remotes/${name}/${input.branch}`),
            ],
            signal,
          );
          const local = refs.split("\n").includes("refs/heads/" + input.branch);
          if (input.restore && !local) throw new Error("The preserved branch is missing.");
          if (!input.restore && refs && !(local && (await this.canRetry(dir, input, base, signal))))
            throw new Error("The suggested branch already exists; refusing to adopt it.");
          if (!existing) await writeRecord(file, receipt, true);
          signal.throwIfAborted();
          clone = cloneSchema.parse(
            await this.clove(
              [
                "new",
                "--name",
                receipt.name,
                "--base",
                base,
                "--no-fetch",
                ...(config.runSetup ? [] : ["--no-setup"]),
                "--no-cd",
                "--",
                input.branch,
              ],
              undefined,
            ),
          );
        }
        if (!inside(cloneRoot, clone.path))
          throw new Error("Clove returned a path outside its clone directory.");
        if (
          !clone.id ||
          clone.name !== receipt.name ||
          clone.branch !== receipt.branch ||
          clone.path === this.root
        )
          throw new Error("Clove returned an unexpected workspace.");
        const owned = { name: clone.name, id: clone.id, path: clone.path };
        const setupFailure =
          config.runSetup && clone.failed_steps?.length
            ? `Clove setup failed in ${clone.path}: ${clone.failed_steps.join(", ")}`
            : undefined;
        await writeRecord(file, { ...receipt, clone: owned, setupFailure }, false);
        if (setupFailure) throw new Error(setupFailure);
        if (input.threadId)
          await unlink(retryPath(dir, input.threadId)).catch((error) => {
            if (!missing(error, "ENOENT")) throw error;
          });
        signal.throwIfAborted();
        return { clone: owned, base };
      }),
    );
  }
  static remove(dir: string, input: Remove, signal: AbortSignal, runner?: Runner) {
    const file = receiptPath(dir, input.pathKey);
    return queue(file, async () => {
      signal.throwIfAborted();
      const receipt = await readReceipt(file);
      if (!receipt) {
        if (input.resource) throw new Error("Missing ownership record; refusing removal.");
        return { removed: false };
      }
      const origin = receipt.location ?? (await readLegacy(dir));
      if (!origin)
        throw new Error(
          "Open the original project’s Clove environment picker to associate its pre-upgrade ownership records.",
        );
      const paths = new Set(
        input.checkouts
          ?.filter(
            (checkout) =>
              checkout.root === origin.root &&
              (!receipt.projectId || receipt.projectId === checkout.projectId),
          )
          .map((checkout) => checkout.executable),
      );
      if (paths.size > 1)
        throw new Error(
          "Several Clove executables match this checkout. Use the same executable for its projects before cleanup.",
        );
      const executable = paths.values().next().value ?? origin.executable;
      const worktrees = new CloveWorktrees({ ...origin, executable }, runner);
      return queue("checkout:" + origin.root, () =>
        worktrees.removeClone(dir, input, receipt, signal),
      );
    });
  }

  private async removeClone(dir: string, input: Remove, receipt: Receipt, signal: AbortSignal) {
    signal.throwIfAborted();
    const all = await this.clones(signal);
    const clone = all.find(
      (c) => c.name === receipt.name || (receipt.clone && c.id === receipt.clone.id),
    );
    if (!clone) {
      const path = receipt.clone?.path ?? input.path;
      if (
        path &&
        (await lstat(path).catch((error) => {
          if (missing(error, "ENOENT")) return null;
          throw error;
        }))
      )
        throw new Error(
          "Clove does not list the workspace, but its path still exists. Verify the checkout and pool before cleanup.",
        );
      return { removed: false };
    }
    if (
      clone.name !== receipt.name ||
      (receipt.clone && !sameClone(receipt.clone, clone)) ||
      (input.resource && !sameClone(input.resource, clone)) ||
      (input.path && input.path !== clone.path) ||
      (!receipt.clone && clone.branch !== receipt.branch) ||
      clone.path === this.root
    )
      throw new Error("Workspace ownership changed; refusing removal.");
    if (!receipt.clone) {
      const pool = repoStatus.parse(await this.clove(["status"], signal));
      if (!clone.id || pool.root !== this.root || !inside(pool.clone_root, clone.path))
        throw new Error("Cannot verify the interrupted launch in its original Clove pool.");
    }
    const gitInClone = (args: string[]) =>
      this.run("git", ["--no-optional-locks", ...args], clone.path, signal);
    if ((await gitInClone(["rev-parse", "--show-toplevel"])) !== clone.path)
      throw new Error(
        "The clone is not mounted at its recorded Git root. Check its mount before removal.",
      );
    if (await gitInClone(["status", "--porcelain", "--untracked-files=normal"]))
      throw new Error(
        `The Clove workspace at ${clone.path} has uncommitted changes. Preserve them before removal.`,
      );
    const users = await this.processList(clone.name, signal);
    if (users.length) {
      const details = users
        .slice(0, 8)
        .map(
          ({ command, pid, ports }) =>
            `${command} (PID ${pid}${ports.length ? ", ports " + ports.join(", ") : ""})`,
        );
      if (users.length > details.length) details.push(`${users.length - details.length} more`);
      throw new Error(
        `The Clove workspace is busy. Close these processes before removal: ${details.join("; ")}.`,
      );
    }
    // BB passes no resource when cleaning up a launch that never completed.
    // Capture the actual checked-out commit while ownership is still verifiable.
    if (
      !input.resource &&
      clone.id &&
      receipt.threadId &&
      receipt.projectId &&
      receipt.base &&
      clone.branch === receipt.branch &&
      (await gitInClone(["symbolic-ref", "--short", "HEAD"])) === receipt.branch
    ) {
      const record = retryBranch.parse({
        projectId: receipt.projectId,
        root: this.root,
        configFile: this.location.configFile,
        base: receipt.base,
        branch: receipt.branch,
        commit: await gitInClone(["rev-parse", "HEAD"]),
        clone: { name: clone.name, id: clone.id },
      });
      await writeRecord(retryPath(dir, receipt.threadId), record, false);
    }
    signal.throwIfAborted();
    await this.clove(
      ["rm", "--keep-branch", "--keep-forks", "--no-teardown", clone.name],
      undefined,
    );
    if ((await this.clones(signal)).some((c) => c.name === clone.name))
      throw new Error("Clove has not completed removal.");
    return { removed: true };
  }
}
