/**
 * Fleet contract 9 — EMBEDDINGS input_type.
 *
 * Asymmetric models (nvidia/nemotron-3.5-embed-*) REQUIRE input_type
 * (query|passage) or NVIDIA returns 400 "'input_type' parameter is required
 * for asymmetric models"; symmetric models must OMIT it. (nvext/client.py
 * embeddings pattern.)
 */
import {
  buildEmbeddingsBody,
  isAsymmetricEmbeddingModel,
  sanitizeEmbeddingsInputType,
} from "../../src/api/embeddings";

describe("isAsymmetricEmbeddingModel", () => {
  it.each([
    "nvidia/nemotron-3.5-embed-1b",
    "nvidia/nemotron-3.5-embed-8b",
    "nvidia/nemotron-3.5-embed-7b-v2",
  ])("flags %s as asymmetric", (model) => {
    expect(isAsymmetricEmbeddingModel(model)).toBe(true);
  });

  it.each([
    "nvidia/nemotron-3-ultra-550b-a55b",
    "nvidia/nv-embedqa-e5-v5",
    "someother/embed-model",
  ])("does not flag %s", (model) => {
    expect(isAsymmetricEmbeddingModel(model)).toBe(false);
  });
});

describe("sanitizeEmbeddingsInputType", () => {
  it("keeps query/passage for asymmetric models", () => {
    expect(sanitizeEmbeddingsInputType("nvidia/nemotron-3.5-embed-1b", "query")).toEqual({
      input_type: "query",
    });
    expect(sanitizeEmbeddingsInputType("nvidia/nemotron-3.5-embed-1b", "passage")).toEqual({
      input_type: "passage",
    });
  });

  it("fails loud for an asymmetric model without a valid input_type", () => {
    const missing = sanitizeEmbeddingsInputType("nvidia/nemotron-3.5-embed-1b", undefined);
    expect(missing.input_type).toBeUndefined();
    expect(missing.error).toMatch(/input_type/);

    const bogus = sanitizeEmbeddingsInputType("nvidia/nemotron-3.5-embed-1b", "document");
    expect(bogus.error).toMatch(/query|passage/);
  });

  it("omits input_type for symmetric models even when one is supplied", () => {
    expect(sanitizeEmbeddingsInputType("nvidia/nemotron-3-ultra-550b-a55b", "query")).toEqual({});
    expect(sanitizeEmbeddingsInputType("nvidia/nemotron-3-ultra-550b-a55b", undefined)).toEqual({});
  });
});

describe("buildEmbeddingsBody", () => {
  it("builds an asymmetric body with input_type", () => {
    const body = buildEmbeddingsBody("nvidia/nemotron-3.5-embed-1b", "hello", "query");
    expect(body).toMatchObject({
      model: "nvidia/nemotron-3.5-embed-1b",
      input: "hello",
      input_type: "query",
    });
  });

  it("builds a symmetric body without input_type", () => {
    const body = buildEmbeddingsBody("nvidia/nemotron-3-ultra-550b-a55b", "hello");
    expect(body).toMatchObject({ model: "nvidia/nemotron-3-ultra-550b-a55b", input: "hello" });
    expect("input_type" in body).toBe(false);
  });

  it("throws a typed error for an asymmetric model missing input_type", () => {
    expect(() => buildEmbeddingsBody("nvidia/nemotron-3.5-embed-1b", "hello")).toThrow(
      /input_type/,
    );
  });
});
