import { describe, expect, test } from "bun:test";
import {
  ConfigurationError,
  createSmsClient,
  HandoffUnknownError,
  InvalidMessageError,
  InvalidRecipientError,
  isSmsError,
  memoryIdempotencyStore,
  PolicyRejectedError,
  ProviderRejectedError,
  SendAbortedError,
  SmsError,
  type SmsAdapter,
  type SmsSendInput,
} from "../../src/index.js";
import { acceptedOutcome, memory, rejectedOutcome, unknownOutcome } from "../../src/testing/index.js";

function makeTimedAdapter(delaysByTo: Record<string, number>, onActive?: (active: number) => void): SmsAdapter {
  let active = 0;
  let seq = 0;
  return {
    name: "timed",
    capabilities: {
      sendText: true,
      mms: false,
      scheduling: false,
      validityPeriod: null,
      webhookUrlOverride: false,
      inbound: false,
      deliveryReceipts: false,
      senderTypes: ["long_code", "toll_free"],
      nativeIdempotency: false,
    },
    support: { status: "supported", notes: [] },
    defaultFrom: "+15005550006",
    async send(message, context) {
      active += 1;
      onActive?.(active);
      const delay = delaysByTo[message.to] ?? 5;
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delay);
          const onAbort = (): void => {
            clearTimeout(timer);
            reject(context.signal.reason ?? new Error("aborted"));
          };
          if (context.signal.aborted) {
            onAbort();
            return;
          }
          context.signal.addEventListener("abort", onAbort, { once: true });
        });
        seq += 1;
        return { kind: "accepted", providerId: `timed-${seq}-${message.to}`, delivery: "queued" };
      } catch (cause) {
        return { kind: "unknown", reason: "network", cause };
      } finally {
        active -= 1;
        onActive?.(active);
      }
    },
  };
}

