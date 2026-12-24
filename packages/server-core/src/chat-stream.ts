import { z } from "zod";
import { MAX_ACTION_TEXT } from "./actions";
import type { RefusalCode } from "./commands";
import { callerFault, recordRefusal } from "./dispatch";
import type { CommandContext } from "./engine";
import type { SessionStore } from "./ports";
import { SessionState } from "./state";

/** From the moment a person sends a message until they see the first of the answer. */
export const FIRST_TOKEN_TARGET_MS = 1_000;
/** How long a model may stay silent, before the first token and between two of them. */
export const CHAT_SILENCE_MS = 30_000;
export const MAX_CHAT_REPLY = 100_000;

export const ChatMessages = z
  .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(MAX_ACTION_TEXT) }).strict())
  .min(1)
  .max(200);
export type ChatMessages = z.infer<typeof ChatMessages>;

/**
 * Whatever writes the answer. It yields text for the person to read, in pieces, and never its
 * reasoning. The pieces are `unknown` because they come from outside; `streamChat` checks them.
 */
export interface ChatModel {
  stream(messages: ChatMessages, signal: AbortSignal): AsyncIterable<unknown>;
}

export type ChatEvent =
  | { type: "token"; text: string }
  | { type: "done"; firstTokenMs: number; withinTarget: boolean }
  /** decided before the model was asked, and on the session's record */
  | { type: "refused"; code: RefusalCode }
  /** a fixed word, because a provider's own error may quote what was sent to it */
  | { type: "failed"; reason: "silent" | "empty" | "unreadable" | "too_long" | "model_error" };

export type ChatDeps = {
  store: SessionStore;
  model: ChatModel;
  silenceMs?: number;
  /** The reader is gone. It ends the stream at once, also while the model is being waited for. */
  signal?: AbortSignal;
  /** milliseconds that only go forward */
  now?: () => number;
};

/** Whether this is the owner of a session that is ready. Plain code, and no model is asked. */
export async function ownerFault(store: SessionStore, sessionId: string, context: CommandContext): Promise<RefusalCode | undefined> {
  const fault = await callerFault(context, sessionId);
  if (fault) return fault;
  const loaded = await store.load(sessionId);
  if (!loaded) return "session_not_found";
  const { session } = SessionState.parse(loaded);
  if (session.id !== sessionId) return "session_not_found";
  if (context.actor.kind !== "user") return "actor_not_allowed";
  if (context.actor.id !== session.ownerId) return "not_owner";
  if (session.status === "stopped") return "session_stopped";
  return session.status === "ready" ? undefined : "session_not_ready";
}

/**
 * Answer a message piece by piece. Every stream ends in exactly one `done`, `refused` or `failed`,
 * unless the reader stops first, which stops the model too. A reader that may leave between two
 * tokens has to say so through `signal`: a generator that is waiting cannot be ended from outside.
 *
 * An answer is text and can do nothing. Whatever a model wants done still has to be submitted as a
 * task, through `dispatch` with its rules and approvals. There is no way from here to there.
 */
export async function* streamChat(
  deps: ChatDeps,
  sessionId: string,
  messages: unknown,
  context: CommandContext,
): AsyncGenerator<ChatEvent, void, undefined> {
  const { store, model, silenceMs = CHAT_SILENCE_MS, now = () => performance.now() } = deps;
  const askedAt = now();

  const parsed = ChatMessages.safeParse(messages);
  let refusal: RefusalCode | undefined;
  try {
    refusal = (await ownerFault(store, sessionId, context)) ?? (parsed.success ? undefined : "invalid_command");
    if (refusal) await recordRefusal(store, sessionId, refusal, { command: "chat" }, context);
  } catch {
    refusal ??= "check_failed";
  }
  if (refusal || !parsed.success) {
    yield { type: "refused", code: refusal ?? "invalid_command" };
    return;
  }

  const abort = new AbortController();
  const leave = () => abort.abort();
  if (deps.signal?.aborted) return;
  deps.signal?.addEventListener("abort", leave, { once: true });
  let deadline = performance.now() + silenceMs;
  let pieces: AsyncIterator<unknown> | undefined;
  let firstTokenMs: number | undefined;
  let length = 0;
  let end: ChatEvent | undefined;
  try {
    while (!end) {
      let text: string;
      try {
        pieces ??= model.stream(parsed.data, abort.signal)[Symbol.asyncIterator]();
        const next = await orSilence(pieces.next(), deadline - performance.now(), abort.signal);
        if (abort.signal.aborted) return;
        if (next === undefined) {
          end = { type: "failed", reason: "silent" };
          break;
        }
        if (next.done) {
          end =
            firstTokenMs === undefined
              ? { type: "failed", reason: "empty" }
              : { type: "done", firstTokenMs, withinTarget: firstTokenMs <= FIRST_TOKEN_TARGET_MS };
          break;
        }
        const piece = z.string().safeParse(next.value);
        if (!piece.success) {
          end = { type: "failed", reason: "unreadable" };
          break;
        }
        text = piece.data;
      } catch {
        if (abort.signal.aborted) return;
        end = { type: "failed", reason: "model_error" };
        break;
      }
      if (text === "") {
        // saying nothing is silence too, however often it is said
        if (performance.now() >= deadline) end = { type: "failed", reason: "silent" };
        continue;
      }
      length += text.length;
      if (length > MAX_CHAT_REPLY) {
        end = { type: "failed", reason: "too_long" };
        break;
      }
      firstTokenMs ??= now() - askedAt;
      yield { type: "token", text };
      // from here and not from the last piece, because a slow reader is not a silent model
      deadline = performance.now() + silenceMs;
    }
    if (end) yield end;
  } finally {
    deps.signal?.removeEventListener("abort", leave);
    abort.abort();
    // not waited for: a model that hangs would hold up the reader as well
    void Promise.resolve(pieces?.return?.()).catch(() => undefined);
  }
}

/** Undefined when nothing came in time, or before `signal`. */
async function orSilence<T>(next: Promise<T>, ms: number, signal: AbortSignal): Promise<T | undefined> {
  let giveUp = () => {};
  const silence = new Promise<undefined>((resolve) => {
    giveUp = () => resolve(undefined);
  });
  const timer = setTimeout(giveUp, ms);
  signal.addEventListener("abort", giveUp, { once: true });
  try {
    return await Promise.race([next, silence]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", giveUp);
  }
}

/** For a server without a model: the same answer for the same message, word by word. */
export class MockChatModel implements ChatModel {
  async *stream(messages: ChatMessages): AsyncGenerator<string> {
    const asked = messages.at(-1)?.text ?? "";
    yield* `No model is connected. You said: ${asked.slice(0, 200)}`.split(/(?<= )/);
  }
}
