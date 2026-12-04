import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import clovePlugin from "../server.ts";
import { contract, dashboardContract } from "../contract.ts";

function project(id: string, hostId: string) {
  return {
    id,
    name: id,
    kind: "standard" as const,
    gitRemoteUrl: `https://git.example/${id}`,
    createdAt: 0,
    updatedAt: 0,
    sources: [{ hostId, path: `/src/${id}`, isDefault: true }],
  };
}
const first = project("primary", "host-one");
const second = project("additional", "host-two");
const disabled = project("disabled", "host-two");
const options = {
  machine: "host-two",
  remote: "upstream",
  branch: "release/stable",
  configFile: "/etc/clove.toml",
  executable: "/opt/clove",
  allowCopiedFiles: false,
  runSetup: false,
};

test("each opt-in routes the dashboard and environment provider to its own registered checkout", async (t) => {
  const projects = [first, second, disabled];
  const dataDir = await mkdtemp(join(tmpdir(), "clove-projects-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "clove",
    dataDir,
    experimental_declaredIconNames: ["mark"],
    sdk: {
      projects: {
        list: () => projects,
        get: ({ projectId }) => {
          const found = projects.find((p) => p.id === projectId);
          if (!found) throw new Error("Unknown project");
          return found;
        },
      },
    },
    experimental_callHostRpc: ({ method, hostId }) => {
      if (method === "version")
        return { installed: "0.1.37", latest: "0.1.46", updateAvailable: true };
      if (method === "refreshGolden") return "started";
      if (method === "diskUsage") return { supported: false };
      if (method === "processes") return [];
      if (method === "diagnostics")
        return {
          checks: [],
          plan: null,
          image: null,
          errors: [],
          runSetup: false,
          allowCopiedFiles: false,
        };
      if (method === "readiness") return { ready: true, message: "" };
      if (method === "create")
        return {
          clone: { name: "clone", id: "1", path: "/clone" },
          base: "upstream/release/stable",
        };
      if (method === "remove") return { removed: true };
      assert.equal(method, "dashboard");
      return {
        status: {
          root: hostId,
          base: "origin/main",
          backend: null,
          freshness: null,
          golden: null,
          trash: { entries: 0, bytes: 0, disk_low: false },
        },
        clones: [],
        disk: null,
      };
    },
  });
  t.after(async () => {
    await harness.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await clovePlugin(bb);
  const provider = harness.registrations.environmentProviders.get("clove")!;
  const settings = async () =>
    dashboardContract.projectSettings.output.parse(await harness.callRpc("projectSettings", null));
  const saved = async (id = second.id) => (await settings()).profiles.find((p) => p.id === id)!;
  const callDashboard = async (id?: string) =>
    dashboardContract.dashboard.output.parse(
      await harness.callRpc("dashboard", id ? { projectId: id } : null),
    );
  const target = (p: typeof first) => ({
    host: makeHostResponse({ id: p.sources[0].hostId }),
    project: p,
    inputs: null,
    gitRemote: p.gitRemoteUrl,
    projectCheckout: { path: p.sources[0].path, experimental_ownsPath: false },
  });
  const save = (revision: string | null, values = options) =>
    harness.callRpc("saveProject", {
      projectId: second.id,
      revision,
      options: values,
      acknowledgedInstallScripts: true,
    });

  assert.equal(await callDashboard(), null);
  assert.equal((await provider.availability!(target(first))).status, "unavailable");
  assert.equal((await provider.validate!(target(first))).action, "refuse");
  await assert.rejects(callDashboard(first.id), /acknowledge/i);
  assert.equal(harness.experimental_hostRpcCalls.length, 0);
  const firstOptions = {
    ...options,
    machine: "",
    remote: "origin",
    branch: "main",
    configFile: "",
    executable: "",
    runSetup: true,
    allowCopiedFiles: true,
  };
  await harness.callRpc("diagnostics", { projectId: first.id, draft: firstOptions });
  assert.equal(harness.experimental_hostRpcCalls.at(-1)?.hostId, first.sources[0].hostId);
  assert.equal((await provider.availability!(target(first))).status, "unavailable");
  await harness.callRpc("saveProject", {
    projectId: first.id,
    revision: null,
    options: firstOptions,
    acknowledgedInstallScripts: true,
  });
  assert.equal((await callDashboard())?.projectName, first.name);
  assert.deepEqual(await provider.availability!(target(first)), { status: "available" });
  assert.deepEqual(harness.experimental_hostRpcCalls.at(-1)?.input, {
    root: first.sources[0].path,
    expectedUrl: first.gitRemoteUrl,
    branch: "main",
    remote: "origin",
    configFile: "",
    executable: "",
    runSetup: true,
    allowCopiedFiles: true,
  });
  const before = harness.experimental_hostRpcCalls.length;
  assert.equal((await provider.validate!(target(second))).action, "refuse");
  await assert.rejects(callDashboard(disabled.id));
  await assert.rejects(harness.callRpc("diskUsage", { projectId: disabled.id }));
  await assert.rejects(harness.callRpc("processes", { projectId: disabled.id, clone: "topic" }));
  await assert.rejects(harness.callRpc("diagnostics", { projectId: disabled.id }));
  await assert.rejects(save(null, { ...options, machine: "host-one" }));
  await assert.rejects(save(null, { ...options, executable: "relative/clove" }));
  assert.equal(harness.experimental_hostRpcCalls.length, before);

  await assert.rejects(
    harness.callRpc("saveProject", { projectId: second.id, revision: null, options }),
    /acknowledge/i,
  );
  assert.equal((await settings()).profiles.length, 1);
  const preview = await harness.callRpc("diagnostics", {
    projectId: second.id,
    draft: { ...options, executable: "/unapproved/program", root: "/unregistered" },
  });
  assert.ok(dashboardContract.diagnostics.output.parse(preview).previewNote);
  const previewCall = harness.experimental_hostRpcCalls.at(-1)!;
  assert.equal(previewCall.hostId, "host-two");
  assert.equal((previewCall.input as typeof options).executable, "");
  assert.equal((previewCall.input as { root: string }).root, second.sources[0].path);
  assert.equal((await provider.validate!(target(second))).action, "refuse");
  await save(null);
  assert.deepEqual(await harness.callRpc("version", { projectId: second.id }), {
    installed: "0.1.37",
    latest: "0.1.46",
    updateAvailable: true,
  });
  assert.equal(harness.experimental_hostRpcCalls.at(-1)?.hostId, "host-two");
  await harness.callRpc("diskUsage", { projectId: second.id });
  assert.equal(harness.experimental_hostRpcCalls.at(-1)?.hostId, "host-two");
  await harness.callRpc("processes", { projectId: second.id, clone: "topic" });
  assert.equal(harness.experimental_hostRpcCalls.at(-1)?.hostId, "host-two");
  await harness.callRpc("diagnostics", { projectId: second.id });
  assert.equal(
    contract.diagnostics.input.parse(harness.experimental_hostRpcCalls.at(-1)?.input).executable,
    options.executable,
  );

  const original = await saved();
  const image = await callDashboard(second.id);
  assert.equal(image?.revision, original.revision);
  const refresh = (id: string, revision: string) =>
    harness.callRpc("refreshGolden", { projectId: id, revision, generation: 4 });
  const beforeRefresh = harness.experimental_hostRpcCalls.length;
  await assert.rejects(refresh(disabled.id, original.revision), /Enable this project/);
  await assert.rejects(refresh(second.id, "old-settings"), /settings changed/);
  assert.equal(harness.experimental_hostRpcCalls.length, beforeRefresh);
  assert.equal(await refresh(second.id, original.revision), "started");
  const refreshed = harness.experimental_hostRpcCalls.at(-1)!;
  assert.equal(refreshed.hostId, "host-two");
  assert.equal(
    (refreshed.input as { config: { root: string } }).config.root,
    second.sources[0].path,
  );

  assert.deepEqual(
    await harness.callRpc("dashboardProjects", null),
    [second, first].map(({ id, name }) => ({ id, name })),
  );
  assert.equal((await callDashboard(second.id))?.status.root, "host-two");
  assert.equal((await provider.validate!(target(second))).action, "accept");
  assert.equal(
    (await provider.validate!({ ...target(second), host: target(first).host })).action,
    "refuse",
  );
  assert.equal(
    (
      await provider.validate!({
        ...target(second),
        projectCheckout: target(first).projectCheckout,
      })
    ).action,
    "refuse",
  );
  const launch = {
    ...target(second),
    signal: AbortSignal.timeout(2000),
    attempt: 1,
    pathKey: "launch",
    suggestedBranchName: "topic",
    experimental_claimPath: async () => true,
    thread: makeThreadResponse(),
    report: { step() {}, log() {} },
  };
  assert.equal((await provider.create(launch)).status, "created");
  const { machine, ...selectedOptions } = options;
  const call = harness.experimental_hostRpcCalls.at(-1)!;
  assert.equal(call.hostId, machine);
  assert.deepEqual(call.input, {
    config: { ...selectedOptions, root: second.sources[0].path, expectedUrl: second.gitRemoteUrl },
    projectId: second.id,
    threadId: launch.thread.id,
    pathKey: "launch",
    branch: "topic",
    restore: false,
  });
  const previous = {
    environment: {
      id: "retired",
      name: null,
      projectId: second.id,
      hostId: machine,
      path: null,
      isGitRepo: true,
      isWorktree: true,
      branchName: "archived-topic",
      baseBranch: null,
      defaultBranch: null,
      mergeBaseBranch: null,
      status: "destroyed" as const,
      environmentProviderId: "clove",
      lifecycle: { phase: "destroyed" as const, retireAt: null, teardown: null },
      hostLifecycle: "active" as const,
      environmentProviderSelection: null,
      environmentProviderInstanceKey: null,
      managed: true,
      workspaceProvisionType: "managed-worktree" as const,
      createdAt: 0,
      updatedAt: 0,
    },
    resource: null,
  };
  assert.equal(
    (await provider.restore!({ ...launch, pathKey: "restore", previous })).status,
    "created",
  );
  assert.deepEqual(harness.experimental_hostRpcCalls.at(-1)?.input, {
    ...(call.input as object),
    pathKey: "restore",
    branch: "archived-topic",
    restore: true,
  });

  await assert.rejects(save(null), /settings changed/);
  await save(original.revision, { ...options, branch: "next" });
  await assert.rejects(save(original.revision), /settings changed/);
  await assert.rejects(
    harness.callRpc("disableProject", { projectId: second.id, revision: original.revision }),
    /settings changed/,
  );
  await harness.callRpc("disableProject", {
    projectId: first.id,
    revision: (await saved(first.id)).revision,
  });
  assert.equal((await callDashboard())?.projectName, second.name);
  await harness.callRpc("disableProject", {
    projectId: second.id,
    revision: (await saved()).revision,
  });
  assert.equal(await callDashboard(), null);
  const paused = await saved();
  assert.equal(paused.enabled, false);
  assert.equal(paused.options.branch, "next");
  await assert.rejects(
    harness.callRpc("saveProject", {
      projectId: second.id,
      revision: paused.revision,
      options: paused.options,
    }),
    /acknowledge/i,
  );
  await assert.rejects(harness.callRpc("version", { projectId: second.id }), /Enable this project/);
  assert.equal((await provider.availability!(target(second))).status, "unavailable");
  await provider.remove({
    ...launch,
    hostId: machine,
    environment: null,
    resource: null,
    path: null,
  });
  assert.deepEqual(
    contract.remove.input.parse(harness.experimental_hostRpcCalls.at(-1)?.input).checkouts,
    [{ projectId: second.id, root: second.sources[0].path, executable: options.executable }],
  );
  await save(paused.revision, paused.options);
  assert.equal((await provider.validate!(target(second))).action, "accept");
  projects.splice(projects.indexOf(second), 1);
  assert.deepEqual(await harness.callRpc("dashboardProjects", null), []);
  await harness.callRpc("disableProject", {
    projectId: second.id,
    revision: (await saved()).revision,
  });
  assert.equal(
    (
      await provider.remove({
        ...launch,
        hostId: machine,
        environment: null,
        resource: null,
        path: "/clone",
      })
    ).status,
    "removed",
  );
  assert.equal(harness.experimental_hostRpcCalls.at(-1)?.hostId, machine);
});

test("the enabled list and revisions survive a plugin reload", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "clove-reload-"));
  let host = createFakePluginHost({
    pluginId: "clove",
    dataDir,
    experimental_declaredIconNames: ["mark"],
    sdk: { projects: { list: () => [second], get: () => second } },
  });
  t.after(async () => {
    await host.harness.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await clovePlugin(host.bb);
  await host.harness.callRpc("saveProject", {
    projectId: second.id,
    revision: null,
    options,
    acknowledgedInstallScripts: true,
  });
  const before = await host.harness.callRpc("projectSettings", null);
  host = await host.harness.reload(clovePlugin);
  assert.deepEqual(await host.harness.callRpc("projectSettings", null), before);
  assert.deepEqual(await host.harness.callRpc("dashboardProjects", null), [
    { id: second.id, name: second.name },
  ]);
});

for (const scenario of ["enabled", "pending", "overlap", "v0.4"] as const) {
  test(`importing the legacy project selection (${scenario}) preserves choices exactly once`, async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "clove-import-"));
    let host = createFakePluginHost({
      pluginId: "clove",
      dataDir,
      experimental_declaredIconNames: ["mark"],
      settings: {
        project: first.id,
        machine: "host-one",
        branch: "release",
        runSetup: true,
        allowCopiedFiles: true,
      },
      sdk: { projects: { list: () => [first, second], get: () => first } },
    });
    t.after(async () => {
      await host.harness.dispose();
      await rm(dataDir, { recursive: true, force: true });
    });
    const migrations = [
      "CREATE TABLE additional_projects (id TEXT PRIMARY KEY, revision TEXT NOT NULL, options TEXT NOT NULL)",
      "CREATE TABLE primary_trust (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), project_id TEXT)",
      "CREATE TABLE primary_activation (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), project_id TEXT, pending_token TEXT)",
    ];
    const db = host.bb.storage.database();
    host.bb.storage.migrate(db, scenario === "v0.4" ? migrations.slice(0, 2) : migrations);
    db.prepare("INSERT INTO primary_trust VALUES (1, ?)").run(
      scenario === "enabled" ? first.id : null,
    );
    if (scenario !== "v0.4")
      db.prepare("INSERT INTO primary_activation VALUES (1, ?, ?)").run(
        first.id,
        scenario === "pending" ? "token" : null,
      );
    db.prepare("INSERT INTO additional_projects VALUES (?, ?, ?)").run(
      scenario === "overlap" ? first.id : second.id,
      "old",
      JSON.stringify(options),
    );
    await clovePlugin(host.bb);
    const settings = async () =>
      dashboardContract.projectSettings.output.parse(
        await host.harness.callRpc("projectSettings", null),
      );
    const initial = (await settings()).profiles;
    const former = initial.find((p) => p.id === first.id)!;
    assert.equal(former.enabled, scenario !== "pending");
    assert.equal(former.options.runSetup, scenario === "enabled");
    assert.equal(former.options.allowCopiedFiles, scenario === "enabled");
    if (scenario === "overlap") assert.deepEqual(former.options, options);
    else assert.equal(former.options.branch, "release");
    if (former.enabled)
      await host.harness.callRpc("disableProject", {
        projectId: first.id,
        revision: former.revision,
      });
    host = await host.harness.reload(clovePlugin);
    assert.equal(Object.keys(host.harness.registrations.settingsDescriptors).length, 0);
    assert.equal((await settings()).profiles.find((p) => p.id === first.id)?.enabled, false);
    assert.equal((await settings()).profiles.length, scenario === "overlap" ? 1 : 2);
  });
}

