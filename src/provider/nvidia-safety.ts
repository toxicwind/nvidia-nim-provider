import { NimChatRequest, NimChatMessage } from "../types";

/**
 * NVIDIA 422 Content Safety Screening — shared handler.
 *
 * Strips fields that trigger NVIDIA's content safety screening (HTTP 422
 * "input rejected by content safety screening") and escapes substrings that
 * cause false-positive detection.
 *
 * Verified findings (2026-12-22):
 * - thinking_blocks in message content → 422 (litellm #56500)
 * - reasoning_effort field → 422 on minimax-m3.1-flash (agentic-dev-stack)
 * - "data:" substring in text → 422 (NVIDIA forum 390433)
 * - Once triggered, the safety filter doesn't untrip (forum 392109)
 */

export interface NvidiaSafetyTelemetry {
  thinkingBlocksStripped: number;
  dataColonsEscaped: number;
  reasoningEffortStripped: boolean;
}

/**
 * Strip fields that trigger NVIDIA content safety screening from a chat request.
 * Mutates the request body in place and returns telemetry about changes made.
 */
export function stripNvidiaProblematicFields(requestBody: NimChatRequest): NvidiaSafetyTelemetry {
  const telemetry: NvidiaSafetyTelemetry = {
    thinkingBlocksStripped: 0,
    dataColonsEscaped: 0,
    reasoningEffortStripped: false,
  };

  if (requestBody.messages) {
    for (const msg of requestBody.messages) {
      if (msg.content && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part === "object" && "thinking_blocks" in part) {
            delete (part as Record<string, unknown>).thinking_blocks;
            telemetry.thinkingBlocksStripped++;
          }
          if (
            part &&
            typeof part === "object" &&
            part.type === "text" &&
            typeof part.text === "string"
          ) {
            if (part.text.includes("data:")) {
              const before = part.text;
              part.text = part.text.replace(/data:/gi, "data :");
              if (before !== part.text) telemetry.dataColonsEscaped++;
            }
          }
        }
      }
      if (typeof msg.content === "string" && msg.content.includes("data:")) {
        const before = msg.content;
        msg.content = msg.content.replace(/data:/gi, "data :");
        if (before !== msg.content) telemetry.dataColonsEscaped++;
      }
      if ("reasoning_effort" in msg) {
        delete (msg as unknown as Record<string, unknown>).reasoning_effort;
        telemetry.reasoningEffortStripped = true;
      }
    }
  }

  return telemetry;
}

/**
 * Strip fields that trigger NVIDIA content safety screening from messages array.
 * Standalone function for use without full request body.
 */
export function stripNvidiaProblematicFieldsFromMessages(
  messages: NimChatMessage[],
): NvidiaSafetyTelemetry {
  const telemetry: NvidiaSafetyTelemetry = {
    thinkingBlocksStripped: 0,
    dataColonsEscaped: 0,
    reasoningEffortStripped: false,
  };

  for (const msg of messages) {
    if (msg.content && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === "object" && "thinking_blocks" in part) {
          delete (part as Record<string, unknown>).thinking_blocks;
          telemetry.thinkingBlocksStripped++;
        }
        if (
          part &&
          typeof part === "object" &&
          part.type === "text" &&
          typeof part.text === "string"
        ) {
          if (part.text.includes("data:")) {
            const before = part.text;
            part.text = part.text.replace(/data:/gi, "data :");
            if (before !== part.text) telemetry.dataColonsEscaped++;
          }
        }
      }
    }
    if (typeof msg.content === "string" && msg.content.includes("data:")) {
      const before = msg.content;
      msg.content = msg.content.replace(/data:/gi, "data :");
      if (before !== msg.content) telemetry.dataColonsEscaped++;
    }
    if ("reasoning_effort" in msg) {
      delete (msg as unknown as Record<string, unknown>).reasoning_effort;
      telemetry.reasoningEffortStripped = true;
    }
  }

  return telemetry;
}

/**
 * Check if an error is a NVIDIA 422 content safety screening error.
 */
export function isContentSafety422(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes("422") &&
      (msg.includes("content safety screening") || msg.includes("input rejected"))
    );
  }
  if (typeof error === "string") {
    const msg = error.toLowerCase();
    return (
      msg.includes("422") &&
      (msg.includes("content safety screening") || msg.includes("input rejected"))
    );
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status: unknown }).status;
    const detail = (error as { detail?: string }).detail;
    if (status === 422 && detail) {
      return /content safety screening|input rejected/i.test(detail);
    }
  }
  return false;
}

/**
 * Check if an error response indicates content safety screening.
 * For use with raw HTTP response objects.
 */
export function isContentSafety422Response(response: {
  status?: number;
  detail?: string;
}): boolean {
  return (
    response.status === 422 &&
    !!response.detail &&
    /content safety screening|input rejected/i.test(response.detail)
  );
}
