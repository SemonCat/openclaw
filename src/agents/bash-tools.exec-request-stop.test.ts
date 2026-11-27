import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, test, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import * as dispatch from "../auto-reply/dispatch.js";
import * as routedReplies from "../auto-reply/reply/route-reply.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { canRequesterAbortChatRun } from "../gateway/server-methods/chat-abort-authorization.js";
import { readExecRequestOwners, withExecRequestTurn } from "../infra/exec-request-context.js";
import {
  resolveSystemEventQueueKey,
  withSystemEventOwner,
} from "../infra/system-event-ownership.js";
import {
  enqueueSystemEventEntry,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import {
  deleteSession,
  getFinishedSession,
  getSession,
  waitForExecScope,
  type ProcessSession,
} from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import {
  admitModelTurn,
  completionConfig,
  fullGatewayExec,
  nodeCommand,
  runningSession,
} from "./bash-tools.lifecycle.test-support.js";
import type { RunEmbeddedAgentParams } from "./embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "./embedded-agent.js";

// mock-isolation: Only model inference is synthetic; Stop, reply admission and processes are real.
vi.mock("./embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const model = vi.mocked(runEmbeddedAgent);
await import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
  runtime.prewarmConfigDrivenReplyRuntime(),
);

async function cancelRequest(
  target: Parameters<typeof captureExecRequestCancellation>[0],
  deviceId: string,
  allowed: boolean,
) {
  const cancellation = captureExecRequestCancellation(target, (identity) =>
    canRequesterAbortChatRun(
      {
        ...identity,
        requester: { connectionId: identity.ownerConnId, deviceId: identity.ownerDeviceId },
      },
      { deviceId, isAdmin: false },
    ),
  );
  expect(cancellation.cancel()).toBe(allowed);
  await cancellation.settle();
}

test.for([
  { sessionScope: "per-sender", stopAt: "origin" },
  { sessionScope: "global", stopAt: "origin" },
  { sessionScope: "per-sender", stopAt: "active destination" },
  { sessionScope: "per-sender", stopAt: "successor" },
] as const)(
  "tracks the ordinary $sessionScope completion through $stopAt after process-record eviction",
  async ({ sessionScope, stopAt }, { signal, onTestFinished }) => {
    const work = withOpenClawTestState(
      { label: "ordinary-exec-request-stop", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const directory = state.workspaceDir;
        await fs.mkdir(directory, { recursive: true });
        const releasePath = path.join(directory, "release");
        const origin = {
          runId: `routed-request-${sessionScope}`,
          sessionKey: "agent:main:telegram:direct:owner",
          sessionId: `routed-session-${sessionScope}`,
          agentId: "main",
          ownerDeviceId: "origin-device",
        };
        const destination = sessionScope === "global" ? "global" : "agent:main:main";
        const destinationQueue = resolveSystemEventQueueKey(destination, "main");
        const continuation = {
          runId: "routed-continuation-run",
          sessionKey: destination,
          sessionId: "routed-continuation-session",
          agentId: "main",
        };
        const continuationScope = `routed-continuation:${sessionScope}`;
        const config = { ...completionConfig(directory), session: { scope: sessionScope } };
        const getPendingExecContinuations = expectDefined(
          createPluginRuntime().events.getPendingExecContinuations,
          "Core plugin runtime continuation snapshot",
        );
        const execTool = (defaults: ExecToolDefaults) =>
          createExecTool({
            config,
            ...fullGatewayExec,
            cwd: directory,
            allowBackground: true,
            notifyOnExit: true,
            ...defaults,
          });
        setRuntimeConfigSnapshot(config);
        await state.writeConfig(config);
        openOpenClawStateDatabase();
        await replaceSessionEntry(continuation, {
          sessionId: continuation.sessionId,
          lifecycleRevision: "original",
          updatedAt: Date.now(),
          sessionStartedAt: Date.now(),
          permissionMode: "full",
          delivery: normalizeSessionDeliveryState({
            context: { channel: "telegram", to: "synthetic-stop-target" },
          }),
        });
        const entered = createDeferred();
        const releaseModel = createDeferred();
        const successorEntered = createDeferred();
        const releaseSuccessor = createDeferred();
        const completionCreated =
          createDeferred<ReturnType<typeof sessionEvents.enqueueSessionEventForHost>>();
        const enqueue = sessionEvents.enqueueSessionEventForHost;
        const observe = vi
          .spyOn(sessionEvents, "enqueueSessionEventForHost")
          .mockImplementation((text, options) => {
            const receipt = enqueue(text, options);
            if (options.source === "exec") {
              completionCreated.resolve(receipt);
            }
            return receipt;
          });
        const send = vi
          .spyOn(routedReplies, "routeReply")
          .mockResolvedValue({ ok: true, delivered: true });
        const dispatchActual = dispatch.dispatchInboundMessageWithRoutedChannelDispatcher;
        // Model the Gateway's admitted destination actor scope, without replacing reply execution.
        const admittedDestination = vi
          .spyOn(dispatch, "dispatchInboundMessageWithRoutedChannelDispatcher")
          .mockImplementation((params) =>
            stopAt === "active destination" && params.ctx.InternalTurnSource === "event"
              ? withExecRequestTurn(
                  { identity: { ...continuation, ownerDeviceId: "destination-device" } },
                  () =>
                    dispatchActual({
                      ...params,
                      replyOptions: { ...params.replyOptions, runId: continuation.runId },
                    }),
                )
              : dispatchActual(params),
          );
        let continuedProcess: ProcessSession | undefined;
        let continuationRuns = 0;
        model.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
          await admitModelTurn(params);
          if (params.prompt.includes("Later human request")) {
            return {
              payloads: [{ text: "Later human request succeeded" }],
              meta: { durationMs: 0 },
            };
          }
          if (params.prompt.includes("ROUTED_REQUEST_COMPLETE")) {
            continuationRuns += 1;
            if (stopAt === "successor") {
              successorEntered.resolve();
              await releaseSuccessor.promise;
              return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 0 } };
            }
            if (stopAt === "active destination") {
              const exec = execTool({
                runId: params.runId,
                sessionKey: params.sessionKey,
                sessionId: params.sessionId,
                agentId: params.agentId,
                scopeKey: continuationScope,
              });
              const running = await exec.execute("routed-continuation", {
                command: nodeCommand('require("node:fs").watch(".", () => {})'),
                yieldMs: 10,
                timeoutSeconds: 60,
              });
              continuedProcess = expectDefined(
                getSession(runningSession(running.details).sessionId),
                "continued process",
              );
            }
          }
          entered.resolve();
          await releaseModel.promise;
          return {
            payloads: [
              {
                text: params.prompt.includes("ROUTED_REQUEST_COMPLETE")
                  ? "Late completion must not send"
                  : "NO_REPLY",
              },
            ],
            meta: { durationMs: 0 },
          };
        });
        let predecessor: ReturnType<typeof enqueue> | undefined;
        let completion: ReturnType<typeof enqueue> | undefined;
        const onAbort = () => {
          releaseModel.resolve();
          releaseSuccessor.resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          if (stopAt !== "active destination") {
            predecessor = enqueue("Hold the predecessor", {
              agentId: "main",
              sessionKey: destination,
              source: "task",
              deliver: false,
              abortSignal: signal,
            });
            await expect(predecessor.accepted).resolves.toEqual({ ok: true });
            await withinTest(entered.promise, signal);
          }
          const command = nodeCommand(`
            const fs = require("node:fs");
            let done = false;
            const finish = () => {
              if (!done && fs.existsSync(${JSON.stringify(releasePath)})) {
                done = true; watcher.close(); process.stdout.write("ROUTED_REQUEST_COMPLETE");
                process.exitCode = ${stopAt === "successor" ? 7 : 0};
              }
            };
            const watcher = fs.watch(${JSON.stringify(directory)}, finish);
            finish();
          `);
          const started = await withExecRequestTurn({ identity: origin }, async () => {
            const exec = execTool({
              ...origin,
              scopeKey: origin.sessionKey,
              eventRouting: { sessionScope, dmScope: "main", allowFrom: ["owner"] },
            });
            return exec.execute("routed-completion", { command, yieldMs: 10, timeoutSeconds: 60 });
          });
          const { sessionId } = runningSession(started.details);
          const target = { ...continuation, runId: origin.runId };
          const pending = getPendingExecContinuations(target);
          expect(pending).toHaveLength(1);
          const receipt = pending[0]!;
          for (const mismatch of [
            { agentId: "another-agent" },
            { sessionKey: origin.sessionKey },
            { sessionId: origin.sessionId },
            { runId: continuation.runId },
          ]) {
            expect(getPendingExecContinuations({ ...target, ...mismatch })).toEqual([]);
          }
          await fs.writeFile(releasePath, "release");
          await waitForExecScope(origin.sessionKey);
          expect(getFinishedSession(sessionId)?.exitCode).toBe(stopAt === "successor" ? 7 : 0);
          completion = await withinTest(completionCreated.promise, signal);
          await expect(completion.accepted).resolves.toEqual({ ok: true });
          deleteSession(sessionId);
          expect(getFinishedSession(sessionId)).toBeUndefined();
          expect(getPendingExecContinuations(target)[0]).toBe(receipt);
          if (stopAt === "successor") {
            expect(continuationRuns).toBe(0);
            releaseModel.resolve();
            await withinTest(
              awaitGateBeforeSettlement(
                successorEntered.promise,
                receipt,
                "The continuation settled before its successor executed",
              ),
              signal,
            );
            expect(continuationRuns).toBe(1);
            expect(getPendingExecContinuations(target)[0]).toBe(receipt);
            releaseSuccessor.resolve();
            await expect(withinTest(receipt, signal)).resolves.toBe("completed");
            expect(getPendingExecContinuations(target)).toEqual([]);
            expect(send).not.toHaveBeenCalled();
            return;
          }
          const neighbor = expectDefined(
            enqueueSystemEventEntry(
              "Unrelated queued reminder",
              withSystemEventOwner({ sessionKey: destination }, "main"),
            ),
            "neighbor occurrence",
          );
          if (stopAt === "active destination") {
            await withinTest(entered.promise, signal);
            await cancelRequest(continuation, "foreign-device", false);
            expect(continuedProcess?.exited).toBe(false);
            expect(continuedProcess?.cancellationRequested).not.toBe(true);
            await cancelRequest(continuation, "destination-device", true);
            expect(continuedProcess).toMatchObject({ exited: true, exitReason: "manual-cancel" });
            expect(continuedProcess?.finalizationFailed).not.toBe(true);
            expect(continuedProcess?.cleanupUncertain).not.toBe(true);
          } else {
            const routed = peekSystemEventEntries(destinationQueue).filter((event) =>
              event.text.includes("ROUTED_REQUEST_COMPLETE"),
            );
            expect(routed).toHaveLength(1);
            expect(readExecRequestOwners(routed[0]!)).toHaveLength(1);
            await cancelRequest(origin, "foreign-device", false);
            await cancelRequest(origin, "origin-device", true);
          }
          releaseModel.resolve();
          await Promise.all([completion.settled, predecessor?.settled]);
          expect(await completion.settled).toMatchObject({ status: "cancelled", delivered: false });
          await expect(receipt).resolves.toBe("cancelled");
          expect(getPendingExecContinuations(target)).toEqual([]);
          expect(continuationRuns).toBe(stopAt === "origin" ? 0 : 1);
          expect(send).not.toHaveBeenCalled();
          expect(peekSystemEventEntries(destinationQueue)).toEqual([neighbor]);
          expect(peekSystemEventEntries(origin.sessionKey)).toEqual([]);
          const laterDelivery = vi.fn(async () => {});
          await dispatchActual({
            cfg: config,
            ctx: {
              AgentId: "main",
              SessionKey: destination,
              Body: "Later human request",
              Provider: "webchat",
              Surface: "webchat",
              CommandAuthorized: true,
            },
            dispatcherOptions: { deliver: laterDelivery },
          });
          expect(laterDelivery).toHaveBeenCalledWith(
            expect.objectContaining({ text: "Later human request succeeded" }),
            expect.anything(),
          );
          expect(continuationRuns).toBe(stopAt === "origin" ? 0 : 1);
          expect(send).not.toHaveBeenCalled();
        } finally {
          onAbort();
          await fs.writeFile(releasePath, "release");
          getProcessSupervisor().cancelScope(origin.sessionKey, "manual-cancel");
          getProcessSupervisor().cancelScope(continuationScope, "manual-cancel");
          await Promise.all([
            waitForExecScope(origin.sessionKey),
            waitForExecScope(continuationScope),
          ]);
          await Promise.allSettled([completion?.settled, predecessor?.settled]);
          signal.removeEventListener("abort", onAbort);
          observe.mockRestore();
          send.mockRestore();
          admittedDestination.mockRestore();
          resetProcessRegistryForTests();
          resetSystemEventsForTest();
        }
      },
    );
    onTestFinished(async () => {
      await Promise.allSettled([work]);
    });
    await work;
  },
);
