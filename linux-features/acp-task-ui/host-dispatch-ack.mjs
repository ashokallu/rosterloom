// Post-invocation acknowledgement. Local write is not provider acceptance.
// The deadline is not a latency promise and cannot report accepted-before-start.
import { DISPATCH_ACK_TIMEOUT_MS } from "./host-release-contracts.mjs";

export async function waitForInvocationAck({ operation, currentDelivery, subscribe, timeoutMs = DISPATCH_ACK_TIMEOUT_MS }) {
  if (typeof currentDelivery !== "function") throw new TypeError("dispatch ACK needs a delivery reader");
  let unsubscribe = () => {};
  const delivery = new Promise((resolve) => {
    const check = () => {
      const value = currentDelivery();
      if (value === "local-write-complete" || value === "response-observed") resolve(value);
    };
    unsubscribe = subscribe?.(check) ?? (() => {});
    check();
  });
  const settled = Promise.resolve(operation).then(
    (result) => ({ kind: "settled", result }),
    (error) => ({ kind: "rejected", error }),
  );
  let timer;
  const contenders = [delivery.then(value => ({ kind: "delivery", delivery: value })), settled];
  if (timeoutMs !== null) {
    contenders.push(new Promise(resolve => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    }));
  }
  try {
    const winner = await Promise.race(contenders);
    if (winner.kind === "timeout") return { kind: "timeout", delivery: currentDelivery() || "invoked-unconfirmed" };
    if (winner.kind === "delivery") return winner;
    return winner.kind === "settled"
      ? { kind: "settled", result: winner.result, delivery: currentDelivery() || "response-observed" }
      : { kind: "rejected", error: winner.error, delivery: "invoked-unconfirmed" };
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

export function ackReceipt({ intent, childId, promptMessageId, requestDigest, delivery, promptState, inputsDigest,
  historyHead, observeCursor, targetReceipt, completion = "dispatch" }) {
  return {
    schema: 1,
    operationId: intent.operationId,
    intentId: intent.intentId,
    childId,
    promptMessageId,
    requestDigest,
    delivery,
    promptState,
    targetReceipt: targetReceipt ?? null,
    inputsDigest: inputsDigest ?? null,
    historyHead: historyHead ?? null,
    observeCursor: observeCursor ?? null,
    completion,
    providerAcceptance: false,
    capabilities: completion === "accepted" ? { acceptedWritableStart: true } : { dispatchAck: true },
  };
}
