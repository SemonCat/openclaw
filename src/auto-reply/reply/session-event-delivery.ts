import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ReplyPayload } from "../../shared/reply-payload.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { SessionEventOptions, SessionEventOutcome } from "./session-event-contract.js";
import { getSessionEventRuntimeConfig } from "./session-event-target.js";

type RouteReplyParams = Parameters<typeof import("./route-reply.js").routeReply>[0];
type SessionEventDeliveryParams = Pick<
  RouteReplyParams,
  | "cfg"
  | "agentId"
  | "sessionKey"
  | "payload"
  | "replyKind"
  | "abortSignal"
  | "beforeDeliver"
  | "assertCurrent"
>;

export async function prepareSessionEventDelivery(
  route: DeliveryContext,
  assertCurrent: () => void,
): Promise<
  (params: SessionEventDeliveryParams) => ReturnType<typeof import("./route-reply.js").routeReply>
> {
  const { isRoutableChannel, routeReply, routePreparedReply } = await import("./route-reply.js");
  assertCurrent();
  if (!isRoutableChannel(route.channel) || !route.to) {
    throw new Error(
      "Session event has no original external delivery route; inspect the session result or choose a delivery destination",
    );
  }
  const { channel, to, accountId, threadId } = route;
  return async (params) => {
    const { payload, ...delivery } = params;
    const destination = { channel, to, accountId, threadId, mirror: false };
    if (params.replyKind !== "final") {
      return routeReply({ ...params, ...destination });
    }
    // Dispatch already applied final lane policy and normalized this payload.
    // Preserve admitted reasoning without enabling raw tool or block reasoning.
    const { createStructuredOutboundPayloadPlan } =
      await import("../../infra/outbound/payloads.js");
    const [plan] = createStructuredOutboundPayloadPlan([payload]);
    if (!plan) {
      return { ok: true, delivered: false, suppressed: true };
    }
    return routePreparedReply({ ...delivery, ...destination, plan });
  };
}

export function createSessionEventDelivery(params: {
  agentId: string;
  sessionKey: string;
  signal: AbortSignal;
  options: Pick<SessionEventOptions, "deliver" | "suppressErrorDelivery" | "scheduledAutomation">;
  prepareCurrent: () => Promise<void>;
  assertCurrent: () => void;
  assertEffectCurrent: () => void;
  destination: () => {
    route?: DeliveryContext;
    targetDeliver?: boolean;
    sourceDelivered?: boolean;
  };
}) {
  const evidence: Pick<SessionEventOutcome, "deliveryError" | "summary"> & {
    delivered: boolean;
    deliveryAttempted: boolean;
    deliveryAmbiguous: boolean;
  } = {
    delivered: false,
    deliveryAttempted: false,
    deliveryAmbiguous: false,
    deliveryError: undefined,
    summary: undefined,
  };
  const { agentId, sessionKey, signal, options } = params;
  const assertDeliveryCurrent = () => {
    params.assertEffectCurrent();
    options.scheduledAutomation?.assertDeliveryCurrent?.();
  };
  const deliver = async (payload: ReplyPayload, kind: "tool" | "block" | "final") => {
    await params.prepareCurrent();
    if (kind === "final" && payload.text) {
      evidence.summary ??= truncateUtf16Safe(payload.text, 2000);
    }
    const { route, targetDeliver, sourceDelivered } = params.destination();
    if (
      options.deliver === false ||
      targetDeliver === false ||
      (options.suppressErrorDelivery && payload.isError === true) ||
      (kind === "final" && sourceDelivered) ||
      !route?.channel ||
      route.channel === INTERNAL_MESSAGE_CHANNEL
    ) {
      return;
    }
    const deliverReply = await prepareSessionEventDelivery(route, params.assertCurrent);
    evidence.deliveryAttempted = true;
    const result = await deliverReply({
      cfg: getSessionEventRuntimeConfig(),
      agentId,
      sessionKey,
      payload,
      replyKind: kind,
      abortSignal: signal,
      beforeDeliver: async () => {
        await options.scheduledAutomation?.beforeDeliver?.();
        assertDeliveryCurrent();
      },
      assertCurrent: assertDeliveryCurrent,
    });
    evidence.delivered ||= result.delivered;
    evidence.deliveryAmbiguous ||= result.ambiguous === true;
    if (!result.ok) {
      if (!options.scheduledAutomation) {
        throw new Error(result.error ?? "Session event delivery failed");
      }
      evidence.deliveryError = result.error ?? "Session event delivery failed";
    }
  };
  return { deliver, evidence };
}
