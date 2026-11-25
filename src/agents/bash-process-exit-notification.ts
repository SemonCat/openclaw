import type { ProcessSession } from "./bash-process-registry.js";

export type NotifyOnExitRemoval = () => boolean;
export type NotifyOnExitRetryCancel = () => void;
type ExitNotification = Pick<ProcessSession, "notifyOnExitRemoval" | "notifyOnExitRetryCancel">;

export function recordNotifyOnExitRemoval(session: ProcessSession, remove: NotifyOnExitRemoval) {
  if (session.terminalPollObserved || session.requestCancelled) {
    remove();
    return;
  }
  session.notifyOnExitRemoval = remove;
}

export function recordNotifyOnExitRetryCancel(
  session: ProcessSession,
  cancel: NotifyOnExitRetryCancel,
) {
  if (session.notifyOnExitRetryCancel !== cancel) {
    cancelNotifyOnExitRetry(session);
  }
  if (session.terminalPollObserved || session.requestCancelled) {
    cancel();
    return;
  }
  session.notifyOnExitRetryCancel = cancel;
}

export function acknowledgeNotifyOnExit(
  record: ExitNotification & Pick<ProcessSession, "terminalPollObserved">,
) {
  record.terminalPollObserved = true;
  removeNotifyOnExit(record);
}

export function removeNotifyOnExit(record: ExitNotification) {
  cancelNotifyOnExitRetry(record);
  const remove = record.notifyOnExitRemoval;
  if (!remove) {
    return;
  }
  remove();
  record.notifyOnExitRemoval = undefined;
}

export function cancelNotifyOnExitRetry(record: Pick<ExitNotification, "notifyOnExitRetryCancel">) {
  const cancel = record.notifyOnExitRetryCancel;
  if (!cancel) {
    return;
  }
  record.notifyOnExitRetryCancel = undefined;
  cancel();
}
