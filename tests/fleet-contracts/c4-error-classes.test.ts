/**
 * Fleet contract 4 — ERROR CLASSIFICATION (nim-kimi-sidecar pattern).
 *
 * 429 with billing/quota words (quota/billing/suspend/insufficient/balance/
 * credit) = HARD permanent state: surface loud, NO retry, NO chain advance.
 * rate-limit 429 + 502/503/504 = bounded retry then fail loud. 401/403/410
 * pass through verbatim, no retry. 404 -> model_unavailable (catalog re-check
 * classifies model-gone vs transient in the hop loop).
 */
import {
  classifyApiError,
  isBillingQuotaDetail,
  isFallbackEligibleHard,
  NvidiaApiError,
} from "../../src/api/errors";
import { fetchWithRetry } from "../../src/api/client";
import { makeFetchResponse } from "../helpers/fakes";

describe("isBillingQuotaDetail", () => {
  it.each([
    "You have exceeded your quota",
    "Billing account suspended",
    "Insufficient balance for this request",
    "credit limit reached",
    "account suspended for non-payment",
  ])("detects billing/quota words in %j", (detail) => {
    expect(isBillingQuotaDetail(detail)).toBe(true);
  });

  it.each([
    "Rate limit exceeded, retry later",
    "Too many requests",
    undefined,
    "",
  ])("does not flag transient %j", (detail) => {
    expect(isBillingQuotaDetail(detail)).toBe(false);
  });
});

describe("classifyApiError billing 429", () => {
  it("classifies a billing/quota 429 as a hard permanent state, never retryable", () => {
    const err = classifyApiError(new Error("HTTP 429 Too Many Requests"), {
      status: 429,
      detail: "You have exceeded your quota for this billing period",
    }) as NvidiaApiError;
    expect(err.kind).toBe("billing_suspended");
    expect(err.retryable).toBe(false);
    expect(err.code).toBe("BILLING_SUSPENDED");
  });

  it("keeps a plain rate-limit 429 as rate_limited", () => {
    const err = classifyApiError(new Error("HTTP 429"), {
      status: 429,
      detail: "Rate limit exceeded",
    }) as NvidiaApiError;
    expect(err.kind).toBe("rate_limited");
  });

  it("classifies 402 as payment_required, never retryable", () => {
    const err = classifyApiError(new Error("HTTP 402"), { status: 402 }) as NvidiaApiError;
    expect(err.kind).toBe("payment_required");
    expect(err.retryable).toBe(false);
  });

  it("marks wrong_model_identity as a hard non-retryable routing fault", () => {
    const err = new NvidiaApiError("wrong_model_identity", "model mismatch", { status: 502 });
    expect(err.retryable).toBe(false);
    expect(err.code).toBe("WRONG_MODEL_IDENTITY");
  });
});

describe("fetchWithRetry billing 429", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("surfaces a billing/quota 429 immediately without retrying", async () => {
    const body = { cancel: jest.fn().mockResolvedValue(undefined) };
    const fetchMock = jest.fn().mockResolvedValue(
      makeFetchResponse({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        body,
        text: async () => "You have exceeded your quota for this billing period",
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const assertion = expect(
      fetchWithRetry("https://example.test/v1/chat/completions", { method: "POST" }, 3, {
        operation: "stream",
        model: "nvidia/nemotron-3.5-lightning-30b-a3b",
      }),
    ).rejects.toMatchObject({ kind: "billing_suspended" });

    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still retries a plain transient 429", async () => {
    jest.spyOn(Math, "random").mockReturnValue(0);
    const body = { cancel: jest.fn().mockResolvedValue(undefined) };
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        makeFetchResponse({
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
          body,
          text: async () => "Rate limit exceeded",
        }),
      )
      .mockResolvedValueOnce(makeFetchResponse({ ok: true, status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const response = await fetchWithRetry("https://example.test", { method: "GET" }, 3, {});
    expect(response.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("isFallbackEligibleHard", () => {
  it("never advances the chain on a billing_suspended error", () => {
    const err = new NvidiaApiError("billing_suspended", "quota", { status: 429 });
    expect(isFallbackEligibleHard(err)).toBe(true);
  });

  it("never advances the chain on auth failures (401/403 stay visible)", () => {
    expect(isFallbackEligibleHard(new NvidiaApiError("auth_failed", "401", { status: 401 }))).toBe(
      true,
    );
  });

  it("never advances the chain on a wrong model identity", () => {
    expect(isFallbackEligibleHard(new NvidiaApiError("wrong_model_identity", "mismatch"))).toBe(
      true,
    );
  });

  it("does not mark transient rate limits or server errors hard", () => {
    expect(isFallbackEligibleHard(new NvidiaApiError("rate_limited", "429"))).toBe(false);
    expect(isFallbackEligibleHard(new NvidiaApiError("server_error", "503"))).toBe(false);
  });
});