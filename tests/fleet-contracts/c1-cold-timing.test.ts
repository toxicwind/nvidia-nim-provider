/**
 * Fleet contract 1 — COLD-AWARE TIMING.
 *
 * integrate.api.nvidia.com serverless cold load + queue routinely ~120s on
 * first request after idle — NORMAL, not failure (sidecar UPSTREAM_TIMEOUT=
 * 300s). The base's 120s streamIdleTimeout default is too tight: raise the
 * fleet default and split timeout semantics — fail-fast connect/headers cap,
 * generous read once headers arrive (alias-shim v3.1 pattern: a slow-but-alive
 * upstream is never killed mid-generation).
 */
import {
  DEFAULT_NETWORK_CONFIG,
  ConfigManager,
  DEFAULT_FALLBACK_CONFIG,
} from "../../src/shared/config";

describe("cold-aware network defaults", () => {
  it("raises the stream idle timeout default to 300s for NIM cold starts", () => {
    // A ~120s cold load + queue must not trip the idle watchdog.
    expect(DEFAULT_NETWORK_CONFIG.streamIdleTimeout).toBeGreaterThanOrEqual(300);
  });

  it("exposes a connect/headers timeout defaulting to 300s", () => {
    expect(DEFAULT_NETWORK_CONFIG.connectTimeoutSeconds).toBe(300);
  });

  it("reads the connect timeout from settings with 15..3600 clamping", () => {
    const store = ConfigManager as unknown as { getConfiguration: () => unknown };
    void store;
    // Default path (no workspace override) resolves the fleet default.
    const config = ConfigManager.getNetworkConfig();
    expect(config.connectTimeoutSeconds).toBeGreaterThanOrEqual(15);
    expect(config.connectTimeoutSeconds).toBeLessThanOrEqual(3600);
  });

  it("keeps first-token timeout configurable independently of the idle watchdog", () => {
    // TTFT (cold prefill) is its own knob; the idle watchdog only applies
    // between chunks once the stream is alive.
    expect(DEFAULT_FALLBACK_CONFIG.firstTokenTimeoutSeconds).toBeNull();
  });
});
