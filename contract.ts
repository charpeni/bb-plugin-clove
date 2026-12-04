import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { diagnostics, processes, diskReport } from "./inspection.ts";
import { dashboardSnapshot } from "./dashboard.ts";
import { location, optionalHostPath, repoConfig } from "./configuration.ts";

export const ownership = z.object({ name: z.string(), id: z.string(), path: z.string() });
export const projectOptions = repoConfig.omit({ root: true, expectedUrl: true }).extend({
  machine: z.string().trim(),
});
export type ProjectOptions = z.infer<typeof projectOptions>;
const projectId = z.string().min(1);
const projectLabel = z.object({ id: projectId, name: z.string() });
const savedProject = z.object({
  id: projectId,
  enabled: z.boolean(),
  revision: z.string(),
  options: projectOptions,
});
export type SavedProject = z.infer<typeof savedProject>;

export const versionInfo = z.object({
  installed: z.string(),
  latest: z.string().nullable(),
  updateAvailable: z.boolean().nullable(),
});

const generation = z.number().int().nonnegative();
const refreshResult = z.enum(["started", "running", "changed"]);
const machineCli = z.object({ hostId: z.string().min(1), executable: optionalHostPath });
export const dashboardContract = defineRpcContract({
  dashboard: {
    input: z.object({ projectId }).nullable(),
    output: dashboardSnapshot.extend({ projectName: z.string(), revision: z.string() }).nullable(),
  },
  refreshGolden: {
    input: z.object({ projectId, revision: z.string(), generation }),
    output: refreshResult,
  },
  diagnostics: {
    input: z.object({ projectId, draft: projectOptions.optional() }),
    output: diagnostics.extend({ previewNote: z.string().nullable() }),
  },
  diskUsage: { input: z.object({ projectId }), output: diskReport },
  processes: { input: z.object({ projectId, clone: z.string().min(1) }), output: processes },
  machines: {
    input: z.null(),
    output: z.array(
      z.object({
        hostId: z.string(),
        name: z.string(),
        connected: z.boolean(),
        executables: z.array(optionalHostPath),
      }),
    ),
  },
  version: { input: z.union([machineCli, z.object({ projectId })]), output: versionInfo },
  dashboardProjects: { input: z.null(), output: z.array(projectLabel) },
  projectSettings: {
    input: z.null(),
    output: z.object({
      projects: z.array(
        projectLabel.extend({
          sources: z.array(
            z.object({ hostId: z.string(), path: z.string(), isDefault: z.boolean() }),
          ),
        }),
      ),
      profiles: z.array(savedProject),
    }),
  },
  saveProject: {
    input: z.object({
      projectId,
      revision: z.string().nullable(),
      options: projectOptions,
      acknowledgedInstallScripts: z.literal(true).optional(),
    }),
    output: z.null(),
  },
  disableProject: {
    input: z.object({ projectId, revision: z.string() }),
    output: z.null(),
  },
});

export const contract = defineRpcContract({
  version: { input: machineCli.pick({ executable: true }), output: versionInfo },
  dashboard: { input: location, output: dashboardSnapshot },
  refreshGolden: { input: z.object({ config: repoConfig, generation }), output: refreshResult },
  diagnostics: { input: repoConfig, output: diagnostics },
  diskUsage: { input: location, output: diskReport },
  processes: { input: z.object({ config: location, clone: z.string().min(1) }), output: processes },
  readiness: {
    input: repoConfig,
    output: z.object({ ready: z.boolean(), message: z.string() }),
  },
  create: {
    input: z.object({
      config: repoConfig,
      threadId: projectId,
      projectId,
      pathKey: z.string().min(1),
      branch: z.string().min(1),
      restore: z.boolean(),
    }),
    output: z.object({ clone: ownership, base: z.string() }),
  },
  remove: {
    input: z.object({
      pathKey: z.string().min(1),
      path: z.string().nullable(),
      resource: ownership.nullable(),
      checkouts: z.array(
        z.object({ projectId, root: location.shape.root, executable: optionalHostPath }),
      ),
    }),
    output: z.object({ removed: z.boolean() }),
  },
});
