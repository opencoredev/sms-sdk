import type { SmsAdapter, SmsMessageStatus, ValidationIssue } from "./adapters.js";
import {
  canonicalFromByAdapter,
  checkAdapter,
  issueToError,
  MESSAGE_NOT_OBJECT_ISSUE,
  validateMessage,
} from "./capabilities.js";
import { maskPhoneNumber } from "./e164.js";
import { estimateSegments, type SegmentPreview } from "./encoding.js";
import {
  ConfigurationError,
  HandoffUnknownError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  InvalidMessageError,
  MessageLookupError,
  PolicyRejectedError,
  sanitizeDiagnosticToken,
  SendAbortedError,
  SmsError,
} from "./errors.js";
import { emitHook, type SendAttempt, type SmsHookEventBase } from "./events.js";
import { freezeCapabilities, freezeProviderOptionsSpec, freezeSender, isPlainObject, isRecord, sanitizeProviderDetails } from "./http.js";
import { DELIVERIES, UNKNOWN_REASONS, runSendChain, type ChainResult, type SendCandidate } from "./fallback.js";
import { adaptersWithProviderOptions, canonicalProviderOptions, validateProviderOptions } from "./provider-options.js";
import {
  canonicalMessageKey,
  fingerprintMessage,
  type FinalIdempotencyRecord,
  type IdempotencyStore,
} from "./idempotency.js";
import { lookupOnce } from "./lookup.js";
import { resolveRetryOptions } from "./retry.js";
import type {
  SmsAdapterInfo,
  SmsClient,
  SmsClientOptions,
  SmsGetMessageOptions,
  SmsSendInput,
  SmsSendManyItemResult,
  SmsSendManyOptions,
  SmsSendOptions,
  SmsSendResult,
  SmsValidationResult,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_TTL_SEC = 86_400;
const DEFAULT_STALE_RESERVATION_SEC = 300;
const DEFAULT_SEND_MANY_CONCURRENCY = 1;
const MAX_SEND_MANY_CONCURRENCY = 100;
const MAX_SEND_MANY_ITEMS = 1_000_000;

function isInvalidMessageError(value: unknown): value is InvalidMessageError {
  try {
    return value instanceof InvalidMessageError;
  } catch {
    return false;
  }
}

type InFlightState = {
  readonly attempts: SendAttempt[];
};

type InFlight = {
  readonly payloadKey: string;
  readonly promise: Promise<SmsSendResult>;
  readonly controller: AbortController;
  readonly state: InFlightState;
  waiters: number;
};

type IdempotencyConfig = {
  readonly store: IdempotencyStore;
  readonly ttlSec: number;
  readonly staleReservationSec: number;
};

const VALID_SENDER_TYPES = new Set([
  "long_code",
  "toll_free",
  "short_code",
  "alphanumeric",
  "messaging_service",
]);

const regexpSourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")?.get;
const regexpFlagsGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags")?.get;

function isRealRegExp(value: unknown): value is RegExp {
  if (!(value instanceof RegExp)) {
    return false;
  }
  try {
    regexpSourceGetter?.call(value);
    regexpFlagsGetter?.call(value);
    return true;
  } catch {
    return false;
  }
}

function isValidProviderOptionField(field: unknown): boolean {
  if (!isRecord(field) || typeof field["wire"] !== "string" || field["wire"].length === 0) {
    return false;
  }
  switch (field["type"]) {
    case "boolean":
      return true;
    case "string":
      return (
        (field["maxLength"] === undefined ||
          (typeof field["maxLength"] === "number" && Number.isInteger(field["maxLength"]) && field["maxLength"] > 0)) &&
        (field["pattern"] === undefined || isRealRegExp(field["pattern"]))
      );
    case "integer": {
      const min = field["min"];
      const max = field["max"];
      return (
        typeof min === "number" &&
        Number.isInteger(min) &&
        (max === undefined || (typeof max === "number" && Number.isInteger(max) && max >= min))
      );
    }
    case "enum": {
      const values = field["values"];
      return Array.isArray(values) && values.length > 0 && values.every((v) => typeof v === "string");
    }
    default:
      return false;
  }
}

export function isValidProviderOptionsSpec(spec: unknown): boolean {
  if (!isRecord(spec) || !isRecord(spec["options"]) || !Array.isArray(spec["reserved"])) {
    return false;
  }
  if (!spec["reserved"].every((w) => typeof w === "string")) {
    return false;
  }
  if (
    spec["nestedPrefixes"] !== undefined &&
    (!Array.isArray(spec["nestedPrefixes"]) || !spec["nestedPrefixes"].every((p) => typeof p === "string"))
  ) {
    return false;
  }
  return Object.values(spec["options"]).every(isValidProviderOptionField);
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function freezeShallowPlainRecord(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    defineOwn(copy, key, value[key]);
  }
  return Object.freeze(copy);
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) || (key in record && !(key in Object.prototype));
}

function freezeFromByAdapter(value: unknown, configuredNames: readonly string[]): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const copy: Record<string, unknown> = {};
  for (const key of configuredNames) {
    if (hasKey(value, key)) {
      defineOwn(copy, key, freezeSender(value[key]));
    }
  }
  return Object.freeze(copy);
}

function freezeProviderOptions(value: unknown, configuredNames: readonly string[]): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const copy: Record<string, unknown> = {};
  for (const key of configuredNames) {
    if (!hasKey(value, key)) {
      continue;
    }
    const entry = value[key];
    if (isPlainObject(entry)) {
      const entryCopy: Record<string, unknown> = {};
      for (const optKey of Object.keys(entry)) {
        const optVal = entry[optKey];
        defineOwn(entryCopy, optKey, optKey === "extra" ? freezeShallowPlainRecord(optVal) : optVal);
      }
      defineOwn(copy, key, Object.freeze(entryCopy));
    } else {
      defineOwn(copy, key, entry);
    }
  }
  return Object.freeze(copy);
}

function snapshotSendAt(value: unknown): unknown {
  if (!(value instanceof Date)) {
    return value;
  }
  try {
    return new Date(Date.prototype.getTime.call(value));
  } catch {
    return new Date(Number.NaN);
  }
}

function snapshotSendInput(raw: SmsSendInput, configuredNames: readonly string[]): SmsSendInput {
  const source = raw as unknown as Record<string, unknown>;
  const from = source["from"];
  const fromByAdapter = source["fromByAdapter"];
  const mediaUrls = source["mediaUrls"];
  const sendAt = source["sendAt"];
  const validityPeriodSec = source["validityPeriodSec"];
  const webhookUrl = source["webhookUrl"];
  const idempotencyKey = source["idempotencyKey"];
  const providerOptions = source["providerOptions"];
  const snapshot: Record<string, unknown> = {
    to: source["to"],
    body: source["body"],
  };
  if (from !== undefined) {
    snapshot["from"] = freezeSender(from);
  }
  if (fromByAdapter !== undefined) {
    snapshot["fromByAdapter"] = freezeFromByAdapter(fromByAdapter, configuredNames);
  }
  if (mediaUrls !== undefined) {
    snapshot["mediaUrls"] = Array.isArray(mediaUrls) ? Object.freeze([...mediaUrls]) : mediaUrls;
  }
  if (sendAt !== undefined) {
    snapshot["sendAt"] = snapshotSendAt(sendAt);
  }
  if (validityPeriodSec !== undefined) {
    snapshot["validityPeriodSec"] = validityPeriodSec;
  }
  if (webhookUrl !== undefined) {
    snapshot["webhookUrl"] = webhookUrl;
  }
  if (idempotencyKey !== undefined) {
    snapshot["idempotencyKey"] = idempotencyKey;
  }
  if (providerOptions !== undefined) {
    snapshot["providerOptions"] = freezeProviderOptions(providerOptions, configuredNames);
  }
  return Object.freeze(snapshot) as unknown as SmsSendInput;
}

