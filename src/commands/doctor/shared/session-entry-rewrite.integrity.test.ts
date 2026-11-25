import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../../test/helpers/sqlite-statement-execution-counter.js";
import { runAuthProfileWriteTransaction } from "../../../agents/auth-profiles/sqlite.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { openNodeSqliteDatabase } from "../../../infra/node-sqlite.js";
import {
  readSqliteDatabaseIntegrityVerification,
  retireSqliteDatabaseAdmissionForPath,
  revokeSqliteDatabaseAdmissionsForPath,
} from "../../../infra/sqlite-database-admission.js";
import {
  assertDatabasePathIdentity,
  readDatabasePathIdentitySync,
} from "../../../infra/sqlite-worker-identity.js";
import { invalidateOpenClawAgentDatabaseValidation } from "../../../state/openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../../state/openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../../state/openclaw-state-db-async-lifecycle.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createCanonicalRepairFixture } from "../../doctor-session-repair-fixture.test-support.js";
import { withDoctorSqliteMaintenanceLock } from "../../doctor-sqlite-maintenance-lock.js";
import { rewriteDoctorSessionEntries } from "./session-entry-rewrite.js";

it.each(
  (["cold", "already open"] as const).flatMap((handle) =>
    (["explicit", "inherited"] as const).map((policy) => ({ handle, policy })),
  ),
)(
  "refuses damaged declared repair tables before a $handle Doctor rewrite ($policy policy)",
  async ({ handle, policy }) =>
    withOpenClawTestState({ layout: "state-only" }, (state) =>
      withDoctorSqliteMaintenanceLock({
        env: state.env,
        operation: "declared repair integrity regression",
        run: async (authority) => {
          const fixture = createCanonicalRepairFixture(state.stateDir);
          const sessionKey = "agent:main:first";
          const maintenance = createOpenClawDatabaseMaintenanceScope({
            schemaMaintenance: true,
            sqliteIntegrityCheck: "quick",
            assertOwnerCurrent: () => authority.assertCurrent(),
          });
          try {
            await maintenance.run(async () => {
              fixture.insert(sessionKey, { sessionId: "first", updatedAt: 1, label: "before" });
              fixture.insert("agent:main:second", { sessionId: "second", updatedAt: 2 });
              const database = fixture.database();
              if (handle === "cold") {
                await closeOpenClawAgentDatabasesAsync();
              }
              {
                using native = openNodeSqliteDatabase(database.path);
                native.exec(`
              UPDATE session_nodes SET label = session_key, display_name = 'different';
              DROP INDEX idx_agent_session_nodes_label;
              CREATE INDEX idx_agent_session_nodes_label
                ON session_nodes(display_name, session_key) WHERE label IS NOT NULL;
            `);
                native.enableDefensive?.(false);
                native.exec("PRAGMA writable_schema = ON");
                native
                  .prepare("UPDATE sqlite_schema SET sql = ? WHERE name = ?")
                  .run(
                    "CREATE INDEX idx_agent_session_nodes_label ON session_nodes(label, session_key) WHERE label IS NOT NULL",
                    "idx_agent_session_nodes_label",
                  );
                const version = Number(
                  native.prepare("PRAGMA schema_version").get()?.schema_version,
                );
                native.exec(`PRAGMA writable_schema = OFF; PRAGMA schema_version = ${version + 1}`);
                expect(native.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
                expect(
                  native.prepare("PRAGMA integrity_check('session_nodes')").all(),
                ).toContainEqual(
                  expect.objectContaining({
                    integrity_check: expect.stringContaining("idx_agent_session_nodes_label"),
                  }),
                );
              }
              retireSqliteDatabaseAdmissionForPath(database.path);
              if (handle === "already open") {
                expect(openOpenClawAgentDatabase({ ...fixture.scope(), path: database.path })).toBe(
                  database,
                );
              }
              const transform = vi.fn((entry: SessionEntry) => ({ ...entry, label: "rewritten" }));
              expect(() =>
                rewriteDoctorSessionEntries({
                  scope: fixture.scope(),
                  sessionKeys: [sessionKey],
                  integrityCheck: policy === "explicit" ? "quick" : undefined,
                  transform,
                }),
              ).toThrow(/integrity_check.*idx_agent_session_nodes_label/su);
              expect(transform).not.toHaveBeenCalled();
              using retained = openNodeSqliteDatabase(database.path, { readOnly: true });
              expect(
                retained
                  .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
                  .get(sessionKey)?.entry_json,
              ).toBe(JSON.stringify({ sessionId: "first", updatedAt: 1, label: "before" }));
              expect(readSqliteDatabaseIntegrityVerification(database.path)).toBeUndefined();
            });
          } finally {
            await maintenance.close();
          }
        },
      }),
    ),
);

it.each(["cold", "already open"] as const)(
  "keeps an existing auth target bounded with a %s handle outside maintenance",
  async (handle) =>
    withOpenClawTestState({ layout: "state-only" }, async (state) => {
      const fixture = createCanonicalRepairFixture(state.stateDir);
      const database = fixture.database();
      if (handle === "cold") {
        await closeOpenClawAgentDatabasesAsync();
      }
      retireSqliteDatabaseAdmissionForPath(database.path);
      fs.rmSync(`${database.path}.seal`, { force: true });
      revokeSqliteDatabaseAdmissionsForPath(database.path);
      // The seed's transferable validation can otherwise restore its earlier FULL timestamp.
      invalidateOpenClawAgentDatabaseValidation(database.path);
      expect(readSqliteDatabaseIntegrityVerification(database.path)).toBeUndefined();
      const identity = readDatabasePathIdentitySync(database.path);
      const sql = observeHostDataSql();
      try {
        const row = runAuthProfileWriteTransaction(
          state.agentDir(),
          ({ db }) => {
            db.prepare("INSERT INTO auth_profile_state VALUES ('bounded-auth', '{}', 1)").run();
            return db
              .prepare("SELECT state_json FROM auth_profile_state WHERE state_key = ?")
              .get("bounded-auth");
          },
          {
            existingDatabaseTarget: {
              kind: "agent",
              agentId: "main",
              path: database.path,
              env: state.env,
              identity,
              assertCurrent: () => assertDatabasePathIdentity(database.path, identity),
            },
          },
        );
        expect(
          sql.queries.filter((query) =>
            /PRAGMA\s+(?:quick|integrity|foreign_key)_check/iu.test(query),
          ),
        ).toEqual([]);
        expect(row?.state_json).toBe("{}");
        expect(readSqliteDatabaseIntegrityVerification(database.path)).toBeUndefined();
      } finally {
        sql.restore();
      }
    }),
);
