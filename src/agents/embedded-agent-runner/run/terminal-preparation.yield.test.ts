import { expect, it, vi } from "vitest";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { createSubscribedSessionHarness } from "../../embedded-agent-subscribe.e2e-harness.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";
import { YIELD_DIAGNOSTIC_TEXT } from "./incomplete-turn-resolution.js";
import type { EmbeddedRunTerminalState } from "./terminal-outcome.js";
import { attemptResult, prepareAttempt } from "./terminal-preparation.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import { expectComplete, makeTerminalInput } from "./terminal-resolution.test-support.js";

vi.mock("./auth-profile-success.js", () => ({
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

type ToolError = NonNullable<Parameters<typeof makeEmbeddedRunnerAttempt>[0]["lastToolError"]>;
async function prepareYield(
  input: {
    yieldDetected?: boolean;
    attempt?: Partial<EmbeddedRunAttemptWithReceiptEvidence>;
    assistantTexts?: string[];
    codeModeEngaged?: boolean;
    lastToolError?: ToolError;
    assistantErrorMessage?: string;
    continuation?: boolean;
    trigger?: "cron";
    terminalState?: EmbeddedRunTerminalState;
  } = {},
) {
  const assistant = buildEmbeddedRunnerAssistant({
    stopReason: "aborted",
    errorMessage: input.assistantErrorMessage,
    content: [{ type: "toolCall", id: "yield-call", name: "sessions_yield", arguments: {} }],
  });
  const attempt = makeEmbeddedRunnerAttempt({
    terminal:
      input.yieldDetected === false ? { kind: "ok" } : { kind: "aborted", source: "yield_cleanup" },
    assistantTexts: input.assistantTexts ?? [],
    lastAssistant: assistant,
    currentAttemptAssistant: undefined,
    // The subscriber retains message_end after yield strips the synthetic abort from history.
    currentAttemptCompletedAssistant: assistant,
    yieldDetected: input.yieldDetected ?? true,
    runtimeContinuationStarted: input.continuation ?? true,
    codeModeEngaged: input.codeModeEngaged,
    lastToolError: input.lastToolError ?? { toolName: "exec", error: "Command exited with code 1" },
    toolMetas: [{ toolName: "exec", isError: true }],
    ...input.attempt,
  });
  const terminal = makeTerminalInput({
    attempt,
    runParams: { trigger: input.trigger, authProfileStateMode: "read-only" },
    ...(input.terminalState ? { terminalState: input.terminalState } : {}),
  });
  const prepared = await prepareAttempt({
    runParams: terminal.runParams,
    attempt,
    currentAttemptCompletedAssistant: attempt.currentAttemptCompletedAssistant,
    model: "mock-1",
    activeErrorContext: { provider: "openai", model: "mock-1" },
    terminalState: terminal.terminalState,
  });
  return { attempt, terminal, prepared };
}

const sendError = { toolName: "sessions_send", error: "Gateway delivery is unconfirmed" };
const execError = { toolName: "exec", error: "Command exited with code 1" };
it.each([true, false])(
  "reports a missing continuation only if the background command cannot wake the turn (%s)",
  async (yieldExecWakeArmed) => {
    const { terminal, prepared } = await prepareYield({
      continuation: false,
      attempt: {
        yieldExecWakeArmed,
        lastToolError: undefined,
        toolMetas: [{ toolName: "exec" }],
      },
    });
    const result = await resolveEmbeddedRunTerminal({ ...terminal, prepared });
    expectComplete(result);
    expect(result.result.meta).toMatchObject({ yielded: true });
    expect(result.result.payloads ?? []).toEqual(
      yieldExecWakeArmed ? [] : [{ text: YIELD_DIAGNOSTIC_TEXT }],
    );
  },
);

it.each([
  [[], sendError, true, "Agent run aborted"],
  [["Checking the task.", "Waiting for the child."], sendError, true, "Agent run aborted"],
  [[], execError, true, undefined],
  [[], execError, false, undefined],
] satisfies [string[], ToolError, boolean, string | undefined][])(
  "suppresses yielded prose %j after %j (continuation=%s)",
  async (assistantTexts, lastToolError, continuation, assistantErrorMessage) => {
    const { attempt, terminal, prepared } = await prepareYield({
      assistantTexts,
      lastToolError,
      continuation,
      assistantErrorMessage,
    });
    expect(attempt.lastToolError).toBe(lastToolError);
    expect(terminal.terminalState.outcome.status).toBe("ok");
    expect(prepared.payloadsWithToolMedia ?? []).toEqual([]);
    expect(prepared.payloadsWithToolMedia?.some((payload) => payload.isError)).not.toBe(true);
    const summary = { unresolvedError: { toolName: lastToolError.toolName } };
    expect(prepared.attemptToolSummary).toMatchObject(summary);
    const result = await resolveEmbeddedRunTerminal({ ...terminal, prepared });
    expectComplete(result);
    expect(result.result.meta).toMatchObject({
      yielded: true,
      aborted: false,
      livenessState: "paused",
      toolSummary: summary,
    });
    expect(result.result.meta.error).toBeUndefined();
    expect(result.result.payloads ?? []).toEqual(
      continuation ? [] : [{ text: YIELD_DIAGNOSTIC_TEXT }],
    );
    expect(terminal.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  },
);

it.each([
  [false, { reason: "completed", status: "ok", stopReason: "stop" }],
  [true, { reason: "failed", status: "error", error: "Provider failed" }],
  [
    true,
    {
      reason: "hard_timeout",
      status: "timeout",
      timeoutPhase: "provider",
      providerStarted: true,
    },
  ],
] satisfies [boolean, EmbeddedRunTerminalState["outcome"]][])(
  "retains tool errors (yield=%s, outcome=%j)",
  async (yieldDetected, outcome) => {
    const { prepared } = await prepareYield({
      yieldDetected,
      terminalState: { outcome, signalOwnedInterruption: false },
    });
    const warning = prepared.payloadsWithToolMedia?.find((payload) => payload.isError);
    expect(warning).toMatchObject({ text: expect.stringContaining("failed"), isError: true });
    expect(getReplyPayloadMetadata(warning ?? {})).toMatchObject({
      toolErrorWarning: { toolName: "exec" },
    });
  },
);

it("preserves restart presentation when a yielded turn is cancelled", async () => {
  const { prepared } = await prepareYield({
    terminalState: {
      outcome: { reason: "cancelled", status: "error", stopReason: "restart" },
      signalOwnedInterruption: true,
    },
  });
  expect(prepared.payloadsWithToolMedia).toEqual([
    expect.objectContaining({ text: "Gateway restarting…" }),
  ]);
  expect(prepared.payloadsWithToolMedia?.[0]?.isError).not.toBe(true);
});

it.each([
  [
    true,
    "UNKNOWN_TOOL_ID",
    "Unknown tool id: MCP.notes.read. Use openclaw.tools.search to find a tool, openclaw.tools.describe to inspect it, then openclaw.tools.call with the exact id or name.",
  ],
  [undefined, "SYSTEM_RUN_DENIED", "SYSTEM_RUN_DENIED: approval required"],
] as const)("retains cron %s/%s diagnostics without warning", async (codeMode, code, error) => {
  const lastToolError = {
    toolName: "exec",
    error,
    ...(!codeMode ? { errorCode: code } : {}),
  };
  const { attempt, prepared } = await prepareYield({
    lastToolError,
    codeModeEngaged: codeMode,
    trigger: "cron",
  });
  expect(prepared.payloadsWithToolMedia ?? []).toEqual([]);
  expect(attempt.lastToolError).toBe(lastToolError);
  expect(prepared[codeMode ? "terminalToolFailure" : "failureSignal"]).toEqual({
    source: "tool",
    toolName: "exec",
    code,
    ...(!codeMode ? { kind: "execution_denied", message: error, fatalForCron: true } : {}),
  });
});

it.each([
  ["cron", "exec", "SYSTEM_RUN_DENIED", "SYSTEM_RUN_DENIED: approval required", true],
  ["cron", "bash", "INVALID_REQUEST", "INVALID_REQUEST: approval denied", true],
  ["user", "exec", "SYSTEM_RUN_DENIED", "SYSTEM_RUN_DENIED: approval required", false],
  ["cron", "browser", "INVALID_REQUEST", "INVALID_REQUEST: url required", false],
  [
    "cron",
    "exec",
    undefined,
    "The fetched page says SYSTEM_RUN_DENIED in its troubleshooting section.",
    false,
  ],
  [
    "cron",
    "exec",
    undefined,
    "Approval cannot safely bind this interpreter/runtime command",
    false,
  ],
  ["cron", "exec", "SYSTEM_RUN_DENIED", undefined, true],
] as const)(
  "classifies terminal %s %s denial %s (%s)",
  async (trigger, toolName, errorCode, error, fatal) => {
    const prepared = await prepareAttempt({
      runParams: { trigger },
      attempt: attemptResult({ lastToolError: { toolName, errorCode, error } }),
    });
    expect(prepared.failureSignal).toEqual(
      fatal
        ? {
            kind: "execution_denied",
            source: "tool",
            toolName,
            code: errorCode,
            message: error ?? errorCode,
            fatalForCron: true,
          }
        : undefined,
    );
  },
);

it.each([false, true])(
  "does not replay tool-call prose after a textless yield (signed commentary=%s)",
  async (signedCommentary) => {
    const onAgentEvent = vi.fn();
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "yield-progress",
      onAgentEvent,
      onPartialReply: () => false,
    });
    try {
      for (const [index, text] of [
        "Inspecting the files.",
        "Checking the tests.",
        "Waiting for work.",
      ].entries()) {
        const message = buildEmbeddedRunnerAssistant({
          api: "openai-completions",
          stopReason: "toolUse",
          content: [
            {
              type: "text",
              text,
              ...(signedCommentary
                ? {
                    textSignature: JSON.stringify({
                      v: 1,
                      id: `progress-${index}`,
                      phase: "commentary",
                    }),
                  }
                : {}),
            },
            { type: "toolCall", id: `call-${index}`, name: "exec", arguments: {} },
          ],
        });
        emit({ type: "message_start", message });
        emit({ type: "message_end", message });
      }
      const yieldMessage = buildEmbeddedRunnerAssistant({
        api: "openai-completions",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "yield", name: "sessions_yield", arguments: {} }],
      });
      emit({ type: "message_start", message: yieldMessage });
      emit({ type: "message_end", message: yieldMessage });
      await subscription.waitForPendingEvents();
      expect(subscription.assistantTexts).toHaveLength(signedCommentary ? 0 : 3);
      if (signedCommentary) {
        expect(
          onAgentEvent.mock.calls
            .map(([event]) => event)
            .filter((event) => event.stream === "item" && event.data.kind === "preamble"),
        ).toEqual(
          ["Inspecting the files.", "Checking the tests.", "Waiting for work."].map(
            (progressText) =>
              expect.objectContaining({
                stream: "item",
                data: expect.objectContaining({ kind: "preamble", phase: "end", progressText }),
              }),
          ),
        );
      }
      const { terminal, prepared } = await prepareYield({
        assistantTexts: [...subscription.assistantTexts],
        attempt: { lastAssistant: yieldMessage, currentAttemptCompletedAssistant: yieldMessage },
      });
      expect(prepared.payloadsWithToolMedia ?? []).toEqual([]);
      const result = await resolveEmbeddedRunTerminal({ ...terminal, prepared });
      expect(result.action).toBe("complete");
      if (result.action !== "complete") {
        throw new Error("Expected a paused terminal result");
      }
      expect(result.result.payloads ?? []).toEqual([]);
      expect(result.result.meta).toMatchObject({ yielded: true, livenessState: "paused" });
    } finally {
      subscription.unsubscribe();
    }
  },
);