/**
 * Creates an SMS client over one or more adapters.
 *
 * @throws {ConfigurationError} when no adapters are given, names repeat, or numeric options are invalid.
 */
export function createSmsClient(options: SmsClientOptions): SmsClient {
  if (!isRecord(options)) {
    throw new ConfigurationError("createSmsClient options must be an object.");
  }
  let rawAdapters: unknown;
  let beforeSend: SmsClientOptions["beforeSend"];
  let rawTimeoutMs: unknown;
  let rawRetry: SmsClientOptions["retry"];
  let rawFallback: unknown;
  let rawHooks: unknown;
  let rawIdempotency: unknown;
  let rawAdapterList: unknown[];
  try {
    rawAdapters = options.adapters;
    beforeSend = options.beforeSend;
    rawTimeoutMs = options.timeoutMs;
    rawRetry = options.retry;
    rawFallback = options.fallback;
    rawHooks = options.hooks;
    rawIdempotency = options.idempotency;
    if (!Array.isArray(rawAdapters) || rawAdapters.length === 0) {
      throw new ConfigurationError("createSmsClient needs at least one adapter.");
    }
    rawAdapterList = [...rawAdapters];
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError("createSmsClient options must be an object.");
  }
  const validatedAdapters: SmsAdapter[] = [];
  for (const rawAdapter of rawAdapterList) {
    try {
      if (!isRecord(rawAdapter)) {
        throw new ConfigurationError("Each adapter must be an object with a non-empty name, capabilities, support, and send().");
      }
      const adapterName = rawAdapter["name"];
      const rawSend = rawAdapter["send"];
      const rawCapabilities = rawAdapter["capabilities"];
      const rawSupport = rawAdapter["support"];
      const rawProviderOptions = rawAdapter["providerOptions"];
      const rawDefaultFrom = rawAdapter["defaultFrom"];
      const rawValidate = rawAdapter["validate"];
      const rawGetMessage = rawAdapter["getMessage"];
      if (!isRecord(rawCapabilities) || !isRecord(rawSupport)) {
        throw new ConfigurationError("Each adapter must be an object with a non-empty name, capabilities, support, and send().");
      }
      const frozenCaps = freezeCapabilities(rawCapabilities as unknown as SmsAdapter["capabilities"]);
      const rawSupportStatus = rawSupport["status"];
      const rawSupportNotes = rawSupport["notes"];
      const frozenSupport = Object.freeze({
        status: rawSupportStatus as SmsAdapter["support"]["status"],
        notes: Array.isArray(rawSupportNotes) ? Object.freeze([...(rawSupportNotes as readonly string[])]) : (rawSupportNotes as readonly string[]),
      });
      const frozenProviderOptions =
        rawProviderOptions === undefined
          ? undefined
          : isRecord(rawProviderOptions)
            ? freezeProviderOptionsSpec(rawProviderOptions as unknown as NonNullable<SmsAdapter["providerOptions"]>)
            : (rawProviderOptions as NonNullable<SmsAdapter["providerOptions"]>);
      const caps = frozenCaps as unknown as Record<string, unknown>;
      const validity = caps["validityPeriod"] as Record<string, unknown> | null;
      if (
        typeof adapterName !== "string" ||
        adapterName.length === 0 ||
        typeof rawSend !== "function" ||
        caps["sendText"] !== true ||
        typeof caps["mms"] !== "boolean" ||
        typeof caps["scheduling"] !== "boolean" ||
        typeof caps["webhookUrlOverride"] !== "boolean" ||
        typeof caps["inbound"] !== "boolean" ||
        typeof caps["deliveryReceipts"] !== "boolean" ||
        typeof caps["nativeIdempotency"] !== "boolean" ||
        !Array.isArray(caps["senderTypes"]) ||
        !caps["senderTypes"].every((t) => typeof t === "string" && VALID_SENDER_TYPES.has(t)) ||
        (validity !== null &&
          (!isRecord(validity) ||
            typeof validity["minSec"] !== "number" ||
            !Number.isInteger(validity["minSec"]) ||
            validity["minSec"] <= 0 ||
            typeof validity["maxSec"] !== "number" ||
            !Number.isInteger(validity["maxSec"]) ||
            validity["maxSec"] < validity["minSec"])) ||
        (frozenSupport.status !== "supported" && frozenSupport.status !== "partial") ||
        !Array.isArray(frozenSupport.notes) ||
        !frozenSupport.notes.every((n) => typeof n === "string") ||
        (frozenProviderOptions !== undefined && !isValidProviderOptionsSpec(frozenProviderOptions)) ||
        (rawValidate !== undefined && typeof rawValidate !== "function") ||
        (rawGetMessage !== undefined && typeof rawGetMessage !== "function")
      ) {
        throw new ConfigurationError("Each adapter must be an object with a non-empty name, capabilities, support, and send().");
      }
      const frozenDefaultFrom = freezeSender(rawDefaultFrom as SmsAdapter["defaultFrom"]);
      const sendFn = (rawSend as SmsAdapter["send"]).bind(rawAdapter);
      const validateFn =
        rawValidate === undefined ? undefined : (rawValidate as NonNullable<SmsAdapter["validate"]>).bind(rawAdapter);
      const getMessageFn =
        rawGetMessage === undefined ? undefined : (rawGetMessage as NonNullable<SmsAdapter["getMessage"]>).bind(rawAdapter);
      validatedAdapters.push(
        Object.freeze({
          name: adapterName,
          capabilities: frozenCaps,
          support: frozenSupport,
          ...(frozenProviderOptions === undefined ? {} : { providerOptions: frozenProviderOptions }),
          ...(frozenDefaultFrom === undefined ? {} : { defaultFrom: frozenDefaultFrom }),
          send: sendFn,
          ...(validateFn === undefined ? {} : { validate: validateFn }),
          ...(getMessageFn === undefined ? {} : { getMessage: getMessageFn }),
        }),
      );
    } catch (error) {
      if (error instanceof ConfigurationError) {
        throw error;
      }
      throw new ConfigurationError("Each adapter must be an object with a non-empty name, capabilities, support, and send().");
    }
  }
  const adapters = validatedAdapters as [SmsAdapter, ...SmsAdapter[]];
  if (beforeSend !== undefined && typeof beforeSend !== "function") {
    throw new ConfigurationError("beforeSend must be a function.");
  }
  const names = adapters.map((adapter) => adapter.name);
  if (new Set(names).size !== names.length) {
    const safeNames = names.map((name) => sanitizeDiagnosticToken(name, 64) ?? "unknown");
    throw new ConfigurationError(`Adapter names must be unique; got ${safeNames.join(", ")}.`);
  }
  const timeoutMs = rawTimeoutMs === undefined ? DEFAULT_TIMEOUT_MS : rawTimeoutMs;
  if (!(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647)) {
    throw new ConfigurationError("timeoutMs must be a positive number up to 2147483647.");
  }

  let retry: ReturnType<typeof resolveRetryOptions>;
  try {
    retry = resolveRetryOptions(rawRetry);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError("retry options must be an object.");
  }
  if (rawFallback !== undefined && rawFallback !== "none" && rawFallback !== "on-known-rejection") {
    throw new ConfigurationError('fallback must be "none" or "on-known-rejection".');
  }
  const fallback = rawFallback === "on-known-rejection";
  const hooks: {
    onAttempt?: NonNullable<SmsClientOptions["hooks"]>["onAttempt"];
    onAccepted?: NonNullable<SmsClientOptions["hooks"]>["onAccepted"];
    onFailure?: NonNullable<SmsClientOptions["hooks"]>["onFailure"];
  } = {};
  if (rawHooks !== undefined) {
    if (!isRecord(rawHooks)) {
      throw new ConfigurationError("hooks must be an object of callback functions.");
    }
    try {
      for (const hookName of ["onAttempt", "onAccepted", "onFailure"] as const) {
        if (hookName in rawHooks) {
          const hookFn = rawHooks[hookName];
          if (hookFn !== undefined) {
            if (typeof hookFn !== "function") {
              throw new ConfigurationError(`hooks.${hookName} must be a function.`);
            }
            hooks[hookName] = hookFn.bind(rawHooks) as never;
          }
        }
      }
    } catch (error) {
      if (error instanceof ConfigurationError) {
        throw error;
      }
      throw new ConfigurationError("hooks must be an object of callback functions.");
    }
  }
  let idempotency: IdempotencyConfig | undefined;
  if (rawIdempotency !== undefined) {
    try {
      if (!isRecord(rawIdempotency)) {
        throw new ConfigurationError("idempotency must be an object with a valid store.");
      }
      const store = rawIdempotency["store"];
      if (!isRecord(store)) {
        throw new ConfigurationError("idempotency must be an object with a valid store.");
      }
      const storeGet = store["get"];
      const storeReserve = store["reserve"];
      const storeFinalize = store["finalize"];
      if (
        typeof storeGet !== "function" ||
        typeof storeReserve !== "function" ||
        typeof storeFinalize !== "function"
      ) {
        throw new ConfigurationError("idempotency must be an object with a valid store.");
      }
      const rawTtl = rawIdempotency["ttlSec"];
      const rawStale = rawIdempotency["staleReservationSec"];
      idempotency = {
        store: Object.freeze({
          get: (storeGet as IdempotencyStore["get"]).bind(store),
          reserve: (storeReserve as IdempotencyStore["reserve"]).bind(store),
          finalize: (storeFinalize as IdempotencyStore["finalize"]).bind(store),
        }),
        ttlSec: requirePositiveSeconds((rawTtl === undefined ? DEFAULT_TTL_SEC : rawTtl) as number, "ttlSec"),
        staleReservationSec: requirePositiveSeconds(
          (rawStale === undefined ? DEFAULT_STALE_RESERVATION_SEC : rawStale) as number,
          "staleReservationSec",
        ),
      };
    } catch (error) {
      if (error instanceof ConfigurationError) {
        throw error;
      }
      throw new ConfigurationError("idempotency must be an object with a valid store.");
    }
  }
  const inFlight = new Map<string, InFlight>();
  const configuredAdapters = new Set(adapters.map((adapter) => adapter.name));

  const validate = (rawInput: SmsSendInput): SmsValidationResult => {
    let input: SmsSendInput;
    try {
      if (!isRecord(rawInput)) {
        return {
          ...estimateSegments(""),
          supported: false,
          issues: [MESSAGE_NOT_OBJECT_ISSUE],
          adapterCandidates: [],
          providerOptionsFor: [],
        };
      }
      input = snapshotSendInput(rawInput, names);
    } catch {
      return {
        ...estimateSegments(""),
        supported: false,
        issues: [MESSAGE_NOT_OBJECT_ISSUE],
        adapterCandidates: [],
        providerOptionsFor: [],
      };
    }
    const preview = estimateSegments(typeof input.body === "string" ? input.body : "");
    const messageIssues = [
      ...validateMessage(input, configuredAdapters),
      ...validateProviderOptions(adapters, input.providerOptions),
    ];
    if (messageIssues.length > 0) {
      return { ...preview, supported: false, issues: messageIssues, adapterCandidates: [], providerOptionsFor: [] };
    }

    const issues: ValidationIssue[] = [];
    const candidates: SmsAdapter[] = [];
    let primarySupported = false;
    adapters.forEach((adapter, index) => {
      const check = checkAdapter(adapter, input);
      if (check.kind === "ok") {
        candidates.push(adapter);
        primarySupported ||= index === 0;
      } else {
        issues.push(...check.issues);
      }
    });
    return {
      ...preview,
      supported: primarySupported,
      issues,
      adapterCandidates: candidates.map((adapter) => adapter.name),
      providerOptionsFor: adaptersWithProviderOptions(candidates, input.providerOptions),
    };
  };

  const send = async (rawInput: SmsSendInput, sendOptions: SmsSendOptions = {}): Promise<SmsSendResult> => {
    let optionsIsRecord = false;
    let rawSignal: AbortSignal | undefined;
    try {
      optionsIsRecord = isRecord(sendOptions);
      if (optionsIsRecord) {
        rawSignal = sendOptions.signal;
      }
    } catch {
      throw new ConfigurationError("send options must be an object.");
    }
    if (!optionsIsRecord) {
      throw new ConfigurationError("send options must be an object.");
    }
    const resolvedSignal = requireOptionalSignal(rawSignal, "send");
    let input: SmsSendInput | undefined;
    let snapshotError: unknown;
    let hasSnapshotError = false;
    try {
      if (!isRecord(rawInput)) {
        throw issueToError(MESSAGE_NOT_OBJECT_ISSUE);
      }
      input = snapshotSendInput(rawInput, names);
    } catch (error) {
      snapshotError = error;
      hasSnapshotError = true;
    }
    const signal = resolvedSignal.sync ? resolvedSignal.signal : (await resolvedSignal.promise).signal;
    if (hasSnapshotError || input === undefined) {
      if (snapshotError instanceof InvalidMessageError) {
        throw snapshotError;
      }
      throw issueToError(MESSAGE_NOT_OBJECT_ISSUE);
    }
    const preview = estimateSegments(typeof input.body === "string" ? input.body : "");
    const candidates = buildCandidates(input);
    if (signal?.aborted === true) {
      throw new SendAbortedError([], signal.reason);
    }

    const key = input.idempotencyKey;
    if (key === undefined) {
      return execute({ input, candidates, preview, signal, id: newId(), reservation: undefined });
    }

    const fingerprintFields = {
      to: input.to,
      from: input.from ?? null,
      body: input.body,
      mediaUrls: input.mediaUrls ?? [],
      sendAt: input.sendAt?.toISOString() ?? null,
      validityPeriodSec: input.validityPeriodSec ?? null,
      webhookUrl: input.webhookUrl ?? null,
      providerOptions: canonicalProviderOptions(adapters, input.providerOptions),
      fromByAdapter: canonicalFromByAdapter(adapters, input),
    };
    const payloadKey = canonicalMessageKey(fingerprintFields);

    const awaitShared = (entry: InFlight, replayed: boolean | undefined): Promise<SmsSendResult> => {
      entry.waiters += 1;
      let released = false;
      const release = (aborted: boolean, reason?: unknown): boolean => {
        if (released) {
          return false;
        }
        released = true;
        entry.waiters -= 1;
        if (aborted && entry.waiters === 0 && !entry.controller.signal.aborted) {
          if (inFlight.get(key) === entry) {
            inFlight.delete(key);
          }
          entry.controller.abort(reason);
          return true;
        }
        return false;
      };

      const makeAbortedAcceptError = (reason: unknown): HandoffUnknownError =>
        new HandoffUnknownError("The send was aborted while waiting on an in-flight request.", {
          reason: "aborted",
          attempts: entry.state.attempts.map((a) => ({ ...a })),
          cause: reason,
        });

      const wrapSharedAbortError = (
        error: unknown,
        reason: unknown,
        fallbackAttempts: readonly SendAttempt[] = entry.state.attempts.map((a) => ({ ...a })),
      ): SmsError => {
        if (error instanceof SendAbortedError || (error instanceof SmsError && error.retrySafe)) {
          return new SendAbortedError(
            error.attempts.map((a) => ({ ...a })),
            reason,
          );
        }
        return new HandoffUnknownError(
          error instanceof HandoffUnknownError && error.reason === "aborted"
            ? error.message
            : "The send was aborted while waiting on an in-flight request.",
          {
            reason: "aborted",
            ...(error instanceof HandoffUnknownError && error.providerName !== undefined
              ? { providerName: error.providerName }
              : {}),
            attempts: error instanceof SmsError ? error.attempts.map((a) => ({ ...a })) : fallbackAttempts,
            ...(error instanceof HandoffUnknownError && error.provider !== undefined
              ? { provider: { ...error.provider } }
              : {}),
            cause: reason,
          },
        );
      };

      // A caller that detaches leaves the shared send running for its peers, which
      // may still hand the message to a provider. Without an idempotency store a
      // later retry would send it again, so this is never retry-safe.
      const makeDetachedAbortError = (attempts: readonly SendAttempt[], reason: unknown): HandoffUnknownError =>
        new HandoffUnknownError("The send was aborted while waiting on an in-flight request.", {
          reason: "aborted",
          attempts,
          cause: reason,
        });

      const waitOnEntry = (abortReason?: { readonly value: unknown }): Promise<SmsSendResult> =>
        entry.promise.then(
          (result) => {
            release(false);
            if (abortReason !== undefined) {
              throw makeAbortedAcceptError(abortReason.value);
            }
            return cloneSendResult(result, replayed ?? result.replayed);
          },
          (error: unknown) => {
            release(false);
            throw abortReason === undefined ? error : wrapSharedAbortError(error, abortReason.value);
          },
        );

      if (signal === undefined) {
        return waitOnEntry();
      }

      if (signal.aborted) {
        const snapshotAttempts = entry.state.attempts.map((a) => ({ ...a }));
        const abortedUnderlying = release(true, signal.reason);
        if (abortedUnderlying || entry.controller.signal.aborted) {
          // The shared send has stopped, so its outcome says whether retrying is safe.
          return waitOnEntry({ value: signal.reason });
        }
        return Promise.reject(makeDetachedAbortError(snapshotAttempts, signal.reason));
      }

      return new Promise<SmsSendResult>((resolve, reject) => {
        let detached = false;
        let abortedByMe = false;
        const onAbort = (): void => {
          cleanup();
          const snapshotAttempts = entry.state.attempts.map((a) => ({ ...a }));
          const abortedUnderlying = release(true, signal.reason);
          if (abortedUnderlying) {
            // Last waiter cancelled the shared send: let entry.promise settle with the
            // authoritative SendAbortedError or HandoffUnknownError while keeping this caller's reason.
            abortedByMe = true;
            return;
          }
          detached = true;
          // Defer by one microtask so synchronous same-tick aborts of all coalesced
          // callers settle consistently from entry.promise (SendAbortedError pre-dispatch,
          // during backoff, or on a proven rejection; HandoffUnknownError otherwise). If a
          // peer is still waiting, the send keeps going and this caller detaches unsafely.
          queueMicrotask(() => {
            if (entry.controller.signal.aborted) {
              entry.promise.then(
                () => {
                  reject(makeAbortedAcceptError(signal.reason));
                },
                (error: unknown) => {
                  reject(wrapSharedAbortError(error, signal.reason, snapshotAttempts));
                },
              );
              return;
            }
            reject(makeDetachedAbortError(snapshotAttempts, signal.reason));
          });
        };
        const cleanup = (): void => {
          signal.removeEventListener("abort", onAbort);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          (result) => {
            if (detached) {
              return;
            }
            cleanup();
            release(false);
            if (abortedByMe) {
              reject(makeAbortedAcceptError(signal.reason));
              return;
            }
            resolve(cloneSendResult(result, replayed ?? result.replayed));
          },
          (error: unknown) => {
            if (detached) {
              return;
            }
            cleanup();
            release(false);
            reject(abortedByMe ? wrapSharedAbortError(error, signal.reason) : error);
          },
        );
      });
    };

    const running = inFlight.get(key);
    if (running !== undefined && !running.controller.signal.aborted) {
      if (running.payloadKey !== payloadKey) {
        throw new IdempotencyConflictError(key);
      }
      return awaitShared(running, true);
    }

    const controller = new AbortController();
    const state: InFlightState = { attempts: [] };
    const cleanup = (): void => {
      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }
    };
    const promise = fingerprintMessage(fingerprintFields)
      .then((fingerprint) =>
        sendWithKey({
          input,
          candidates,
          preview,
          signal: controller.signal,
          key,
          fingerprint,
          inFlightState: state,
        }),
      )
      .then(
        (result) => {
          cleanup();
          return result;
        },
        (error: unknown) => {
          cleanup();
          throw error;
        },
      );
    const entry: InFlight = {
      payloadKey,
      promise,
      controller,
      state,
      waiters: 0,
    };
    inFlight.set(key, entry);
    void promise.catch(() => undefined);
    return awaitShared(entry, undefined);
  };

  /** Validates and builds the ordered candidates, throwing for the primary adapter's first issue. */
  const buildCandidates = (input: SmsSendInput): [SendCandidate, ...SendCandidate[]] => {
    const [firstIssue] = [
      ...validateMessage(input, configuredAdapters),
      ...validateProviderOptions(adapters, input.providerOptions),
    ];
    if (firstIssue !== undefined) {
      throw issueToError(firstIssue);
    }

    const [primary, ...rest] = adapters;
    const primaryCheck = checkAdapter(primary, input);
    if (primaryCheck.kind === "issues") {
      const [issue] = primaryCheck.issues;
      throw issueToError(issue ?? { code: "invalid_field", field: "body", message: "Invalid message." });
    }

    const candidates: [SendCandidate, ...SendCandidate[]] = [{ adapter: primary, message: primaryCheck.message }];
    if (fallback) {
      for (const adapter of rest) {
        const check = checkAdapter(adapter, input);
        if (check.kind === "ok") {
          candidates.push({ adapter, message: check.message });
        }
      }
    }
    return candidates;
  };

  const sendWithKey = async (args: {
    readonly input: SmsSendInput;
    readonly candidates: [SendCandidate, ...SendCandidate[]];
    readonly preview: SegmentPreview;
    readonly signal: AbortSignal | undefined;
    readonly key: string;
    readonly fingerprint: string;
    readonly inFlightState?: InFlightState;
  }): Promise<SmsSendResult> => {
    if (args.signal?.aborted === true) {
      throw new SendAbortedError([], args.signal.reason);
    }
    if (idempotency === undefined) {
      return execute({ ...args, id: newId(), reservation: undefined });
    }

    const now = Date.now();
    let rawReserved: unknown;
    try {
      rawReserved = await idempotency.store.reserve({ key: args.key, fingerprint: args.fingerprint, now });
    } catch (error) {
      if (error instanceof SmsError) {
        throw error;
      }
      throw new ConfigurationError(
        "idempotency.store.reserve() could not complete. Nothing was sent by this call.",
        { cause: error },
      );
    }
    const reserved = snapshotReserveResult(rawReserved);
    if (reserved.kind === "reserved") {
      return execute({
        ...args,
        id: newId(),
        reservation: { config: idempotency, key: args.key, fingerprint: args.fingerprint, id: reserved.reservationId },
      });
    }
    const isSignalAborted = (s: AbortSignal | undefined): boolean => s?.aborted === true;
    if (isSignalAborted(args.signal)) {
      throw new SendAbortedError([], args.signal?.reason);
    }
    const record = reserved.record;
    if (record.fingerprint !== args.fingerprint) {
      throw new IdempotencyConflictError(args.key);
    }
    switch (record.state) {
      case "accepted":
        return { ...record.result, replayed: true };
      case "unknown":
        throw new HandoffUnknownError(
          "A previous send with this idempotency key has an unknown outcome. It will not be resent; reconcile with the provider.",
          { reason: "replayed_unknown", attempts: record.attempts },
        );
      case "reserved":
        if (now - record.reservedAt > idempotency.staleReservationSec * 1000) {
          throw new HandoffUnknownError(
            "A previous send with this idempotency key never finished. Its outcome is unknown and it will not be resent.",
            { reason: "stale_reservation", attempts: [] },
          );
        }
        throw new IdempotencyInProgressError(args.key);
      case "rejected":
        // The store only returns a same-fingerprint rejected record when it failed to re-reserve it.
        throw new IdempotencyInProgressError(args.key);
      default: {
        const _exhaustive: never = record;
        return _exhaustive;
      }
    }
  };

  const execute = async (args: {
    readonly input: SmsSendInput;
    readonly candidates: [SendCandidate, ...SendCandidate[]];
    readonly preview: SegmentPreview;
    readonly signal: AbortSignal | undefined;
    readonly id: string;
    readonly reservation:
      | { readonly config: IdempotencyConfig; readonly key: string; readonly fingerprint: string; readonly id: string }
      | undefined;
    readonly inFlightState?: InFlightState;
  }): Promise<SmsSendResult> => {
    const { input, preview, id, reservation } = args;
    const base: SmsHookEventBase = {
      id,
      to: maskPhoneNumber(input.to),
      encoding: preview.encoding,
      segments: preview.segments,
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
    };

    const finalize = async (record: FinalIdempotencyRecord): Promise<void> => {
      if (reservation === undefined) {
        return;
      }
      try {
        await reservation.config.store.finalize({
          key: reservation.key,
          reservationId: reservation.id,
          record,
          ttlSec: reservation.config.ttlSec,
          now: Date.now(),
        });
      } catch {
        // The outcome is already decided. An unfinalized reservation later
        // reads as in progress, then as an unknown outcome, so it never resends.
      }
    };

    const fail = async (error: SmsError): Promise<never> => {
      const state = error instanceof HandoffUnknownError ? "unknown" : "rejected";
      await finalize({ state, fingerprint: reservation?.fingerprint ?? "", error: error.toJSON() });
      emitHook(hooks.onFailure, {
        ...base,
        errorCode: error.code,
        retrySafe: error.retrySafe,
        attempts: error.attempts.map((attempt) => ({ ...attempt })),
      });
      throw error;
    };

    if (args.signal?.aborted === true) {
      return fail(new SendAbortedError([], args.signal.reason));
    }

    if (beforeSend !== undefined) {
      let rawDecision: unknown;
      try {
        const policyMessage: SmsSendInput =
          input.sendAt instanceof Date
            ? Object.freeze({ ...input, sendAt: new Date(input.sendAt.getTime()) })
            : input;
        // Call with `options` as the receiver, as `options.beforeSend(...)` would, so
        // object and class method policies keep their `this`.
        rawDecision = Reflect.apply(beforeSend, options, [
          {
            id,
            message: policyMessage,
            encoding: preview.encoding,
            segments: preview.segments,
          },
        ]) as unknown;
      } catch (cause) {
        const policyError = new PolicyRejectedError("beforeSend threw");
        await finalize({ state: "rejected", fingerprint: reservation?.fingerprint ?? "", error: policyError.toJSON() });
        // The caller gets the original exception; hooks see it as a policy failure.
        emitHook(hooks.onFailure, { ...base, errorCode: policyError.code, retrySafe: policyError.retrySafe, attempts: [] });
        throw cause;
      }
      let isRealPromise = false;
      try {
        isRealPromise = rawDecision instanceof Promise;
      } catch {
        return fail(new PolicyRejectedError("beforeSend returned an unreadable decision."));
      }
      let decision: unknown;
      if (isRealPromise) {
        try {
          decision = await rawDecision;
        } catch (cause) {
          const policyError = new PolicyRejectedError("beforeSend threw");
          await finalize({ state: "rejected", fingerprint: reservation?.fingerprint ?? "", error: policyError.toJSON() });
          emitHook(hooks.onFailure, { ...base, errorCode: policyError.code, retrySafe: policyError.retrySafe, attempts: [] });
          throw cause;
        }
      } else {
        try {
          decision = await rawDecision;
        } catch {
          return fail(new PolicyRejectedError("beforeSend returned an unreadable decision."));
        }
      }
      let isObj = false;
      let kind: unknown;
      let reason: unknown;
      try {
        if (isRecord(decision)) {
          isObj = true;
          kind = decision["kind"];
          if (kind === "reject") {
            reason = decision["reason"];
          }
        }
      } catch {
        return fail(new PolicyRejectedError("beforeSend returned an unreadable decision."));
      }
      if (!isObj || (kind !== "allow" && kind !== "reject")) {
        return fail(new PolicyRejectedError('beforeSend must return { kind: "allow" } or { kind: "reject", reason }.'));
      }
      if (kind === "reject") {
        const normalizedReason = typeof reason === "string" && reason.length > 0 ? reason : "beforeSend rejected";
        return fail(new PolicyRejectedError(normalizedReason));
      }
    }

    // Kept here as well as in the chain so an unexpected throw still reports
    // every request already made, which is what reconciliation needs.
    const checkAborted = (s: AbortSignal | undefined): boolean => s?.aborted === true;
    if (checkAborted(args.signal)) {
      return fail(new SendAbortedError([], args.signal?.reason));
    }
    const attempts: SendAttempt[] = [];
    let chain: ChainResult;
    try {
      chain = await runSendChain({
        candidates: args.candidates,
        fallback,
        retry,
        timeoutMs,
        signal: args.signal,
        idempotencyKey: input.idempotencyKey,
        onAttempt: (attempt) => {
          attempts.push(attempt);
          if (args.inFlightState !== undefined) {
            args.inFlightState.attempts.push({ ...attempt });
          }
          emitHook(hooks.onAttempt, { ...base, attempt: { ...attempt } });
        },
      });
    } catch (cause) {
      return fail(
        new HandoffUnknownError("The send failed unexpectedly after it may have reached a provider.", {
          reason: "adapter_exception",
          attempts: [...attempts],
          cause,
        }),
      );
    }

    if (chain.kind === "failed") {
      return fail(chain.error);
    }

    const result: SmsSendResult = {
      id,
      provider: chain.provider,
      providerId: chain.providerId,
      handoff: "accepted",
      delivery: chain.delivery,
      encoding: preview.encoding,
      segments: preview.segments,
      attemptedProviders: [...new Set(chain.attempts.map((attempt) => attempt.provider))],
      attempts: chain.attempts,
      replayed: false,
    };
    await finalize({
      state: "accepted",
      fingerprint: reservation?.fingerprint ?? "",
      result: cloneSendResult(result, false),
    });
    emitHook(hooks.onAccepted, {
      ...base,
      provider: result.provider,
      providerId: result.providerId,
      attempts: result.attempts.map((attempt) => ({ ...attempt })),
    });
    return cloneSendResult(result, false);
  };

  const getMessage = async (
    providerId: string,
    lookupOptions: SmsGetMessageOptions = {},
  ): Promise<SmsMessageStatus | undefined> => {
    if (
      typeof providerId !== "string" ||
      providerId.length === 0 ||
      providerId === "." ||
      providerId === ".."
    ) {
      throw new ConfigurationError("getMessage needs a non-empty providerId.");
    }
    let optionsIsRecord = false;
    let rawSignal: AbortSignal | undefined;
    let rawAdapter: unknown;
    try {
      optionsIsRecord = isRecord(lookupOptions);
      if (optionsIsRecord) {
        rawSignal = lookupOptions.signal;
        rawAdapter = lookupOptions.adapter;
      }
    } catch {
      throw new ConfigurationError("getMessage options must be an object.");
    }
    if (!optionsIsRecord) {
      throw new ConfigurationError("getMessage options must be an object.");
    }
    const resolvedSignal = requireOptionalSignal(rawSignal, "getMessage");
    const signal = resolvedSignal.sync ? resolvedSignal.signal : (await resolvedSignal.promise).signal;
    if (rawAdapter !== undefined && typeof rawAdapter !== "string") {
      throw new ConfigurationError("getMessage adapter must be a string.");
    }
    const name = rawAdapter === undefined ? adapters[0].name : rawAdapter;
    const safeName = sanitizeDiagnosticToken(name, 64) ?? "unknown";
    const adapter = adapters.find((candidate) => candidate.name === name);
    if (adapter === undefined) {
      throw new ConfigurationError(`getMessage: no adapter named "${safeName}" is configured.`);
    }
    if (adapter.getMessage === undefined) {
      throw new ConfigurationError(`getMessage: the ${safeName} adapter cannot look up messages.`);
    }
    const outcome = await lookupOnce({ adapter, providerId, timeoutMs, signal });
    switch (outcome.kind) {
      case "found":
        return outcome.status;
      case "not_found":
        return undefined;
      case "failed":
        throw new MessageLookupError({
          reason: outcome.reason,
          providerName: name,
          providerId,
          ...(outcome.details === undefined ? {} : { provider: outcome.details }),
          cause: outcome.cause,
        });
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  };

  const sendMany = async (
    rawInputs: readonly SmsSendInput[],
    rawOptions: SmsSendManyOptions = {},
  ): Promise<readonly SmsSendManyItemResult[]> => {
    let isArr = false;
    let rawLength: unknown;
    try {
      isArr = Array.isArray(rawInputs);
      if (isArr) {
        rawLength = rawInputs.length;
      }
    } catch {
      throw new ConfigurationError("sendMany inputs must be an array.");
    }
    if (!isArr) {
      throw new ConfigurationError("sendMany inputs must be an array.");
    }
    if (typeof rawLength !== "number" || !Number.isInteger(rawLength) || rawLength < 0) {
      throw new ConfigurationError("sendMany inputs must have a valid non-negative integer length.");
    }
    if (rawLength > MAX_SEND_MANY_ITEMS) {
      throw new ConfigurationError(`sendMany accepts at most ${MAX_SEND_MANY_ITEMS} messages per call.`);
    }
    const length = rawLength;

    let optionsIsRecord = false;
    let rawConcurrency: unknown;
    let rawSignal: AbortSignal | undefined;
    try {
      optionsIsRecord = isRecord(rawOptions);
      if (optionsIsRecord) {
        rawConcurrency = rawOptions.concurrency;
        rawSignal = rawOptions.signal;
      }
    } catch {
      throw new ConfigurationError("sendMany options must be an object.");
    }
    if (!optionsIsRecord) {
      throw new ConfigurationError("sendMany options must be an object.");
    }

    const concurrency =
      rawConcurrency === undefined ? DEFAULT_SEND_MANY_CONCURRENCY : rawConcurrency;
    if (
      typeof concurrency !== "number" ||
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > MAX_SEND_MANY_CONCURRENCY
    ) {
      throw new ConfigurationError(
        `sendMany concurrency must be an integer from 1 to ${MAX_SEND_MANY_CONCURRENCY}.`,
      );
    }
    const resolvedSignal = requireOptionalSignal(rawSignal, "sendMany");

    if (length === 0) {
      if (!resolvedSignal.sync) {
        await resolvedSignal.promise;
      }
      return [];
    }
    if (resolvedSignal.sync && resolvedSignal.signal !== undefined && isSignalAborted(resolvedSignal.signal)) {
      const reason = readSignalReason(resolvedSignal.signal);
      return Array.from({ length }, (_, index) => ({
        ok: false as const,
        index,
        error: new SendAbortedError([], reason),
      }));
    }

    // Snapshot every slot upfront by numeric index (bypassing custom iterators)
    // synchronously before any await so caller mutations cannot alter queued
    // recipients or bodies, and an unreadable slot fails only itself.
    type BatchEntry =
      | { readonly kind: "ok"; readonly index: number; readonly input: SmsSendInput }
      | { readonly kind: "error"; readonly index: number; readonly error: SmsError };

    const syncSignal = resolvedSignal.sync ? resolvedSignal.signal : undefined;
    const activeCheckSignal = syncSignal ?? rawSignal;
    let preAbortedBeforeSnapshot = false;
    if (!resolvedSignal.sync && rawSignal !== undefined) {
      try {
        preAbortedBeforeSnapshot = isSignalAborted(rawSignal);
      } catch {
        throw new ConfigurationError("sendMany signal must be an AbortSignal.");
      }
    }

    const entries: BatchEntry[] = [];
    if (!preAbortedBeforeSnapshot) {
      for (let index = 0; index < length; index += 1) {
        if (activeCheckSignal !== undefined) {
          let aborted = false;
          let reason: unknown;
          try {
            aborted = isSignalAborted(activeCheckSignal);
            if (aborted) {
              reason = readSignalReason(activeCheckSignal);
            }
          } catch {
            throw new ConfigurationError("sendMany signal must be an AbortSignal.");
          }
          if (aborted) {
            entries.push({ kind: "error", index, error: new SendAbortedError([], reason) });
            continue;
          }
        }
        try {
          const rawItem: unknown = rawInputs[index];
          if (!isRecord(rawItem)) {
            entries.push({ kind: "error", index, error: issueToError(MESSAGE_NOT_OBJECT_ISSUE) });
          } else {
            entries.push({
              kind: "ok",
              index,
              input: snapshotSendInput(rawItem as SmsSendInput, names),
            });
          }
        } catch (error) {
          entries.push({
            kind: "error",
            index,
            error: isInvalidMessageError(error) ? error : issueToError(MESSAGE_NOT_OBJECT_ISSUE),
          });
        }
      }
    }

    const signal = resolvedSignal.sync ? resolvedSignal.signal : (await resolvedSignal.promise).signal;
    if (preAbortedBeforeSnapshot && signal !== undefined && isSignalAborted(signal)) {
      const reason = readSignalReason(signal);
      return Array.from({ length }, (_, index) => ({
        ok: false as const,
        index,
        error: new SendAbortedError([], reason),
      }));
    }

    const results: SmsSendManyItemResult[] = Array.from({ length });
    const sendOptions: SmsSendOptions | undefined = signal === undefined ? undefined : { signal };
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        const entry = entries[nextIndex];
        if (entry === undefined) {
          return;
        }
        nextIndex += 1;

        if (signal !== undefined && isSignalAborted(signal)) {
          results[entry.index] = {
            ok: false,
            index: entry.index,
            error: new SendAbortedError([], readSignalReason(signal)),
          };
          continue;
        }

        if (entry.kind === "error") {
          results[entry.index] = { ok: false, index: entry.index, error: entry.error };
          continue;
        }

        try {
          const result = await send(entry.input, sendOptions);
          results[entry.index] = { ok: true, index: entry.index, result };
        } catch (error) {
          results[entry.index] = { ok: false, index: entry.index, error };
        }
      }
    };

    const workerCount = Math.min(concurrency, length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  };

  return {
    send,
    sendMany,
    validate,
    getMessage,
    capabilities(): readonly SmsAdapterInfo[] {
      return Object.freeze(
        adapters.map((adapter) =>
          Object.freeze({
            name: adapter.name,
            capabilities: freezeCapabilities(adapter.capabilities),
            support: Object.freeze({
              ...adapter.support,
              notes: Object.freeze([...adapter.support.notes]),
            }),
            defaultFrom: freezeSender(adapter.defaultFrom),
            messageLookup: adapter.getMessage !== undefined,
          }),
        ),
      );
    },
  };
}