test("machine version checks deduplicate configured paths and work before enabling a project", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "clove-machines-"));
  const workspace = [
    project("one", "h1"),
    project("two", "h1"),
    project("custom", "h1"),
    project("other", "h2"),
  ];
  const { bb, harness } = createFakePluginHost({
    pluginId: "clove",
    dataDir,
    experimental_declaredIconNames: ["mark"],
    sdk: {
      hosts: {
        list: () =>
          ["h1", "h2", "h3"].map((id) =>
            makeHostResponse({ id, name: id, status: id === "h3" ? "disconnected" : "connected" }),
          ),
      },
      projects: {
        list: () => workspace,
        get: ({ projectId }) => workspace.find((p) => p.id === projectId),
      },
    },
    experimental_callHostRpc: ({ method }) => {
      assert.equal(method, "version");
      return { installed: "0.1.46", latest: "0.1.47", updateAvailable: true };
    },
  });
  t.after(async () => {
    await harness.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await clovePlugin(bb);
  const machines = async () =>
    dashboardContract.machines.output.parse(await harness.callRpc("machines", null));
  const version = (hostId: string, executable = "") =>
    harness.callRpc("version", { hostId, executable });
  const initial = await machines();
  assert.deepEqual(
    initial.map((m) => m.executables),
    [[""], [""], [""]],
  );
  assert.equal(initial[2]?.connected, false);
  await version("h1");
  assert.deepEqual(harness.experimental_hostRpcCalls.at(-1)?.input, { executable: "" });
  for (const p of workspace) {
    const executable = p.id === "custom" ? "/opt/clove-beta" : "/opt/clove-stable";
    await harness.callRpc("saveProject", {
      projectId: p.id,
      revision: null,
      options: { ...options, machine: "", executable },
      acknowledgedInstallScripts: true,
    });
  }
  assert.deepEqual(
    (await machines()).map((m) => m.executables),
    [["/opt/clove-beta", "/opt/clove-stable"], ["/opt/clove-stable"], [""]],
  );
  await version("h1", "/opt/clove-beta");
  assert.equal(harness.experimental_hostRpcCalls.at(-1)?.hostId, "h1");
  assert.deepEqual(harness.experimental_hostRpcCalls.at(-1)?.input, {
    executable: "/opt/clove-beta",
  });
  await version("h2", "/opt/clove-stable");
  assert.equal(harness.experimental_hostRpcCalls.at(-1)?.hostId, "h2");
  const calls = harness.experimental_hostRpcCalls.length;
  await assert.rejects(version("h2", "/opt/clove-beta"), /not configured/);
  await assert.rejects(version("unknown"), /not configured/);
  const view = dashboardContract.projectSettings.output.parse(
    await harness.callRpc("projectSettings", null),
  );
  const beta = view.profiles.find((p) => p.id === "custom")!;
  await harness.callRpc("disableProject", { projectId: beta.id, revision: beta.revision });
  await assert.rejects(version("h1", "/opt/clove-beta"), /not configured/);
  assert.equal(harness.experimental_hostRpcCalls.length, calls);
});
