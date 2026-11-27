import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { enqueueBatchedSessionEventForHost as enqueueSessionEvent } from "../auto-reply/reply/session-event-batch.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { captureExecRequestOwners, withExecRequestTurn } from "../infra/exec-request-context.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  enqueueSystemEventEntry,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import * as gatewayWork from "../process/gateway-work-admission.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import { appendOutput } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { getPendingExecContinuations } from "./bash-tools.exec-continuations.js";
import { trackExecContinuation } from "./bash-tools.exec-notify.js";
import { EXEC_MANUAL_COLLECTION_FOLLOW_UP } from "./bash-tools.exec-output.js";
import { startDeferredNotifyRun } from "./bash-tools.notify-on-exit-ack.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";

const supervisorSpawnMock = vi.hoisted(() => vi.fn());
vi.mock("../auto-reply/reply/session-event-batch.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../auto-reply/reply/session-event-batch.js")>();
  return {
    ...actual,
    enqueueBatchedSessionEventForHost: vi.fn(actual.enqueueBatchedSessionEventForHost),
  };
});
// mock-isolation: Force deferred dispatch to test occurrence acknowledgment without model turns.
vi.mock("../auto-reply/dispatch.js", async () => {
  const { createDeferredExecDispatchMock } =
    await import("./bash-tools.exec-runtime.test-support.js");
  return createDeferredExecDispatchMock();
});
vi.mock("../infra/secure-random.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/secure-random.js")>()),
  generateSecureInt: vi.fn(() => 0),
}));
vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({ spawn: supervisorSpawnMock }),
}));

const QUEUE_KEY = "agent:main:notify-ack";
const startNotifyRun = (options: Partial<Parameters<typeof startDeferredNotifyRun>[0]> = {}) =>
  startDeferredNotifyRun({
    spawn: supervisorSpawnMock,
    sessionKey: QUEUE_KEY,
    notifyDeliveryContext: { channel: "telegram", to: "-100123", threadId: 42 },
    ...options,
  });
async function startTrackedNotifyRun(
  options: Partial<Parameters<typeof startDeferredNotifyRun>[0]> = {},
) {
  const process = await startNotifyRun({ notifyOnExitEmptySuccess: true, ...options });
  const target = {
    agentId: "main",
    sessionKey: QUEUE_KEY,
    sessionId: "main-origin",
    runId: "notify-ack-run",
  };
  process.run.session.startedByRunId = target.runId;
  trackExecContinuation(process.run.session);
  const pending = getPendingExecContinuations(target);
  expect(pending).toHaveLength(1);
  return { ...process, target, continuationReceipt: pending[0]! };
}
async function finishNotifyRun(
  process: Awaited<ReturnType<typeof startNotifyRun>>,
  waitForAcceptance = true,
) {
  const attempts = vi.mocked(enqueueSessionEvent).mock.calls.length;
  await process.finish();
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(attempts + 1);
  const result = vi.mocked(enqueueSessionEvent).mock.results.at(-1);
  if (result?.type !== "return") {
    throw new Error("Expected an exec completion receipt");
  }
  if (waitForAcceptance) {
    await expect(result.value.accepted).resolves.toEqual({ ok: true });
  }
  return result.value;
}
const startCompletedNotifyRun = async (
  options: Partial<Parameters<typeof startDeferredNotifyRun>[0]> = {},
) => {
  const process = await startNotifyRun(options);
  return { id: process.run.session.id, receipt: await finishNotifyRun(process) };
};
const processTool = createProcessTool();
const execute = (action: "poll" | "log" | "clear", sessionId: string) =>
  processTool.execute(`${action}-${sessionId}`, { action, sessionId });
const poll = (sessionId: string) => execute("poll", sessionId);
const contexts = () => peekSystemEventEntries(QUEUE_KEY).map((event) => event.contextKey);
function fillSystemEventWakePool() {
  expect(
    enqueueSystemEventEntry("Passive notice", { sessionKey: QUEUE_KEY, contextKey: "passive" }),
  ).not.toBeNull();
  for (let index = 0; index < 20; index += 1) {
    expect(
      enqueueRequiredSystemEventEntry(`filler ${index}`, {
        sessionKey: QUEUE_KEY,
        contextKey: `filler:${index}`,
      }),
    ).not.toBeNull();
  }
  return peekSystemEventEntries(QUEUE_KEY);
}

