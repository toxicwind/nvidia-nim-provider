/**
 * NVIDIA NIM credential validation — fleet contracts 7 + 8.
 *
 * Wire-verified 2026-12-06 (nvidia-starfleet-client nvext/client.py):
 * integrate.api.nvidia.com inference accepts ONLY `nvapi-` keys. Starfleet
 * SSO id_token is listing-only (GET /models 200, inference 401 "Invalid
 * issuer"); an opaque access_token fails 401 "Invalid JWT serialization:
 * Missing dot delimiter(s)". The fork raises an explicit typed error for
 * SSO-only credentials instead of letting the router return an opaque 401.
 *
 * Key format (nvext/validation.py): `nvapi-` + exactly 64 chars of
 * [A-Za-z0-9_-]. Validated at config time with detailed errors, not at
 * request time.
 */
import { NvidiaApiError } from "../api/errors";

const STRICT_PATTERN = /^nvapi-([A-Za-z0-9_-]{64})$/;
const PAYLOAD_PATTERN = /^[A-Za-z0-9_-]{64}$/;
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** NVIDIA NIM keys issued at build.nvidia.com look like `nvapi-` plus a token. */
const NIM_API_KEY_PATTERN = /^nvapi-[A-Za-z0-9_-]{16,}$/;

export type CredentialKind = "nvapi" | "sso-jwt" | "malformed" | "unrecognized";

export interface ApiKeyValidation {
  readonly kind: CredentialKind;
  /** True only for a strict nvapi- + 64-char payload key. */
  readonly valid: boolean;
  /** Detailed reason when !valid (contract 8: detailed errors, config time). */
  readonly reason?: string;
}

/** Lane-split fact: SSO tokens are listing-only on the integrate lane. */
export const INFERENCE_KEY_HINT =
  "integrate lane inference requires an nvapi- key; Starfleet SSO tokens are " +
  "listing-only (GET /models works, inference returns 401 'Invalid issuer')";

/**
 * Loose heuristic kept for the manage-command "Save anyway?" soft warning —
 * existing UX and tests depend on it accepting short dev fakes.
 */
export function isLikelyNvidiaApiKey(value: string): boolean {
  return NIM_API_KEY_PATTERN.test(value.trim());
}

/**
 * Strict fleet validation: `nvapi-` + exactly 64 base64url-safe chars, with a
 * detailed reason on failure. Three-segment JWTs are classified as SSO
 * credentials (listing-only) so callers can fail loudly instead of sending
 * them to an inference router that answers with an opaque 401.
 */
export function validateNvidiaApiKey(value: string): ApiKeyValidation {
  const trimmed = value.trim();
  if (trimmed.startsWith("nvapi-")) {
    const payload = trimmed.slice(6);
    if (payload.length !== 64) {
      return {
        kind: "malformed",
        valid: false,
        reason: `nvapi- payload must be exactly 64 characters, got ${payload.length}`,
      };
    }
    if (!PAYLOAD_PATTERN.test(payload)) {
      return {
        kind: "malformed",
        valid: false,
        reason:
          "nvapi- payload contains invalid characters (expected base64url-safe A-Z a-z 0-9 _ -)",
      };
    }
    return { kind: "nvapi", valid: true };
  }
  if (JWT_PATTERN.test(trimmed)) {
    return { kind: "sso-jwt", valid: false, reason: INFERENCE_KEY_HINT };
  }
  return {
    kind: "unrecognized",
    valid: false,
    reason: "Key must start with 'nvapi-' prefix (build.nvidia.com issues nvapi- keys)",
  };
}

/**
 * Request-time guard for inference calls (nvext/client.py _require_inference_key
 * pattern): raises a typed error for SSO-only credentials instead of an opaque
 * 401. Short dev fakes and unrecognized strings pass through — the upstream
 * 401 classifies them — only classifiable SSO JWTs fail here.
 */
export function assertNvidiaInferenceKey(value: string): void {
  const validation = validateNvidiaApiKey(value);
  if (validation.kind === "sso-jwt") {
    throw new NvidiaApiError(
      "auth_failed",
      `[AUTH_FAILED] ${INFERENCE_KEY_HINT}. Present credential is a Starfleet SSO JWT.`,
      {},
    );
  }
}
