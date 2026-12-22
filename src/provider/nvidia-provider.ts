import { OpenAI } from "openai";
import { NimChatRequest, NimChatMessage } from "../types";
import {
  stripNvidiaProblematicFieldsFromMessages,
  isContentSafety422,
  NvidiaSafetyTelemetry,
} from "./nvidia-safety";
import { classifyApiError, createStructuredError } from "../api/errors";

export interface NvidiaProviderConfig {
  model: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  defaultHeaders?: Record<string, string>;
}

export interface NvidiaGenerateOptions {
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  stream?: boolean;
  nvext?: NimChatRequest["nvext"];
  extraFields?: Record<string, unknown>;
}

export interface NvidiaGenerateResult {
  content: string;
  model: string;
  provider: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  finishReason: string | null;
  latencyMs: number;
  safetyTelemetry?: NvidiaSafetyTelemetry;
}

export interface NvidiaStreamChunk {
  content: string;
  finishReason: string | null;
  isError: boolean;
}

interface OpenAIChatCompletion {
  choices: Array<{
    message: {
      content: string | null;
    };
    finish_reason: string | null;
  }>;
  model: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

interface OpenAIStreamChunk {
  choices: Array<{
    delta?: {
      content?: string;
    };
    finish_reason: string | null;
  }>;
}

export class NvidiaProvider {
  readonly providerName = "nvidia";
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly defaultTemperature: number;
  readonly defaultMaxTokens: number;
  private client: OpenAI;

  constructor(config: NvidiaProviderConfig) {
    this.defaultModel = config.model;
    this.baseUrl = config.baseUrl || "https://integrate.api.nvidia.com/v1";
    this.defaultTemperature = config.temperature ?? 0.7;
    this.defaultMaxTokens = config.maxTokens ?? 16384;

    const apiKey = config.apiKey || process.env.NVIDIA_API_KEY || process.env.NGC_API_KEY;
    if (!apiKey) {
      throw new Error(
        "NVIDIA API key is required. Set NVIDIA_API_KEY or NGC_API_KEY environment variable, or pass apiKey in config.",
      );
    }

    this.client = new OpenAI({
      apiKey,
      baseURL: this.baseUrl,
      defaultHeaders: config.defaultHeaders,
    });
  }

  /**
   * Prepare messages for NVIDIA API, applying safety stripping.
   */
  private prepareMessages(
    prompt: string | NimChatMessage[],
    systemPrompt?: string,
  ): NimChatMessage[] {
    let messages: NimChatMessage[];

    if (typeof prompt === "string") {
      messages = [];
      if (systemPrompt) {
        messages.push({ role: "system", content: systemPrompt });
      }
      messages.push({ role: "user", content: prompt });
    } else {
      messages = [...prompt];
      if (systemPrompt && messages.length > 0 && messages[0].role === "system") {
        messages[0] = { ...messages[0], content: systemPrompt };
      } else if (systemPrompt) {
        messages.unshift({ role: "system", content: systemPrompt });
      }
    }

    return messages;
  }

  /**
   * Build the request body with nvext extensions from nim-fleet findings.
   */
  private buildRequestBody(
    messages: NimChatMessage[],
    options: NvidiaGenerateOptions,
  ): NimChatRequest {
    const requestBody: NimChatRequest = {
      model: this.defaultModel,
      messages,
      temperature: options.temperature ?? this.defaultTemperature,
      max_tokens: options.maxTokens ?? this.defaultMaxTokens,
      stream: options.stream ?? false,
      stream_options: { include_usage: true },
    };

    if (options.stop) {
      requestBody.stop = options.stop;
    }

    // Apply nvext extensions from nim-fleet findings (2026-12-22)
    if (options.nvext) {
      requestBody.nvext = options.nvext;
    } else {
      requestBody.nvext = {
        extra_fields: ["prompt_token_ids", "timing", "worker_id", "greed_sampling"],
        greed_sampling: true,
        max_thinking_tokens: 32768,
        use_raw_prompt: true,
        routing_constraints: { required_taints: ["content-safety-screening-safe"] },
        token_data: true,
      };
    }

    // Merge any extra fields
    if (options.extraFields) {
      for (const [key, value] of Object.entries(options.extraFields)) {
        (requestBody as unknown as Record<string, unknown>)[key] = value;
      }
    }

    return requestBody;
  }

  /**
   * Handle API errors with proper classification.
   */
  private handleError(error: unknown, context: { operation: string; model: string }): never {
    if (isContentSafety422(error)) {
      throw createStructuredError("content_safety_screening", String(error), {
        status: 422,
        model: context.model,
        operation: context.operation,
      });
    }
    throw classifyApiError(error, {
      model: context.model,
      operation: context.operation,
    });
  }

