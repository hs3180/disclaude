import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * #5788: the task (run) that is delivering a user-visible message right now.
 *
 * `ChatAgent.deliverUserVisible` enters this scope around a send, so the
 * channel-message wrappers can stamp `OutgoingMessage.taskId` — which lets a
 * channel bind a refused attachment's "completed, pending delivery" record to
 * the run that generated it — without widening the `sendMessage` callback
 * contract every channel implements and hundreds of call sites rely on.
 *
 * Scope is the async chain of that one send only: nothing leaks across turns,
 * and a caller outside any scope sees `undefined`.
 */
const deliveryTask = new AsyncLocalStorage<string>();

/** Run `deliver` with `taskId` as the current delivery task; returns its result. */
export function runWithDeliveryTaskId<T>(taskId: string, deliver: () => T): T {
  return deliveryTask.run(taskId, deliver);
}

/** Task id of the in-flight delivery scope, if any. */
export function currentDeliveryTaskId(): string | undefined {
  return deliveryTask.getStore();
}
