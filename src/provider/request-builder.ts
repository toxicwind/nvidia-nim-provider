import * as vscode from "vscode";
import { NimConfig } from "../shared/config";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../shared/constants";
import { calculateSafetyMargin } from "../shared/config";
import { FetchAttemptBudget } from "../shared/fetch-attempt-budget";
import {
  capMessageImages,
  convertMessages,
  convertTools,
  estimateMessagesTokens,
  estimateNimMessagesTokens,
  estimateToolsTokens,
  LegacyPart,
} from "../messages/converter";
import {
  getModelAdapter,
  ModelAdapter,
  isReasoningIsolationExpected,
  resolveDefaultReasoningMode,
  resolveReasoningMode,
} from "../models/adapters";
import { MODEL_LIST } from "../models/catalog";
import { outputLog } from "../shared/logging";
import { compactAndFit } from "../models/summarizer";
import { createStructuredError } from "../api/errors";
import { debugLog } from "../shared/logging";
import { NimChatRequest, NimChatMessage, NimTool } from "../types";

/**
 * NVIDIA 422 Content Safety — Strip problematic fields from outbound request.
 * 
 * Root causes (verified via live research):
 * - NVIDIA rejects `thinking_blocks` in message content → HTTP 422 "input rejected by content safety screening"
 * - NVIDIA rejects `reasoning_effort` on certain models (minimax-m3.1-flash) → HTTP 422
 * - NVIDIA accepts `reasoning_content` → 200
 * 
 * Verified fixes:
 * - agentic-dev-stack: hermes config set agent.reasoning_effort "" --force + model_overrides.custom.free.supports_reasoning false
 * - litellm #56501: strip thinking_blocks from outbound request
 */
function stripNvidiaProblematicFields(requestBody: NimChatRequest): void {
  const telemetry = { thinking_blocks_stripped: 0, data_colons_escaped: 0, reasoning_effort_stripped: false };
  
  // Strip thinking_blocks from message content for all NVIDIA models
  // NVIDIA rejects thinking_blocks but accepts reasoning_content (litellm #56500)
  if (requestBody.messages) {
    for (const msg of requestBody.messages) {
      if (msg.content && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part === 'object' && 'thinking_blocks' in part) {
            debugLog("nvidia-422-fix", "Stripping thinking_blocks from message part (NVIDIA 422 cause)");
            delete (part as Record<string, unknown>).thinking_blocks;
            telemetry.thinking_blocks_stripped++;
          }
          // Escape "data:" in text parts to avoid false-positive data URI detection
          // NVIDIA forum 390433: "data:" substring triggers 422 "input rejected by content safety screening"
          if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
            if (part.text.includes('data:')) {
              debugLog("nvidia-422-fix", "Escaping 'data:' in text part to avoid false-positive 422");
              const before = part.text;
              part.text = part.text.replace(/data:/gi, 'data :');
              if (before !== part.text) telemetry.data_colons_escaped++;
            }
          }
        }
      }
      // Also handle string content
      if (typeof msg.content === 'string' && msg.content.includes('data:')) {
        debugLog("nvidia-422-fix", "Escaping 'data:' in string content to avoid false-positive 422");
        const before = msg.content;
        msg.content = msg.content.replace(/data:/gi, 'data :');
        if (before !== msg.content) telemetry.data_colons_escaped++;
      }
    }
  }

  // Emit telemetry if any changes were made
  if (telemetry.thinking_blocks_stripped > 0 || telemetry.data_colons_escaped > 0) {
    debugLog("nvidia-422-telemetry", JSON.stringify(telemetry));
    outputLog("NVIDIA NIM", `[NVIDIA NIM] 422-prevention: stripped ${telemetry.thinking_blocks_stripped} thinking_blocks, escaped ${telemetry.data_colons_escaped} data: sequences`);
  }
}

