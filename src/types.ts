export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

export type NimContentPart =
  | { type: "text"; text: string; thinking_blocks?: unknown[] }
  | { type: "image_url"; image_url: { url: string } };

export interface NimChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | NimContentPart[];
  name?: string;
  tool_calls?: NimToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  /** Non-standard field: reasoning effort for this message (NVIDIA 422 trigger) */
  reasoning_effort?: string;
}

export interface NimToolCall {
  id: string;
  /** Optional index used in streaming tool call deltas */
  index?: number;
  type: "function";
  function: { name: string; arguments: string };
}

export interface NimTool {
  type: "function";
  function: { name: string; description?: string; parameters?: JsonObject };
}

export interface NimChatRequest {
  model: string;
  messages: NimChatMessage[];
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  top_p?: number;
  stop?: string | string[];
  tools?: NimTool[];
  tool_choice?: "auto" | "none" | "required" | { type: string; function: { name: string } };
  parallel_tool_calls?: boolean;
  reasoning_effort?: string;
  enable_thinking?: boolean;
  chat_template_kwargs?: Record<string, unknown>;
  /** NVIDIA NIM extension: routing, telemetry, and backend pinning (nvext findings 2026-12-22). */
  nvext?: {
    backend_instance_id?: number;
    extra_fields?: string[];
    token_data?: boolean;
    routing_constraints?: { required_taints?: string[] };
    greed_sampling?: boolean;
    max_thinking_tokens?: number;
    cache_salt?: string;
    use_raw_prompt?: boolean;
    annotations?: unknown;
    metadata_upload?: boolean;
    prefill_worker_id?: number;
    decode_worker_id?: number;
    dp_rank?: number;
    prefill_dp_rank?: number;
    agent_hints?: unknown;
    request_timestamp_ms?: number;
    router?: unknown;
  };
  /** vLLM: render the trailing assistant message open so the model continues it. */
  continue_final_message?: boolean;
  add_generation_prompt?: boolean;
  stream_options?: { include_usage: boolean };
}

export interface NimStreamChoice {
  index: number;
  delta: {
    role?: string;
    content?: string;
    reasoning_content?: string;
    tool_calls?: NimToolCall[] | NimToolCall | string;
  };
  message?: {
    content?: string;
    tool_calls?: NimToolCall[] | NimToolCall | string;
  };
  finish_reason: string | null;
}

export interface NimStreamResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: NimStreamChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export interface NvidiaModelCapabilities {
  chat?: boolean;
  vision?: boolean;
  tool_calling?: boolean;
}

export interface NvidiaModelMetadata {
  context_window?: number;
  max_output_tokens?: number;
  max_tokens?: number;
}

export interface NvidiaModelSummary {
  id: string;
  name?: string;
  capabilities?: NvidiaModelCapabilities;
  metadata?: NvidiaModelMetadata;
}

export interface NvidiaModelListResponse {
  data?: NvidiaModelSummary[];
}
