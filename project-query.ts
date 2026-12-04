import { QueryClient } from "@tanstack/react-query";
import { useRealtime } from "@get-bb/plugin-sdk/app";

export const queryClient = new QueryClient();

export function invalidateProjects() {
  return queryClient.invalidateQueries({ queryKey: ["clove"] });
}

export function useProjectChanges() {
  useRealtime("projects-changed", invalidateProjects);
}
