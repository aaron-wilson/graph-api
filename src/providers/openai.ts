import OpenAI from "openai";
import { boundedStream, normalizeStreamError, streamWatchdog } from "./http.js";
import { strictToolSchema } from "./planning.js";
import {
  ProviderError,
  promptSchema,
  type AgentMessage,
  type LlmProvider,
  type PlanningModel,
} from "./port.js";

export function createOpenAiLlm(options: {
  apiKey: string;
  model: string;
  baseURL?: string | undefined;
  timeoutMs: number;
  deadlineMs: number;
  fetch?: typeof fetch;
}): LlmProvider {
  const client = new OpenAI({
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    timeout: options.timeoutMs,
    maxRetries: 0,
    fetch: options.fetch,
  });
  return {
    async *stream(prompt, signal) {
      async function* source() {
        const watchdog = streamWatchdog(options.timeoutMs, options.deadlineMs, signal);
        try {
          const stream = await client.responses.create(
            {
              model: options.model,
              input: promptSchema.parse(prompt),
              stream: true,
              max_output_tokens: 512,
            },
            { signal: watchdog.signal }
          );
          for await (const event of stream) {
            watchdog.touch();
            if (event.type === "response.output_text.delta") yield event.delta;
            if (event.type === "error") throw new Error("Provider stream error");
          }
          // The SDK ends its iterator quietly on abort; surface it as a timeout or cancellation.
          if (watchdog.signal.aborted) throw new Error("Provider stream aborted");
        } catch (error) {
          throw watchdog.expired
            ? new ProviderError("timeout")
            : normalizeStreamError(error, signal);
        } finally {
          watchdog.dispose();
        }
      }
      yield* boundedStream(source(), signal);
    },
  };
}

type ReplayItem = OpenAI.Responses.ResponseInputItem;
interface OpenAiState {
  vendor: "openai";
  items: ReplayItem[];
}
const isOpenAiState = (state: unknown): state is OpenAiState =>
  typeof state === "object" &&
  state !== null &&
  (state as { vendor?: unknown }).vendor === "openai";

/** Neutral messages as Responses input items. Earlier output goes back exactly as it came. */
function openAiInput(messages: readonly AgentMessage[]): ReplayItem[] {
  return messages.flatMap((message): ReplayItem[] => {
    if (message.role === "user") return [{ role: "user", content: message.text }];
    if (message.role === "tool")
      return message.results.map((result) => ({
        type: "function_call_output",
        call_id: result.id,
        output: result.content,
      }));
    if (isOpenAiState(message.state)) return message.state.items;
    return [
      ...(message.text ? [{ role: "assistant" as const, content: message.text }] : []),
      ...message.calls.map((call) => ({
        type: "function_call" as const,
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.input),
      })),
    ];
  });
}

/** A tool call's arguments; text that is not JSON goes to the loop as is, which rejects it. */
function parsedArguments(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * A planning model over the Responses API: one streamed request per turn with strict function
 * tools. Nothing is stored on the vendor's side (`store: false`); the turn's output items,
 * encrypted reasoning included, travel back in its state and are replayed untouched.
 */
export function createOpenAiPlanner(options: {
  apiKey: string;
  model: string;
  baseURL?: string | undefined;
  timeoutMs: number;
  deadlineMs: number;
  fetch?: typeof fetch;
}): PlanningModel {
  const client = new OpenAI({
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    timeout: options.timeoutMs,
    maxRetries: 0,
    fetch: options.fetch,
  });
  return {
    async *turn(request, signal) {
      const watchdog = streamWatchdog(options.timeoutMs, options.deadlineMs, signal);
      try {
        const stream = client.responses.stream(
          {
            model: options.model,
            instructions: request.system,
            input: openAiInput(request.messages),
            tools: request.tools.map((tool) => ({
              type: "function" as const,
              name: tool.name,
              description: tool.description,
              parameters: strictToolSchema(tool),
              strict: true,
            })),
            tool_choice: "auto",
            parallel_tool_calls: true,
            max_output_tokens: request.maxOutputTokens,
            store: false,
            include: ["reasoning.encrypted_content"],
          },
          { signal: watchdog.signal }
        );
        for await (const event of stream) {
          watchdog.touch();
          if (event.type === "response.output_text.delta")
            yield { type: "text", text: event.delta };
          if (event.type === "error") throw new Error("Provider stream error");
        }
        if (watchdog.signal.aborted) throw new Error("Provider stream aborted");
        const response = await stream.finalResponse();
        // Decide on the ending before any tool call is handed out.
        const refused = response.output.some(
          (item) => item.type === "message" && item.content.some((part) => part.type === "refusal")
        );
        if (refused || response.incomplete_details?.reason === "content_filter")
          throw new ProviderError("refused");
        if (response.incomplete_details?.reason === "max_output_tokens")
          throw new ProviderError("output_limit");
        if (response.status !== "completed") throw new ProviderError("unavailable");
        if (response.usage)
          yield {
            type: "usage",
            inputTokens: response.usage.input_tokens,
            outputTokens: response.usage.output_tokens,
          };
        // Messages, calls and reasoning are the output items the next request can replay.
        const items: ReplayItem[] = [];
        for (const item of response.output)
          if (item.type === "message" || item.type === "function_call" || item.type === "reasoning")
            items.push(item);
        yield { type: "state", state: { vendor: "openai", items } };
        for (const item of response.output)
          if (item.type === "function_call")
            yield {
              type: "tool_call",
              call: { id: item.call_id, name: item.name, input: parsedArguments(item.arguments) },
            };
      } catch (error) {
        throw watchdog.expired ? new ProviderError("timeout") : normalizeStreamError(error, signal);
      } finally {
        watchdog.dispose();
      }
    },
  };
}
