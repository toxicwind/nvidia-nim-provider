import * as vscode from "vscode";
import { LanguageModelChatInformation } from "vscode";
import { copyModelKeyBinding } from "../api/key-resolver";
import { isFirstTokenTimeout, isModelCapacityError, NvidiaApiError } from "../api/errors";
import {
  calculateSafetyMargin,
  ChainAdvanceSignal,
  DEFAULT_CHAIN_ADVANCE_SIGNALS,
  FallbackConfig,
} from "../shared/config";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../shared/constants";
import { NormalizedNvidiaModel } from "../models/catalog";

/**
 * Kinds that NEVER advance the chain, regardless of advanceOn (fleet
 * contracts 4 + 6): auth failures are misconfiguration and stay visible;
 * billing/quota 429s are hard permanent states; a wrong model identity is a
 * routing fault; invalid requests and unknowns carry no chain semantics.
 */
const NEVER_ADVANCE_KINDS: ReadonlySet<NvidiaApiError["kind"]> = new Set([
  "auth_failed",
  "billing_suspended",
  "wrong_model_identity",
  "invalid_request",
  "content_safety_screening",
  "unknown",
]);

/**
 * Fleet contract 6: which chain-advancing signal (if any) an error carries.
 * Timeout/empty-stream/context classes are not HTTP signals and keep their
 * base gating (onTimeout etc.).
 */
function advanceSignalFor(err: NvidiaApiError): ChainAdvanceSignal | undefined {
  switch (err.kind) {
    case "rate_limited":
      // 429 throttle vs 529/503 capacity: the former is a "429" signal, the
      // latter rides the 5xx signal.
      return err.status === 429 ? "429" : "5xx";
    case "server_error":
      return "5xx";
    case "network_error":
      return "conn";
    case "model_unavailable":
      // 404 (model-gone/transient) and 410 (EOL) are the model-gone family.
      return "404";
    case "payment_required":
      return "402";
    default:
      return undefined;
  }
}

function signalAllowed(err: NvidiaApiError, fallbackConfig: FallbackConfig): boolean {
  if (NEVER_ADVANCE_KINDS.has(err.kind)) {
    return false;
  }
  const signal = advanceSignalFor(err);
  if (signal === undefined) {
    // Not an HTTP-signal error: base gating (timeout/empty/context) applies.
    return true;
  }
  const advanceOn = fallbackConfig.advanceOn ?? [...DEFAULT_CHAIN_ADVANCE_SIGNALS];
  return advanceOn.includes(signal);
}

/**
 * Pure circuit-breaker / headroom snapshot used to decide whether an
 * immediate secondary fallback is safe (from fluxling kilo-latest tdd-retry-20261221.patch,
 * informed by ContinuityBench stateful failover findings).
 */
export interface SecondaryRouteHealth {
  readonly id: string;
  readonly circuitState: "closed" | "half-open" | "open";
  readonly remainingHeadroomRatio: number; // 0..1 (e.g. remaining / limit)
  readonly inFlightRequests: number;
  readonly maxConcurrency: number;
}

export interface SecondaryFallbackDecision {
  readonly shouldFallback: boolean;
  readonly targetId?: string;
  readonly reason:
    | "healthy-secondary"
    | "no-candidates"
    | "circuit-open"
    | "insufficient-headroom"
    | "at-concurrency-cap";
}

export function evaluateSecondaryFallback(
  candidates: ReadonlyArray<SecondaryRouteHealth>,
  minHeadroomRatio = 0.15,
): SecondaryFallbackDecision {
  if (candidates.length === 0) {
    return { shouldFallback: false, reason: "no-candidates" };
  }
  let sawOpen = false;
  let sawLowHeadroom = false;
  let sawCapped = false;
  let best: SecondaryRouteHealth | undefined;

  for (const candidate of candidates) {
    if (candidate.circuitState === "open") {
      sawOpen = true;
      continue;
    }
    if (candidate.inFlightRequests >= candidate.maxConcurrency) {
      sawCapped = true;
      continue;
    }
    if (candidate.remainingHeadroomRatio < minHeadroomRatio) {
      sawLowHeadroom = true;
      continue;
    }
    if (!best || candidate.remainingHeadroomRatio > best.remainingHeadroomRatio) {
      best = candidate;
    }
  }

  if (best) {
    return { shouldFallback: true, targetId: best.id, reason: "healthy-secondary" };
  }
  if (sawLowHeadroom) return { shouldFallback: false, reason: "insufficient-headroom" };
  if (sawCapped) return { shouldFallback: false, reason: "at-concurrency-cap" };
  if (sawOpen) return { shouldFallback: false, reason: "circuit-open" };
  return { shouldFallback: false, reason: "no-candidates" };
}
/**
 * Failover chain restart policy. Determines whether to cycle back to the original model
 * after exhausting the fallback chain due to transient errors (timeouts, rate limits / overload 529, server errors),
 * provided no visible response content has reached the user yet.
 */
