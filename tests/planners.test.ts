import { expect, it, vi } from "vitest";
import { createAnthropicPlanner } from "../src/providers/anthropic.js";
import { mockProviders } from "../src/providers/mock.js";
import { createOpenAiPlanner } from "../src/providers/openai.js";
import type { Itinerary, PlanningBrief } from "../src/providers/planning.js";
import {
  ProviderError,
  type ModelEvent,
  type PlanningModel,
  type PlanningProviders,
} from "../src/providers/port.js";
import { AgentFallback, runPlanningAgent, type AgentRun } from "../src/trips/agent.js";

const KEY = "PRIVATE_VENDOR_KEY";
const brief: PlanningBrief = {
  city: "Lisbon",
  interests: ["food"],
  pace: "relaxed",
  days: [
    { date: "2030-01-01", activities: 2, keep: ["Dinner at Ramiro"] },
    { date: "2030-01-02", activities: 2, keep: [] },
  ],
};
const plan: Itinerary = {
  days: [
    {
      date: "2030-01-01",
      activities: [
        { title: "Dinner at Ramiro", reason: "Kept from your plan." },
        { title: "Visit Belém Tower", reason: "A landmark by the river." },
      ],
    },
    {
      date: "2030-01-02",
      activities: [
        { title: "Walk through Alfama", reason: "Clear weather suits the hills." },
        { title: "Attend Live Music Night", reason: "Happening on this day." },
      ],
    },
  ],
};
const call = (name: string, input: unknown, id = `call_${name}`): ModelEvent => ({
  type: "tool_call",
  call: { id, name, input },
});
const lookups = [
  call("get_weather", { city: "Lisbon" }),
  call("find_places", { city: "Lisbon" }),
  call("find_events", { city: "Lisbon", start: "2030-01-01", end: "2030-01-02" }),
];
const submit = (itinerary: unknown, id = "call_submit") => call("submit_itinerary", itinerary, id);

/** One recorded vendor reply: a normal turn, a stop the adapter must refuse, or an HTTP error. */
type Turn = ModelEvent[] | { stop: "refusal" | "length" } | { status: number };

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

const vendors = {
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
type Vendor = keyof typeof vendors;
const reply = { anthropic: anthropicReply, openai: openAiReply };

/** A planner over a recorded vendor: one reply per request, and every request body kept. */
function recorded(vendor: Vendor, ...turns: Turn[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const turn = turns[bodies.length - 1] ?? [];
    if ("status" in turn) return new Response(`{"error":"${KEY}"}`, { status: turn.status });
    return reply[vendor](turn, bodies.length);
  }) as typeof fetch;
  return { model: vendors[vendor](fetcher), bodies };
}
const run = (
  model: PlanningModel,
  providers: Partial<PlanningProviders> = {},
  signal?: AbortSignal
) => {
  const degraded: string[] = [];
  const result = runPlanningAgent(
    {
      model,
      providers: { ...mockProviders, ...providers },
      deadlineMs: 5000,
      onDegraded: (error) => degraded.push(`${error.provider}:${error.code}`),
    },
    brief,
    () => undefined,
    signal
  );
  return { result, degraded };
};
const outcome = async (result: Promise<AgentRun>) => {
  try {
    return await result;
  } catch (error) {
    if (error instanceof AgentFallback)
      return {
        fallback: error.reason,
        code: error.failure?.code,
        text: `${String(error)} ${JSON.stringify(error)}`,
      };
    throw error;
  }
};

