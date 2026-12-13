import { vi } from "vitest";
import { createAnthropicPlanner } from "../src/providers/anthropic.js";
import { createOpenAiPlanner } from "../src/providers/openai.js";
import type { ModelEvent } from "../src/providers/port.js";

/** Recorded vendor streams for planner tests: neutral turns encoded as each vendor's SSE. */
export const KEY = "PRIVATE_VENDOR_KEY";

/** One recorded vendor reply: a normal turn, a stop the adapter must refuse, or an HTTP error. */
export type Turn = ModelEvent[] | { stop: "refusal" | "length" } | { status: number };

const sse = (frames: [string, unknown][]) =>
  new Response(
    frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );

/** A turn as the Messages API streams it: thinking first, then text, then tool calls. */
function anthropicReply(turn: Exclude<Turn, { status: number }>, index: number) {
  const events = Array.isArray(turn) ? turn : [{ type: "text" as const, text: "No." }];
  const blocks: [string, unknown][] = [];
  let block = 0;
  const add = (start: unknown, delta: unknown) => {
    blocks.push([
      "content_block_start",
      { type: "content_block_start", index: block, content_block: start },
    ]);
    blocks.push(["content_block_delta", { type: "content_block_delta", index: block, delta }]);
    blocks.push(["content_block_stop", { type: "content_block_stop", index: block }]);
    block += 1;
  };
  add(
    { type: "thinking", thinking: "", signature: "" },
    { type: "signature_delta", signature: `sig-${index}` }
  );
  const text = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");
  if (text) add({ type: "text", text: "" }, { type: "text_delta", text });
  const calls = events.flatMap((event) => (event.type === "tool_call" ? [event.call] : []));
  for (const { id, name, input } of calls)
    add(
      { type: "tool_use", id, name, input: {} },
      { type: "input_json_delta", partial_json: JSON.stringify(input) }
    );
  const stop = Array.isArray(turn)
    ? calls.length > 0
      ? "tool_use"
      : "end_turn"
    : turn.stop === "refusal"
      ? "refusal"
      : "max_tokens";
  return sse([
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: `msg_${index}`,
          type: "message",
          role: "assistant",
          model: "test",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 0 },
        },
      },
    ],
    ...blocks,
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: 20 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ]);
}

/** A turn as the Responses API streams it: reasoning, a message, then function calls. */
function openAiReply(turn: Exclude<Turn, { status: number }>, index: number) {
  const events = Array.isArray(turn) ? turn : [];
  const text = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");
  const items: Record<string, unknown>[] = [
    { id: `rs_${index}`, type: "reasoning", summary: [], encrypted_content: `enc-${index}` },
  ];
  if (!Array.isArray(turn) && turn.stop === "refusal")
    items.push({
      id: `msg_${index}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "refusal", refusal: "No." }],
    });
  if (text)
    items.push({
      id: `msg_${index}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  for (const event of events)
    if (event.type === "tool_call")
      items.push({
        id: `fc_${event.call.id}`,
        type: "function_call",
        status: "completed",
        call_id: event.call.id,
        name: event.call.name,
        arguments: JSON.stringify(event.call.input),
      });
  const length = !Array.isArray(turn) && turn.stop === "length";
  const response = (status: string, output: unknown[]) => ({
    id: `resp_${index}`,
    object: "response",
    created_at: 0,
    model: "test",
    status,
    output,
    error: null,
    incomplete_details: length && status !== "in_progress" ? { reason: "max_output_tokens" } : null,
    usage:
      status === "in_progress"
        ? null
        : {
            input_tokens: 100,
            output_tokens: 20,
            total_tokens: 120,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 10 },
          },
  });
  const frames: [string, unknown][] = [
    [
      "response.created",
      { type: "response.created", sequence_number: 0, response: response("in_progress", []) },
    ],
  ];
  let sequence = 1;
  items.forEach((item, output) => {
    frames.push([
      "response.output_item.added",
      {
        type: "response.output_item.added",
        sequence_number: sequence++,
        output_index: output,
        item,
      },
    ]);
    frames.push([
      "response.output_item.done",
      {
        type: "response.output_item.done",
        sequence_number: sequence++,
        output_index: output,
        item,
      },
    ]);
  });
  const end = length ? "response.incomplete" : "response.completed";
  frames.push([
    end,
    {
      type: end,
      sequence_number: sequence,
      response: response(length ? "incomplete" : "completed", items),
    },
  ]);
  return sse(frames);
}

export const vendors = {
  anthropic: (fetcher: typeof fetch) =>
    createAnthropicPlanner({
      apiKey: KEY,
      model: "test",
      baseURL: "https://anthropic.test",
      timeoutMs: 1000,
      deadlineMs: 5000,
      fetch: fetcher,
    }),
  openai: (fetcher: typeof fetch) =>
    createOpenAiPlanner({
      apiKey: KEY,
      model: "test",
      baseURL: "https://openai.test/v1",
      timeoutMs: 1000,
      deadlineMs: 5000,
      fetch: fetcher,
    }),
};
export type Vendor = keyof typeof vendors;
const reply = { anthropic: anthropicReply, openai: openAiReply };

/** A planner over a recorded vendor: one reply per request, and every request body kept. */
export function recorded(vendor: Vendor, ...turns: Turn[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const turn = turns[bodies.length - 1] ?? [];
    if ("status" in turn) return new Response(`{"error":"${KEY}"}`, { status: turn.status });
    return reply[vendor](turn, bodies.length);
  }) as typeof fetch;
  return { model: vendors[vendor](fetcher), bodies };
}
