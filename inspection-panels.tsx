import { useMutation, useQuery } from "@tanstack/react-query";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { dashboardContract, ProjectOptions } from "./contract.js";
import { queryClient } from "./project-query.js";

const action =
  "rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-60";

export function bytes(value: number | null | undefined) {
  if (value == null) return "Unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${Number(value.toFixed(1))} ${units[index]}`;
}

export function MachineVersions() {
  const rpc = useRpc<typeof dashboardContract>();
  const machines = useQuery(
    {
      queryKey: ["clove", "machines"],
      queryFn: () => rpc.call("machines"),
      staleTime: 60_000,
      refetchInterval: 60_000,
      retry: false,
    },
    queryClient,
  );
  return (
    <section aria-label="Clove CLI by machine" className="space-y-2">
      <h2 className="text-sm font-semibold">Clove CLI by machine</h2>
      {machines.isPending && <p className="text-sm text-muted-foreground">Loading machines…</p>}
      {machines.error && (
        <p role="alert" className="text-sm">
          {machines.error.message}
        </p>
      )}
      {machines.data?.length === 0 && (
        <p className="text-sm text-muted-foreground">No BB machines registered.</p>
      )}
      {machines.data?.map((machine) => (
        <div key={machine.hostId} className="space-y-1 text-sm">
          <div className="font-medium">
            {machine.name}
            {!machine.connected && (
              <span className="ml-2 text-xs text-muted-foreground">Offline</span>
            )}
          </div>
          {machine.executables.map((executable) => (
            <div key={executable} className="flex flex-wrap items-baseline gap-x-3">
              <code className="break-all text-xs text-muted-foreground">
                {executable || "clove on PATH"}
              </code>
              {machine.connected && (
                <CloveVersion hostId={machine.hostId} executable={executable} />
              )}
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}

function CloveVersion({ hostId, executable }: { hostId: string; executable: string }) {
  const rpc = useRpc<typeof dashboardContract>();
  const version = useQuery(
    {
      queryKey: ["clove", "version", hostId, executable],
      queryFn: () => rpc.call("version", { hostId, executable }),
      staleTime: 60 * 60_000,
      refetchInterval: 60 * 60_000,
      retry: false,
    },
    queryClient,
  );
  const value = version.data;
  return (
    <span className="text-xs text-muted-foreground">
      {value ? (
        <>
          Clove CLI {value.installed}
          {value.updateAvailable ? (
            <strong className="ml-2 text-warning-text">Update available · {value.latest}</strong>
          ) : value.updateAvailable === false ? (
            " · Up to date"
          ) : (
            " · Update check unavailable"
          )}
        </>
      ) : version.isError ? (
        "Clove CLI version unavailable"
      ) : (
        "Checking Clove CLI version…"
      )}
      {(version.isError || value?.updateAvailable === null) && (
        <button
          type="button"
          className="ml-2 underline"
          disabled={version.isFetching}
          onClick={() => void version.refetch()}
        >
          Retry
        </button>
      )}
    </span>
  );
}

export function SetupDiagnostics({
  projectId,
  draft,
}: {
  projectId: string;
  draft?: ProjectOptions;
}) {
  const rpc = useRpc<typeof dashboardContract>();
  const read = useMutation(
    { mutationFn: () => rpc.call("diagnostics", draft ? { projectId, draft } : { projectId }) },
    queryClient,
  );
  const result = read.data;
  const plan = result?.plan;
  const image = result?.image;
  const issues = result?.checks?.filter((check) => check.level !== "ok") ?? [];
  const passed = result?.checks?.filter((check) => check.level === "ok") ?? [];
  return (
    <div className="space-y-3 text-sm">
      <button
        type="button"
        className={action}
        disabled={read.isPending}
        onClick={() => read.mutate()}
      >
        {read.isPending
          ? "Reading checkout…"
          : result
            ? "Refresh checks and scripts"
            : "View checks and setup scripts"}
      </button>
      {read.error && <p role="alert">{read.error.message}</p>}
      {result && (
        <div className="space-y-3 rounded-md border border-border bg-background p-3">
          {result.previewNote && <p>{result.previewNote}</p>}
          {result.errors.map((error) => (
            <p role="alert" key={error}>
              {error}
            </p>
          ))}
          {result.checks && (
            <div className="space-y-2">
              <h4 className="font-semibold">Doctor checks</h4>
              {issues.map((check, i) => (
                <div key={i}>
                  <p>
                    <strong>{check.name}</strong> · {check.level} · {check.detail}
                  </p>
                  {check.fix && (
                    <p className="text-muted-foreground">
                      Suggested fix <code className="break-all">{check.fix}</code>
                    </p>
                  )}
                </div>
              ))}
              {passed.length > 0 && (
                <details>
                  <summary className="cursor-pointer">{passed.length} checks passed</summary>
                  <ul className="mt-1 space-y-1">
                    {passed.map((check, i) => (
                      <li key={i}>
                        <strong>{check.name}</strong> · {check.detail}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          {image && (
            <div>
              <p>
                <strong>Golden image</strong> ·{" "}
                {image.golden ? `Generation ${image.golden.generation}` : "Build required"} ·{" "}
                {image.base}
              </p>
              {!!image.copy.length && (
                <p className="break-words">
                  Files recorded by Clove: {image.copy.join(", ")}.
                  {!result.allowCopiedFiles &&
                    " BB blocks launches while the image contains copied files."}
                </p>
              )}
            </div>
          )}
          {plan && (
            <div className="space-y-2">
              <h4 className="font-semibold">Commands from the current checkout</h4>
              <p>
                Configured base <code>{plan.base}</code> · Copy paths:{" "}
                {plan.copy?.length
                  ? plan.copy.join(", ")
                  : plan.copy === null
                    ? "Auto-detect local files"
                    : "None"}
              </p>
              {(["warm", "setup"] as const).map((phase) => {
                const steps = plan.steps.filter((step) => step[phase]);
                return (
                  <div key={phase}>
                    <h5 className="font-medium">
                      {phase === "warm"
                        ? "Image build or refresh"
                        : result.runSetup
                          ? "Clone creation or restore"
                          : "Clone setup · disabled in BB"}
                    </h5>
                    {steps.length ? (
                      <ol className="space-y-2">
                        {steps.map((step, i) => (
                          <li key={i}>
                            <span>{step.name}</span>
                            <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
                              {step[phase]}
                            </pre>
                            {phase === "setup" && !!step.watch?.length && (
                              <span className="text-xs text-muted-foreground">
                                When changed: {step.watch.join(", ")}
                              </span>
                            )}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="text-muted-foreground">No commands configured.</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function DiskUsage({ projectId }: { projectId: string }) {
  const rpc = useRpc<typeof dashboardContract>();
  const read = useMutation({ mutationFn: () => rpc.call("diskUsage", { projectId }) }, queryClient);
  const usage = read.data?.supported ? read.data.usage : null;
  return (
    <section className="space-y-2 text-sm">
      <h2 className="text-base font-semibold">Reclaimable disk space</h2>
      <button
        className={action}
        type="button"
        disabled={read.isPending}
        onClick={() => read.mutate()}
      >
        {read.isPending ? "Measuring…" : usage ? "Measure again" : "Measure disk usage"}
      </button>
      {read.error && <p role="alert">{read.error.message}</p>}
      {read.data?.supported === false && (
        <p role="status">
          Disk measurement requires Clove 0.1.38 or later on this project's checkout machine.
        </p>
      )}
      {usage && (
        <>
          <p>
            <strong>{bytes(usage.total_bytes)}</strong> used by this project, counting shared blocks
            once.
          </p>
          {usage.split === "unknown" ? (
            <p>
              Clove could measure only the total. On btrfs, per-clone estimates require quota data.
            </p>
          ) : (
            <>
              <p className="text-muted-foreground">
                {usage.split === "approximate" ? "Per-item figures are estimates. " : ""}
                Moving a clone to Clove’s trash keeps its blocks until the trash entry is deleted.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th scope="col" className="p-2">
                        Item
                      </th>
                      <th scope="col" className="p-2">
                        Type
                      </th>
                      <th scope="col" className="p-2 text-right">
                        Share of total
                      </th>
                      <th scope="col" className="p-2 text-right">
                        Reclaimable on deletion
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.items.map((item, i) => (
                      <tr key={i} className="border-b border-border last:border-0">
                        <td className="break-all p-2">{item.name}</td>
                        <td className="p-2">{item.kind.replaceAll("_", " ")}</td>
                        <td className="p-2 text-right tabular-nums">{bytes(item.bytes)}</td>
                        <td className="p-2 text-right tabular-nums">
                          {item.freed_bytes == null ? "—" : bytes(item.freed_bytes)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

export function CloneProcesses({ projectId, clone }: { projectId: string; clone: string }) {
  const rpc = useRpc<typeof dashboardContract>();
  const read = useMutation(
    { mutationFn: () => rpc.call("processes", { projectId, clone }) },
    queryClient,
  );
  return (
    <div className="mt-2 space-y-1 text-xs">
      <button
        type="button"
        className="underline disabled:opacity-60"
        disabled={read.isPending}
        onClick={() => read.mutate()}
      >
        {read.isPending
          ? "Checking processes…"
          : read.data
            ? "Recheck processes"
            : "Check processes"}
      </button>
      {read.error && <p role="alert">{read.error.message}</p>}
      {read.data?.length === 0 && <p role="status">No processes using this clone.</p>}
      {read.data && read.data.length > 0 && (
        <ul>
          {read.data.map((p) => (
            <li key={p.pid}>
              <strong>{p.command}</strong> · PID {p.pid}
              {p.ports.length > 0 && ` · listening on ${p.ports.join(", ")}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
