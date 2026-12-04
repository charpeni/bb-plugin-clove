import { z } from "zod";

// These paths are interpreted on the checkout's machine, never on the BB server.
export const optionalHostPath = z
  .string()
  .refine(
    (value) => value === "" || /^(?:\/|~\/)[^\0\r\n]*$/.test(value),
    "Enter an absolute path or a path starting with ~/.",
  );
export const remoteName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "Enter a Git remote name.");
export const location = z.object({
  root: z.string().startsWith("/"),
  configFile: optionalHostPath,
  executable: optionalHostPath,
});
export const repoConfig = location.extend({
  allowCopiedFiles: z.boolean(),
  runSetup: z.boolean(),
  remote: remoteName,
  branch: z.string(),
  expectedUrl: z.string().nullable(),
});
export type Location = z.infer<typeof location>;
export type RepoConfig = z.infer<typeof repoConfig>;

type Source = { hostId: string; path: string; isDefault: boolean };
export function findSource(sources: readonly Source[], machine: string) {
  const candidates = machine ? sources.filter((s) => s.hostId === machine) : sources;
  return candidates.find((s) => s.isDefault) ?? (candidates.length === 1 ? candidates[0] : null);
}

export function selectSource(sources: readonly Source[], machine: string) {
  const source = findSource(sources, machine);
  if (!source)
    throw new Error(
      machine
        ? "No unique project checkout on the selected machine. Check the Clove machine setting."
        : "Select a project with a checkout and a default machine, or enter a machine in Clove settings.",
    );
  return source;
}