describe("sms.sendMany", () => {
  test("returns an empty array for empty inputs", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    expect(await sms.sendMany([])).toEqual([]);
    expect(adapter.sent).toHaveLength(0);
  });

  test("defaults to sequential concurrency of 1 and preserves input order", async () => {
    let peak = 0;
    const adapter = makeTimedAdapter(
      { "+14155550101": 20, "+14155550102": 5, "+14155550103": 10 },
      (active) => {
        if (active > peak) peak = active;
      },
    );
    const sms = createSmsClient({ adapters: [adapter] });
    const results = await sms.sendMany([
      { to: "+14155550101", body: "first" },
      { to: "+14155550102", body: "second" },
      { to: "+14155550103", body: "third" },
    ]);

    expect(peak).toBe(1);
    expect(results.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(results.every((r) => r.ok)).toBe(true);
    if (results[0]?.ok && results[1]?.ok && results[2]?.ok) {
      expect(results[0].result.providerId).toContain("+14155550101");
      expect(results[1].result.providerId).toContain("+14155550102");
      expect(results[2].result.providerId).toContain("+14155550103");
    }
  });

  test("enforces bounded concurrency and preserves exact input order on out-of-order completion", async () => {
    let peak = 0;
    const delays: Record<string, number> = {};
    const inputs: SmsSendInput[] = [];
    for (let i = 0; i < 8; i += 1) {
      const to = `+141555501${String(i).padStart(2, "0")}` as const;
      // Earlier items finish later so we prove output order matches input order, not completion order.
      delays[to] = (8 - i) * 6;
      inputs.push({ to, body: `msg-${i}` });
    }
    const adapter = makeTimedAdapter(delays, (active) => {
      if (active > peak) peak = active;
    });
    const sms = createSmsClient({ adapters: [adapter] });
    const results = await sms.sendMany(inputs, { concurrency: 3 });

    expect(peak).toBe(3);
    expect(results).toHaveLength(8);
    for (let i = 0; i < 8; i += 1) {
      const item = results[i];
      expect(item?.index).toBe(i);
      expect(item?.ok).toBe(true);
      if (item?.ok) {
        expect(item.result.providerId).toContain(`+141555501${String(i).padStart(2, "0")}`);
      }
    }
  });

  test("isolates per-item failures without discarding accepted results", async () => {
    const adapter = memory();
    adapter.enqueue(
      acceptedOutcome("msg-0"),
      rejectedOutcome("recipient"),
      unknownOutcome("timeout"),
      acceptedOutcome("msg-3"),
    );
    const sms = createSmsClient({
      adapters: [adapter],
      beforeSend: ({ message }) => {
        if (message.body === "block-me") {
          return { kind: "reject", reason: "suppressed" };
        }
        if (message.body === "throw-me") {
          throw new Error("custom policy boom");
        }
        return { kind: "allow" };
      },
    });

    const results = await sms.sendMany([
      { to: "+14155550100", body: "ok 0" },
      { to: "not-e164" as `+${string}`, body: "bad to" },
      { to: "+14155550101", body: "block-me" },
      { to: "+14155550102", body: "throw-me" },
      { to: "+14155550103", body: "rejected" },
      { to: "+14155550104", body: "unknown" },
      { to: "+14155550105", body: "ok 3" },
    ]);

    expect(results).toHaveLength(7);
    expect(results[0]?.ok).toBe(true);
    if (results[0]?.ok) expect(results[0].result.providerId).toBe("msg-0");

    expect(results[1]?.ok).toBe(false);
    if (results[1] && !results[1].ok) expect(results[1].error).toBeInstanceOf(InvalidRecipientError);

    expect(results[2]?.ok).toBe(false);
    if (results[2] && !results[2].ok) expect(results[2].error).toBeInstanceOf(PolicyRejectedError);

    expect(results[3]?.ok).toBe(false);
    if (results[3] && !results[3].ok) {
      expect(results[3].error).toBeInstanceOf(Error);
      expect((results[3].error as Error).message).toBe("custom policy boom");
    }

    expect(results[4]?.ok).toBe(false);
    if (results[4] && !results[4].ok) expect(results[4].error).toBeInstanceOf(ProviderRejectedError);

    expect(results[5]?.ok).toBe(false);
    if (results[5] && !results[5].ok) {
      expect(results[5].error).toBeInstanceOf(HandoffUnknownError);
      expect((results[5].error as HandoffUnknownError).retrySafe).toBe(false);
    }

    expect(results[6]?.ok).toBe(true);
    if (results[6]?.ok) expect(results[6].result.providerId).toBe("msg-3");
  });

  test("deduplicates repeated idempotency keys across items in the same batch", async () => {
    const adapter = memory();
    const sms = createSmsClient({
      adapters: [adapter],
      idempotency: { store: memoryIdempotencyStore() },
    });

    const results = await sms.sendMany(
      [
        { to: "+14155550123", body: "Hello", idempotencyKey: "batch-dup-1" },
        { to: "+14155550123", body: "Hello", idempotencyKey: "batch-dup-1" },
        { to: "+14155550124", body: "World", idempotencyKey: "batch-dup-2" },
      ],
      { concurrency: 2 },
    );

    expect(adapter.sent).toHaveLength(2);
    expect(results.every((r) => r.ok)).toBe(true);
    if (results[0]?.ok && results[1]?.ok) {
      expect(results[0].result.providerId).toBe(results[1].result.providerId);
      expect(results[0].result.replayed || results[1].result.replayed).toBe(true);
    }
  });

  test("immediate cancellation stops the queue even when the first item fails validation", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const controller = new AbortController();
    const batch = sms.sendMany(
      [{ to: "+0", body: "invalid" }, { to: "+14155550123", body: "queued" }],
      { signal: controller.signal },
    );
    controller.abort("stop");
    const [invalid, queued] = await batch;
    expect(invalid?.ok === false && invalid.error).toBeInstanceOf(InvalidRecipientError);
    expect(queued?.ok === false && queued.error).toBeInstanceOf(SendAbortedError);
    expect(adapter.sent).toHaveLength(0);
  });

  test("aborting a keyed batch before dispatch keeps an independent same-tick caller active", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const controller = new AbortController();
    const input = { to: "+14155550123", body: "Hello", idempotencyKey: "shared" } as const;
    const batch = sms.sendMany([input, { ...input, idempotencyKey: "alone" }], {
      concurrency: 2,
      signal: controller.signal,
    });
    const peer = sms.send(input);
    controller.abort("cancel batch");
    expect(await peer).toMatchObject({ replayed: true });
    const [shared, alone] = await batch;
    expect(shared).toMatchObject({ ok: false, error: { retrySafe: false, cause: "cancel batch" } });
    expect(alone).toMatchObject({ ok: false, error: { retrySafe: true, cause: "cancel batch" } });
    expect(adapter.sent.map((item) => item.idempotencyKey)).toEqual(["shared"]);
  });

  test("aborts queued items with SendAbortedError and cancels in-flight items", async () => {
    const controller = new AbortController();
    const adapter = makeTimedAdapter({ "+14155550101": 60, "+14155550102": 60, "+14155550103": 60 });
    const sms = createSmsClient({ adapters: [adapter] });

    const pending = sms.sendMany(
      [
        { to: "+14155550101", body: "one" },
        { to: "+14155550102", body: "two" },
        { to: "+14155550103", body: "three" },
      ],
      { concurrency: 1, signal: controller.signal },
    );

    setTimeout(() => controller.abort("stop-batch"), 15);
    const results = await pending;

    expect(results).toHaveLength(3);
    // Item 0 was in-flight when aborted -> HandoffUnknownError (not retrySafe).
    expect(results[0]?.ok).toBe(false);
    if (results[0] && !results[0].ok) {
      expect(results[0].error).toBeInstanceOf(HandoffUnknownError);
    }
    // Items 1 and 2 never started -> SendAbortedError (retrySafe: true) with caller reason.
    for (const i of [1, 2]) {
      const item = results[i];
      expect(item?.ok).toBe(false);
      if (item && !item.ok) {
        expect(item.error).toBeInstanceOf(SendAbortedError);
        expect((item.error as SendAbortedError).cause).toBe("stop-batch");
      }
    }
  });

  test("rejects invalid inputs, options, concurrency, and signal with ConfigurationError", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const valid: SmsSendInput[] = [{ to: "+14155550123", body: "hi" }];

    await expect(sms.sendMany(null as unknown as SmsSendInput[])).rejects.toThrow(ConfigurationError);
    await expect(sms.sendMany("bad" as unknown as SmsSendInput[])).rejects.toThrow(ConfigurationError);
    await expect(sms.sendMany(valid, null as unknown as object)).rejects.toThrow(ConfigurationError);

    for (const badConcurrency of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 101, "2" as unknown as number]) {
      await expect(sms.sendMany(valid, { concurrency: badConcurrency })).rejects.toThrow(ConfigurationError);
    }

    await expect(
      sms.sendMany(valid, { signal: { aborted: false } as unknown as AbortSignal }),
    ).rejects.toThrow(ConfigurationError);

    const poisonedSignal = new AbortController().signal;
    Object.defineProperty(poisonedSignal, "aborted", {
      get() {
        throw new Error("unreadable signal");
      },
    });
    await expect(sms.sendMany(valid, { signal: poisonedSignal })).rejects.toThrow(ConfigurationError);
    expect(adapter.sent).toHaveLength(0);
  });

  test("snapshots queued messages upfront so mutations during earlier sends cannot alter queued recipients", async () => {
    const adapter = memory();
    const second = { to: "+14155550124" as const, body: "original" };
    const sms = createSmsClient({
      adapters: [adapter],
      beforeSend: ({ message }) => {
        if (message.body === "first") {
          (second as { to: string }).to = "+14155550199";
        }
        return { kind: "allow" };
      },
    });
    const results = await sms.sendMany([{ to: "+14155550123", body: "first" }, second]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(adapter.sent.map((entry) => entry.message.to)).toEqual(["+14155550123", "+14155550124"]);
  });

  test("reads batch slots by numeric index, ignoring custom iterators and isolating unreadable slots", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const first: SmsSendInput = { to: "+14155550101", body: "first" };
    const second: SmsSendInput = { to: "+14155550102", body: "second" };
    const customIter: SmsSendInput[] = [first, second];
    Object.defineProperty(customIter, Symbol.iterator, {
      value: function* () {
        yield second;
        yield first;
      },
    });
    await sms.sendMany(customIter);
    expect(adapter.sent.map((entry) => entry.message.to)).toEqual(["+14155550101", "+14155550102"]);

    const withThrowingSlot: SmsSendInput[] = [first, first, second];
    Object.defineProperty(withThrowingSlot, 1, {
      get() {
        throw new Error("slot getter failed");
      },
    });
    const settled = await sms.sendMany(withThrowingSlot);
    expect(settled.map((entry) => entry.ok)).toEqual([true, false, true]);

    // A slot getter throwing a revoked Proxy must still fail only that slot.
    const revokedThrow = Proxy.revocable({}, {});
    revokedThrow.revoke();
    const withRevokedThrow: SmsSendInput[] = [first, first, second];
    Object.defineProperty(withRevokedThrow, 1, {
      get() {
        throw revokedThrow.proxy;
      },
    });
    const settledRevoked = await sms.sendMany(withRevokedThrow);
    expect(settledRevoked.map((entry) => entry.ok)).toEqual([true, false, true]);
    expect(settledRevoked[1]?.ok === false && settledRevoked[1].error instanceof InvalidMessageError).toBe(true);
    expect(isSmsError(revokedThrow.proxy)).toBe(false);
    // Stateful or wrapping Proxies must never spoof isSmsError() or trigger traps.
    let protoReads = 0;
    const statefulProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          protoReads += 1;
          if (protoReads === 1) return ConfigurationError.prototype;
          throw new Error("second prototype lookup");
        },
      },
    );
    const wrappedReal = new Proxy(new ConfigurationError("real"), {
      get() {
        throw new Error("throwing property trap");
      },
    });
    expect(isSmsError(statefulProxy)).toBe(false);
    expect(protoReads).toBe(0);
    expect(isSmsError(wrappedReal)).toBe(false);
    expect(isSmsError(new ConfigurationError("real"))).toBe(true);

    // Revoked proxy thrown from inputs.length or options.concurrency still surfaces ConfigurationError.
    const badLengthInputs = new Proxy([] as SmsSendInput[], {
      get(target, prop, receiver) {
        if (prop === "length") {
          throw revokedThrow.proxy;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await expect(sms.sendMany(badLengthInputs)).rejects.toBeInstanceOf(ConfigurationError);

    const badConcurrencyOptions = Object.defineProperty({}, "concurrency", {
      enumerable: true,
      get() {
        throw revokedThrow.proxy;
      },
    });
    await expect(sms.sendMany([first], badConcurrencyOptions)).rejects.toBeInstanceOf(ConfigurationError);

    // Base SmsError with code "configuration" and retrySafe: false thrown by a getter still surfaces ConfigurationError.
    const baseSmsErrOptions = Object.defineProperty({}, "concurrency", {
      enumerable: true,
      get() {
        throw new SmsError("user callback", { code: "configuration", retrySafe: false });
      },
    });
    const baseErr = await sms.sendMany([first], baseSmsErrOptions).catch((err: unknown) => err);
    expect(baseErr).toBeInstanceOf(ConfigurationError);
    expect(baseErr instanceof ConfigurationError && baseErr.retrySafe).toBe(true);

    // Signal proxy whose own-property trap throws a revoked proxy still surfaces ConfigurationError.
    const hostileSignal = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw revokedThrow.proxy;
        },
      },
    ) as unknown as AbortSignal;
    await expect(sms.sendMany([first], { signal: hostileSignal })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(sms.send(first, { signal: hostileSignal })).rejects.toBeInstanceOf(ConfigurationError);

    // A Proxy wrapping a real AbortSignal with a throwing `has` or delayed getter never leaks raw errors.
    const hasThrowingSignal = new Proxy(new AbortController().signal, {
      has() {
        throw new Error("has trap");
      },
    });
    await expect(sms.send(first, { signal: hasThrowingSignal })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(sms.sendMany([first], { signal: hasThrowingSignal })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(sms.getMessage("msg_1", { signal: hasThrowingSignal })).rejects.toBeInstanceOf(ConfigurationError);

    let delayedReads = 0;
    const delayedSignal = new Proxy(new AbortController().signal, {
      get(target, key, receiver) {
        if (++delayedReads > 3) {
          throw new TypeError("delayed getter trap");
        }
        return Reflect.get(target, key, receiver);
      },
    });
    await expect(sms.sendMany([first], { signal: delayedSignal })).rejects.toBeInstanceOf(ConfigurationError);

    // Fallback path when AbortSignal.any is absent (Node 20.0–20.2) rejects Proxies and preserves native signals.
    const originalAny = AbortSignal.any;
    try {
      Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
      const ac = new AbortController();
      const customReason = new Error("fallback-reason");
      ac.abort(customReason);
      const [abortedItem] = await sms.sendMany([first], { signal: ac.signal });
      expect(abortedItem?.ok).toBe(false);
      expect(abortedItem?.ok === false && abortedItem.error instanceof SendAbortedError && abortedItem.error.cause === customReason).toBe(
        true,
      );
      const wrappedInFallback = new Proxy(new AbortController().signal, {
        get(target, key, receiver) {
          return Reflect.get(target, key, receiver);
        },
      });
      await expect(sms.sendMany([first], { signal: wrappedInFallback })).rejects.toBeInstanceOf(ConfigurationError);

      // A custom `.then` property on a native signal must never be assimilated,
      // and immediate synchronous mutation must not alter the snapshotted recipient.
      const thenableAc = new AbortController();
      Object.defineProperty(thenableAc.signal, "then", {
        value: (resolve: (value: AbortSignal) => void) => resolve(new AbortController().signal),
      });
      thenableAc.abort(customReason);
      const [thenableItem] = await sms.sendMany([first], { signal: thenableAc.signal });
      expect(thenableItem?.ok).toBe(false);
      expect(thenableItem?.ok === false && thenableItem.error instanceof SendAbortedError).toBe(true);

      const mutableInput = { to: "+14155550101" as const, body: "snap" };
      const liveAc = new AbortController();
      const sendPromise = sms.send(mutableInput, { signal: liveAc.signal });
      (mutableInput as { to: string }).to = "+14155550999";
      await sendPromise;
      expect(adapter.sent.at(-1)?.message.to).toBe("+14155550101");
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: originalAny, configurable: true, writable: true });
    }

    // Pre-aborted batch returns one SendAbortedError per item without invoking any input getters.
    const preAborted = new AbortController();
    preAborted.abort(new Error("already cancelled"));
    let getterCalls = 0;
    const lazyInputs: SmsSendInput[] = [first, second];
    for (const i of [0, 1]) {
      Object.defineProperty(lazyInputs, i, {
        get() {
          getterCalls += 1;
          return first;
        },
      });
    }
    const preAbortedRes = await sms.sendMany(lazyInputs, { signal: preAborted.signal });
    expect(getterCalls).toBe(0);
    expect(preAbortedRes.map((entry) => entry.index)).toEqual([0, 1]);
    expect(preAbortedRes.every((entry) => !entry.ok && entry.error instanceof SendAbortedError)).toBe(true);

    // Aborting inside an earlier slot getter stops snapshotting remaining slots.
    const midAbort = new AbortController();
    let secondSlotRead = false;
    const midInputs: SmsSendInput[] = [first, second];
    Object.defineProperty(midInputs, 0, {
      get() {
        midAbort.abort();
        return first;
      },
    });
    Object.defineProperty(midInputs, 1, {
      get() {
        secondSlotRead = true;
        return second;
      },
    });
    const midRes = await sms.sendMany(midInputs, { signal: midAbort.signal });
    expect(secondSlotRead).toBe(false);
    expect(midRes.every((entry) => !entry.ok && entry.error instanceof SendAbortedError)).toBe(true);
  });

  test("maps null/revoked signals and invalid proxied array lengths to ConfigurationError", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const valid: SmsSendInput[] = [{ to: "+14155550123", body: "hi" }];

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    await expect(sms.sendMany(valid, { signal: null as unknown as AbortSignal })).rejects.toThrow(ConfigurationError);
    await expect(sms.sendMany(valid, { signal: revoked.proxy as unknown as AbortSignal })).rejects.toThrow(ConfigurationError);

    for (const badLength of [-1, undefined, 1.5, Number.POSITIVE_INFINITY, 1_000_001]) {
      let slotAccessed = false;
      const proxied = new Proxy(valid, {
        get: (target, key, receiver) => {
          if (key === "length") {
            return badLength;
          }
          if (key === "0") {
            slotAccessed = true;
          }
          return Reflect.get(target, key, receiver);
        },
      });
      await expect(sms.sendMany(proxied)).rejects.toThrow(ConfigurationError);
      expect(slotAccessed).toBe(false);
    }
    expect(adapter.sent).toHaveLength(0);
  });
});
