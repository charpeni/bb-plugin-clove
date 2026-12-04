import { z } from "zod";

export const imageStatus = z.object({
  root: z.string(),
  base: z.string(),
  backend: z.string().nullable(),
  refresh: z.object({ step: z.string().nullish(), cancelling: z.boolean().optional() }).nullish(),
  freshness: z
    .object({
      stale: z.boolean().optional(),
      refreshing: z.number().nullable(),
      reason: z.string().nullable(),
    })
    .nullable(),
  golden: z
    .object({
      generation: z.number(),
      commit: z.string(),
      created_at: z.number(),
      failed_steps: z.array(z.string()).optional(),
      behind: z.number().nullish(),
      image_bytes: z.number().nullish(),
    })
    .nullable(),
  trash: z.object({
    entries: z.number(),
    bytes: z.number(),
    disk_low: z.boolean(),
  }),
});

export const dashboardClones = z.array(
  z.object({
    name: z.string(),
    branch: z.string().nullable(),
    path: z.string(),
    mounted: z.boolean(),
    own_bytes: z.number().nullish(),
    created_at: z.number().nullish(),
  }),
);

export const dashboardSnapshot = z.object({
  status: imageStatus,
  refreshJob: z.enum(["running", "failed"]).optional(),
  clones: dashboardClones,
  disk: z.object({ available: z.number(), total: z.number() }).nullable(),
});

export type DashboardSnapshot = z.infer<typeof dashboardSnapshot>;