for (const vendor of ["anthropic", "openai"] as const) {
  it(`${vendor}: plans through lookups and replays each turn untouched`, async () => {
    const { model, bodies } = recorded(
      vendor,
      [{ type: "text", text: "Looking into Lisbon." }, ...lookups],
      [submit(plan)]
    );
    const done = await run(model).result;
    expect(done).toMatchObject({
      turns: 2,
      repaired: false,
      usage: { inputTokens: 200, outputTokens: 40 },
    });
    expect(done.days).toEqual(plan.days);
    const [first, second] = bodies;
    // Strict tools generated from the Zod schemas; no forced tool choice.
    const tools = first?.tools as { name: string; strict: boolean }[];
    expect(tools.map((tool) => tool.name)).toEqual([
      "get_weather",
      "find_places",
      "find_events",
      "submit_itinerary",
    ]);
    expect(tools.every((tool) => tool.strict)).toBe(true);
    expect(JSON.stringify(tools)).not.toMatch(/maxLength|minItems|pattern|\$schema|"format"/);
    if (vendor === "anthropic") {
      expect(first).toMatchObject({
        thinking: { type: "adaptive" },
        tool_choice: { type: "auto" },
      });
      const messages = second?.messages as {
        role: string;
        content: { type: string; is_error?: boolean }[];
      }[];
      // The reply goes back whole, thinking signature included, then every result in one message.
      expect(messages[1]?.content.map((block) => block.type)).toEqual([
        "thinking",
        "text",
        "tool_use",
        "tool_use",
        "tool_use",
      ]);
      expect(JSON.stringify(messages[1])).toContain("sig-1");
      expect(messages).toHaveLength(3);
      expect(messages[2]?.content.map((block) => [block.type, block.is_error])).toEqual([
        ["tool_result", false],
        ["tool_result", false],
        ["tool_result", false],
      ]);
    } else {
      expect(first).toMatchObject({
        store: false,
        tool_choice: "auto",
        include: ["reasoning.encrypted_content"],
      });
      const input = second?.input as { type?: string; encrypted_content?: string }[];
      expect(input.map((item) => item.type ?? "message")).toEqual([
        "message",
        "reasoning",
        "message",
        "function_call",
        "function_call",
        "function_call",
        "function_call_output",
        "function_call_output",
        "function_call_output",
      ]);
      expect(input[1]?.encrypted_content).toBe("enc-1");
    }
  });

  it(`${vendor}: refuses bad input, reports failed tools, and repairs a plan`, async () => {
    const broken = structuredClone(plan);
    broken.days[0]?.activities.splice(0, 1, { title: "Lunch", reason: "Hungry." });
    const { model, bodies } = recorded(
      vendor,
      [call("get_weather", { city: 7 }, "a"), call("find_places", { city: "Lisbon" }, "b")],
      [submit(broken, "c")],
      [submit(plan, "d")]
    );
    const { result, degraded } = run(model, {
      places: {
        find: async () => {
          throw new ProviderError("unavailable");
        },
      },
    });
    await expect(result).resolves.toMatchObject({ turns: 3, repaired: true });
    expect(degraded).toEqual(["places:unavailable"]);
    const text = JSON.stringify(bodies[2]);
    expect(text).toContain("must keep this title unchanged");
    expect(JSON.stringify(bodies[1])).toContain("city: Invalid input");
  });

  it(`${vendor}: falls back after a second broken plan or six turns`, async () => {
    const twice = recorded(vendor, [submit({ days: [] })], [submit({ days: [] })]);
    expect(await outcome(run(twice.model).result)).toMatchObject({ fallback: "invalid_itinerary" });
    const looping = recorded(
      vendor,
      ...Array.from({ length: 7 }, () => [lookups[0] as ModelEvent])
    );
    expect(await outcome(run(looping.model).result)).toMatchObject({ fallback: "turn_limit" });
    expect(looping.bodies).toHaveLength(6);
  });

  it(`${vendor}: maps refusals, length stops and rate limits without leaking the key`, async () => {
    for (const [turn, code] of [
      [{ stop: "refusal" }, "refused"],
      [{ stop: "length" }, "output_limit"],
      [{ status: 429 }, "rate_limit"],
      [{ status: 401 }, "unavailable"],
    ] as const) {
      const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const result = await outcome(run(recorded(vendor, turn).model).result);
      expect(result, code).toMatchObject({ fallback: "model_failed", code });
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(write.mock.calls.join(" ")).not.toContain(KEY);
      write.mockRestore();
    }
  });

  it(`${vendor}: stops on cancellation without falling back`, async () => {
    const controller = new AbortController();
    const { model } = recorded(vendor, lookups, [submit(plan)]);
    const { result } = run(
      model,
      {
        weather: {
          current: async () => {
            controller.abort();
            throw new ProviderError("cancelled");
          },
        },
      },
      controller.signal
    );
    await expect(result).rejects.toMatchObject({ code: "cancelled" });
  });
}

