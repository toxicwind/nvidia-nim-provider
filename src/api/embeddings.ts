/**
 * Fleet contract 9 — embeddings input_type discipline.
 *
 * NVIDIA's asymmetric embed models (`nvidia/nemotron-3.5-embed-*`) REQUIRE
 * `input_type` (`query` or `passage`); omitting it returns HTTP 400
 * "'input_type' parameter is required for asymmetric models". Symmetric models
 * must OMIT it. (nvext/client.py embeddings pattern, wire-verified.)
 */

export type EmbeddingsInputType = "query" | "passage";

const ASYMMETRIC_EMBED_PATTERN = /^nvidia\/nemotron-3\.5-embed-/;

/** True for asymmetric embed models that require an explicit input_type. */
export function isAsymmetricEmbeddingModel(model: string): boolean {
  return ASYMMETRIC_EMBED_PATTERN.test(model);
}

export interface SanitizedInputType {
  readonly input_type?: EmbeddingsInputType;
  /** Detailed reason when the model requires input_type but none is valid. */
  readonly error?: string;
}

/**
 * Resolve the input_type for an embeddings request: required (query|passage)
 * for asymmetric models, omitted for symmetric models even when one is
 * supplied. Never throws — callers decide whether to surface `error` or fail
 * the request; {@link buildEmbeddingsBody} throws a typed error.
 */
export function sanitizeEmbeddingsInputType(
  model: string,
  inputType: unknown,
): SanitizedInputType {
  if (!isAsymmetricEmbeddingModel(model)) {
    // Symmetric models must omit input_type entirely.
    return {};
  }
  if (inputType === "query" || inputType === "passage") {
    return { input_type: inputType };
  }
  return {
    error:
      "'input_type' parameter is required for asymmetric models " +
      `(expected "query" or "passage", got ${JSON.stringify(inputType)})`,
  };
}

export interface EmbeddingsRequestBody {
  readonly model: string;
  readonly input: string | string[];
  readonly encoding_format: "float" | "base64";
  readonly input_type?: EmbeddingsInputType;
}

/**
 * Build a contract-clean embeddings request body. Throws a typed Error for an
 * asymmetric model missing a valid input_type — failing loudly at build time
 * beats an opaque upstream 400.
 */
export function buildEmbeddingsBody(
  model: string,
  input: string | string[],
  inputType?: unknown,
  encodingFormat: "float" | "base64" = "float",
): EmbeddingsRequestBody {
  const sanitized = sanitizeEmbeddingsInputType(model, inputType);
  if (sanitized.error !== undefined) {
    throw new Error(`[INVALID_REQUEST] ${sanitized.error}`);
  }
  const body: EmbeddingsRequestBody = {
    model,
    input,
    encoding_format: encodingFormat,
    ...(sanitized.input_type !== undefined ? { input_type: sanitized.input_type } : {}),
  };
  return body;
}