type ReserveSnapshot =
  | { readonly kind: "reserved"; readonly reservationId: string }
  | {
      readonly kind: "existing";
      readonly record:
        | { readonly state: "accepted"; readonly fingerprint: string; readonly result: SmsSendResult }
        | { readonly state: "unknown"; readonly fingerprint: string; readonly attempts: readonly SendAttempt[] }
        | { readonly state: "reserved"; readonly fingerprint: string; readonly reservedAt: number }
        | { readonly state: "rejected"; readonly fingerprint: string };
    };

const ENCODINGS: ReadonlySet<unknown> = new Set(["gsm7", "ucs2"]);

/** Reads a store's reserve() result once inside try/catch; anything off-contract throws ConfigurationError. */
function snapshotReserveResult(raw: unknown): ReserveSnapshot {
  const malformed = (detail: string): ConfigurationError =>
    new ConfigurationError(`idempotency.store.reserve() returned a malformed result: ${detail}.`);
  try {
    if (!isRecord(raw)) {
      throw malformed("not an object");
    }
    const kind = raw["kind"];
    if (kind === "reserved") {
      const reservationId = raw["reservationId"];
      if (typeof reservationId !== "string" || reservationId.length === 0) {
        throw malformed("reserved without a reservationId");
      }
      return { kind, reservationId };
    }
    if (kind !== "existing") {
      throw malformed("unrecognized kind");
    }
    const record = raw["record"];
    if (!isRecord(record)) {
      throw malformed("existing without a record");
    }
    const fingerprint = record["fingerprint"];
    const state = record["state"];
    if (typeof fingerprint !== "string") {
      throw malformed("record without a fingerprint");
    }
    switch (state) {
      case "accepted": {
        const r = record["result"];
        if (!isRecord(r)) {
          throw malformed("accepted record without a result");
        }
        const id = r["id"];
        const provider = r["provider"];
        const providerId = r["providerId"];
        const handoff = r["handoff"];
        const delivery = r["delivery"];
        const encoding = r["encoding"];
        const segments = r["segments"];
        const rawAttemptedProviders = r["attemptedProviders"];
        const attemptedProviders = Array.isArray(rawAttemptedProviders)
          ? Array.from(rawAttemptedProviders)
          : undefined;
        const attempts = r["attempts"];
        const replayed = r["replayed"];
        if (
          typeof id !== "string" ||
          id.length === 0 ||
          typeof provider !== "string" ||
          provider.length === 0 ||
          typeof providerId !== "string" ||
          providerId.length === 0 ||
          handoff !== "accepted" ||
          !DELIVERIES.has(delivery) ||
          !ENCODINGS.has(encoding) ||
          typeof segments !== "number" ||
          !Number.isSafeInteger(segments) ||
          segments < 0 ||
          attemptedProviders === undefined ||
          !attemptedProviders.every((name) => typeof name === "string" && name.length > 0) ||
          !Array.isArray(attempts) ||
          typeof replayed !== "boolean"
        ) {
          throw malformed("accepted record without a valid result");
        }
        return {
          kind,
          record: {
            state,
            fingerprint,
            result: {
              id,
              provider,
              providerId,
              handoff,
              delivery: delivery as SmsSendResult["delivery"],
              encoding: encoding as SmsSendResult["encoding"],
              segments,
              attemptedProviders: Object.freeze(attemptedProviders as string[]),
              attempts: snapshotStoredAttempts(attempts),
              replayed: true,
            },
          },
        };
      }
      case "unknown": {
        const error = record["error"];
        const attempts = isRecord(error) ? error["attempts"] : undefined;
        return {
          kind,
          record: {
            state,
            fingerprint,
            attempts: Array.isArray(attempts) ? snapshotStoredAttempts(attempts) : [],
          },
        };
      }
      case "reserved": {
        const reservedAt = record["reservedAt"];
        if (typeof reservedAt !== "number" || !Number.isFinite(reservedAt)) {
          throw malformed("reserved record without a finite reservedAt");
        }
        return { kind, record: { state, fingerprint, reservedAt } };
      }
      case "rejected":
        return { kind, record: { state, fingerprint } };
      default:
        throw malformed("record with an unrecognized state");
    }
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw malformed("unreadable");
  }
}

