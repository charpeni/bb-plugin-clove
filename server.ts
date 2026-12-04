import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { contract, dashboardContract, ownership, type ProjectOptions } from "./contract.ts";
import { findSource, selectSource } from "./configuration.ts";
import { queue } from "./operation-queue.ts";
import { projectProfiles } from "./profiles.ts";

type Target = {
  project: { id: string };
  host: { id: string };
  projectCheckout: { path: string } | null;
};
const scopeMessage =
  "Enable this project in Clove settings, acknowledge the install-script warning and select its checkout machine.";

export default async function clovePlugin(bb: BbPluginApi) {
  const profiles = await projectProfiles(bb);
  function changed() {
    bb.realtime.publish("projects-changed", {});
    void bb.experimental_environments.recheck().catch((error) => bb.log.warn(String(error)));
  }
  const host = bb.hosts.experimental_client({ contract });

  async function dashboardProjects() {
    const projects = await bb.sdk.projects.list();
    const enabled = new Set(
      profiles
        .list()
        .filter((entry) => entry.enabled)
        .map((entry) => entry.id),
    );
    return projects
      .filter((project) => enabled.has(project.id))
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  async function machines() {
    const [hosts, projects] = await Promise.all([bb.sdk.hosts.list(), bb.sdk.projects.list()]);
    const sources = new Map(projects.map((project) => [project.id, project.sources]));
    const configured = new Map<string, Set<string>>();
    for (const profile of profiles.list()) {
      if (!profile.enabled) continue;
      const source = findSource(sources.get(profile.id) ?? [], profile.options.machine);
      if (!source) continue;
      const executables = configured.get(source.hostId) ?? new Set<string>();
      executables.add(profile.options.executable);
      configured.set(source.hostId, executables);
    }
    return hosts
      .map((host) => ({
        hostId: host.id,
        name: host.name,
        connected: host.status === "connected",
        executables: [...(configured.get(host.id) ?? [""])].sort(),
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.hostId.localeCompare(b.hostId));
  }

  function enabledOptions(projectId: string) {
    const saved = profiles.get(projectId);
    return saved?.enabled ? saved.options : null;
  }

  async function configured(projectId: string, target?: Target) {
    const values = enabledOptions(projectId);
    if (!values) return null;
    const selected = await checkout(projectId, values);
    if (
      target &&
      (target.host.id !== selected.hostId || target.projectCheckout?.path !== selected.config.root)
    )
      return null;
    return selected;
  }

  async function checkout(projectId: string, values: ProjectOptions) {
    const project = await bb.sdk.projects.get({ projectId });
    const source = selectSource(project.sources, values.machine.trim());
    return {
      projectName: project.name,
      hostId: source.hostId,
      config: {
        root: source.path,
        expectedUrl: project.gitRemoteUrl,
        remote: values.remote,
        branch: values.branch.trim(),
        configFile: values.configFile,
        executable: values.executable,
        allowCopiedFiles: values.allowCopiedFiles,
        runSetup: values.runSetup,
      },
    };
  }

  bb.rpc.register(dashboardContract, {
    dashboardProjects,
    async refreshGolden({ projectId, revision, generation }, ctx) {
      const profile = profiles.get(projectId);
      if (!profile?.enabled) throw new Error(scopeMessage);
      if (profile.revision !== revision)
        throw new Error("Project settings changed. Reload status before refreshing the image.");
      const selected = await checkout(projectId, profile.options);
      return host.call(
        "refreshGolden",
        { config: selected.config, generation },
        {
          hostId: selected.hostId,
          signal: ctx.experimental_signal,
          timeoutMs: 30_000,
        },
      );
    },
    async diagnostics({ projectId, draft }, ctx) {
      const enabled = enabledOptions(projectId);
      const values = draft ?? enabled;
      if (!values) throw new Error(scopeMessage);
      const selected = await checkout(projectId, values);
      // Preview drafts with the service's installed CLI. Only a saved path for this checkout may be executed.
      const custom =
        !!values.executable &&
        !(enabled?.machine === values.machine && enabled.executable === values.executable);
      const result = await host.call(
        "diagnostics",
        { ...selected.config, executable: custom ? "" : selected.config.executable },
        {
          hostId: selected.hostId,
          signal: ctx.experimental_signal,
          timeoutMs: 30_000,
        },
      );
      return {
        ...result,
        previewNote: custom
          ? "This preview uses clove on the machine service’s PATH. The dashboard will use the configured executable after you enable the project."
          : null,
      };
    },
    async diskUsage({ projectId }, ctx) {
      const selected = await configured(projectId);
      if (!selected) throw new Error(scopeMessage);
      return host.call("diskUsage", selected.config, {
        hostId: selected.hostId,
        signal: ctx.experimental_signal,
        timeoutMs: 90_000,
      });
    },
    async processes({ projectId, clone }, ctx) {
      const selected = await configured(projectId);
      if (!selected) throw new Error(scopeMessage);
      return host.call(
        "processes",
        { config: selected.config, clone },
        {
          hostId: selected.hostId,
          signal: ctx.experimental_signal,
          timeoutMs: 20_000,
        },
      );
    },
    machines,
    async version(input, ctx) {
      let target;
      if ("projectId" in input) {
        // Accept requests from older app bundles while a plugin update rolls out.
        const selected = await configured(input.projectId);
        if (!selected) throw new Error(scopeMessage);
        target = { hostId: selected.hostId, executable: selected.config.executable };
      } else {
        const machine = (await machines()).find((entry) => entry.hostId === input.hostId);
        if (!machine?.executables.includes(input.executable))
          throw new Error("This Clove executable is not configured on the selected machine.");
        target = input;
      }
      return host.call(
        "version",
        { executable: target.executable },
        {
          hostId: target.hostId,
          signal: ctx.experimental_signal,
          timeoutMs: 30_000,
        },
      );
    },
    async projectSettings() {
      return { projects: await bb.sdk.projects.list(), profiles: profiles.list() };
    },
    async saveProject({ projectId, revision, options, acknowledgedInstallScripts }) {
      const project = await bb.sdk.projects.get({ projectId });
      selectSource(project.sources, options.machine);
      profiles.save(projectId, revision, options, acknowledgedInstallScripts === true);
      changed();
      return null;
    },
    async disableProject({ projectId, revision }) {
      profiles.disable(projectId, revision);
      changed();
      return null;
    },
    async dashboard(input, ctx) {
      const projectId = input?.projectId ?? (await dashboardProjects())[0]?.id;
      if (!projectId) return null;
      const profile = profiles.get(projectId);
      if (!profile?.enabled) throw new Error(scopeMessage);
      const selected = await checkout(projectId, profile.options);
      const snapshot = await host.call("dashboard", selected.config, {
        hostId: selected.hostId,
        signal: ctx.experimental_signal,
        timeoutMs: 20_000,
      });
      return { ...snapshot, projectName: selected.projectName, revision: profile.revision };
    },
  });

  async function provision(
    target: Target & { thread: { id: string }; signal: AbortSignal; pathKey: string },
    branch: string,
    restore: boolean,
  ) {
    // Start the host RPC deadline after earlier launches on this checkout finish.
    return queue(JSON.stringify([target.host.id, target.projectCheckout?.path]), async () => {
      target.signal.throwIfAborted();
      const selected = await configured(target.project.id, target);
      if (!selected) return { status: "failed" as const, message: scopeMessage };
      const { clone, base } = await host.call(
        "create",
        {
          config: selected.config,
          threadId: target.thread.id,
          projectId: target.project.id,
          pathKey: target.pathKey,
          branch,
          restore,
        },
        { hostId: selected.hostId, signal: target.signal, timeoutMs: 30 * 60_000 },
      );
      return {
        status: "created" as const,
        path: clone.path,
        ownsPath: true,
        mergeBaseBranch: base,
        resource: clone,
      };
    });
  }

  bb.experimental_environments.register({
    id: "clove",
    displayName: "Clove",
    description: "Create a copy-on-write worktree from the configured Clove image.",
    icon: "clove/mark",
    requires: { gitCheckout: true },
    policy: { pathKeys: "per-attempt" },
    async availability(target) {
      try {
        const selected = await configured(target.project.id, target);
        if (!selected) return { status: "unavailable", message: scopeMessage };
        const result = await host.call("readiness", selected.config, {
          hostId: selected.hostId,
          timeoutMs: 15_000,
        });
        return result.ready
          ? { status: "available" }
          : { status: "setup-required", message: result.message };
      } catch (error) {
        return {
          status: "setup-required",
          message: error instanceof Error ? error.message : "Cannot read Clove configuration.",
        };
      }
    },
    async validate(target) {
      return (await configured(target.project.id, target))
        ? { action: "accept" }
        : { action: "refuse", message: scopeMessage };
    },
    create(target) {
      target.report.step("Creating worktree with Clove");
      return provision(target, target.suggestedBranchName, false);
    },
    restore(target) {
      const branch = target.previous.environment.branchName;
      if (!branch)
        return Promise.resolve({
          status: "failed" as const,
          message: "The previous environment has no recorded branch.",
        });
      return provision(target, branch, true);
    },
    async remove(target) {
      const hostId = target.hostId;
      if (!hostId) return { status: "failed", message: "The original Clove machine is missing." };
      // A preparing environment has no project in its remove context. The host
      // matches the receipt against saved checkouts on the original machine.
      const projects = await bb.sdk.projects.list();
      const checkouts = projects.flatMap((project) => {
        if (target.environment && project.id !== target.environment.projectId) return [];
        const profile = profiles.get(project.id);
        if (!profile) return [];
        const source = findSource(project.sources, profile.options.machine);
        return source?.hostId === hostId
          ? [{ projectId: project.id, root: source.path, executable: profile.options.executable }]
          : [];
      });
      const remove = () =>
        host.call(
          "remove",
          {
            pathKey: target.pathKey,
            path: target.path,
            checkouts,
            resource: target.resource === null ? null : ownership.parse(target.resource),
          },
          { hostId, signal: target.signal, timeoutMs: 30 * 60_000 },
        );
      const roots = new Set(checkouts.map((checkout) => checkout.root));
      if (roots.size === 1) await queue(JSON.stringify([hostId, checkouts[0]!.root]), remove);
      else await remove();
      return { status: "removed" };
    },
  });
}
