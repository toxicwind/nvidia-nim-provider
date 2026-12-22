/**
 * Fleet contract 2 — top_p SANITIZATION.
 *
 * NVIDIA 400s top_p outside the OPEN interval (0,1) — including the OpenAI
 * 1.0 default that herd clients inject (inkling adapter ships defaultTopP 1.0
 * upstream). Values outside (0,1) or non-numeric are STRIPPED, not clamped
 * (nim-kimi-sidecar sanitize() pattern).
 */
import { sanitizeTopP } from "../../src/provider/request-builder";

describe("sanitizeTopP", () => {
  it.each([0.95, 0.5, 0.01, 0.999])("keeps in-interval value %p", (value) => {
    expect(sanitizeTopP(value)).toBe(value);
  });

  it.each([1, 1.0, 0, -0.5, 1.5, 2])("strips out-of-interval value %p", (value) => {
    expect(sanitizeTopP(value)).toBeUndefined();
  });

  it.each(["0.9", null, undefined, {}, [], NaN, Infinity])("strips non-numeric %p", (value) => {
    expect(sanitizeTopP(value)).toBeUndefined();
  });

  it("strips the OpenAI 1.0 default herd clients inject", () => {
    // The exact fleet failure: a client sends top_p: 1.0 (OpenAI default).
    expect(sanitizeTopP(1.0)).toBeUndefined();
  });
});