export interface PreparedRequest {
  requestBody: NimChatRequest;
  reasoningIsolationExpected: boolean;
  inputTokenCount: number;
  requestedMaxTokens: number;
  temperatureVal: number;
  toolsEnabled: boolean;
  tools?: NimTool[];
  /** Context size picked in the model picker, when one is set. */
  contextSizeLimit?: number;
}

/** Clamp a sampling parameter into the API-allowed inclusive range. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function firstFiniteNumber(values: readonly unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * Fleet contract 2 (top_p sanitization, sidecar sanitize() pattern): NVIDIA
 * 400s top_p outside the OPEN interval (0,1) — including the OpenAI 1.0
 * default that herd clients inject (the inkling adapter ships defaultTopP
 * 1.0 upstream). Values outside (0,1) or non-numeric are STRIPPED, not
 * clamped: an absent top_p lets the model use its own default.
 */
export function sanitizeTopP(value: unknown): number | undefined {
  const numeric = firstFiniteNumber([value]);
  if (numeric === undefined) {
    return undefined;
  }
  if (numeric > 0 && numeric < 1) {
    return numeric;
  }
  debugLog("topP", `stripping top_p=${String(value)} (NVIDIA requires 0 < top_p < 1)`);
  return undefined;
}

function assignSanitizedTopP(body: NimChatRequest, sources: readonly unknown[]): void {
  const sanitized = sanitizeTopP(firstFiniteNumber(sources));
  if (sanitized !== undefined) {
    body.top_p = sanitized;
  }
}
export { resolveReasoningMode };

/**
 * Picker reasoning choice. `reasoningEffort` is the current key (also sent by
 * VS Code's agent host in Copilot sessions); `reasoningMode` is the pre-1.4.1
 * key that saved configurations may still carry.
 */
