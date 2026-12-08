import type { z } from "zod";
import { ProviderError } from "./port.js";

export interface HttpTransport {
  fetch: typeof fetch;
  timeoutMs: number;
  /** Sent on every vendor request. Public OSM services reject generic client agents. */
  userAgent?: string;
  /** First retry delay after a 429 or 5xx; doubles per attempt unless Retry-After says otherwise. */
  retryBaseMs?: number;
}
const maxRetryWaitMs = 5_000;
export const defaultUserAgent = "wander/1.0";
/** Names this application to vendors, with an optional operator contact as their policies ask. */
export function providerUserAgent(contact?: string) {
  return contact ? `${defaultUserAgent} (+${contact})` : defaultUserAgent;
}
function rejected(reason: NonNullable<ProviderError["reason"]>) {
  const error = new ProviderError("invalid_response");
  error.reason = reason;
  return error;
}
function refused(code: "rate_limit" | "unavailable", status: number) {
  const error = new ProviderError(code);
  error.status = status;
  return error;
}
/** A transport error code such as ECONNRESET or UND_ERR_CONNECT_TIMEOUT; never a message. */
function networkCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 3; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
function classify(error: unknown, signal?: AbortSignal): ProviderError {
  if (signal?.aborted) return new ProviderError("cancelled");
  if (error instanceof ProviderError) return error;
  if (typeof error === "object" && error !== null && "status" in error && error.status === 429)
    return new ProviderError("rate_limit");
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
    return new ProviderError("timeout");
  const unavailable = new ProviderError("unavailable");
  const network = networkCode(error);
  if (network) unavailable.network = network;
  return unavailable;
}
function retryDelay(response: Response, attempt: number, baseMs: number) {
  const header = Number(response.headers.get("retry-after"));
  const wait = Number.isFinite(header) && header > 0 ? header * 1000 : baseMs * 2 ** attempt;
  return Math.min(wait, maxRetryWaitMs) + Math.random() * baseMs * 0.2;
}
function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
async function boundedText(response: Response, maxBytes = 200_000) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw rejected("too_large");
      chunks.push(value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // A failed body read already carries the provider error.
    } finally {
      reader.releaseLock();
    }
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
export async function getJson<T extends z.ZodTypeAny>(
  transport: HttpTransport,
  url: string,
  schema: T,
  init: RequestInit = {},
  signal?: AbortSignal
): Promise<z.infer<T>> {
  const baseMs = transport.retryBaseMs ?? 1_000;
  let attempt = 0;
  for (; attempt < 3; attempt++) {
    if (signal?.aborted) throw new ProviderError("cancelled");
    const timeout = AbortSignal.timeout(transport.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const headers = new Headers(init.headers);
      headers.set("user-agent", transport.userAgent ?? defaultUserAgent);
      const response = await transport.fetch(url, { ...init, headers, signal: combined });
      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) {
          if (attempt < 2) {
            await pause(retryDelay(response, attempt, baseMs), signal);
            continue;
          }
          throw refused(response.status === 429 ? "rate_limit" : "unavailable", response.status);
        }
        throw refused("unavailable", response.status);
      }
      const responseText = await boundedText(response);
      let parsed: unknown;
      try {
        parsed = JSON.parse(responseText);
      } catch {
        throw rejected("not_json");
      }
      const result = schema.safeParse(parsed);
      if (!result.success) throw rejected("wrong_shape");
      return result.data;
    } catch (error) {
      const normalized = classify(error, signal);
      if (normalized.code === "timeout" && attempt < 2) continue;
      normalized.attempts ??= attempt + 1;
      throw normalized;
    }
  }
  const exhausted = new ProviderError("unavailable");
  exhausted.attempts = attempt;
  throw exhausted;
}
export function normalizeStreamError(error: unknown, signal?: AbortSignal): ProviderError {
  return classify(error, signal);
}
/**
 * Aborts an LLM stream when the caller cancels, when the first or next event takes longer than
 * stepMs, or when the whole stream exceeds deadlineMs. `expired` tells timeouts from cancellation.
 */
export function streamWatchdog(stepMs: number, deadlineMs: number, signal?: AbortSignal) {
  const controller = new AbortController();
  let expired = false;
  const expire = () => {
    expired = true;
    controller.abort(new DOMException("Provider stream timed out", "TimeoutError"));
  };
  const cancel = () => controller.abort(signal?.reason);
  let idle = setTimeout(expire, stepMs);
  const total = setTimeout(expire, deadlineMs);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  return {
    signal: controller.signal,
    get expired() {
      return expired && !signal?.aborted;
    },
    touch() {
      clearTimeout(idle);
      if (!controller.signal.aborted) idle = setTimeout(expire, stepMs);
    },
    dispose() {
      clearTimeout(idle);
      clearTimeout(total);
      signal?.removeEventListener("abort", cancel);
    },
  };
}
export async function* boundedStream(source: AsyncIterable<string>, signal?: AbortSignal) {
  let length = 0;
  try {
    for await (const chunk of source) {
      if (signal?.aborted) throw new ProviderError("cancelled");
      length += chunk.length;
      if (length > 4000) throw new ProviderError("output_limit");
      yield chunk;
    }
    if (signal?.aborted) throw new ProviderError("cancelled");
    if (length === 0) throw new ProviderError("invalid_response");
  } catch (error) {
    throw classify(error, signal);
  }
}