export function shouldRestartFailoverChain(options: {
  err: unknown;
  fallbackConfig: FallbackConfig;
  failingAttemptHasVisibleContent: boolean;
  chainRestarts: number;
  priorDepth?: number;
}): boolean {
  if (!options.fallbackConfig.enabled) {
    return false;
  }
  if (options.priorDepth !== undefined && options.priorDepth === 0) {
    return false;
  }
  if (!(options.err instanceof NvidiaApiError)) {
    return false;
  }
  if (options.failingAttemptHasVisibleContent) {
    return false;
  }
  const maxRestarts = options.fallbackConfig.maxChainRestarts;
  if (maxRestarts <= 0 || options.chainRestarts >= maxRestarts) {
    return false;
  }
  if (options.err.kind === "timeout") {
    if (!options.fallbackConfig.onTimeout) {
      return false;
    }
    if (isFirstTokenTimeout(options.err) && !options.fallbackConfig.onFirstTokenTimeout) {
      return false;
    }
    return true;
  }
  if (
    options.err.operation === "invalid_tool_call" ||
    options.err.operation === "tool_call_loop" ||
    options.err.operation === "history_loop"
  ) {
    return false;
  }
  if (options.err.kind === "empty_stream") {
    return true;
  }
  // Fleet contract 6: chain restarts follow the same configurable advance
  // signals as hops; hard kinds (billing, auth, identity) never restart.
  return (
    (options.err.kind === "rate_limited" ||
      options.err.kind === "server_error" ||
      options.err.kind === "network_error") &&
    signalAllowed(options.err, options.fallbackConfig)
  );
}

/**
 * Backward compatibility alias for shouldRestartFailoverChain.
 */
export const shouldRestartTimeoutChain = shouldRestartFailoverChain;

export function isFallbackEligibleError(
  err: unknown,
  fallbackConfig: FallbackConfig,
  priorDepth: number,
  failingAttemptHasVisibleContent: boolean,
): err is NvidiaApiError {
  const maxChainLength = Math.max(1, fallbackConfig.priorityList.length + 1);
  if (!fallbackConfig.enabled || priorDepth >= maxChainLength || failingAttemptHasVisibleContent) {
    return false;
  }
  if (
    err instanceof NvidiaApiError &&
    (err.operation === "history_loop" || err.operation === "tool_call_loop")
  ) {
    // A loop is a stuck transcript, not a dead model. Hopping would abort the
    // Copilot agent turn; the loop breaker / in-stream cap should keep working.
    return false;
  }
  if (!(err instanceof NvidiaApiError)) {
    return false;
  }
  // NVIDIA 422 content safety screening is never fallback-eligible:
  // it's an input-specific issue, not a model-specific issue.
  if (err.kind === "content_safety_screening") {
    return false;
  }
  switch (err.kind) {
    case "rate_limited":
    case "model_unavailable":
    case "server_error":
    case "network_error":
    case "payment_required":
      // Fleet contract 6: HTTP-signal kinds advance only when their signal is
      // in the configured advanceOn list. Hard kinds (auth/billing/identity)
      // are refused inside signalAllowed regardless of the list.
      return signalAllowed(err, fallbackConfig);
    case "empty_stream":
    case "token_limit":
    case "context_overflow":
      return true;
    case "timeout":
      return (
        fallbackConfig.onTimeout &&
        (!isFirstTokenTimeout(err) || fallbackConfig.onFirstTokenTimeout)
      );
    default:
      return false;
  }
}

export function fallbackCapacityLabel(err: NvidiaApiError): string {
  if (err.kind === "billing_suspended") {
    return "Billing suspended";
  }
  if (err.kind === "wrong_model_identity") {
    return "Wrong model identity";
  }
  if (err.kind === "payment_required") {
    return "Payment required";
  }
  if (err.kind === "model_unavailable") {
    return "Model unavailable";
  }
  if (err.kind === "empty_stream") {
    if (err.operation === "invalid_tool_call") {
      return "Invalid tool call";
    }
    if (err.operation === "tool_call_loop" || err.operation === "history_loop") {
      return "Loop detected";
    }
    return "Empty response";
  }
  if (err.kind === "timeout") {
    return "Timeout";
  }
  if (err.kind === "network_error") {
    return "Network error";
  }
  if (err.kind === "server_error") {
    return "Server error";
  }
  if (err.kind === "context_overflow" || err.kind === "token_limit") {
    return "Context overflow";
  }
  if (err.status === 529 || isModelCapacityError(err)) {
    return "Overloaded";
  }
  return "Rate limited";
}

export function buildFallbackModelInfo(
  source: LanguageModelChatInformation,
  fallbackModel: NormalizedNvidiaModel,
  safetyMarginPercent?: number,
): LanguageModelChatInformation {
  const fallbackCapabilities: vscode.LanguageModelChatCapabilities = {
    toolCalling: fallbackModel.supportsTools ? 128 : false,
    imageInput: fallbackModel.supportsVision,
  };
  // The spread copies the source model's window; overwrite it so the hop
  // never reports the failing model's context size.
  const info: LanguageModelChatInformation & { maxContextWindowTokens?: number } = {
    ...source,
    id: fallbackModel.id,
    name: fallbackModel.displayName,
    maxInputTokens: Math.max(
      1,
      fallbackModel.contextWindow -
        Math.min(fallbackModel.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS) -
        calculateSafetyMargin(fallbackModel.contextWindow, safetyMarginPercent),
    ),
    maxOutputTokens: fallbackModel.maxOutputTokens,
    maxContextWindowTokens: fallbackModel.contextWindow,
    capabilities: fallbackCapabilities,
  };
  copyModelKeyBinding(source, info);
  return info;
}