function cloneSendResult(result: SmsSendResult, replayed: boolean): SmsSendResult {
  return {
    ...result,
    attemptedProviders: [...result.attemptedProviders],
    attempts: result.attempts.map((attempt) => ({ ...attempt })),
    replayed,
  };
}

const STORED_REJECTION_CATEGORIES: ReadonlySet<unknown> = new Set([
  "auth",
  "rate_limited",
  "sender",
  "account",
  "recipient",
  "compliance",
  "request",
]);

/** Copies and validates persisted attempt entries at the store boundary. */
function snapshotStoredAttempts(raw: unknown[]): readonly SendAttempt[] {
  const invalid = (): never => {
    throw new ConfigurationError("idempotency store returned malformed attempts.");
  };
  return Object.freeze(
    Array.from(raw, (entry: unknown): SendAttempt => {
      if (!isRecord(entry)) return invalid();
      const provider = entry["provider"];
      const attempt = entry["attempt"];
      const outcome = entry["outcome"];
      const durationMs = entry["durationMs"];
      if (
        typeof provider !== "string" ||
        provider.length === 0 ||
        typeof attempt !== "number" ||
        !Number.isSafeInteger(attempt) ||
        attempt < 1 ||
        typeof durationMs !== "number" ||
        !Number.isFinite(durationMs) ||
        durationMs < 0
      ) {
        return invalid();
      }
      const base = { provider, attempt, durationMs };
      if (outcome === "accepted") {
        const providerId = entry["providerId"];
        const delivery = entry["delivery"];
        if (typeof providerId !== "string" || providerId.length === 0 || !DELIVERIES.has(delivery)) {
          return invalid();
        }
        return Object.freeze({
          ...base,
          outcome,
          providerId,
          delivery: delivery as SmsSendResult["delivery"],
        });
      }
      const details = sanitizeProviderDetails(
        { httpStatus: entry["httpStatus"], code: entry["providerCode"] },
        provider,
      );
      const http = details.httpStatus === undefined ? {} : { httpStatus: details.httpStatus };
      if (outcome === "unknown") {
        const reason = entry["reason"];
        if (!UNKNOWN_REASONS.has(reason)) return invalid();
        return Object.freeze({
          ...base,
          outcome,
          ...http,
          reason: reason as Extract<SendAttempt, { outcome: "unknown" }>["reason"],
        });
      }
      if (outcome === "rejected") {
        const category = entry["category"];
        const retryAfterMs = entry["retryAfterMs"];
        if (
          !STORED_REJECTION_CATEGORIES.has(category) ||
          (retryAfterMs !== undefined &&
            (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0))
        ) {
          return invalid();
        }
        return Object.freeze({
          ...base,
          outcome,
          ...http,
          category: category as Extract<SendAttempt, { outcome: "rejected" }>["category"],
          ...(details.code === undefined ? {} : { providerCode: details.code }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        });
      }
      return invalid();
    }),
  );
}

const MAX_IDEMPOTENCY_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

function requirePositiveSeconds(value: number, name: "ttlSec" | "staleReservationSec"): number {
  if (!(typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_IDEMPOTENCY_SECONDS)) {
    throw new ConfigurationError(
      `idempotency.${name} must be a safe integer number of seconds between 1 and ${MAX_IDEMPOTENCY_SECONDS}.`,
    );
  }
  return value;
}

const abortSignalAbortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const abortSignalReasonGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")?.get;

function isSignalAborted(signal: AbortSignal): boolean {
  return abortSignalAbortedGetter !== undefined
    ? Boolean(abortSignalAbortedGetter.call(signal))
    : signal.aborted;
}

function readSignalReason(signal: AbortSignal): unknown {
  return abortSignalReasonGetter !== undefined
    ? abortSignalReasonGetter.call(signal)
    : signal.reason;
}

let nodeIsProxyLoaded = false;
let cachedNodeIsProxy: ((value: unknown) => boolean) | undefined;
let nodeIsProxyPromise: Promise<((value: unknown) => boolean) | undefined> | undefined;

function getNodeIsProxy(): Promise<((value: unknown) => boolean) | undefined> {
  if (nodeIsProxyPromise !== undefined) {
    return nodeIsProxyPromise;
  }
  const proc = (globalThis as { readonly process?: { readonly versions?: { readonly node?: unknown } } }).process;
  if (typeof proc?.versions?.node !== "string") {
    nodeIsProxyLoaded = true;
    nodeIsProxyPromise = Promise.resolve(undefined);
    return nodeIsProxyPromise;
  }
  const specifier = "node:" + "util";
  nodeIsProxyPromise = import(specifier)
    .then((mod: { readonly types?: { readonly isProxy?: (value: unknown) => boolean } }) => {
      cachedNodeIsProxy = typeof mod.types?.isProxy === "function" ? mod.types.isProxy : undefined;
      nodeIsProxyLoaded = true;
      return cachedNodeIsProxy;
    })
    .catch(() => {
      nodeIsProxyLoaded = true;
      return undefined;
    });
  return nodeIsProxyPromise;
}

if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any !== "function") {
  void getNodeIsProxy();
}