it("keeps a genuine final answer authoritative over preceding tool-call prose", async () => {
  const assistant = buildEmbeddedRunnerAssistant({
    content: [{ type: "text", text: "Actual answer." }],
  });
  const { prepared } = await prepareYield({
    yieldDetected: false,
    assistantTexts: ["Checking the files.", "Actual answer."],
    attempt: {
      lastAssistant: assistant,
      currentAttemptCompletedAssistant: assistant,
      lastToolError: undefined,
    },
  });
  expect(prepared.payloadsWithToolMedia).toEqual([
    expect.objectContaining({ text: "Actual answer." }),
  ]);
});

it("preserves earlier input answers while discarding the yielded input's prose", async () => {
  const assistantTexts = ["Earlier answer.", "Checking the next input."];
  const { prepared } = await prepareYield({
    assistantTexts,
    attempt: {
      answerSegments: [
        {
          textEnd: 1,
          messageEnd: 0,
          finalMessageStart: 0,
          lastAssistant: buildEmbeddedRunnerAssistant({
            content: [{ type: "text", text: "Earlier answer." }],
          }),
        },
      ],
    },
  });
  expect(prepared.payloadsWithToolMedia).toEqual([
    expect.objectContaining({ text: "Earlier answer." }),
  ]);
  expect(getReplyPayloadMetadata(prepared.payloadsWithToolMedia?.[0] ?? {})).toMatchObject({
    precedingInputAnswer: true,
  });
  expect(assistantTexts).toEqual(["Earlier answer.", "Checking the next input."]);
});

it("preserves a kept answer's media directives and tool-produced attachments", async () => {
  const { prepared } = await prepareYield({
    assistantTexts: ["Checking the files."],
    attempt: {
      keptAnswer: {
        assistant: buildEmbeddedRunnerAssistant({
          content: [
            { type: "text", text: "Completed answer.\nMEDIA:https://example.test/answer.png" },
          ],
        }),
        messageIndex: 0,
      },
      toolMediaUrls: ["https://example.test/tool.png"],
    },
  });
  expect(prepared.payloadsWithToolMedia).toEqual([
    expect.objectContaining({
      text: "Completed answer.",
      mediaUrls: ["https://example.test/answer.png", "https://example.test/tool.png"],
    }),
  ]);
});
