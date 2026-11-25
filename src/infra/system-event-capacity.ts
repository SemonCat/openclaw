export type SystemEventCapacityWaiter = (available: boolean) => void;

export function releaseSystemEventCapacityWaiters(
  waiters: Set<SystemEventCapacityWaiter>,
  hasCapacity: () => boolean,
) {
  while (waiters.size > 0 && hasCapacity()) {
    const waiter = waiters.values().next().value;
    if (!waiter) {
      return;
    }
    waiters.delete(waiter);
    waiter(true);
  }
}

export function cancelSystemEventCapacityWaiters(waiters: Set<SystemEventCapacityWaiter>) {
  const retired = [...waiters];
  waiters.clear();
  for (const waiter of retired) {
    waiter(false);
  }
}
