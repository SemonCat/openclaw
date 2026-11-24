import { AsyncContext } from "../shared/async-context.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

export type AgentDatabasePreparedIntegrity = {
  agentId: string;
  path: string;
  env: NodeJS.ProcessEnv;
  identity: string;
  birthtime: string;
  integrityVerifiedAt?: number;
};

export type AgentDatabasePreparation = {
  observePreparedIntegrity?: (prepared: AgentDatabasePreparedIntegrity) => void;
  waitForAgentPreparation(
    agentId: string,
    options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; forWrite?: boolean },
  ): Promise<void> | undefined;
};

const preparation = new AsyncContext<() => AgentDatabasePreparation | undefined>(
  Symbol("agentDatabasePreparation"),
);

/** Carry readiness observation without borrowing startup's database access. */
export function withAgentDatabasePreparationContext<T>(
  resolveOwner: () => AgentDatabasePreparation | undefined,
  run: () => T,
): T {
  return preparation.getStore() === resolveOwner ? run() : preparation.run(resolveOwner, run);
}

/** Retain the Gateway observer without retaining a request's async context. */
export function captureAgentDatabaseIntegrityObserver() {
  return preparation.getStore()?.()?.observePreparedIntegrity;
}

export function waitForAgentDatabasePreparation(
  agentId: string,
  options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<void> | undefined {
  return preparation.getStore()?.()?.waitForAgentPreparation(agentId, options);
}

/** Wait before acquiring write/session authority; startup alone owns the completion and budget. */
export function waitForAgentDatabaseWriteAdmission(
  agentId: string,
  options: {
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    owner?: AgentDatabasePreparation;
  } = {},
): Promise<void> | undefined {
  const signals = [options.signal, getAsyncWorkSignal()].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  return (options.owner ?? preparation.getStore()?.())?.waitForAgentPreparation(agentId, {
    env: options.env,
    signal: signals.length ? AbortSignal.any(signals) : undefined,
    forWrite: true,
  });
}
