/**
 * Fleet contract 11 — SECRETS DISCIPLINE.
 *
 * Keys are read-only, never logged or printed (sidecar load_key pattern).
 * The base's privacy-minded log toggles stay; debug logging must never emit
 * the key — including inside error details (a billing/quota 429 detail could
 * echo request context).
 */
import {
  debugLog,
  getSessionEvents,
  redactSecrets,
  resetSessionLogsForTests,
  setDeveloperLogOptions,
} from "../../src/shared/logging";

const KEY = `nvapi-${"Q".repeat(64)}`;

describe("redactSecrets", () => {
  it("masks an nvapi- key embedded in arbitrary text", () => {
    const redacted = redactSecrets(`request failed with key ${KEY} in header`);
    expect(redacted).not.toContain(KEY);
    expect(redacted).toContain("[REDACTED]");
  });

  it("masks bearer tokens and auth headers", () => {
    expect(redactSecrets("Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig")).not.toContain("eyJhbGci");
    expect(redactSecrets("Authorization: Bearer abc12345")).toContain("[REDACTED]");
  });
});

describe("debug logging never emits the key", () => {
  beforeEach(() => {
    resetSessionLogsForTests();
    setDeveloperLogOptions({ debugLogging: true, logStreamChunks: false, logUserMessages: false });
  });

  afterEach(() => {
    setDeveloperLogOptions({ debugLogging: false, logStreamChunks: false, logUserMessages: false });
    resetSessionLogsForTests();
  });

  it("redacts the key inside a technical debug payload", () => {
    debugLog("fetchWithRetry", {
      detail: `HTTP 429 billing: quota exceeded for ${KEY}`,
    });
    const dumped = JSON.stringify(getSessionEvents());
    expect(dumped).not.toContain(KEY);
    expect(dumped).toContain("[REDACTED]");
  });

  it("redacts the key when logged as a bare string", () => {
    debugLog("apiKey", KEY);
    const dumped = JSON.stringify(getSessionEvents());
    expect(dumped).not.toContain(KEY);
  });

  it("redacts sensitive object keys (apiKey, authorization)", () => {
    debugLog("headers", { apiKey: KEY, Authorization: `Bearer ${KEY}`, model: "x" });
    const dumped = JSON.stringify(getSessionEvents());
    expect(dumped).not.toContain(KEY);
  });
});