type ResolvedOptionalSignal =
  | { readonly sync: true; readonly signal: AbortSignal | undefined }
  | { readonly sync: false; readonly promise: Promise<{ readonly signal: AbortSignal }> };

function validateSignalShape(
  value: AbortSignal,
  method: "send" | "sendMany" | "getMessage",
): void {
  if (typeof value !== "object" || value === null) {
    throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
  }
  if (
    !("aborted" in value) ||
    Object.hasOwn(value, "aborted") ||
    Object.hasOwn(value, "reason") ||
    Object.hasOwn(value, "addEventListener") ||
    Object.hasOwn(value, "removeEventListener")
  ) {
    throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
  }
  if (abortSignalAbortedGetter !== undefined) {
    abortSignalAbortedGetter.call(value);
    abortSignalReasonGetter?.call(value);
  } else if (!(value instanceof AbortSignal)) {
    throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
  }
}

function requireOptionalSignal(
  value: AbortSignal | undefined,
  method: "send" | "sendMany" | "getMessage",
): ResolvedOptionalSignal {
  if (value === undefined) {
    return { sync: true, signal: undefined };
  }
  if (typeof AbortSignal.any === "function") {
    try {
      validateSignalShape(value, method);
      // Detach from any caller Proxy by deriving a native AbortSignal.
      return { sync: true, signal: AbortSignal.any([value]) };
    } catch {
      throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
    }
  }
  // Runtimes without AbortSignal.any (such as Node 20.0–20.2): reject Proxies
  // via node:util types.isProxy without creating a listener-holding bridge.
  if (nodeIsProxyLoaded) {
    try {
      if (cachedNodeIsProxy?.(value) === true) {
        throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
      }
      validateSignalShape(value, method);
      return { sync: true, signal: value };
    } catch {
      throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
    }
  }
  try {
    validateSignalShape(value, method);
  } catch {
    throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
  }
  // Box the native signal so Promise resolution never assimilates a custom `.then` property.
  const promise = getNodeIsProxy().then((isProxy) => {
    try {
      if (isProxy?.(value) === true) {
        throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
      }
      validateSignalShape(value, method);
      return { signal: value };
    } catch {
      throw new ConfigurationError(`${method} signal must be an AbortSignal.`);
    }
  });
  // Suppress unhandled rejection if caller throws synchronously before awaiting `promise`.
  promise.catch(() => undefined);
  return { sync: false, promise };
}

function newId(): string {
  return `sms_${crypto.randomUUID().replaceAll("-", "")}`;
}
