/**
 * Resolves fast-mode state from agent config and runtime defaults.
 */
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { normalizeFastMode } from "../auto-reply/thinking.shared.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  normalizeOpenAIServiceTier,
  readConfiguredResponsesServiceTiers,
} from "../llm/providers/openai-fast-mode.js";
import { type FastModeSource, resolveFastModeModelAutoOnSeconds } from "../shared/fast-mode.js";
import { resolveAgentConfig } from "./agent-scope.js";
import { resolveAliasedParamValue, resolveModelExtraParamSources } from "./model-extra-params.js";

export {
  DEFAULT_FAST_MODE_AUTO_ON_SECONDS,
  formatFastModeAutoProgressText,
  formatFastModeCommandOptions,
  formatFastModeCurrentStatus,
  formatFastModeSourceSuffix,
  formatFastModeStatusValue,
  formatFastModeValue,
  resolveFastModeForElapsed,
} from "../shared/fast-mode.js";
export type { FastModeAutoProgressState } from "../shared/fast-mode.js";

// Resolves effective fast-mode state from session, agent, model config, then
// default. Callers keep the source for diagnostics and prompt explanations.
type FastModeState = {
  mode: FastMode;
  /** Undefined preserves an inherited provider tier instead of manufacturing Standard. */
  requestMode: FastMode | undefined;
  enabled: boolean;
  source: FastModeSource;
  fastAutoOnSeconds: number;
};

export function isMagpieCodexModel(provider: string, modelId: string): boolean {
  return provider === "magpie" && modelId.startsWith("codex/");
}

export function resolveFastModeState(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
  agentId?: string;
  sessionEntry?: Pick<SessionEntry, "fastMode"> | undefined;
}): FastModeState {
  const { defaultParams, modelParams, agentModelParams, agentParams } =
    resolveModelExtraParamSources({
      config: params.cfg,
      provider: params.provider,
      modelId: params.model,
      agentId: params.agentId,
    });
  const fastAutoOnSeconds = resolveFastModeModelAutoOnSeconds({
    ...params,
    modelParamSources: [agentModelParams, modelParams],
  });
  let mode = normalizeFastMode(params.sessionEntry?.fastMode);
  let source: FastModeSource = "session";
  if (mode === undefined) {
    mode = normalizeFastMode(
      params.agentId && params.cfg
        ? resolveAgentConfig(params.cfg, params.agentId)?.fastModeDefault
        : params.cfg?.agents?.defaults?.fastModeDefault,
    );
    source = "agent";
  }
  if (mode === undefined) {
    const configuredRaw = resolveAliasedParamValue(
      [defaultParams, modelParams, agentModelParams, agentParams],
      ["fastMode", "fast_mode"],
    );
    mode = normalizeFastMode(configuredRaw as string | boolean | null | undefined);
    source = "config";
  }

  const tier =
    mode === undefined
      ? normalizeOpenAIServiceTier(
          resolveAliasedParamValue(
            [defaultParams, modelParams, agentModelParams, agentParams],
            ["serviceTier", "service_tier"],
          ),
        )
      : undefined;
  const nativeTier = params.provider === "openai" ? tier : undefined;
  const providerConfig =
    tier && !nativeTier ? resolveMergedModelProviderConfig(params.cfg, params.provider) : undefined;
  const model = findConfiguredProviderModel(providerConfig, params.provider, params.model);
  const configuredTiers = providerConfig
    ? readConfiguredResponsesServiceTiers(
        {
          api: model?.api ?? providerConfig.api,
          params: model?.params,
          provider: params.provider,
        },
        params.cfg,
      )
    : undefined;
  const requestMode =
    mode ??
    (nativeTier || configuredTiers?.length || isMagpieCodexModel(params.provider, params.model)
      ? undefined
      : false);
  if (mode === undefined && nativeTier) {
    mode = nativeTier === "ultrafast" ? "ultrafast" : nativeTier === "priority";
    source = "config";
  }

  return {
    mode: mode ?? false,
    requestMode,
    enabled: mode === "auto" || mode === true || mode === "ultrafast",
    source: mode === undefined ? "default" : source,
    fastAutoOnSeconds,
  };
}
