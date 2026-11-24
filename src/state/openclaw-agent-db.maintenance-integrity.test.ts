import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  readSqliteDatabaseCleanClose,
  readSqliteDatabaseIntegrityVerification,
} from "../infra/sqlite-database-admission.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import {
  closeOpenClawAgentDatabaseByPath as closeAgentDb,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase as openAgentDb,
  resolveOpenClawAgentSqlitePath as agentDbPath,
  runOpenClawAgentWriteTransaction as writeAgent,
  withOpenClawAgentDatabaseAsync as withAgentDb,
} from "./openclaw-agent-db.js";
import { createCurrentOpenClawAgentDatabaseFixtures } from "./openclaw-agent-db.test-support.js";
import { createOpenClawDatabaseMaintenanceScope as createMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import { openOpenClawStateDatabase as openState } from "./openclaw-state-db.js";
import { createCacheExpiryIndexPhysicalDrift } from "./sqlite-index-drift.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    await closeStateDatabaseForTest();
    cleanup();
  });
});

it.each(
  (
    [
      { admission: "sync", integrityCheck: "quick" },
      { admission: "async", integrityCheck: "quick" },
      { admission: "sync", integrityCheck: "full" },
      { admission: "async", integrityCheck: "full" },
    ] as const
  ).flatMap((row) =>
    (["cold", "already open", "reopened"] as const).map((handle) => ({
      admission: row.admission,
      integrityCheck: row.integrityCheck,
      handle,
    })),
  ),
)(
  "inherits maintenance integrity coverage for $admission admission ($integrityCheck, $handle)",
  async ({ admission, integrityCheck, handle }) => {
    const stateDir = tempDirs.make("agent-maintenance-integrity-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    openState({ env });
    const dbPath = agentDbPath({ agentId: "worker-1", env });
    createCurrentOpenClawAgentDatabaseFixtures(path.join(stateDir, "template.sqlite"), [
      { path: dbPath, agentId: "worker-1" },
    ]);
    createCacheExpiryIndexPhysicalDrift(dbPath);
    const options = { agentId: "worker-1", env, path: dbPath };
    let restoreClose: (() => void) | undefined;
    let closeFailureObserved = false;
    if (handle !== "cold") {
      const database = openAgentDb(options);
      if (handle === "already open" && integrityCheck === "full" && admission === "async") {
        const close = vi.spyOn(database.db, "close").mockImplementationOnce(() => {
          closeFailureObserved = true;
          throw new Error("synthetic terminal close failed");
        });
        restoreClose = () => close.mockRestore();
      }
      expect(readSqliteDatabaseIntegrityVerification(dbPath)).toBeUndefined();
      expect(readSqliteDatabaseCleanClose(dbPath)).toBe(false);
      if (handle === "reopened") {
        expect(closeAgentDb(dbPath)).toBe(true);
        expect(readSqliteDatabaseIntegrityVerification(dbPath)).toBeUndefined();
        expect(readSqliteDatabaseCleanClose(dbPath)).toBe(false);
      }
    }
    const maintenance = createMaintenanceScope({
      schemaMaintenance: true,
      sqliteIntegrityCheck: integrityCheck,
      assertOwnerCurrent: () => {},
      assertDatabaseAccess: () => {},
    });
    const child = maintenance.run(() => createMaintenanceScope());
    try {
      const opened = child.run(async () => {
        const readValue = (database: ReturnType<typeof openAgentDb>) =>
          database.db.prepare("SELECT value_json FROM cache_entries WHERE key = 'key-a'").get()
            ?.value_json;
        return admission === "async"
          ? await withAgentDb(options, readValue)
          : readValue(openAgentDb(options));
      });
      if (integrityCheck === "full") {
        await expect(opened).rejects.toThrow(/integrity_check.*idx_agent_cache_expiry/su);
        const write = vi.fn(() => undefined);
        expect(() => writeAgent(write, options)).toThrow(
          /integrity_check.*idx_agent_cache_expiry/su,
        );
        expect(write).not.toHaveBeenCalled();
        if (restoreClose) {
          expect(closeFailureObserved).toBe(true);
        }
        expect(readSqliteDatabaseIntegrityVerification(dbPath)).toBeUndefined();
        expect(readSqliteDatabaseCleanClose(dbPath)).toBe(false);
      } else {
        await expect(opened).resolves.toBe("{}");
      }
    } finally {
      restoreClose?.();
      await child.close();
      await maintenance.close();
    }
    if (integrityCheck === "quick") {
      // Leaving Doctor must not promote its QUICK admission to runtime FULL proof.
      expect(readSqliteDatabaseIntegrityVerification(dbPath)).toBeUndefined();
      expect(readSqliteDatabaseCleanClose(dbPath)).toBe(false);
      const verifyRuntime = (database: ReturnType<typeof openAgentDb>) => {
        const native = requireNativeSqliteDatabase(database.db);
        expect(
          native.prepare("SELECT value_json FROM cache_entries WHERE key = 'key-a'").get()
            ?.value_json,
        ).toBe("{}");
        expect(readSqliteDatabaseIntegrityVerification(native)).toBeUndefined();
        expect(readSqliteDatabaseCleanClose(dbPath)).toBe(false);
        expect(() => assertSqliteIntegrity(native, dbPath, { check: "full" })).toThrow(
          /integrity_check.*idx_agent_cache_expiry/su,
        );
      };
      if (admission === "async") {
        await withAgentDb(options, verifyRuntime);
      } else {
        verifyRuntime(openAgentDb(options));
      }
    }
  },
);
