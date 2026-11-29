import {
  normalizeOpenAIServiceTier,
  resolveOpenAIResponsesPayloadPolicy,
  type OpenAIServiceTier,
} from "@openclaw/ai/internal/openai-responses-payload-policy";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeFastMode } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasConfiguredModelProvider } from "../../plugins/provider-config-owner.js";

export {
  normalizeOpenAIServiceTier,
  type OpenAIServiceTier,
} from "@openclaw/ai/internal/openai-responses-payload-policy";

export type OpenAIFastMode = boolean | "ultrafast";

export function readConfiguredResponsesServiceTiers(
  model: { api?: string; provider: string; params?: Record<string, unknown> },
  config: OpenClawConfig | undefined,
): OpenAIServiceTier[] | undefined {
  if (
    model.api !== "openai-responses" ||
    normalizeProviderId(model.provider) === "openai" ||
    !hasConfiguredModelProvider({ provider: model.provider, config })
  ) {
    return undefined;
  }
  const tiers = model.params?.responsesServiceTiers;
  if (!Array.isArray(tiers)) {
    return ["default", "priority", "ultrafast"];
  }
  return [...new Set(tiers.map(normalizeOpenAIServiceTier).filter((tier) => tier !== undefined))];
}

export function normalizeOpenAIFastMode(value: unknown): OpenAIFastMode | undefined {
  if (typeof value === "function") {
    // SAFETY: typeof proves callable; the callback result remains unknown until normalized.
    return normalizeOpenAIFastMode((value as () => unknown)());
  }
  const fastMode = normalizeFastMode(value);
  return fastMode === "auto" ? undefined : fastMode;
}

export function supportsOpenAIResponsesFastMode(model: {
  provider: string;
  api?: string;
  baseUrl?: string;
}): boolean {
  return (
    model.provider === "openai" &&
    (model.api === "openai-responses" ||
      model.api === "openai-chatgpt-responses" ||
      model.api === "azure-openai-responses") &&
    resolveOpenAIResponsesPayloadPolicy(model, { storeMode: "disable" }).allowsServiceTier
  );
}