  /**
   * Generate a completion (non-streaming).
   */
  async generate(
    prompt: string | NimChatMessage[],
    options: NvidiaGenerateOptions = {},
  ): Promise<NvidiaGenerateResult> {
    const startTime = Date.now();
    const messages = this.prepareMessages(prompt, options.extraFields?.systemPrompt as string);

    // Strip problematic fields before sending
    const safetyTelemetry = stripNvidiaProblematicFieldsFromMessages(messages);

    const requestBody = this.buildRequestBody(messages, options);

    try {
      // OpenAI SDK types don't include NVIDIA-specific nvext fields; cast to satisfy SDK
      // We know stream is false here, so response is ChatCompletion (not Stream)
      const response = await this.client.chat.completions.create(
        requestBody as Parameters<typeof this.client.chat.completions.create>[0],
      ) as OpenAIChatCompletion;
      const choice = response.choices[0];

      return {
        content: choice.message.content || "",
        model: response.model,
        provider: this.providerName,
        usage: {
          promptTokens: response.usage?.prompt_tokens ?? 0,
          completionTokens: response.usage?.completion_tokens ?? 0,
          totalTokens: response.usage?.total_tokens ?? 0,
        },
        finishReason: choice.finish_reason,
        latencyMs: Date.now() - startTime,
        safetyTelemetry,
      };
    } catch (error) {
      this.handleError(error, { operation: "generate", model: this.defaultModel });
      // This line is never reached due to throw in handleError, but TypeScript needs it
      throw error;
    }
  }

  /**
   * Generate a streaming completion.
   */
  async *stream(
    prompt: string | NimChatMessage[],
    options: NvidiaGenerateOptions = {},
  ): AsyncGenerator<NvidiaStreamChunk, void, unknown> {
    const messages = this.prepareMessages(prompt, options.extraFields?.systemPrompt as string);

    // Strip problematic fields before sending
    stripNvidiaProblematicFieldsFromMessages(messages);

    const requestBody = this.buildRequestBody(messages, { ...options, stream: true });

    try {
      const stream = (await this.client.chat.completions.create(
        requestBody as Parameters<typeof this.client.chat.completions.create>[0],
      )) as AsyncIterable<OpenAIStreamChunk>;

      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (choice?.delta?.content) {
          yield {
            content: choice.delta.content,
            finishReason: choice.finish_reason,
            isError: false,
          };
        }
        if (choice?.finish_reason) {
          yield {
            content: "",
            finishReason: choice.finish_reason,
            isError: false,
          };
        }
      }
    } catch (error) {
      if (isContentSafety422(error)) {
        yield {
          content: "",
          finishReason: "content_safety_screening",
          isError: true,
        };
        return;
      }
      const apiError = classifyApiError(error, { operation: "stream", model: this.defaultModel });
      yield {
        content: `[Error: ${apiError.message}]`,
        finishReason: "error",
        isError: true,
      };
    }
  }

  /**
   * Simple string-based generate for backward compatibility.
   */
  async generateString(prompt: string, options: NvidiaGenerateOptions = {}): Promise<string> {
    const result = await this.generate(prompt, options);
    return result.content;
  }

  /**
   * Simple string-based stream for backward compatibility.
   */
  async *streamString(
    prompt: string,
    options: NvidiaGenerateOptions = {},
  ): AsyncGenerator<string, void, unknown> {
    for await (const chunk of this.stream(prompt, options)) {
      if (!chunk.isError) {
        yield chunk.content;
      }
    }
  }
}

/**
 * Create a NvidiaProvider with default configuration from environment.
 */
export function createNvidiaProvider(
  overrides: Partial<NvidiaProviderConfig> = {},
): NvidiaProvider {
  return new NvidiaProvider({
    model: overrides.model || process.env.NVIDIA_DEFAULT_MODEL || "meta/llama-3.1-70b-instruct",
    apiKey: overrides.apiKey,
    baseUrl: overrides.baseUrl,
    temperature: overrides.temperature,
    maxTokens: overrides.maxTokens,
    defaultHeaders: overrides.defaultHeaders,
  });
}

/**
 * Default nvext configuration from nim-fleet findings.
 */
export const DEFAULT_NVEXT_CONFIG: NonNullable<NimChatRequest["nvext"]> = {
  extra_fields: ["prompt_token_ids", "timing", "worker_id", "greed_sampling"],
  greed_sampling: true,
  max_thinking_tokens: 32768,
  use_raw_prompt: true,
  routing_constraints: { required_taints: ["content-safety-screening-safe"] },
  token_data: true,
};