async function pollAndAcknowledge(sessionId: string, queued = peekSystemEventEntries(QUEUE_KEY)) {
  const result = await execute("poll", sessionId);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual(queued);
  acknowledgeInternalToolResult(result);
}

let state: OpenClawTestState;
let continuation: MockInstance<typeof gatewayWork.runWithGatewayDetachedWorkContinuation>;
beforeEach(async () => {
  continuation = vi.spyOn(gatewayWork, "runWithGatewayDetachedWorkContinuation");
  state = await createOpenClawTestState({ layout: "state-only", prefix: "exec-occurrence-" });
  setRuntimeConfigSnapshot({ agents: { entries: { main: {}, research: {} } } });
  openOpenClawStateDatabase({ env: state.env });
  for (const [agentId, sessionKey] of [
    ["main", QUEUE_KEY],
    ["research", "global"],
  ] as const) {
    writeSessionEntry(openOpenClawAgentDatabase({ agentId, env: state.env }), sessionKey, {
      sessionId: `${agentId}-origin`,
      lifecycleRevision: "original-revision",
      updatedAt: Date.now(),
    });
  }
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
});
afterEach(async () => {
  resetProcessRegistryForTests();
  resetSystemEventsForTest();
  await Promise.allSettled(
    continuation.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
  );
  expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0);
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  await state.cleanup();
});

it("keeps selected-agent global completions scoped to their owner", async () => {
  await startCompletedNotifyRun({
    sessionKey: "global",
    agentId: "research",
    notifyDeliveryContext: undefined,
  });

  expect(vi.mocked(enqueueSessionEvent).mock.lastCall?.[1]).toMatchObject({
    expectedTarget: { agentId: "research" },
  });
  expect(peekSystemEventEntries("agent:research:global")).toHaveLength(1);
  expect(peekSystemEventEntries("agent:main:global")).toEqual([]);
});

it("isolates identical completions across exact full-slug reuse", async () => {
  const first = await startCompletedNotifyRun();
  await execute("clear", first.id);
  enqueueSystemEventEntry("unrelated", { sessionKey: QUEUE_KEY, contextKey: "marker" });
  const second = await startNotifyRun();
  const secondId = second.run.session.id;
  const receipt = await finishNotifyRun(second, false);

  expect(secondId).toBe(first.id);
  const context = `exec:${first.id}`;
  expect(contexts()).toEqual([context, "marker", context]);
  const queued = peekSystemEventEntries(QUEUE_KEY);
  expect(queued[0]?.id).not.toBe(queued[2]?.id);

  await pollAndAcknowledge(secondId, queued);
  await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
  await expect(receipt.settled).resolves.toMatchObject({
    status: "cancelled",
    executionStarted: false,
  });
  expect(contexts()).toEqual([context, "marker"]);
  acknowledgeInternalToolResult(await execute("poll", secondId));
  expect(contexts()).toEqual([context, "marker"]);
});

it("keeps an identical successor queued when an earlier consumer settles", async () => {
  const first = await startCompletedNotifyRun();
  const snapshot = peekSystemEventEntries(QUEUE_KEY);
  await pollAndAcknowledge(first.id, snapshot);
  await execute("clear", first.id);
  const successor = await startCompletedNotifyRun();
  expect(successor.id).toBe(first.id);
  await expect(first.receipt.settled).resolves.toMatchObject({
    status: "cancelled",
    executionStarted: false,
  });
  expect(consumeSelectedSystemEventEntries(QUEUE_KEY, snapshot)).toEqual([]);
  const queued = peekSystemEventEntries(QUEUE_KEY);
  expect(queued).toHaveLength(1);
  expect(queued[0]?.id).not.toBe(snapshot[0]?.id);
  await pollAndAcknowledge(successor.id, queued);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([]);
});

