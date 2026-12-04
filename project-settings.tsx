import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { dashboardContract, ProjectOptions, SavedProject } from "./contract.js";
import { MachineVersions, SetupDiagnostics } from "./inspection-panels.js";
import { projectFields } from "./project-fields.js";
import { invalidateProjects, queryClient, useProjectChanges } from "./project-query.js";

const control = "rounded-md border border-border bg-background px-2 py-1.5 text-sm";
const button =
  "rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50";
const initialOptions: ProjectOptions = {
  machine: projectFields.machine.default,
  remote: projectFields.remote.default,
  branch: projectFields.branch.default,
  configFile: projectFields.configFile.default,
  executable: projectFields.executable.default,
  allowCopiedFiles: projectFields.allowCopiedFiles.default,
  runSetup: projectFields.runSetup.default,
};
type Source = { hostId: string; path: string; isDefault: boolean };

function InstallScriptWarning({
  projectId,
  draft,
  name,
  busy,
  error,
  onAcknowledge,
  onBack,
}: {
  projectId: string;
  draft?: ProjectOptions;
  name: string;
  busy: boolean;
  error: Error | null;
  onAcknowledge: () => void;
  onBack?: () => void;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section
      aria-labelledby={id}
      className="space-y-3 rounded-md border border-warning-text/30 bg-warning-text/5 p-4 text-sm"
    >
      <h3 ref={heading} tabIndex={-1} id={id} className="font-semibold">
        Install scripts can run on the checkout machine
      </h3>
      <p>
        Building or refreshing a Clove image can run install scripts from the repository or its
        dependencies.
        {draft?.runSetup
          ? "Clone setup scripts are enabled for this project."
          : "Clone setup scripts are switched off for this project."}
        These commands run as the machine user and can read its files and credentials.
      </p>
      <p>
        Review Clove’s doctor report and the scripts configured for this checkout. Opening the
        report only reads this information.
      </p>
      <SetupDiagnostics projectId={projectId} draft={draft} />
      <p>
        Choose <strong>I acknowledge</strong> to enable Clove for <strong>{name}</strong>. Only
        enable repositories and branches you trust.
      </p>
      {error && (
        <p role="alert" className="text-destructive">
          {error.message}
        </p>
      )}
      <div className="flex gap-2">
        <button type="button" className={button} disabled={busy} onClick={onAcknowledge}>
          I acknowledge
        </button>
        {onBack && (
          <button type="button" className={button} disabled={busy} onClick={onBack}>
            Back
          </button>
        )}
      </div>
    </section>
  );
}

