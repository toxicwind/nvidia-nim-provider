import { BaseModelAdapter } from "./base";

/**
 * MiniMax M3.1 Flash. Thinking mode is always adaptive (`<mm:think>...</mm:think>`)
 * and isolated into `reasoning_content` by the NIM parser.
 *
 * NOTE: reasoning_effort is NOT sent — NVIDIA rejects it with HTTP 422
 * "input rejected by content safety screening" on minimax-m3.1-flash
 * (verified via agentic-dev-stack troubleshooting + NVIDIA forum thread 390927).
 * The model always thinks; reasoning arrives in reasoning_content regardless.
 * supportedReasoningModes is empty because reasoning_effort cannot be controlled.
 */
export class MinimaxAdapter extends BaseModelAdapter {
  readonly idPattern = /(^|[\/_-])minimax([\/_-]|$)/i;

  readonly supportedReasoningModes: string[] = [];
  readonly reasoningParameterFormat = "none" as const;
  readonly isolateUntaggedReasoning = true;

  isContentOnlyMode(mode: string): boolean {
    return false; // MiniMax always reasons; reasoning arrives in reasoning_content
  }

  applyReasoningMode(request: import("../../types").NimChatRequest, mode: string): void {
    // reasoning_effort is deliberately NOT set — NVIDIA returns 422 if present.
    // The model always thinks; reasoning arrives in reasoning_content.
  }
}
