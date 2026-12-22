/**
 * Fleet contract 6 — CHAIN DISCIPLINE.
 *
 * Ordered candidates tried EXACTLY ONCE each in config order; advancing
 * signals configurable (fleet default: 5xx,conn,429,402,404 for free-tier
 * maximal chains); never a retry spin; HTTP 401 NEVER advances (alias-shim
 * rule); billing 429s never advance (contract 4); router-config owns
 * selection.
 */
import { ChainAdvanceSignal, DEFAULT_FALLBACK_CONFIG } from "../../src/shared/config";
import {
  isFallbackEligibleError,
  shouldRestartFailoverChain,
} from "../../src/provider/fallback-orchestrator";
import { NvidiaApiError } from "../../src/api/errors";

const base = { ...DEFAULT_FALLBACK_CONFIG, enabled: true, priorityList: ["a", "b"] };

function withAdvanceOn(advanceOn: ChainAdvanceSignal[]) {
  return { ...base, advanceOn };
}

describe("fleet default advance signals", () => {
  it("defaults to 5xx,conn,429,402,404 (free-tier maximal chain)", () => {
    expect(DEFAULT_FALLBACK_CONFIG.advanceOn).toEqual(["5xx", "conn", "429", "402", "404"]);
  });
});

describe("advanceOn gating", () => {
  it("advances on rate_limited only when 429 is an advance signal", () => {
    const err = new NvidiaApiError("rate_limited", "429", { status: 429 });
    expect(isFallbackEligibleError(err, withAdvanceOn(["429", "5xx"]), 0, false)).toBe(true);
    expect(isFallbackEligibleError(err, withAdvanceOn(["5xx"]), 0, false)).toBe(false);
  });

  it("advances on server_error only when 5xx is an advance signal", () => {
    const err = new NvidiaApiError("server_error", "503", { status: 503 });
    expect(isFallbackEligibleError(err, withAdvanceOn(["5xx"]), 0, false)).toBe(true);
    expect(isFallbackEligibleError(err, withAdvanceOn(["429"]), 0, false)).toBe(false);
  });

  it("advances on network_error only when conn is an advance signal", () => {
    const err = new NvidiaApiError("network_error", "ECONNRESET");
    expect(isFallbackEligibleError(err, withAdvanceOn(["conn"]), 0, false)).toBe(true);
    expect(isFallbackEligibleError(err, withAdvanceOn(["5xx"]), 0, false)).toBe(false);
  });

  it("advances on model_unavailable (404/410) only when 404 is an advance signal", () => {
    const gone = new NvidiaApiError("model_unavailable", "404", { status: 404 });
    const retired = new NvidiaApiError("model_unavailable", "410", { status: 410 });
    expect(isFallbackEligibleError(gone, withAdvanceOn(["404"]), 0, false)).toBe(true);
    expect(isFallbackEligibleError(gone, withAdvanceOn(["5xx"]), 0, false)).toBe(false);
    // 410 is the model-gone family: it advances with the 404 signal.
    expect(isFallbackEligibleError(retired, withAdvanceOn(["404"]), 0, false)).toBe(true);
  });

  it("advances on payment_required (402) only when 402 is an advance signal", () => {
    const err = new NvidiaApiError("payment_required", "402", { status: 402 });
    expect(isFallbackEligibleError(err, withAdvanceOn(["402"]), 0, false)).toBe(true);
    expect(isFallbackEligibleError(err, withAdvanceOn(["404"]), 0, false)).toBe(false);
  });

  it("NEVER advances on auth_failed regardless of the advance list (alias-shim rule)", () => {
    const err = new NvidiaApiError("auth_failed", "401", { status: 401 });
    expect(
      isFallbackEligibleError(err, withAdvanceOn(["5xx", "conn", "429", "402", "404"]), 0, false),
    ).toBe(false);
  });

  it("NEVER advances on billing_suspended even when 429 advances", () => {
    const err = new NvidiaApiError("billing_suspended", "quota", { status: 429 });
    expect(
      isFallbackEligibleError(err, withAdvanceOn(["5xx", "conn", "429", "402", "404"]), 0, false),
    ).toBe(false);
  });

  it("NEVER advances on wrong_model_identity", () => {
    const err = new NvidiaApiError("wrong_model_identity", "mismatch");
    expect(
      isFallbackEligibleError(err, withAdvanceOn(["5xx", "conn", "429", "402", "404"]), 0, false),
    ).toBe(false);
  });

  it("keeps timeout eligibility independent of advanceOn (onTimeout still owns it)", () => {
    const err = new NvidiaApiError("timeout", "idle", { timeoutKind: "idle" });
    expect(isFallbackEligibleError(err, withAdvanceOn(["5xx"]), 0, false)).toBe(true);
  });

  it("gates chain restarts by the same advance signals", () => {
    const rateErr = new NvidiaApiError("rate_limited", "429", { status: 429 });
    expect(
      shouldRestartFailoverChain({
        err: rateErr,
        fallbackConfig: withAdvanceOn(["429"]),
        failingAttemptHasVisibleContent: false,
        chainRestarts: 0,
        priorDepth: 1,
      }),
    ).toBe(true);
    expect(
      shouldRestartFailoverChain({
        err: rateErr,
        fallbackConfig: withAdvanceOn(["5xx"]),
        failingAttemptHasVisibleContent: false,
        chainRestarts: 0,
        priorDepth: 1,
      }),
    ).toBe(false);
  });

  it("never restarts the chain on a billing_suspended error", () => {
    const err = new NvidiaApiError("billing_suspended", "quota", { status: 429 });
    expect(
      shouldRestartFailoverChain({
        err,
        fallbackConfig: withAdvanceOn(["5xx", "conn", "429", "402", "404"]),
        failingAttemptHasVisibleContent: false,
        chainRestarts: 0,
        priorDepth: 1,
      }),
    ).toBe(false);
  });

  it("tries each candidate at most once: depth beyond chain length never advances", () => {
    // priorityList ["a","b"] -> chain length 3 (current + a + b). Depth 2
    // still has one candidate left; depth >= 3 means every candidate was
    // already tried exactly once and the chain must stop.
    const err = new NvidiaApiError("rate_limited", "429", { status: 429 });
    expect(isFallbackEligibleError(err, withAdvanceOn(["429"]), 2, false)).toBe(true);
    expect(isFallbackEligibleError(err, withAdvanceOn(["429"]), 3, false)).toBe(false);
    expect(isFallbackEligibleError(err, withAdvanceOn(["429"]), 4, false)).toBe(false);
  });
});
