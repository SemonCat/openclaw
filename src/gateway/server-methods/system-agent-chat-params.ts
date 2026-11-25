import { normalizeSystemAgentPluginReference } from "@openclaw/gateway-protocol/system-agent-context";
import type { SystemAgentChatParams } from "../../../packages/gateway-protocol/src/index.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";

const SYSTEM_AGENT_UI_CONTEXT_PAGE_PATTERN = /^[A-Za-z0-9/_-]{1,64}$/u;

export function sanitizeSystemAgentChatParams(params: unknown): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return params;
  }
  const record = params as Record<string, unknown>;
  const context = record.context;
  if (context === undefined) {
    return params;
  }
  const contextRecord =
    record.delegation === undefined &&
    context &&
    typeof context === "object" &&
    !Array.isArray(context)
      ? (context as Record<string, unknown>)
      : undefined;
  const page = typeof contextRecord?.page === "string" ? contextRecord.page.trim() : "";
  if (!contextRecord || !SYSTEM_AGENT_UI_CONTEXT_PAGE_PATTERN.test(page)) {
    const { context: _droppedContext, ...rest } = record;
    return rest;
  }
  const plugin = normalizeSystemAgentPluginReference(contextRecord.plugin);
  return { ...record, context: { page, ...(plugin ? { plugin } : {}) } };
}

export function bindSystemAgentChatDelegation(
  params: SystemAgentChatParams,
  runtime: AgentRuntimeIdentity | undefined,
): SystemAgentChatParams {
  if (!runtime) {
    return params;
  }
  return {
    ...params,
    delegation: {
      agentId: runtime.agentId,
      sessionKey: runtime.sessionKey,
      ...(runtime.turnSourceChannel ? { turnSourceChannel: runtime.turnSourceChannel } : {}),
      ...(runtime.turnSourceTo ? { turnSourceTo: runtime.turnSourceTo } : {}),
      ...(runtime.turnSourceAccountId ? { turnSourceAccountId: runtime.turnSourceAccountId } : {}),
      ...(runtime.turnSourceThreadId !== undefined
        ? { turnSourceThreadId: runtime.turnSourceThreadId }
        : {}),
    },
  };
}
