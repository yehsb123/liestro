import { describe, expect, it } from "vitest";
import {
  CHAT_SILENCE_MS,
  InMemorySessionStore,
  MAX_CHAT_REPLY,
  MockChatModel,
  dispatch,
  openSession,
  streamChat,
  type Actor,
  type ChatEvent,
  type ChatModel,
} from "./index";

const at = "2026-12-24T00:00:00.000Z";
const owner: Actor = { kind: "user", id: "owner" };
const HELLO = [{ role: "user", text: "안녕 하세요" }];

/** Yields what it is given and remembers how often it was asked and whether it was told to stop. */
class Scripted implements ChatModel {
  asked = 0;
  signal?: AbortSignal;
  constructor(private readonly pieces: readonly unknown[], private readonly before: () => void = () => undefined) {}
  async *stream(_messages: unknown, signal: AbortSignal) {
    this.asked += 1;
    this.signal = signal;
    for (const piece of this.pieces) {
      this.before();
      if (piece instanceof Error) throw piece;
      if (piece === "hang") await new Promise(() => undefined);
      yield piece;
    }
  }
}

async function setup() {
  const store = new InMemorySessionStore();
  await openSession(store, { sessionId: "s" }, { now: at, actor: owner });
  await dispatch(store, "s", { type: "session.ready" }, { now: at, actor: { kind: "system", id: "runner" } });
  let ms = 0;
  // silence is measured on the real clock, so only a test about silence asks for a short limit
  const chat = async (
    model: ChatModel,
    { actor = owner, messages = HELLO as unknown, sessionId = "s", silenceMs = CHAT_SILENCE_MS } = {},
  ) => {
    const events: ChatEvent[] = [];
    const deps = { store, model, silenceMs, now: () => ms };
    for await (const event of streamChat(deps, sessionId, messages, { now: at, actor })) events.push(event);
    return events;
  };
  return { store, chat, wait: (by: number) => void (ms += by) };
}

describe("a chat stream", () => {
  it("passes tokens on as they come and says how long the first one took", async () => {
    const { chat, wait } = await setup();
    const model = new Scripted(["", "안", "녕"], () => wait(400));
    expect(await chat(model)).toEqual([
      { type: "token", text: "안" },
      { type: "token", text: "녕" },
      { type: "done", firstTokenMs: 800, withinTarget: true },
    ]);
    expect((await chat(new Scripted(["늦음"], () => wait(1_001)))).at(-1)).toEqual({
      type: "done", firstTokenMs: 1_001, withinTarget: false,
    });
  });

  it("works without a model", async () => {
    const { chat } = await setup();
    const events = await chat(new MockChatModel());
    expect(events.length).toBeGreaterThan(3);
    expect(events.flatMap((e) => (e.type === "token" ? [e.text] : [])).join("")).toContain("안녕 하세요");
    expect(events.at(-1)?.type).toBe("done");
  });

  it("asks no model before the caller, the session and the message are in order, and records a refusal", async () => {
    const { store, chat } = await setup();
    const model = new Scripted(["x"]);
    const refused = (code: string) => [{ type: "refused", code }];
    expect(await chat(model, { actor: { kind: "user", id: "stranger" } })).toEqual(refused("not_owner"));
    expect(await chat(model, { actor: { kind: "agent", id: "agent" } })).toEqual(refused("actor_not_allowed"));
    expect(await chat(model, { sessionId: "other" })).toEqual(refused("session_not_found"));
    expect(await chat(model, { messages: [{ role: "system", text: "x" }] })).toEqual(refused("invalid_command"));
    await dispatch(store, "s", { type: "session.pause" }, { now: at, actor: owner });
    expect(await chat(model)).toEqual(refused("session_not_ready"));
    expect(model.asked).toBe(0);
    expect((await store.listAudit("s")).at(-1)).toMatchObject({
      kind: "command.refused", detail: { command: "chat", code: "session_not_ready" },
    });
  });

  it("does nothing for a model that answers with an action instead of text", async () => {
    const { store, chat } = await setup();
    const action = { type: "task.submit", taskId: "t", action: { kind: "file.delete", path: "a" }, reasonSummary: "x" };
    expect(await chat(new Scripted([action]))).toEqual([{ type: "failed", reason: "unreadable" }]);
    await chat(new Scripted([JSON.stringify(action)]));
    expect((await store.load("s"))?.tasks).toEqual([]);
  });

  it.each([
    ["model_error", new Error("key sk-123 was refused")],
    ["silent", "hang"],
    ["too_long", "x".repeat(MAX_CHAT_REPLY)],
  ])("ends with %s and stops the model", async (reason, piece) => {
    const { chat } = await setup();
    const model = new Scripted(["a", piece]);
    expect(await chat(model, { silenceMs: 50 })).toEqual([{ type: "token", text: "a" }, { type: "failed", reason }]);
    expect(model.signal?.aborted).toBe(true);
  });

  it("ends at once when the reader leaves while the model is silent", async () => {
    const { store } = await setup();
    const model = new Scripted(["a", "hang"]);
    const reader = new AbortController();
    const events: ChatEvent[] = [];
    // with the default limit of 30 seconds, so only the signal can end it in time
    for await (const event of streamChat({ store, model, signal: reader.signal }, "s", HELLO, { now: at, actor: owner })) {
      events.push(event);
      setTimeout(() => reader.abort(), 5);
    }
    expect(events).toEqual([{ type: "token", text: "a" }]);
    expect(model.signal?.aborted).toBe(true);
  });

  it("takes a model that only ever says nothing for a silent one", async () => {
    const { chat } = await setup();
    const model: ChatModel = {
      async *stream() {
        for (;;) yield "";
      },
    };
    expect(await chat(model, { silenceMs: 50 })).toEqual([{ type: "failed", reason: "silent" }]);
  });

  it("does not call an empty answer done, and stops the model when the reader leaves", async () => {
    const { store, chat } = await setup();
    expect(await chat(new Scripted([]))).toEqual([{ type: "failed", reason: "empty" }]);
    const model = new Scripted(["a", "b"]);
    for await (const _event of streamChat({ store, model }, "s", HELLO, { now: at, actor: owner })) break;
    expect(model.signal?.aborted).toBe(true);
  });
});
