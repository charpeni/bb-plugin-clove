# Clove for BB

Create copy-on-write Git worktrees from a Clove golden image and inspect them in BB. **Manual setup is required.** The BB plugin connects to a separately installed Clove CLI. One plugin installation can serve multiple BB projects, with one source checkout and golden image per project.

## First-time setup

### 1. Install the CLI on the checkout machine

Install Git and the Clove CLI on the BB machine that hosts the project checkout. If BB uses a remote machine, run the commands there as the account that runs the BB machine service. Follow Clove’s filesystem setup for that operating system. [Clove installation instructions](https://clove.fast/)

```sh
git --version
clove --version
```

### 2. Prepare the repository

Open the trusted source checkout on that machine. Configure Clove’s base to the desired remote-tracking branch and check out the corresponding local branch. For a checkout-only image, set `copy = []` and `detect = false` in Clove’s repository configuration and omit setup steps. If using a custom Clove config file, set `CLOVE_CONFIG` to its path in this shell and use the same path in BB settings.

> [!WARNING]
> Run `clove init` only in a repository and branch you trust. Building the golden image can run detected or configured install scripts even when clone setup is off in BB. Those scripts run as the machine user and can read files and credentials available to that account. Review the setup commands Clove shows before approving the build.

Run `clove doctor` and resolve any filesystem or mount issues it reports. Then run `clove init` to build the golden image. Check `clove status` for a golden image generation and commit.

### 3. Connect BB to the prepared checkout

1. Add the repository as a BB project and register its local checkout on the prepared machine.
2. Install the BB plugin from a release or repository you trust. BB loads the plugin’s code during installation. Run these commands **in the plugin directory**.

   ```sh
   npm ci --ignore-scripts
   bb plugin install .
   ```

   You can also install from GitHub with `bb plugin install https://github.com/charpeni/bb-plugin-clove`.

3. Open **Settings → Plugins → Clove → Enabled projects**. Select the registered project, click **Add project**, and review its checkout machine, Git settings, and trust options. Use **Clove executable** if the BB machine service needs the CLI’s absolute path.
4. Click **Enable project**. Choose **View checks and setup scripts** to read the doctor report and configured commands, then click **I acknowledge** to enable the checkout. This acknowledgment is required even when optional clone setup is off.
5. Open **Clove** in BB’s navigation to confirm the image generation. Select **Clove** in the new-thread environment picker to create a clone.

Use the same list to add more projects. **Edit** changes one project’s options. **Disable** stops new launches and keeps its trees, cleanup records, and settings. To enable it again, select it under **Add project** and acknowledge the install-script warning. Choosing a default environment for new threads is a separate BB setting.

Upgrades import previously enabled projects and their settings into this list. A project that was waiting for acknowledgment stays disabled until you enable it. New projects start with the default checkout, the `origin` remote, and both trust options off.

## Configure

BB reads the checkout path and repository identity from the selected project. Before creating a clone, the plugin requires a clean source checkout and fast-forwards it to the configured base. BB disables Git hooks for its Git and Clove commands. The optional Clove setup steps still run when enabled.

| Setting                                                   | Behavior                                                                                                                                                                                                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checkout machine                                          | Leave blank to use the default registered checkout, or the sole checkout. Use an ID from `bb machine list` to select another registered machine.                                                                                                                     |
| Git remote                                                | Remote to fetch. Defaults to `origin`. Its URL must identify the repository registered with BB when the project has a Git URL.                                                                                                                                       |
| Source branch                                             | Leave blank to use the branch in Clove’s base. An explicit branch pins the expected base to `<remote>/<branch>`. The source checkout must be on that local branch.                                                                                                   |
| Clove config file                                         | Optional path on the machine, including `~/` paths. Leave blank for Clove’s normal config lookup.                                                                                                                                                                    |
| Clove executable                                          | Optional path on the machine. Leave blank when `clove` is on the BB machine service’s PATH.                                                                                                                                                                          |
| Allow copied files                                        | Off by default. Enable to use images with Clove’s configured local files, including ignored files. Review the copy list before enabling.                                                                                                                             |
| Run setup scripts on clone creation or restore (optional) | Off by default. Enable only for repositories and branches you trust. Creating or restoring a clone can run install scripts from that checkout or its dependencies. Review changes to setup scripts and dependency manifests before enabling this for a pull request. |

The plugin was tested with Clove 0.1.37 and 0.1.46 and BB 0.50.1. Provider selection and per-project defaults depend on your BB version. The optional companion patch in `patches/` targets BB 0.50.1.

## Dashboard and lifecycle

![Clove dashboard showing golden image freshness and disk usage for the example Field Atlas project](screenshots/clove/overview.png)

Open **Clove** in BB’s navigation. Use the project selector to switch between enabled projects. The dashboard opens on the first enabled project by name. It reports the selected project’s image, mounted clones, exclusive disk usage, trash and free space on the backing filesystem. It refreshes every 15 seconds while visible.

The **Golden image** section shows the current generation, commit, distance from the configured base, and Clove’s reason for marking the image stale. **Refresh golden image** starts a build on that project’s checkout machine. You can leave the page while it runs. The dashboard also shows refreshes started from a terminal or by Clove’s service. **Reload status** rereads the dashboard.

Clove builds a separate generation and switches new clones to it when ready. Existing branches, commits, and uncommitted files stay in their current trees. Image builds can run repository warm steps even with clone setup switched off. When **Allow copied files** is off, use `copy = []` in Clove’s configuration to build from BB.

The **Clove CLI by machine** section in settings and on the dashboard groups version and update information by BB machine. Projects using the same configured executable share a single entry. Executable overrides appear separately, and machines without enabled projects use the service’s `clove` on PATH. The plugin uses `clove --version` and Clove’s check-only release lookup. When a newer release is available it shows the version, and when the lookup fails it keeps the installed version visible. The release check refreshes hourly while the page is open.

Use **View checks and setup scripts** in the dashboard or while enabling a project. It reads Clove's doctor checks, suggested fixes, copy paths, and the current checkout's build and clone-setup commands. The preview runs on demand. When reviewing a new executable override, it uses the machine service's `clove` on PATH until the checkout is enabled.

Use **Check processes** on a clone to see the program names, PIDs, and listening ports that can block cleanup. BB includes these details when it refuses to remove a busy clone.

**Measure disk usage** uses the checkout machine's `clove du` (0.1.38 or later). The report counts shared blocks once and shows the space deleting each item could free. Clove reports estimates on btrfs with quota data and can return just the project total. Moving a clone to trash retains its blocks until the trash entry is deleted.

BB records each launch’s original checkout and Clove config file on the machine. Cleanup uses those paths even after you disable a project. If you move the Clove executable, update its path in project settings. Cleanup uses the saved executable for the same checkout and machine, including for older launches. If its project or checkout is no longer registered, cleanup uses the executable recorded at launch.

Cleanup checks ownership, refuses dirty or busy clones, preserves the Git branch and uses Clove’s trash policy. Restoration creates a fresh clone on the preserved branch in the original BB project’s enabled checkout. After a failed launch, the same thread can retry with the branch and commit verified during cleanup. If setup left uncommitted files, preserve them before retrying.

When upgrading from 0.2, select the original project, machine and Clove config first. Opening the environment picker for that project lets BB associate its older ownership records with the matching Clove pool. Existing worktrees stay in place.

## Development

Install the development dependencies with `npm ci`. Run `npm run lint` for Oxlint and `npm run format` to apply Oxfmt. Use `npm run format:check` to check formatting without writing files.

Run `npm run typecheck`, `npm test`, and `bb plugin build .` to verify the plugin. To load changes from an installed local checkout, run `bb plugin reload clove`.
