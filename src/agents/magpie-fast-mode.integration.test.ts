import { expect, it } from "vitest";
import {
  startSse,
  withServer,
  writeSse,
} from "../../packages/ai/src/transports/openai-completions-suite.test-support.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { streamSimple } from "../llm/stream.js";
import { applyExtraParamsToAgent } from "./embedded-agent-runner/extra-params.js";
import { resolveFastModeState } from "./fast-mode.js";
import type { StreamFn } from "./runtime/index.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

it("sends the current session speed on the next Magpie Codex chat request", async () => {
  const requests: Array<{ path: string | undefined; tier: unknown }> = [];
  await withServer(
    (req, res, body) => {
      const payload = JSON.parse(body) as { service_tier?: unknown };
      requests.push({ path: req.url, tier: payload.service_tier });
      if (req.url === "/v1/responses") {
        writeOpenAiResponsesText(res, {
          text: "OK",
          messageId: "msg_fast",
          responseId: "resp_fast",
        });
        return;
      }
      startSse(res);
      writeSse(res, { choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] });
      res.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      for (const [provider, id, fastMode, api = "openai-completions"] of [
        ["magpie", "codex/gpt-fast-fixture", undefined],
        ["magpie", "codex/gpt-fast-fixture", true],
        ["magpie", "codex/gpt-fast-fixture", false],
        ["magpie", "codex/gpt-fast-fixture", "ultrafast"],
        ["magpie", "other/fixture", true],
        ["other-proxy", "codex/gpt-fast-fixture", true],
        ["magpie", "codex/gpt-fast-fixture", true, "openai-responses"],
      ] as const) {
        const model = makeProviderModelFixture({
          id,
          provider,
          api,
          baseUrl,
        });
        const { requestMode } = resolveFastModeState({
          cfg: undefined,
          provider,
          model: id,
          sessionEntry: { fastMode },
        });
        const agent: { streamFn: StreamFn } = { streamFn: streamSimple };
        applyExtraParamsToAgent(agent, undefined, provider, id, { fastMode: requestMode });
        const stream = await agent.streamFn(
          model,
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          { apiKey: "synthetic-test-key" },
        );
        const result = await stream.result();
        expect(result.content, result.errorMessage).toContainEqual(
          expect.objectContaining({ type: "text", text: "OK" }),
        );
      }
    },
  );
  expect(requests).toEqual([
    ...[undefined, "priority", "default", "priority", undefined, undefined].map((tier) => ({
      path: "/v1/chat/completions",
      tier,
    })),
    { path: "/v1/responses", tier: undefined },
  ]);
});
