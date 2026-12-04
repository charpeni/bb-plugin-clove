import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { projectOptions, type ProjectOptions } from "./contract.ts";
import { projectFields } from "./project-fields.ts";

type Row = { id: string; revision: string; options: string; enabled: number };

export async function projectProfiles(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    "CREATE TABLE additional_projects (id TEXT PRIMARY KEY, revision TEXT NOT NULL, options TEXT NOT NULL)",
    "CREATE TABLE primary_trust (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), project_id TEXT)",
    "CREATE TABLE primary_activation (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), project_id TEXT, pending_token TEXT)",
    `ALTER TABLE additional_projects RENAME TO project_profiles;
     ALTER TABLE project_profiles ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
     CREATE TABLE profile_import (completed INTEGER PRIMARY KEY CHECK (completed = 1));`,
  ]);

  if (!db.prepare("SELECT completed FROM profile_import").get()) {
    // BB exposes old native values only through registered descriptors. Register them for this load only.
    const legacy = bb.settings.define({
      project: { type: "project", label: "Previous project selection" },
      machine: { type: "string", ...projectFields.machine },
      remote: { type: "string", ...projectFields.remote },
      branch: { type: "string", ...projectFields.branch },
      configFile: { type: "string", ...projectFields.configFile },
      executable: { type: "string", ...projectFields.executable },
      runSetup: { type: "boolean", ...projectFields.runSetup },
      allowCopiedFiles: { type: "boolean", ...projectFields.allowCopiedFiles },
    });
    const values = await legacy.get();
    db.transaction(() => {
      if (!db.prepare("INSERT OR IGNORE INTO profile_import VALUES (1)").run().changes) return;
      if (!values.project) return;
      const activation = db
        .prepare<[], { project_id: string | null; pending_token: string | null }>(
          "SELECT project_id, pending_token FROM primary_activation",
        )
        .get();
      const trust = db
        .prepare<[], { project_id: string | null }>("SELECT project_id FROM primary_trust")
        .get();
      const enabled =
        !activation ||
        (activation.project_id === values.project && activation.pending_token === null);
      const trusted = !trust || trust.project_id === values.project;
      const options = projectOptions.parse({
        ...values,
        runSetup: trusted && values.runSetup,
        allowCopiedFiles: trusted && values.allowCopiedFiles,
      });
      // If the same project had an independent profile, its settings already took precedence.
      db.prepare(
        "INSERT OR IGNORE INTO project_profiles (id, revision, options, enabled) VALUES (?, ?, ?, ?)",
      ).run(values.project, randomUUID(), JSON.stringify(options), Number(enabled));
    })();
    // Finish removing the native form once the first factory has committed and BB can serve the SDK request.
    bb.background.service("finish-settings-import", {
      start() {
        void bb.sdk.plugins
          .reload({ pluginId: bb.pluginId })
          .catch((error) => bb.log.warn(String(error)));
      },
    });
  }

  function decode(row: Row) {
    return {
      id: row.id,
      revision: row.revision,
      options: projectOptions.parse(JSON.parse(row.options)),
      enabled: !!row.enabled,
    };
  }
  function checkWrite(changes: number) {
    if (!changes)
      throw new Error(
        "This project’s settings changed. Reopen the project in Clove settings and try again.",
      );
  }
  function get(id: string) {
    const row = db.prepare<[string], Row>("SELECT * FROM project_profiles WHERE id = ?").get(id);
    return row && decode(row);
  }
  return {
    get,
    list() {
      return db.prepare<[], Row>("SELECT * FROM project_profiles ORDER BY id").all().map(decode);
    },
    save: db.transaction(
      (id: string, revision: string | null, options: ProjectOptions, acknowledged: boolean) => {
        const previous = get(id);
        if ((previous?.revision ?? null) !== revision) checkWrite(0);
        if (!previous?.enabled && !acknowledged)
          throw new Error("Acknowledge the install-script warning before enabling this project.");
        const next = randomUUID();
        if (!previous) {
          db.prepare(
            "INSERT INTO project_profiles (id, revision, options, enabled) VALUES (?, ?, ?, 1)",
          ).run(id, next, JSON.stringify(options));
        } else {
          checkWrite(
            db
              .prepare(
                "UPDATE project_profiles SET revision = ?, options = ?, enabled = 1 WHERE id = ? AND revision = ?",
              )
              .run(next, JSON.stringify(options), id, revision).changes,
          );
        }
      },
    ),
    disable(id: string, revision: string) {
      checkWrite(
        db
          .prepare(
            "UPDATE project_profiles SET enabled = 0, revision = ? WHERE id = ? AND revision = ? AND enabled = 1",
          )
          .run(randomUUID(), id, revision).changes,
      );
    },
  };
}
