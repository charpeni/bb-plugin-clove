import { useMutation, useQuery } from "@tanstack/react-query";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import { useState, type ReactNode } from "react";
import type { DashboardSnapshot } from "./dashboard.js";
import type { dashboardContract } from "./contract.js";

import { queryClient, useProjectChanges } from "./project-query.js";
import {
  bytes,
  MachineVersions,
  CloneProcesses,
  DiskUsage,
  SetupDiagnostics,
} from "./inspection-panels.js";
import { ProjectSettings } from "./project-settings.js";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function Metric({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border border-border p-4">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-xl font-semibold tabular-nums">{value}</dd>
      <dd className="mt-1 text-xs text-muted-foreground">{children}</dd>
    </div>
  );
}

function isRefreshing({ status, refreshJob }: DashboardSnapshot) {
  return refreshJob === "running" || !!status.refresh || status.freshness?.refreshing != null;
}

function GoldenImage({
  projectId,
  snapshot,
}: {
  projectId: string;
  snapshot: DashboardSnapshot & { revision: string };
}) {
  const rpc = useRpc<typeof dashboardContract>();
  const { golden, base, freshness, refresh } = snapshot.status;
  const build = useMutation(
    {
      mutationFn: (generation: number) =>
        rpc.call("refreshGolden", { projectId, revision: snapshot.revision, generation }),
      onSettled: () =>
        queryClient.invalidateQueries({ queryKey: ["clove", "dashboard", projectId] }),
      retry: false,
    },
    queryClient,
  );
  const running = isRefreshing(snapshot);
  const stale = freshness?.stale ?? !!freshness?.reason;
  const distance =
    golden?.behind == null
      ? null
      : golden.behind === 0
        ? `At ${base}`
        : `${golden.behind} ${golden.behind === 1 ? "commit" : "commits"} behind ${base}`;
  const state = running
    ? refresh?.cancelling
      ? "Stopping refresh"
      : "Refreshing"
    : !golden
      ? "Not built"
      : stale
        ? "Stale"
        : freshness
          ? "Fresh"
          : "Freshness unknown";

  return (
    <section
      aria-labelledby="golden-image-heading"
      className={`rounded-lg border p-4 ${stale && !running ? "border-warning-text/50" : "border-border"}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 id="golden-image-heading" className="text-base font-semibold">
            Golden image
          </h2>
          <p role="status" className="break-words text-sm">
            <strong className={stale && !running ? "text-warning-text" : undefined}>{state}</strong>
            {distance && ` · ${distance}`}
            {running && refresh?.step && ` · ${refresh.step}`}
          </p>
          {golden && (
            <p className="text-xs text-muted-foreground">
              Generation {golden.generation} ·{" "}
              <code title={golden.commit}>{golden.commit.slice(0, 10)}</code> · Built{" "}
              {dateFormat.format(golden.created_at * 1000)}
              {golden.image_bytes != null && ` · ${bytes(golden.image_bytes)}`}
            </p>
          )}
        </div>
        {golden && (
          <button
            type="button"
            disabled={running || build.isPending}
            className="rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-60"
            onClick={() => build.mutate(golden.generation)}
          >
            {running
              ? "Refresh in progress"
              : build.isPending
                ? "Starting refresh…"
                : "Refresh golden image"}
          </button>
        )}
      </div>
      {golden ? (
        <div className="mt-3 space-y-1 text-sm">
          {stale && freshness?.reason && freshness.reason !== distance && (
            <p className="break-words">{freshness.reason}</p>
          )}
          {!!golden.failed_steps?.length && (
            <details>
              <summary className="cursor-pointer text-warning-text">
                {golden.failed_steps.length} image-build{" "}
                {golden.failed_steps.length === 1 ? "step failed" : "steps failed"}
              </summary>
              <ul className="list-disc space-y-1 break-all pl-5">
                {golden.failed_steps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ul>
            </details>
          )}
          <p>
            New clones use the new image once the refresh finishes. Existing branches keep their
            commits and working files.
          </p>
          <p className="text-muted-foreground">
            Refreshing can run the repository’s image-build scripts on the checkout machine.
          </p>
        </div>
      ) : (
        <p className="mt-2 text-sm">
          Build the first image with <code>clove init</code> in the trusted checkout. Review its
          setup commands before approving the build.
        </p>
      )}
      {build.error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {build.error.message}
        </p>
      )}
      {!running && snapshot.refreshJob === "failed" && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          The golden image refresh failed. Check disk space and run <code>clove doctor</code> in the
          source checkout before retrying.
        </p>
      )}
    </section>
  );
}

function Dashboard() {
  const rpc = useRpc<typeof dashboardContract>();
  useProjectChanges();
  const [selection, setSelection] = useState("");
  const projects = useQuery(
    {
      queryKey: ["clove", "projects"],
      queryFn: () => rpc.call("dashboardProjects"),
      refetchInterval: 15_000,
    },
    queryClient,
  );
  const selected = projects.data?.find((project) => project.id === selection) ?? projects.data?.[0];
  const query = useQuery(
    {
      queryKey: ["clove", "dashboard", selected?.id],
      queryFn: () => rpc.call("dashboard", { projectId: selected!.id }),
      enabled: !!selected,
      refetchInterval: (query) =>
        query.state.data && isRefreshing(query.state.data) ? 3_000 : 15_000,
      retry: false,
    },
    queryClient,
  );
  const snapshot = query.data;
  const mounted = snapshot?.clones.filter((clone) => clone.mounted).length;

  return (
    <div className="h-full min-h-0 overflow-auto">
      <main className="mx-auto max-w-5xl space-y-6 p-4 md:p-6">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">{selected?.name ?? "Clove dashboard"}</h1>
            {snapshot && (
              <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
                {snapshot.status.root}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {projects.data && projects.data.length > 1 && (
              <label className="flex items-center gap-2 text-sm">
                Project
                <select
                  className="rounded-md border border-border bg-background px-2 py-1.5"
                  value={selected?.id}
                  onChange={(event) => setSelection(event.target.value)}
                >
                  {projects.data.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {query.dataUpdatedAt > 0 && (
              <span className="text-xs text-muted-foreground">
                Updated {new Date(query.dataUpdatedAt).toLocaleTimeString()}
              </span>
            )}
            <button
              type="button"
              disabled={projects.isFetching || query.isFetching}
              onClick={() => {
                void projects.refetch();
                if (selected) void query.refetch();
              }}
              className="rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {query.isFetching ? "Reloading…" : "Reload status"}
            </button>
          </div>
        </header>
        {(projects.error || query.error) && (
          <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
            Couldn’t read Clove’s state. {(projects.error ?? query.error)?.message}
          </p>
        )}
        {projects.data?.length === 0 && (
          <section className="space-y-2 text-sm">
            <h2 className="text-base font-semibold">Set up Clove on the checkout machine</h2>
            <ol className="list-decimal space-y-2 pl-5">
              <li>
                Install Git and the{" "}
                <a
                  href="https://clove.fast/"
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  Clove CLI
                </a>{" "}
                separately on the BB machine that hosts the repository. Verify the install with{" "}
                <code>clove --version</code>.
              </li>
              <li>
                In the trusted source checkout, run <code>clove doctor</code>. For the default BB
                settings, set <code>copy = []</code> in Clove’s repository configuration. Run{" "}
                <code>clove init</code> and review its setup commands before approving the build.
              </li>
              <li>
                Add the registered BB project in{" "}
                <a href="/settings/plugins/clove" className="underline">
                  Clove settings
                </a>{" "}
                and acknowledge the install-script warning to enable it. If BB needs the CLI’s full
                path, enter it under <strong>Clove executable</strong>.
              </li>
            </ol>
          </section>
        )}
        {(projects.isLoading || query.isLoading) && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading Clove status…
          </p>
        )}
        {snapshot && (
          <>
            {selected && (
              <GoldenImage
                key={selected.id + snapshot.revision}
                projectId={selected.id}
                snapshot={snapshot}
              />
            )}
            <dl className="grid gap-3 sm:grid-cols-3">
              <Metric label="Clove clones" value={String(snapshot.clones.length)}>
                {mounted} mounted{snapshot.status.backend && ` · ${snapshot.status.backend}`}
              </Metric>
              <Metric
                label="Host disk free"
                value={snapshot.disk ? bytes(snapshot.disk.available) : "Unknown"}
              >
                {snapshot.disk && `of ${bytes(snapshot.disk.total)}`}
                {snapshot.status.trash.disk_low && (
                  <span className="font-medium text-warning-text"> · Low disk space</span>
                )}
              </Metric>
              <Metric label="Clove trash" value={bytes(snapshot.status.trash.bytes)}>
                {snapshot.status.trash.entries}{" "}
                {snapshot.status.trash.entries === 1 ? "entry" : "entries"}
              </Metric>
            </dl>
          </>
        )}
        <MachineVersions />
        {selected && (
          <div key={selected.id} className="space-y-6">
            <section className="space-y-2">
              <h2 className="text-base font-semibold">Setup diagnostics</h2>
              <SetupDiagnostics projectId={selected.id} />
            </section>
            <DiskUsage projectId={selected.id} />
          </div>
        )}
        {snapshot && selected && (
          <section aria-labelledby="clove-clones">
            <h2 id="clove-clones" className="mb-3 text-base font-semibold">
              Clones
            </h2>
            {snapshot.clones.length === 0 ? (
              <p className="text-sm text-muted-foreground">No Clove clones yet.</p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full border-collapse text-left text-sm">
                  <thead className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
                    <tr>
                      <th scope="col" className="p-3 font-medium">
                        Branch / clone
                      </th>
                      <th scope="col" className="p-3 font-medium">
                        Mount
                      </th>
                      <th scope="col" className="p-3 text-right font-medium">
                        Exclusive disk
                      </th>
                      <th scope="col" className="p-3 font-medium">
                        Created
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.clones.map((clone) => (
                      <tr
                        key={selected.id + clone.path}
                        className="border-b border-border last:border-0"
                      >
                        <td className="min-w-56 p-3">
                          <div className="break-all font-medium">
                            {clone.branch || "No branch reported"}
                          </div>
                          <div
                            title={clone.path}
                            className="mt-1 break-all font-mono text-xs text-muted-foreground"
                          >
                            {clone.name}
                          </div>
                          <CloneProcesses projectId={selected.id} clone={clone.name} />
                        </td>
                        <td className="whitespace-nowrap p-3">
                          <span
                            aria-hidden="true"
                            className={
                              clone.mounted
                                ? "mr-1.5 text-emerald-500"
                                : "mr-1.5 text-muted-foreground"
                            }
                          >
                            ●
                          </span>
                          {clone.mounted ? "Mounted" : "Unmounted"}
                        </td>
                        <td className="whitespace-nowrap p-3 text-right tabular-nums">
                          {bytes(clone.own_bytes)}
                        </td>
                        <td className="p-3 text-muted-foreground">
                          {clone.created_at == null
                            ? "Unknown"
                            : dateFormat.format(clone.created_at * 1000)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "additional-projects",
    component: ProjectSettings,
  });
  app.slots.navPanel({
    id: "dashboard",
    path: "dashboard",
    title: "Clove",
    icon: "clove/mark",
    component: Dashboard,
  });
});
