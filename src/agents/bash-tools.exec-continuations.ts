import { createDeferredCore } from "../shared/deferred.js";
import type { ProcessSession } from "./bash-process-registry.js";

type ExecContinuationTarget = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  runId: string;
};

type ExecContinuationOutcome = "completed" | "failed" | "cancelled" | "skipped";
type ExecContinuationReceipt = Promise<ExecContinuationOutcome>;

const pending = new Map<string, Set<ExecContinuationReceipt>>();
// Process cleanup and the successor can settle in either order. Public snapshots retain
// only promises, so they don't keep a process record or its output alive.
const byProcess = new WeakMap<
  ProcessSession,
  {
    finish: () => void;
    processFailed?: boolean;
    notificationOutcome?: ExecContinuationOutcome;
  }
>();

function targetKey({ agentId, sessionKey, sessionId, runId }: ExecContinuationTarget): string {
  return JSON.stringify([agentId, sessionKey, sessionId, runId]);
}

export function getPendingExecContinuations(
  target: ExecContinuationTarget,
): readonly ExecContinuationReceipt[] {
  return Array.from(pending.get(targetKey(target)) ?? []);
}

export function registerExecContinuation(session: ProcessSession): void {
  const { agentId, sessionKey, sessionId } = session.notifySessionTarget ?? {};
  const runId = session.startedByRunId;
  if (!agentId || !sessionKey || !sessionId || !runId || byProcess.has(session)) {
    return;
  }
  const key = targetKey({ agentId, sessionKey, sessionId, runId });
  const receipt = createDeferredCore<ExecContinuationOutcome>();
  const receipts = pending.get(key) ?? new Set<ExecContinuationReceipt>();
  receipts.add(receipt.promise);
  pending.set(key, receipts);
  byProcess.set(session, {
    finish: () => {
      const entry = byProcess.get(session);
      if (entry?.processFailed === undefined || !entry.notificationOutcome) {
        return;
      }
      byProcess.delete(session);
      receipts.delete(receipt.promise);
      if (receipts.size === 0) {
        pending.delete(key);
      }
      receipt.resolve(entry.processFailed ? "failed" : entry.notificationOutcome);
    },
  });
}

export function settleExecContinuationNotification(
  session: ProcessSession,
  outcome: ExecContinuationOutcome,
): void {
  const entry = byProcess.get(session);
  if (entry && !entry.notificationOutcome) {
    entry.notificationOutcome = outcome;
    entry.finish();
  }
}

export function finalizeExecContinuation(session: ProcessSession, failed: boolean): void {
  const entry = byProcess.get(session);
  if (entry) {
    entry.processFailed = failed;
    entry.finish();
  }
}