/** Emits `head`, then `count` frames every `everyMs`, then `end`; a negative count never ends. */
const paced =
  (
    head: string,
    frame: (index: number) => string,
    end: string,
    count: number,
    everyMs: number
  ): typeof fetch =>
  async (_input, init) => {
    const encoder = new TextEncoder();
    let sent = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(head));
        timer = setInterval(() => {
          if (count < 0 || sent < count) controller.enqueue(encoder.encode(frame((sent += 1))));
          else {
            clearInterval(timer);
            controller.enqueue(encoder.encode(end));
            controller.close();
          }
        }, everyMs);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(timer);
          controller.error(init.signal?.reason);
        });
      },
      cancel: () => clearInterval(timer),
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
/** The same text turn in each vendor's wire format, split so deltas can be paced. */
const textTurns = {
  anthropic: {
    head:
      frame("message_start", {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "test",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      }) +
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
    delta: (index: number) =>
      frame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: `w${index} ` },
      }),
    end:
      frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
      frame("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      }) +
      frame("message_stop", { type: "message_stop" }),
  },
  openai: (() => {
    const message = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "", annotations: [] }],
    };
    const response = (status: string, output: unknown[]) => ({
      id: "resp_1",
      object: "response",
      created_at: 0,
      model: "test",
      status,
      output,
      error: null,
      incomplete_details: null,
    });
    return {
      head:
        frame("response.created", {
          type: "response.created",
          response: response("in_progress", []),
        }) +
        frame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: message,
        }),
      delta: (index: number) =>
        frame("response.output_text.delta", {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          item_id: "msg_1",
          delta: `w${index} `,
        }),
      end:
        frame("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: message,
        }) +
        frame("response.completed", {
          type: "response.completed",
          response: response("completed", [message]),
        }),
    };
  })(),
};

it("bounds each planner turn by first-token, idle and total deadlines", async () => {
  const request = {
    system: "s",
    messages: [{ role: "user" as const, text: "t" }],
    tools: [],
    maxOutputTokens: 10,
  };
  const texts = async (model: PlanningModel, signal?: AbortSignal) => {
    let joined = "";
    for await (const event of model.turn(request, signal))
      if (event.type === "text") joined += event.text;
    return joined;
  };
  for (const vendor of ["anthropic", "openai"] as const) {
    const { head, delta, end } = textTurns[vendor];
    const create = (fetcher: typeof fetch, deadlineMs = 2000) =>
      (vendor === "anthropic" ? createAnthropicPlanner : createOpenAiPlanner)({
        apiKey: KEY,
        model: "test",
        baseURL: vendor === "anthropic" ? "https://anthropic.test" : "https://openai.test/v1",
        timeoutMs: 150,
        idleMs: 150,
        deadlineMs,
        fetch: fetcher,
      });
    // Twelve deltas 40 ms apart outlast the 150 ms step timeout but never stall.
    const steady = await texts(create(paced(head, delta, end, 12, 40)));
    expect(steady.trim().split(" "), vendor).toHaveLength(12);
    await expect(texts(create(paced(head, delta, end, 1, 400))), vendor).rejects.toMatchObject({
      code: "timeout",
    });
    await expect(texts(create(paced(head, delta, end, -1, 40), 400)), vendor).rejects.toMatchObject(
      {
        code: "timeout",
      }
    );
    const controller = new AbortController();
    const iterator = create(paced(head, delta, end, -1, 40))
      .turn(request, controller.signal)
      [Symbol.asyncIterator]();
    expect((await iterator.next()).value, vendor).toEqual({ type: "text", text: "w1 " });
    controller.abort();
    await expect(iterator.next(), vendor).rejects.toMatchObject({ code: "cancelled" });
  }
});
