import { z } from "zod";

const size = z.number().int().nonnegative();
export const doctorChecks = z.array(
  z.object({
    name: z.string(),
    level: z.string(),
    detail: z.string(),
    fix: z.string().nullish(),
  }),
);
export const setupPlan = z.object({
  base: z.string().nullable(),
  copy: z.array(z.string()).nullable(),
  steps: z.array(
    z.object({
      name: z.string(),
      warm: z.string().nullish(),
      setup: z.string().nullish(),
      watch: z.array(z.string()).optional(),
    }),
  ),
});
export const imageInspection = z.object({
  root: z.string(),
  base: z.string(),
  copy: z.array(z.string()),
  golden: z.object({ generation: z.number() }).nullable(),
});
export const diagnostics = z.object({
  checks: doctorChecks.nullable(),
  plan: setupPlan.nullable(),
  image: imageInspection.nullable(),
  errors: z.array(z.string()),
  runSetup: z.boolean(),
  allowCopiedFiles: z.boolean(),
});

export const cloneProcess = z.object({
  pid: z.number().int().positive(),
  command: z.string(),
  ports: z.array(z.number().int().min(0).max(65535)),
});
export const processes = z.array(cloneProcess);

export const repoUsage = z.object({
  root: z.string(),
  total_bytes: size,
  split: z.enum(["exact", "approximate", "unknown"]),
  items: z.array(
    z.object({ kind: z.string(), name: z.string(), bytes: size, freed_bytes: size.nullable() }),
  ),
});
export const diskReport = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(false) }),
  z.object({ supported: z.literal(true), usage: repoUsage }),
]);