it("cancels a completion only after a complete terminal log is delivered", async () => {
  const process = await startNotifyRun();
  const receipt = await finishNotifyRun(process);
  enqueueSystemEventEntry("unrelated", { sessionKey: QUEUE_KEY, contextKey: "marker" });

  const result = await processTool.execute("read-completed-log", {
    action: "log",
    sessionId: process.run.session.id,
    limit: 100,
  });
  expect(result.details).toMatchObject({
    status: "completed",
    output: "producer output\n\nProcess exited with code 0.",
  });
  expect(contexts()).toEqual([`exec:${process.run.session.id}`, "marker"]);

  acknowledgeInternalToolResult(result);
  expect(contexts()).toEqual(["marker"]);
  await expect(receipt.settled).resolves.toMatchObject({
    status: "cancelled",
    executionStarted: false,
  });
});

it.each([
  { name: "default tail", page: {} },
  { name: "explicit tail", page: { limit: 100 } },
  { name: "prefix", page: { offset: 0, limit: 100 } },
  { name: "suffix", page: { offset: 1 } },
  { name: "empty page", page: { limit: 0 } },
])("keeps the completion after reading a partial log ($name)", async ({ page }) => {
  const process = await startNotifyRun();
  appendOutput(process.run.session, "stdout", "x\n".repeat(200));
  await finishNotifyRun(process);

  acknowledgeInternalToolResult(
    await processTool.execute("read-partial-log", {
      action: "log",
      sessionId: process.run.session.id,
      ...page,
    }),
  );
  expect(contexts()).toEqual([`exec:${process.run.session.id}`]);
});

it("keeps a future completion after reading the running log", async () => {
  const process = await startNotifyRun();
  const result = await processTool.execute("read-running-log", {
    action: "log",
    sessionId: process.run.session.id,
  });
  expect(result.details).toMatchObject({
    status: "running",
    followUp: EXEC_MANUAL_COLLECTION_FOLLOW_UP,
    output: `producer output\n\n${EXEC_MANUAL_COLLECTION_FOLLOW_UP}`,
  });
  acknowledgeInternalToolResult(result);

  await finishNotifyRun(process);
  expect(contexts()).toEqual([`exec:${process.run.session.id}`]);
});

it("retries a completion once when system-event capacity opens", async () => {
  const fillers = fillSystemEventWakePool();
  const process = await startTrackedNotifyRun();

  await process.finish();

  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
  expect(vi.mocked(enqueueSessionEvent).mock.results[0]?.type).toBe("throw");
  expect(contexts()).toEqual(fillers.map((event) => event.contextKey));
  expect(getPendingExecContinuations(process.target)[0]).toBe(process.continuationReceipt);

  expect(consumeSelectedSystemEventEntries(QUEUE_KEY, [fillers[1]!])).toHaveLength(1);

  await vi.waitFor(() => expect(enqueueSessionEvent).toHaveBeenCalledTimes(2));
  const retried = vi.mocked(enqueueSessionEvent).mock.results.at(-1);
  if (retried?.type !== "return") {
    throw new Error("Expected the retried completion receipt");
  }
  expect(vi.mocked(enqueueSessionEvent).mock.calls[1]?.[1].expectedTarget).toBe(
    vi.mocked(enqueueSessionEvent).mock.calls[0]?.[1].expectedTarget,
  );
  await expect(retried.value.accepted).resolves.toEqual({ ok: true });
  expect(getPendingExecContinuations(process.target)[0]).toBe(process.continuationReceipt);
  expect(contexts().filter((context) => context === `exec:${process.run.session.id}`)).toHaveLength(
    1,
  );
  expect(peekSystemEventEntries(QUEUE_KEY)).toHaveLength(21);

  acknowledgeInternalToolResult(await poll(process.run.session.id));
  await expect(retried.value.settled).resolves.toMatchObject({
    status: "cancelled",
    executionStarted: false,
  });
  await expect(process.continuationReceipt).resolves.toBe("skipped");
  expect(getPendingExecContinuations(process.target)).toEqual([]);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([fillers[0], ...fillers.slice(2)]);
});

