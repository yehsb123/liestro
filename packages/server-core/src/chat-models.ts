import { z } from "zod";
import { Identifier } from "@particle/contracts";
import { MockChatModel, type ChatMessages, type ChatModel } from "./chat-stream";
import type { ModelKeyLender, SecretValue } from "./secrets";
import type { Actor } from "./state";

const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const OPENAI_URL = "https://api.openai.com/v1";
const MAX_TOKENS = 16_000;
/** One event of a stream is a few hundred bytes. Past this it is not a stream any more. */
const MAX_EVENT = 1_000_000;

const BaseUrl = z
  .string()
  .url()
  .refine((raw) => /^https?:$/.test(new URL(raw).protocol) && !new URL(raw).username, { message: "must be a plain http(s) address" })
  .transform((raw) => raw.replace(/\/+$/, ""));

/** Which model answers. `keyRef` names a secret; the key itself is never part of a configuration. */
export const ChatModelConfig = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("mock") }).strict(),
  z.object({ provider: z.literal("anthropic"), model: Identifier, keyRef: Identifier }).strict(),
  z.object({ provider: z.literal("openai"), model: Identifier, keyRef: Identifier }).strict(),
  /** anything that speaks OpenAI's chat completions, such as Ollama or vLLM; usually without a key */
  z.object({ provider: z.literal("local"), model: Identifier, baseUrl: BaseUrl, keyRef: Identifier.optional() }).strict(),
]);
export type ChatModelConfig = z.infer<typeof ChatModelConfig>;

/** Starts a request, with the key if there is one. The key is not needed any more once it answered. */
type Send = (request: (key: SecretValue | undefined) => Promise<Response>) => Promise<Response>;

/** The model for one person, asked with a key of their own. */
export function chatModelFor(config: ChatModelConfig, keys: ModelKeyLender, owner: Actor): ChatModel {
  if (config.provider === "mock") return new MockChatModel();
  const { provider: tool, keyRef: ref } = config;
  const url = config.provider === "anthropic" ? ANTHROPIC_ORIGIN : config.provider === "openai" ? OPENAI_URL : config.baseUrl;
  const send: Send = async (request) => {
    if (ref === undefined) return request(undefined);
    let response: Response | undefined;
    const used = await keys.lendModelKey({ ownerId: owner.id, ref, origin: new URL(url).origin, tool }, owner, async (key) => {
      response = await request(key);
      return true;
    });
    if (!used.ok || !response) throw new Error(`the model was not reached: ${used.ok ? "no answer" : used.code}`);
    return response;
  };
  return config.provider === "anthropic" ? new AnthropicChat(config.model, send) : new OpenAIChat(config.model, url, send);
}

/** No redirect is followed: it could carry the key to another address. */
function post(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
}

class AnthropicChat implements ChatModel {
  constructor(
    private readonly model: string,
    private readonly send: Send,
  ) {}

  async *stream(messages: ChatMessages, signal: AbortSignal): AsyncGenerator<string> {
    const body = {
      model: this.model,
      max_tokens: MAX_TOKENS,
      stream: true,
      messages: messages.map(({ role, text }) => ({ role, content: text })),
    };
    const response = await this.send((key) =>
      post(`${ANTHROPIC_ORIGIN}/v1/messages`, { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key.reveal() } : {}) }, body, signal),
    );
    let stopped: unknown;
    for await (const event of events(response)) {
      if (event.type === "error") throw new Error("the model stopped with an error");
      if (event.type === "message_delta") stopped = event.delta?.stop_reason ?? stopped;
      // a thinking block has deltas of another type, and they are not passed on
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta") yield textOf(event.delta.text);
    }
    if (stopped !== "end_turn" && stopped !== "stop_sequence") throw new Error("the answer was cut off");
  }
}

class OpenAIChat implements ChatModel {
  constructor(
    private readonly model: string,
    private readonly baseUrl: string,
    private readonly send: Send,
  ) {}

  async *stream(messages: ChatMessages, signal: AbortSignal): AsyncGenerator<string> {
    const body = { model: this.model, stream: true, messages: messages.map(({ role, text }) => ({ role, content: text })) };
    const response = await this.send((key) =>
      post(`${this.baseUrl}/chat/completions`, key ? { authorization: `Bearer ${key.reveal()}` } : {}, body, signal),
    );
    let stopped: unknown;
    for await (const event of events(response)) {
      if (event.error !== undefined && event.error !== null) throw new Error("the model stopped with an error");
      const choice = event.choices?.[0];
      if (choice?.delta?.content) yield textOf(choice.delta.content);
      stopped = choice?.finish_reason ?? stopped;
    }
    if (stopped !== "stop") throw new Error("the answer was cut off");
  }
}

/** The few fields that are read, of either provider. Everything else a provider sends is dropped. */
const StreamEvent = z.object({
  type: z.string().optional(),
  delta: z.object({ type: z.string().optional(), text: z.unknown(), stop_reason: z.unknown() }).nullish(),
  error: z.unknown(),
  choices: z
    .array(z.object({ delta: z.object({ content: z.unknown() }).nullish(), finish_reason: z.unknown() }))
    .nullish(),
});

function textOf(value: unknown): string {
  if (typeof value !== "string") throw new Error("the model sent something other than text");
  return value;
}

/** The events of a stream, one by one as they arrive. The provider's own error text is not repeated. */
async function* events(response: Response): AsyncGenerator<z.infer<typeof StreamEvent>> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`the model answered with ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let held = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      held += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = held.split(/\r?\n/);
      // the last piece may be half a line, unless nothing follows
      held = done ? "" : (lines.pop() ?? "");
      if (held.length > MAX_EVENT) throw new Error("the model sent an event that is too long");
      // both providers put each event's data on one line
      for (const line of lines) {
        const data = /^data: ?(.*)$/.exec(line)?.[1];
        if (!data || data === "[DONE]") continue;
        yield StreamEvent.parse(JSON.parse(data));
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