function ProjectEditor({
  id,
  name,
  sources,
  saved,
  onClose,
}: {
  id: string;
  name: string;
  sources: Source[];
  saved?: SavedProject;
  onClose: () => void;
}) {
  const rpc = useRpc<typeof dashboardContract>();
  const [options, setOptions] = useState(saved?.options ?? initialOptions);
  const [reviewing, setReviewing] = useState(false);
  const save = useMutation(
    {
      mutationFn: (acknowledgedInstallScripts?: true) =>
        rpc.call("saveProject", {
          projectId: id,
          revision: saved?.revision ?? null,
          options,
          ...(acknowledgedInstallScripts && { acknowledgedInstallScripts }),
        }),
      onSuccess: async () => {
        await invalidateProjects();
        onClose();
      },
      onError: () => {
        void invalidateProjects();
      },
    },
    queryClient,
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    if (saved?.enabled) save.mutate(undefined);
    else setReviewing(true);
  }
  if (reviewing)
    return (
      <InstallScriptWarning
        projectId={id}
        draft={options}
        name={name}
        busy={save.isPending}
        error={save.error}
        onAcknowledge={() => save.mutate(true)}
        onBack={() => setReviewing(false)}
      />
    );
  return (
    <form onSubmit={submit} className="space-y-4 rounded-md border border-border p-4">
      <h3 className="text-sm font-semibold">{name}</h3>
      {!saved?.enabled && (
        <p className="text-xs text-muted-foreground">
          Install the Clove CLI on the checkout machine and build its image with clove init in the
          trusted checkout.
        </p>
      )}
      <fieldset disabled={save.isPending} className="space-y-4">
        <label className="grid gap-1 text-sm">
          Checkout machine
          <select
            className={control}
            value={options.machine}
            onChange={(event) => setOptions({ ...options, machine: event.target.value })}
          >
            <option value="">Project default checkout</option>
            {options.machine && !sources.some((source) => source.hostId === options.machine) && (
              <option value={options.machine}>{options.machine} (unregistered)</option>
            )}
            {sources.map((source) => (
              <option key={source.hostId + source.path} value={source.hostId}>
                {source.hostId} · {source.path}
                {source.isDefault ? " (default)" : ""}
              </option>
            ))}
          </select>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          {(["remote", "branch", "configFile", "executable"] as const).map((field) => (
            <label key={field} className="grid content-start gap-1 text-sm">
              {projectFields[field].label}
              <input
                className={control}
                value={options[field]}
                required={field === "remote"}
                onChange={(event) => setOptions({ ...options, [field]: event.target.value })}
              />
              <span className="text-xs text-muted-foreground">
                {projectFields[field].description}
              </span>
            </label>
          ))}
        </div>
        {(["allowCopiedFiles", "runSetup"] as const).map((field) => (
          <label key={field} className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={options[field]}
              onChange={(event) => setOptions({ ...options, [field]: event.target.checked })}
            />
            <span>
              {projectFields[field].label}
              <span className="block text-xs text-muted-foreground">
                {projectFields[field].description}
              </span>
            </span>
          </label>
        ))}
        {saved?.enabled && (
          <SetupDiagnostics key={JSON.stringify(options)} projectId={id} draft={options} />
        )}
        {save.error && (
          <p role="alert" className="text-sm text-destructive">
            {save.error.message}
          </p>
        )}
        <div className="flex gap-2">
          <button type="submit" className={button}>
            {saved?.enabled ? "Save changes" : "Enable project"}
          </button>
          <button type="button" onClick={onClose} className={button}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}

export function ProjectSettings() {
  const rpc = useRpc<typeof dashboardContract>();
  useProjectChanges();
  const settings = useQuery(
    {
      queryKey: ["clove", "settings"],
      queryFn: () => rpc.call("projectSettings"),
    },
    queryClient,
  );
  const [addId, setAddId] = useState("");
  // Capture the revision when editing starts so a stale draft cannot overwrite another user's changes.
  const [editing, setEditing] = useState<{ id: string; saved?: SavedProject } | null>(null);
  const disable = useMutation(
    {
      mutationFn: (entry: SavedProject) =>
        rpc.call("disableProject", { projectId: entry.id, revision: entry.revision }),
      onSettled: invalidateProjects,
    },
    queryClient,
  );
  const view = settings.data;
  if (!view)
    return (
      <p className="text-sm" role={settings.error ? "alert" : "status"}>
        {settings.error?.message ?? "Loading projects…"}
      </p>
    );
  const enabled = view.profiles.filter((entry) => entry.enabled);
  const eligible = view.projects.filter(
    (p) => p.sources.length && !enabled.some((entry) => entry.id === p.id),
  );
  const selectedId = eligible.some((p) => p.id === addId) ? addId : "";
  const project = view.projects.find((p) => p.id === editing?.id);
  return (
    <div className="space-y-4">
      <MachineVersions />
      <h3 className="text-sm font-semibold">Enabled projects</h3>
      {enabled.length === 0 && (
        <p className="text-sm text-muted-foreground">No projects enabled.</p>
      )}
      {enabled.map((entry) => {
        const registered = view.projects.find((p) => p.id === entry.id);
        return (
          <div key={entry.id} className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-medium">{registered?.name ?? entry.id}</div>
              {!registered && (
                <span className="text-xs text-muted-foreground">Project removed from BB</span>
              )}
            </div>
            <div className="flex gap-2">
              {registered && (
                <button
                  type="button"
                  className={button}
                  disabled={!!editing || disable.isPending}
                  onClick={() => setEditing({ id: entry.id, saved: entry })}
                >
                  Edit
                </button>
              )}
              <button
                type="button"
                className={button}
                disabled={!!editing || disable.isPending}
                onClick={() => disable.mutate(entry)}
              >
                Disable
              </button>
            </div>
          </div>
        );
      })}
      {enabled.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Disabling stops new Clove launches. Existing trees and saved project settings are kept.
        </p>
      )}
      {disable.error && (
        <p role="alert" className="text-sm text-destructive">
          {disable.error.message}
        </p>
      )}
      {editing ? (
        <ProjectEditor
          key={editing.id}
          id={editing.id}
          saved={editing.saved}
          name={project?.name ?? editing.id}
          sources={project?.sources ?? []}
          onClose={() => setEditing(null)}
        />
      ) : eligible.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Project to add"
            className={control}
            value={selectedId}
            onChange={(event) => setAddId(event.target.value)}
          >
            <option value="">Select a project</option>
            {eligible.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={button}
            disabled={!selectedId || disable.isPending}
            onClick={() => {
              setEditing({
                id: selectedId,
                saved: view.profiles.find((entry) => entry.id === selectedId),
              });
              setAddId("");
            }}
          >
            Add project
          </button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Register another project checkout in BB to enable it here.
        </p>
      )}
    </div>
  );
}
