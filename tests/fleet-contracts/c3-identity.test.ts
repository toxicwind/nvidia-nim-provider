/**
 * Fleet contract 3 — IDENTITY ENFORCEMENT.
 *
 * Upstream response `model` MUST equal the requested model or the request
 * fails LOUD (WRONG_MODEL_IDENTITY). Never silently disguise another model
 * (nim-kimi-sidecar identity pattern).
 */
import { streamChatCompletion, chatCompletion } from "../../src/api/client";
import { NvidiaApiError } from "../../src/api/errors";

const MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";

function sseBody(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(enc.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeStreamResponse(chunks: string[]): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: { get: () => null },
    body: sseBody(chunks),
    json: async () => ({}),
    text: async () => "",
  } as unknown as Response;
}

async function collect(gen: AsyncGenerator<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const item of gen) {
    out.push(item);
  }
  return out;
}

describe("stream identity enforcement", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("fails loud when a stream chunk reports a different model", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        makeStreamResponse([
          `data: {"model":"z-ai/glm-5.3-flash","choices":[{"delta":{"content":"hi"}}]}\n\n`,
          "data: [DONE]\n\n",
        ]),
      ) as unknown as typeof fetch;

    const assertion = expect(
      collect(streamChatCompletion("nvapi-test", { model: MODEL, messages: [], stream: true })),
    ).rejects.toMatchObject({
      kind: "wrong_model_identity",
      code: "WRONG_MODEL_IDENTITY",
    });
    await assertion;
  });

  it("accepts a stream whose chunks echo the requested model", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        makeStreamResponse([
          `data: {"model":"${MODEL}","choices":[{"delta":{"content":"ok"}}]}\n\n`,
          "data: [DONE]\n\n",
        ]),
      ) as unknown as typeof fetch;

    const chunks = await collect(
      streamChatCompletion("nvapi-test", { model: MODEL, messages: [], stream: true }),
    );
    expect(chunks).toHaveLength(1);
  });

  it("ignores chunks without a model field (usage-only frames)", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        makeStreamResponse([
          'data: {"choices":[{"delta":{}}]}\n\n',
          `data: {"model":"${MODEL}","choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\n`,
          "data: [DONE]\n\n",
        ]),
      ) as unknown as typeof fetch;

    const chunks = await collect(
      streamChatCompletion("nvapi-test", { model: MODEL, messages: [], stream: true }),
    );
    expect(chunks.length).toBeGreaterThan(0);
  });
});

describe("non-stream identity enforcement", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("fails loud when a non-stream response reports a different model", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => null },
      body: null,
      json: async () => ({
        model: "moonshotai/kimi-k3.1-pro",
        choices: [{ message: { content: "x" } }],
      }),
      text: async () => "",
    } as unknown as Response);

    await expect(
      chatCompletion("nvapi-test", { model: MODEL, messages: [], stream: false }),
    ).rejects.toMatchObject({ kind: "wrong_model_identity" });
  });

  it("accepts a non-stream response echoing the requested model", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => null },
      body: null,
      json: async () => ({ model: MODEL, choices: [{ message: { content: "x" } }] }),
      text: async () => "",
    } as unknown as Response);

    const content = await chatCompletion("nvapi-test", {
      model: MODEL,
      messages: [],
      stream: false,
    });
    expect(content).toBe("x");
  });
});

// Type-level guard: wrong_model_identity must exist as a first-class kind.
const _kindCheck: NvidiaApiError["kind"] = "wrong_model_identity";
void _kindCheck;
