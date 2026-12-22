import {
  stripNvidiaProblematicFields,
  stripNvidiaProblematicFieldsFromMessages,
  isContentSafety422,
  isContentSafety422Response,
} from "../../src/provider/nvidia-safety";
import { NimChatRequest, NimChatMessage } from "../../src/types";

describe("nvidia-safety", () => {
  describe("stripNvidiaProblematicFields", () => {
    it("strips thinking_blocks from message content parts", () => {
      const requestBody: NimChatRequest = {
        model: "test-model",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Hello",
                thinking_blocks: [{ type: "thinking", content: "internal" }],
              },
            ],
          },
        ],
      };

      const telemetry = stripNvidiaProblematicFields(requestBody);

      expect(telemetry.thinkingBlocksStripped).toBe(1);
      expect(requestBody.messages[0].content).toEqual([{ type: "text", text: "Hello" }]);
    });

    it("escapes 'data:' in text content parts", () => {
      const requestBody: NimChatRequest = {
        model: "test-model",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Check this data:uri example" }],
          },
        ],
      };

      const telemetry = stripNvidiaProblematicFields(requestBody);

      expect(telemetry.dataColonsEscaped).toBe(1);
      expect(requestBody.messages[0].content).toEqual([
        { type: "text", text: "Check this data :uri example" },
      ]);
    });

    it("escapes 'data:' in string content", () => {
      const requestBody: NimChatRequest = {
        model: "test-model",
        messages: [
          {
            role: "user",
            content: "Check this data:uri example",
          },
        ],
      };

      const telemetry = stripNvidiaProblematicFields(requestBody);

      expect(telemetry.dataColonsEscaped).toBe(1);
      expect(requestBody.messages[0].content).toBe("Check this data :uri example");
    });

    it("strips reasoning_effort from messages", () => {
      const requestBody: NimChatRequest = {
        model: "test-model",
        messages: [
          {
            role: "user",
            content: "Hello",
            reasoning_effort: "high",
          },
        ],
      };

      const telemetry = stripNvidiaProblematicFields(requestBody);

      expect(telemetry.reasoningEffortStripped).toBe(true);
      expect("reasoning_effort" in requestBody.messages[0]).toBe(false);
    });

    it("handles case-insensitive data: escaping", () => {
      const requestBody: NimChatRequest = {
        model: "test-model",
        messages: [
          {
            role: "user",
            content: "DATA:uri and Data:uri and data:uri",
          },
        ],
      };

      const telemetry = stripNvidiaProblematicFields(requestBody);

      expect(telemetry.dataColonsEscaped).toBe(1);
      // Case-insensitive replacement normalizes to lowercase "data :"
      expect(requestBody.messages[0].content).toBe("data :uri and data :uri and data :uri");
    });

    it("handles multiple messages with various issues", () => {
      const requestBody: NimChatRequest = {
        model: "test-model",
        messages: [
          {
            role: "system",
            content: "System prompt with data:uri",
            reasoning_effort: "low",
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "User message",
                thinking_blocks: [{ type: "thinking", content: "think" }],
              },
              { type: "text", text: "Another data:part" },
            ],
          },
          {
            role: "assistant",
            content: "Assistant response",
          },
        ],
      };

      const telemetry = stripNvidiaProblematicFields(requestBody);

      expect(telemetry.thinkingBlocksStripped).toBe(1);
      expect(telemetry.dataColonsEscaped).toBe(2);
      expect(telemetry.reasoningEffortStripped).toBe(true);
    });

    it("does not modify messages without problematic fields", () => {
      const requestBody: NimChatRequest = {
        model: "test-model",
        messages: [
          {
            role: "user",
            content: "Clean message",
          },
        ],
      };

      const telemetry = stripNvidiaProblematicFields(requestBody);

      expect(telemetry.thinkingBlocksStripped).toBe(0);
      expect(telemetry.dataColonsEscaped).toBe(0);
      expect(telemetry.reasoningEffortStripped).toBe(false);
      expect(requestBody.messages[0].content).toBe("Clean message");
    });
  });

  describe("stripNvidiaProblematicFieldsFromMessages", () => {
    it("works with standalone messages array", () => {
      const messages: NimChatMessage[] = [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Hello data:world",
              thinking_blocks: [{ type: "thinking", content: "think" }],
            },
          ],
          reasoning_effort: "high",
        },
      ];

      const telemetry = stripNvidiaProblematicFieldsFromMessages(messages);

      expect(telemetry.thinkingBlocksStripped).toBe(1);
      expect(telemetry.dataColonsEscaped).toBe(1);
      expect(telemetry.reasoningEffortStripped).toBe(true);
      expect(messages[0].content).toEqual([{ type: "text", text: "Hello data :world" }]);
    });
  });

  describe("isContentSafety422", () => {
    it("detects content safety screening from Error with 422", () => {
      const error = new Error("HTTP 422: input rejected by content safety screening");
      expect(isContentSafety422(error)).toBe(true);
    });

    it("detects content safety screening from Error with 'content safety screening'", () => {
      const error = new Error("422 content safety screening failed");
      expect(isContentSafety422(error)).toBe(true);
    });

    it("detects from plain string", () => {
      expect(isContentSafety422("422 input rejected by content safety screening")).toBe(true);
    });

    it("detects from object with status and detail", () => {
      const error = { status: 422, detail: "input rejected by content safety screening" };
      expect(isContentSafety422(error)).toBe(true);
    });

    it("returns false for non-422 errors", () => {
      const error = new Error("HTTP 400: bad request");
      expect(isContentSafety422(error)).toBe(false);
    });

    it("returns false for 422 without content safety keywords", () => {
      const error = new Error("HTTP 422: unprocessable entity");
      expect(isContentSafety422(error)).toBe(false);
    });

    it("returns false for null/undefined", () => {
      expect(isContentSafety422(null)).toBe(false);
      expect(isContentSafety422(undefined)).toBe(false);
    });
  });

  describe("isContentSafety422Response", () => {
    it("detects from response object", () => {
      expect(
        isContentSafety422Response({
          status: 422,
          detail: "input rejected by content safety screening",
        }),
      ).toBe(true);
    });

    it("returns false for non-422 status", () => {
      expect(isContentSafety422Response({ status: 400, detail: "input rejected" })).toBe(false);
    });

    it("returns false for 422 without detail", () => {
      expect(isContentSafety422Response({ status: 422 })).toBe(false);
    });
  });
});
