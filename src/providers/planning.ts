import { z } from "zod";
import { citySchema, type AgentTool } from "./port.js";

export const MAX_TITLE = 120;
export const MAX_REASON = 200;
const date = z.iso.date();

/** What the planner is asked for. It reaches the model as JSON inside the first user message. */
export const briefSchema = z.object({
  city: citySchema,
  interests: z.array(z.string().trim().min(1).max(80)).max(20),
  pace: z.enum(["relaxed", "balanced", "busy"]),
  days: z
    .array(
      z.object({
        date,
        /** How many activities the finished day holds, kept ones included. */
        activities: z.number().int().min(1).max(12),
        /** Titles the traveler pinned; they stay on this day unchanged. */
        keep: z.array(z.string().min(1)),
      })
    )
    .min(1)
    .max(30),
});
export type PlanningBrief = z.infer<typeof briefSchema>;

export const itinerarySchema = z.object({
  days: z
    .array(
      z.object({
        date,
        activities: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(MAX_TITLE),
              reason: z.string().trim().min(1).max(MAX_REASON),
            })
          )
          .min(1)
          .max(12),
      })
    )
    .min(1)
    .max(30),
});
export type Itinerary = z.infer<typeof itinerarySchema>;
export type PlannedDay = Itinerary["days"][number];

const cityInput = z.object({ city: citySchema });
export const toolInputs = {
  get_weather: cityInput,
  find_places: cityInput,
  find_events: z.object({ city: citySchema, start: date, end: date }),
  submit_itinerary: itinerarySchema,
};
export type ToolName = keyof typeof toolInputs;

/** The whole tool surface: three read-only lookups and the one way to hand in a plan. */
export const planningTools: readonly (AgentTool & { name: ToolName })[] = [
  {
    name: "get_weather",
    description: "Current weather for the trip's city.",
    input: toolInputs.get_weather,
  },
  {
    name: "find_places",
    description: "Places worth visiting in the trip's city, best first.",
    input: toolInputs.find_places,
  },
  {
    name: "find_events",
    description: "Dated events in the trip's city between two trip dates (YYYY-MM-DD, inclusive).",
    input: toolInputs.find_events,
  },
  {
    name: "submit_itinerary",
    description:
      "Hand in the finished plan. Returns the problems to fix when the plan breaks a rule.",
    input: toolInputs.submit_itinerary,
  },
];

/** A tool's input as JSON Schema, generated from its Zod schema for a vendor request. */
export function toolJsonSchema(tool: AgentTool) {
  return z.toJSONSchema(tool.input, { target: "draft-2020-12" });
}

const BRIEF = /<brief>\n([\s\S]*?)\n<\/brief>/;
export function briefMessage(brief: PlanningBrief) {
  return `Plan this trip.\n<brief>\n${JSON.stringify(brief)}\n</brief>`;
}
/** Reads the brief back out of a conversation's first user message; null when it has none. */
export function readBrief(text: string): PlanningBrief | null {
  const found = BRIEF.exec(text)?.[1];
  if (!found) return null;
  try {
    return briefSchema.parse(JSON.parse(found));
  } catch {
    return null;
  }
}
