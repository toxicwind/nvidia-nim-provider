/**
 * Fleet contracts 7+8 — LANE-SPLIT AUTH + nvapi- KEY VALIDATION.
 *
 * Wire-verified 2026-12-06: integrate.api.nvidia.com inference accepts ONLY
 * `nvapi-` keys; Starfleet SSO id_token is LISTING-ONLY (GET /models 200,
 * inference 401 "Invalid issuer"); opaque access_token 401 "Missing dot
 * delimiter(s)". The fork raises an explicit typed error for SSO-only
 * credentials instead of an opaque 401, and validates nvapi- keys at config
 * time: `nvapi-` + exactly 64 chars [A-Za-z0-9_-]{64} with detailed errors.
 */
import {
  INFERENCE_KEY_HINT,
  assertNvidiaInferenceKey,
  isLikelyNvidiaApiKey,
  validateNvidiaApiKey,
} from "../../src/shared/api-key-format";
import { classifyApiError, NvidiaApiError } from "../../src/api/errors";

const VALID = `nvapi-${"A1b2-_".repeat(10)}${"x".repeat(4)}`; // nvapi- + 64 chars

describe("validateNvidiaApiKey (contract 8)", () => {
  it("accepts nvapi- + exactly 64 base64url-safe chars", () => {
    expect(VALID).toHaveLength(70);
    const result = validateNvidiaApiKey(VALID);
    expect(result.kind).toBe("nvapi");
    expect(result.valid).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("rejects a 63-char payload with a detailed reason", () => {
    const result = validateNvidiaApiKey(`nvapi-${"A".repeat(63)}`);
    expect(result.valid).toBe(false);
    expect(result.kind).toBe("malformed");
    expect(result.reason).toContain("63");
    expect(result.reason).toContain("64");
  });

  it("rejects a 65-char payload with a detailed reason", () => {
    const result = validateNvidiaApiKey(`nvapi-${"A".repeat(65)}`);
    expect(result.valid).toBe(false);
    expect(result.reason).toContain("65");
  });

  it("rejects invalid payload characters with a detailed reason", () => {
    const result = validateNvidiaApiKey(`nvapi-${"A".repeat(63)}!x`);
    expect(result.valid).toBe(false);
    expect(result.kind).toBe("malformed");
    expect(result.reason).toMatch(/character/i);
  });

  it("rejects a missing nvapi- prefix with a detailed reason", () => {
    const result = validateNvidiaApiKey("sk-abcdef123456");
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/nvapi-/);
  });

  it("classifies a three-segment JWT as an SSO credential, listing-only", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSIsImV4cCI6MTdfMTIzfQ.signature-part";
    const result = validateNvidiaApiKey(jwt);
    expect(result.kind).toBe("sso-jwt");
    expect(result.valid).toBe(false);
    expect(result.reason).toContain(INFERENCE_KEY_HINT);
  });

  it("keeps the loose heuristic for the soft save-anyway warning", () => {
    // Existing UX: short fakes still pass the loose gate so the manage flow's
    // "Save anyway?" path keeps working.
    expect(isLikelyNvidiaApiKey("nvapi-1234567890abcdef")).toBe(true);
    expect(isLikelyNvidiaApiKey(VALID)).toBe(true);
    expect(isLikelyNvidiaApiKey("sk-abcdef")).toBe(false);
  });
});

describe("assertNvidiaInferenceKey (contract 7)", () => {
  it("raises a typed error for SSO JWT credentials instead of an opaque 401", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.sig";
    expect(() => assertNvidiaInferenceKey(jwt)).toThrow(NvidiaApiError);
    expect(() => assertNvidiaInferenceKey(jwt)).toThrow(/listing-only|nvapi-/i);
  });

  it("passes valid nvapi- keys", () => {
    expect(() => assertNvidiaInferenceKey(VALID)).not.toThrow();
  });

  it("passes short dev fakes through to the upstream 401 (not a typed SSO error)", () => {
    expect(() => assertNvidiaInferenceKey("nvapi-test")).not.toThrow();
  });
});

describe("401 lane-split classification", () => {
  it("maps 401 'Invalid issuer' to the SSO listing-only explanation", () => {
    const err = classifyApiError(new Error("HTTP 401 Unauthorized"), {
      status: 401,
      detail: '{"detail":"Invalid issuer"}',
    }) as NvidiaApiError;
    expect(err.kind).toBe("auth_failed");
    expect(err.message).toMatch(/listing-only|nvapi-/i);
  });

  it("maps 401 'Missing dot delimiter(s)' to the opaque-token explanation", () => {
    const err = classifyApiError(new Error("HTTP 401 Unauthorized"), {
      status: 401,
      detail: "Invalid JWT serialization: Missing dot delimiter(s)",
    }) as NvidiaApiError;
    expect(err.kind).toBe("auth_failed");
    expect(err.message).toMatch(/opaque|nvapi-/i);
  });

  it("keeps a plain 401 as generic auth_failed", () => {
    const err = classifyApiError(new Error("HTTP 401"), {
      status: 401,
      detail: "invalid api key",
    }) as NvidiaApiError;
    expect(err.kind).toBe("auth_failed");
    expect(err.message).not.toMatch(/listing-only/);
  });
});
