import { test } from "bun:test";
import { smsboosting } from "../../src/providers/smsboosting.js";
import { smsAdapterContractCases, type AdapterContractFixtures } from "../../src/testing/contracts.js";

const MESSAGE_ID = "smsb-8f2c41a0";

/** Fixtures derived from the public v1 API contract. All requests are mocked; no real sends. */
export const smsboostingFixtures: AdapterContractFixtures = {
  message: {
    to: "+14155550123",
    from: { kind: "alphanumeric", value: "ACME" },
    body: "Your order has shipped.",
    mediaUrls: [],
  },
  request: {
    url: "https://login.smsboosting.com/sms-boot/sms/boosting/v1/messages/simple",
    headers: { authorization: "Bearer KEY_test", "content-type": "application/json" },
    body: {
      kind: "json",
      value: {
        to: "+14155550123",
        from: "ACME",
        text: "Your order has shipped.",
      },
    },
  },
  accepted: {
    response: { status: 200, body: { data: { messageId: MESSAGE_ID } } },
    providerId: MESSAGE_ID,
    delivery: "queued",
  },
  permanentRejection: {
    response: { status: 400, body: { error: { code: "OPT_OUT", message: "Recipient opted out" } } },
    category: "compliance",
  },
  eligibleRejection: {
    response: { status: 400, body: { error: { code: "INVALID_SENDER", message: "Sender not allowed for destination" } } },
    category: "sender",
  },
  rateLimited: {
    response: {
      status: 429,
      headers: { "retry-after": "3" },
      body: { error: { code: "RATE_LIMIT", message: "Too many requests" } },
    },
    retryAfterMs: 3000,
  },
  malformedSuccess: { status: 200, body: { data: {} } },
  serverError: { status: 503, body: { error: { message: "Upstream unavailable" } } },
  // No `lookup`: the v1 API exposes POST /status, while the contract harness
  // requires a GET lookup for getMessage(). Omitting getMessage keeps the
  // adapter honest; status/history remain available to integrators directly.
};

for (const check of smsAdapterContractCases(
  (fetch) => smsboosting({ apiKey: "KEY_test", fetch }),
  smsboostingFixtures,
)) {
  test(check.name, check.run);
}