it("cancels a capacity retry when the terminal poll is acknowledged first", async () => {
  const fillers = fillSystemEventWakePool();
  const process = await startTrackedNotifyRun();

  await process.finish();
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
  expect(process.run.session.notifyOnExitRetryCancel).toBeTypeOf("function");

  acknowledgeInternalToolResult(await poll(process.run.session.id));
  await expect(process.continuationReceipt).resolves.toBe("skipped");
  expect(process.run.session.notifyOnExitRetryCancel).toBeUndefined();
  expect(consumeSelectedSystemEventEntries(QUEUE_KEY, [fillers[1]!])).toHaveLength(1);

  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([fillers[0], ...fillers.slice(2)]);
});

it("cancels a capacity retry when the system-event lifecycle resets", async () => {
  fillSystemEventWakePool();
  const process = await startTrackedNotifyRun();

  await process.finish();
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
  expect(process.run.session.notifyOnExitRetryCancel).toBeTypeOf("function");

  resetSystemEventsForTest();

  await expect(process.continuationReceipt).resolves.toBe("cancelled");
  expect(process.run.session.notifyOnExitRetryCancel).toBeUndefined();
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([]);
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
});

it("cancels a capacity retry when its exec request is stopped", async () => {
  const fillers = fillSystemEventWakePool();
  const identity = {
    runId: "notify-retry-stop",
    sessionKey: QUEUE_KEY,
    sessionId: "notify-retry-session",
    agentId: "main",
  };
  let requestOwners: ReturnType<typeof captureExecRequestOwners> = undefined;
  await withExecRequestTurn({ identity }, async () => {
    requestOwners = captureExecRequestOwners(identity);
  });
  expect(requestOwners).toHaveLength(1);
  const process = await startTrackedNotifyRun({ requestOwners });

  await process.finish();
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
  expect(process.run.session.notifyOnExitRetryCancel).toBeTypeOf("function");

  const cancellation = captureExecRequestCancellation(identity);
  expect(cancellation.owners).toHaveLength(1);
  expect(cancellation.cancel()).toBe(true);
  await cancellation.settle();
  await expect(process.continuationReceipt).resolves.toBe("cancelled");
  expect(process.run.session.notifyOnExitRetryCancel).toBeUndefined();

  expect(consumeSelectedSystemEventEntries(QUEUE_KEY, [fillers[1]!])).toHaveLength(1);
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([fillers[0], ...fillers.slice(2)]);
});

it("settles a tracked continuation as failed when admission throws", async () => {
  const process = await startTrackedNotifyRun();
  vi.mocked(enqueueSessionEvent).mockImplementationOnce(() => {
    throw new Error("synthetic admission refusal");
  });

  await process.finish();

  await expect(process.continuationReceipt).resolves.toBe("failed");
  expect(getPendingExecContinuations(process.target)).toEqual([]);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([]);
});

it("settles a tracked continuation when output finalization fails before notification", async () => {
  const process = await startTrackedNotifyRun();
  const file = process.run.session.outputFile;
  if (!file) {
    throw new Error("Expected exec to own an output file");
  }
  const remove = file.remove.bind(file);
  vi.spyOn(file, "remove").mockImplementationOnce(async () => {
    await remove();
    throw new Error("synthetic output finalization failure");
  });

  await process.finish();

  await expect(process.continuationReceipt).resolves.toBe("failed");
  expect(process.run.session).toMatchObject({ finalizationFailed: true, finalizing: false });
  expect(getPendingExecContinuations(process.target)).toEqual([]);
  expect(enqueueSessionEvent).not.toHaveBeenCalled();
});

it("consumes a finished completion that the model reads with process log", async () => {
  const { id } = await startCompletedNotifyRun();
  const queued = peekSystemEventEntries(QUEUE_KEY);
  expect(queued).toHaveLength(1);

  const log = await execute("log", id);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual(queued);
  acknowledgeInternalToolResult(log);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([]);
  // The read retires the completion only because it shows how the process ended.
  expect(log.content).toEqual([
    {
      type: "text",
      text: expect.stringMatching(/producer output\n\nProcess exited with code 0\.$/),
    },
  ]);
});