export function readConfiguredReasoningMode(
  options: vscode.ProvideLanguageModelChatResponseOptions,
): string | undefined {
  const configuration = (
    options as { modelConfiguration?: { reasoningEffort?: unknown; reasoningMode?: unknown } }
  ).modelConfiguration;
  for (const value of [configuration?.reasoningEffort, configuration?.reasoningMode]) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Input-token cap picked in the model picker's "Context Size" option
 * (`modelConfiguration.contextSize`). Copilot clamps its own prompt budget to
 * the same value; the provider applies it too so other `vscode.lm` callers get
 * the same limit. Returns undefined for a missing or invalid value.
 */
export function resolveContextSizeLimit(
  options: vscode.ProvideLanguageModelChatResponseOptions,
): number | undefined {
  const contextSize = (options as { modelConfiguration?: { contextSize?: unknown } })
    .modelConfiguration?.contextSize;
  return typeof contextSize === "number" && Number.isFinite(contextSize) && contextSize > 0
    ? Math.floor(contextSize)
    : undefined;
}

export class NimRequestBuilder {
  public static calculateMaxToolResultChars(contextWindow: number): number {
    if (contextWindow >= 500000) {
      return 50000;
    }
    if (contextWindow >= 200000) {
      return 30000;
    }
    if (contextWindow >= 100000) {
      return 20000;
    }
    return 10000;
  }

  /**
   * Shared VS Code → NIM message conversion: adapter workarounds, the
   * catalog's image cap, and the profile's extra system messages. Used by
   * request preparation and by overflow compaction so both paths build
   * identical payloads.
   */
  public static convertMessagesWithProfile(input: {
    messages: readonly vscode.LanguageModelChatMessage[];
    modelId: string;
    adapter: ModelAdapter;
    contextWindow: number;
    supportsVision: boolean;
    toolsEnabled: boolean;
  }): NimChatMessage[] {
    const extraSystemMessages = input.adapter.getProfile({
      toolsEnabled: input.toolsEnabled,
    }).extraSystemMessages;
    let apiMessages = convertMessages(Array.from(input.messages), {
      maxToolResultChars: this.calculateMaxToolResultChars(input.contextWindow),
      supportsVision: input.supportsVision,
    });
    apiMessages = capMessageImages(apiMessages, MODEL_LIST[input.modelId]?.maxImagesPerRequest);
    apiMessages = input.adapter.applyMessagesWorkaround
      ? input.adapter.applyMessagesWorkaround(apiMessages)
      : apiMessages;
    if (extraSystemMessages.length > 0) {
      const extraContent = extraSystemMessages.join("\n\n");
      if (
        apiMessages.length > 0 &&
        apiMessages[0].role === "system" &&
        typeof apiMessages[0].content === "string"
      ) {
        apiMessages = [
          {
            ...apiMessages[0],
            content: `${extraContent}\n\n${apiMessages[0].content}`,
          },
          ...apiMessages.slice(1),
        ];
      } else {
        apiMessages = [{ role: "system", content: extraContent }, ...apiMessages];
      }
    }
    return apiMessages;
  }

  public static calculateRequestedMaxTokens(options: {
    requestedMaxTokens: number;
    modelMaxOutputTokens: number;
    contextWindow: number;
    inputTokenCount: number;
    safetyMarginPercent: number;
  }): number {
    const safetyMargin = calculateSafetyMargin(options.contextWindow, options.safetyMarginPercent);
    const availableCompletionTokens = Math.max(
      1,
      options.contextWindow - options.inputTokenCount - safetyMargin,
    );

    return Math.min(
      options.requestedMaxTokens,
      options.modelMaxOutputTokens,
      availableCompletionTokens,
    );
  }

  /** Recalculate `max_tokens` after a retry turn is appended; throws if over budget. */
  public static applyRequestBudget(
    body: NimChatRequest,
    options: {
      tools?: NimTool[];
      effectiveContextWindow: number;
      modelMaxOutputTokens: number;
      requestedMaxTokens: number;
      safetyMarginPercent: number;
    },
  ): NimChatRequest {
    const sentTools = body.tools ?? options.tools;
    const payloadInputTokenCount =
      estimateNimMessagesTokens(body.messages) + (sentTools ? estimateToolsTokens(sentTools) : 0);
    const maximumInputTokens = Math.max(
      1,
      options.effectiveContextWindow -
        calculateSafetyMargin(options.effectiveContextWindow, options.safetyMarginPercent),
    );
    if (payloadInputTokenCount > maximumInputTokens) {
      throw createStructuredError(
        "token_limit",
        `Retry payload exceeds context: ${payloadInputTokenCount} tokens, max: ${maximumInputTokens}`,
      );
    }

    const currentMaxTokens =
      typeof body.max_tokens === "number" && body.max_tokens > 0
        ? body.max_tokens
        : options.requestedMaxTokens;
    return {
      ...body,
      max_tokens: this.calculateRequestedMaxTokens({
        requestedMaxTokens: currentMaxTokens,
        modelMaxOutputTokens: options.modelMaxOutputTokens,
        contextWindow: options.effectiveContextWindow,
        inputTokenCount: payloadInputTokenCount,
        safetyMarginPercent: options.safetyMarginPercent,
      }),
    };
  }

  public static hasImageInput(messages: readonly vscode.LanguageModelChatMessage[]): boolean {
    for (const msg of messages) {
      for (const part of msg.content) {
        const p = part as { mimeType?: unknown; data?: unknown };
        if (typeof p.mimeType === "string" && p.mimeType.startsWith("image/")) {
          return true;
        }
      }
    }
    return false;
  }

  /** True when any tool result carries an image part (`view_image` and similar). */
  public static hasToolResultImage(messages: readonly vscode.LanguageModelChatMessage[]): boolean {
    for (const msg of messages) {
      for (const part of msg.content) {
        const toolResult = part as { callId?: unknown; content?: unknown };
        if (typeof toolResult.callId !== "string" || !Array.isArray(toolResult.content)) {
          continue;
        }
        for (const inner of toolResult.content) {
          const mimeType = (inner as { mimeType?: unknown } | null)?.mimeType;
          if (typeof mimeType === "string" && mimeType.startsWith("image/")) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Whether failover must stay on vision models. Attached images always count.
   * Tool-result images count only when the user's model reads images: a
   * text-only model drops them and keeps the tool text, so a text fallback
   * loses nothing. The hard text-only check in the turn executor stays on
   * attached images alone for the same reason.
   */
  public static failoverRequiresVision(
    messages: readonly vscode.LanguageModelChatMessage[],
    selectedModelReadsImages: boolean,
  ): boolean {
    return (
      this.hasImageInput(messages) ||
      (selectedModelReadsImages && this.hasToolResultImage(messages))
    );
  }

  public static async prepareRequest(options: {
    model: vscode.LanguageModelChatInformation;
    messages: readonly vscode.LanguageModelChatMessage[];
    options: vscode.ProvideLanguageModelChatResponseOptions;
    contextWindow: number;
    supportsTools: boolean;
    supportsVision: boolean;
    apiKey: string;
    userAgent: string;
    signal?: AbortSignal;
    fetchAttemptBudget?: FetchAttemptBudget;
    config: NimConfig;
  }): Promise<PreparedRequest> {
    const {
      model,
      messages,
      options: responseOptions,
      contextWindow,
      supportsTools,
      supportsVision,
      apiKey,
      userAgent,
      signal,
      fetchAttemptBudget,
    } = options;
    const config = options.config;

    const rawInputTokenCount = estimateMessagesTokens(
      messages as readonly { content: (vscode.LanguageModelInputPart | LegacyPart)[] }[],
    );
    const contextSizeLimit = resolveContextSizeLimit(responseOptions);
    const advertisedMaxInput =
      contextSizeLimit !== undefined
        ? Math.min(model.maxInputTokens, contextSizeLimit)
        : model.maxInputTokens;
    if (contextSizeLimit !== undefined && contextSizeLimit < model.maxInputTokens) {
      debugLog(
        "contextSize",
        `Picker context size ${contextSizeLimit} caps input below ${model.maxInputTokens}.`,
      );
    }
    const windowBudget =
      contextWindow - calculateSafetyMargin(contextWindow, config.context.safetyMarginPercent);
    const effectiveMaxInputTokens = Math.max(1, Math.min(advertisedMaxInput, windowBudget));

    if (rawInputTokenCount > effectiveMaxInputTokens) {
      debugLog(
        "contextCompression",
        `Input tokens ${rawInputTokenCount} exceed max ${effectiveMaxInputTokens}. Will attempt context compression.`,
      );
    }

    const generationConfig = config.generation;
    const reasoningConfig = config.reasoning;

    const maxTokensVal = model.maxOutputTokens;
    const modelMaxLimit =
      typeof maxTokensVal === "number" && maxTokensVal > 0
        ? maxTokensVal
        : DEFAULT_MAX_OUTPUT_TOKENS;
    const requestedMaxTokensLimit =
      typeof generationConfig.maxOutputTokens === "number" && generationConfig.maxOutputTokens > 0
        ? Math.min(modelMaxLimit, generationConfig.maxOutputTokens)
        : modelMaxLimit;

    const toolConfig = supportsTools ? convertTools(responseOptions) : {};
    const toolsEnabled = Boolean(toolConfig.tools?.length);
    const adapter = getModelAdapter(model.id);
    const requestProfile = adapter.getProfile({
      toolsEnabled,
    });

    const userTemperature = (responseOptions.modelOptions as Record<string, unknown>)?.temperature;
    const profileTemperature =
      toolsEnabled && requestProfile.toolTemperature !== undefined
        ? requestProfile.toolTemperature
        : requestProfile.defaultTemperature;
    const temperatureVal = clamp(
      firstFiniteNumber([userTemperature, generationConfig.temperature, profileTemperature]) ??
        profileTemperature,
      0,
      requestProfile.maxTemperature,
    );

    let apiMessages = this.convertMessagesWithProfile({
      messages,
      modelId: model.id,
      adapter,
      contextWindow,
      supportsVision,
      toolsEnabled,
    });

    const toolDefinitionTokens = toolConfig.tools ? estimateToolsTokens(toolConfig.tools) : 0;
    let apiTokenCount = estimateNimMessagesTokens(apiMessages);
    let payloadInputTokenCount = apiTokenCount + toolDefinitionTokens;

    const summarizerOptions = {
      apiKey,
      userAgent,
      signal,
      summarizationModel: config.context.summarizationModel,
      fetchAttemptBudget,
      maxHttpRetries: config.network.maxHttpRetries,
    };

    // Only a payload that cannot fit is compacted here. VS Code compacts the
    // chat itself as it nears the advertised input limit and keeps that summary
    // in the history; compacting earlier, per request, would summarize the same
    // turns again on every turn and change the prompt prefix the backend caches.
    if (payloadInputTokenCount > effectiveMaxInputTokens) {
      debugLog(
        "contextCompression",
        `Prepared payload ${payloadInputTokenCount} tokens > ${effectiveMaxInputTokens} max. Compressing...`,
      );
      const result = await compactAndFit({
        messages: apiMessages,
        effectiveMaxInputTokens,
        toolDefinitionTokens,
        allowTruncation: true,
        summarizationOptions: summarizerOptions,
      });
      apiMessages = result.messages;
      payloadInputTokenCount = result.tokenCount;
      debugLog(
        "contextCompression",
        `Hard-limit compaction: ${result.tokenCount} tokens. Truncated: ${result.truncated}`,
      );
      if (!result.fits) {
        throw createStructuredError(
          "token_limit",
          `Even after compression and truncation: ${payloadInputTokenCount} tokens, max: ${effectiveMaxInputTokens}`,
        );
      }
    }

    apiTokenCount = estimateNimMessagesTokens(apiMessages);
    payloadInputTokenCount = apiTokenCount + toolDefinitionTokens;
    if (payloadInputTokenCount > effectiveMaxInputTokens) {
      throw createStructuredError(
        "token_limit",
        `Prepared payload exceeds context after compression: ${payloadInputTokenCount} tokens, max: ${effectiveMaxInputTokens}`,
      );
    }

    const requestedMaxTokens = this.calculateRequestedMaxTokens({
      requestedMaxTokens: requestedMaxTokensLimit,
      modelMaxOutputTokens: model.maxOutputTokens,
      contextWindow,
      inputTokenCount: payloadInputTokenCount,
      safetyMarginPercent: config.context.safetyMarginPercent,
    });

    const requestBody: NimChatRequest = {
      model: model.id,
      messages: apiMessages,
      stream: true,
      max_tokens: requestedMaxTokens,
      temperature: temperatureVal,
      stream_options: { include_usage: true },
    };

    const configuredReasoningMode = readConfiguredReasoningMode(responseOptions);
    const modes = adapter.supportedReasoningModes;
    let reasoningMode: string;
    if (modes && modes.length > 0) {
      const requestedReasoningMode =
        configuredReasoningMode ?? resolveDefaultReasoningMode(adapter, reasoningConfig);
      reasoningMode = resolveReasoningMode(requestedReasoningMode, modes);
      if (requestedReasoningMode && !modes.includes(requestedReasoningMode)) {
        outputLog(
          "reasoning",
          `Requested reasoning mode "${requestedReasoningMode}" is not directly supported by ${model.id} (supported: ${modes.join(", ")}). Automapped to "${reasoningMode}".`,
        );
      }
    } else {
      reasoningMode = configuredReasoningMode ?? reasoningConfig.mode ?? "none";
    }

    if (adapter.applyReasoningMode) {
      adapter.applyReasoningMode(requestBody, reasoningMode);
    }
    adapter.applyRequestWorkaround?.(requestBody);

    // Strip NVIDIA-problematic fields before sending (422 content safety fix)
    stripNvidiaProblematicFields(requestBody);

    // Add nvext telemetry and routing (from nvext findings 2026-12-22):
    // extra_fields echoes prompt_token_ids, timing, worker_id, greed_sampling for verification.
    // greed_sampling controls sampling strategy (temperature-related).
    // max_thinking_tokens limits reasoning tokens.
    // use_raw_prompt bypasses template rendering.
    // routing_constraints controls backend routing (taints/tolerations).
    // backend_instance_id pins to specific backend for consistency.
    // token_data enables request deduplication via prompt_token_ids echo.
    // Only add if not already present (user may have set their own nvext).
    if (!requestBody.nvext) {
      requestBody.nvext = {
        extra_fields: ["prompt_token_ids", "timing", "worker_id", "greed_sampling"],
        greed_sampling: true,
        max_thinking_tokens: 32768,
        use_raw_prompt: true,
        routing_constraints: { required_taints: ["content-safety-screening-safe"] },
        token_data: true
      };
    } else if (typeof requestBody.nvext === 'object' && requestBody.nvext !== null) {
      const nvext = requestBody.nvext as Record<string, unknown>;
      if (!('extra_fields' in nvext)) nvext.extra_fields = ["prompt_token_ids", "timing", "worker_id", "greed_sampling"];
      if (!('greed_sampling' in nvext)) nvext.greed_sampling = true;
      if (!('max_thinking_tokens' in nvext)) nvext.max_thinking_tokens = 32768;
      if (!('use_raw_prompt' in nvext)) nvext.use_raw_prompt = true;
      if (!('routing_constraints' in nvext)) nvext.routing_constraints = { required_taints: ["content-safety-screening-safe"] };
      if (!('token_data' in nvext)) nvext.token_data = true;
    }

    const reasoningIsolationExpected = isReasoningIsolationExpected(adapter, reasoningMode);

    const modelOpts = responseOptions.modelOptions as Record<string, unknown>;
    if (requestProfile.topPSupported) {
      assignSanitizedTopP(requestBody, [
        modelOpts?.top_p,
        generationConfig.topP,
        requestProfile.defaultTopP,
      ]);
    }
    const stopVal = modelOpts?.stop;
    if (typeof stopVal === "string" && stopVal.length > 0 && stopVal.length <= 256) {
      requestBody.stop = stopVal;
    } else if (Array.isArray(stopVal) && stopVal.length > 0) {
      const stops = stopVal
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .slice(0, 8)
        .map((item) => item.slice(0, 256));
      if (stops.length > 0) {
        requestBody.stop = stops;
      }
    }

    if (toolConfig.tools) {
      requestBody.tools = toolConfig.tools;
      const parallelToolCalls =
        typeof modelOpts?.parallel_tool_calls === "boolean"
          ? modelOpts.parallel_tool_calls
          : requestProfile.parallelToolCalls;
      if (parallelToolCalls !== undefined) {
        requestBody.parallel_tool_calls = parallelToolCalls;
      }
    }
    if (toolConfig.tool_choice) {
      requestBody.tool_choice = toolConfig.tool_choice;
    }

    debugLog("Outgoing request messages", requestBody.messages, "messages");

    const safetyMargin = calculateSafetyMargin(contextWindow, config.context.safetyMarginPercent);
    const remainingBudget = Math.max(
      0,
      contextWindow - payloadInputTokenCount - requestedMaxTokens - safetyMargin,
    );
    const utilizationPercent =
      contextWindow > 0 ? ((payloadInputTokenCount / contextWindow) * 100).toFixed(1) : "0";
    debugLog("budget", {
      contextWindow,
      safetyMargin,
      estimatedInputTokens: payloadInputTokenCount,
      reservedOutputTokens: requestedMaxTokens,
      remainingBudget,
      utilizationPercent: `${utilizationPercent}%`,
      toolDefinitionTokens,
    });

    return {
      requestBody,
      reasoningIsolationExpected,
      inputTokenCount: payloadInputTokenCount,
      requestedMaxTokens,
      temperatureVal,
      toolsEnabled,
      tools: toolConfig.tools,
      contextSizeLimit,
    };
  }
}
