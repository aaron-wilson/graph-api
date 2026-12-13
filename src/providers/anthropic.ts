import Anthropic from "@anthropic-ai/sdk";
import { MODEL_IDLE_MS, normalizeStreamError, streamWatchdog } from "./http.js";
import { strictToolSchema } from "./planning.js";
import { ProviderError, type AgentMessage, type PlanningModel } from "./port.js";

interface AnthropicState {
  vendor: "anthropic";
  content: Anthropic.ContentBlock[];
}
const isAnthropicState = (state: unknown): state is AnthropicState =>
  typeof state === "object" &&
  state !== null &&
  (state as { vendor?: unknown }).vendor === "anthropic";

/** Neutral messages as Messages API turns. An earlier reply goes back exactly as it came. */
function anthropicMessages(messages: readonly AgentMessage[]): Anthropic.MessageParam[] {
  return messages.map((message): Anthropic.MessageParam => {
    if (message.role === "user") return { role: "user", content: message.text };
    if (message.role === "tool")
      return {
        role: "user",
        content: message.results.map((result) => ({
          type: "tool_result",
          tool_use_id: result.id,
          content: result.content,
          is_error: result.isError,
        })),
      };
    if (isAnthropicState(message.state))
      return { role: "assistant", content: message.state.content };
    return {
      role: "assistant",
      content: [
        ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
        ...message.calls.map((call) => ({
          type: "tool_use" as const,
          id: call.id,
          name: call.name,
          input: call.input,
        })),
      ],
    };
  });
}

/**
 * A planning model over the Messages API: one streamed request per turn, adaptive thinking,
 * strict tools and `tool_choice: auto` (current models reject forced tool choice with thinking
 * on). Thinking blocks travel back untouched in the turn's state; nothing reads or logs them.
 */
export function createAnthropicPlanner(options: {
  apiKey: string;
  model: string;
  baseURL?: string | undefined;
  timeoutMs: number;
  deadlineMs: number;
  /** Longest silence allowed between stream events; a model may think quietly for a while. */
  idleMs?: number;
  fetch?: typeof fetch;
}): PlanningModel {
  const client = new Anthropic({
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    timeout: options.timeoutMs,
    maxRetries: 0,
    fetch: options.fetch,
  });
  return {
    provider: "anthropic",
    model: options.model,
    async *turn(request, signal) {
      const watchdog = streamWatchdog(options.idleMs ?? MODEL_IDLE_MS, options.deadlineMs, signal);
      try {
        const stream = client.messages.stream(
          {
            model: options.model,
            max_tokens: request.maxOutputTokens,
            system: request.system,
            thinking: { type: "adaptive" },
            tool_choice: { type: "auto" },
            tools: request.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: strictToolSchema(tool),
              strict: true,
            })),
            messages: anthropicMessages(request.messages),
          },
          { signal: watchdog.signal }
        );
        for await (const event of stream) {
          watchdog.touch();
          if (event.type === "content_block_delta" && event.delta.type === "text_delta")
            yield { type: "text", text: event.delta.text };
        }
        if (watchdog.signal.aborted) throw new Error("Provider stream aborted");
        const message = await stream.finalMessage();
        // Decide on the ending before any tool call is handed out.
        if (message.stop_reason === "refusal") throw new ProviderError("refused");
        if (
          message.stop_reason === "max_tokens" ||
          message.stop_reason === "model_context_window_exceeded"
        )
          throw new ProviderError("output_limit");
        if (message.stop_reason === "pause_turn") throw new ProviderError("unavailable");
        yield {
          type: "usage",
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
        };
        yield { type: "state", state: { vendor: "anthropic", content: message.content } };
        for (const block of message.content)
          if (block.type === "tool_use")
            yield {
              type: "tool_call",
              call: { id: block.id, name: block.name, input: block.input },
            };
      } catch (error) {
        throw watchdog.expired ? new ProviderError("timeout") : normalizeStreamError(error, signal);
      } finally {
        watchdog.dispose();
      }
    },
  };
}
