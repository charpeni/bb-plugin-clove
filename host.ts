import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { contract } from "./contract.ts";
import { CloveWorktrees } from "./worktrees.ts";

// BB can abandon a cancelled RPC while a filesystem mutation is finishing.
// Keep the worker and its checkout queue alive until the command settles.
async function retained<T>(
  ctx: { experimental_retainWorker(): { dispose(): Promise<void> } },
  work: () => Promise<T>,
) {
  const lease = ctx.experimental_retainWorker();
  try {
    return await work();
  } finally {
    await lease.dispose();
  }
}

export default experimental_defineHostEntry({
  contract,
  handlers: {
    version: (config, ctx) => CloveWorktrees.version(config.executable, ctx.signal),
    dashboard: (config, ctx) => new CloveWorktrees(config).dashboard(ctx.signal),
    refreshGolden: ({ config, generation }, ctx) =>
      new CloveWorktrees(config).refreshGolden(config, generation, ctx.signal, () =>
        ctx.experimental_retainWorker(),
      ),
    diagnostics: (config, ctx) => new CloveWorktrees(config).diagnostics(config, ctx.signal),
    diskUsage: (config, ctx) => new CloveWorktrees(config).diskUsage(ctx.signal),
    processes: ({ config, clone }, ctx) => new CloveWorktrees(config).processes(clone, ctx.signal),
    readiness: (config, ctx) =>
      new CloveWorktrees(config).readiness(config, ctx.signal, ctx.experimental_paths.dataDir),
    create: (input, ctx) =>
      retained(ctx, () =>
        new CloveWorktrees(input.config).create(
          ctx.experimental_paths.dataDir,
          input,
          input.config,
          ctx.signal,
        ),
      ),
    remove: (input, ctx) =>
      retained(ctx, () => CloveWorktrees.remove(ctx.experimental_paths.dataDir, input, ctx.signal)),
  },
});
