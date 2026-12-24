import { createSecretKey, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChatModelConfig,
  EncryptedSecretBroker,
  InMemorySecretVault,
  SecretValue,
  chatModelFor,
  type SecretScope,
} from "./index";
import { createWorld } from "./integration/world";

afterEach(() => vi.unstubAllGlobals());

const HELLO = [{ role: "user" as const, text: "안녕" }];

/** Answers every request with these events, cut into pieces of a few bytes. */
function provider(...events: unknown[]) {
  const bytes = new TextEncoder().encode(events.map((e) => `event: x\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join(""));
  const answer = vi.fn(async (_url: string, _init: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    });
    return new Response(body);
  });
  vi.stubGlobal("fetch", answer);
  return answer;
}

async function setup(config: unknown, saved: { origin: string; scope: SecretScope } | undefined) {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const owner = await world.actor("user", "owner", { deviceId: "phone" });
  const key = createSecretKey(randomBytes(32));
  const secrets = new EncryptedSecretBroker({
    vault: new InMemorySecretVault(), keys: { currentId: "k", get: () => key }, sessions: world.store, clock: world.clock,
  });
  if (saved) {
    await secrets.store({ ownerId: "owner", ref: "key", origins: [saved.origin], scope: saved.scope, value: new SecretValue("sk-1") }, owner);
  }
  const model = chatModelFor(ChatModelConfig.parse(config), secrets, owner);
  return async () => {
    let text = "";
    for await (const piece of model.stream(HELLO, new AbortController().signal)) text += String(piece);
    return text;
  };
}

const ANTHROPIC = { provider: "anthropic", model: "claude-opus-5-6", keyRef: "key" };
const ANTHROPIC_KEY = { origin: "https://api.anthropic.com", scope: { tools: ["anthropic"], actions: ["model.call" as const] } };
const says = (text: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text } });
const stops = (stop_reason: string) => ({ type: "message_delta", delta: { stop_reason } });

describe("a chat model of a provider", () => {
  it("reads Anthropic's stream, leaves the thinking out and sends the key there only", async () => {
    const thinking = { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hidden" } };
    const answer = provider({ type: "message_start" }, thinking, says("안녕"), says("하세요"), stops("end_turn"));
    expect(await (await setup(ANTHROPIC, ANTHROPIC_KEY))()).toBe("안녕하세요");
    const [url, init] = answer.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init).toMatchObject({ redirect: "error", headers: { "x-api-key": "sk-1" } });
    expect(String(init.body)).not.toContain("sk-1");
  });

  it("asks nobody when the key is missing or was not saved for this", async () => {
    const answer = provider(says("x"), stops("end_turn"));
    const browserOnly = { ...ANTHROPIC_KEY, scope: { tools: ["anthropic"], actions: ["browser.fill_credential" as const] } };
    for (const saved of [undefined, browserOnly, { ...ANTHROPIC_KEY, origin: "https://example.com" }]) {
      await expect((await setup(ANTHROPIC, saved))()).rejects.toThrow("the model was not reached");
    }
    expect(answer).not.toHaveBeenCalled();
  });

  it("does not take an answer that was cut off for a whole one", async () => {
    provider(says("반"), stops("max_tokens"));
    await expect((await setup(ANTHROPIC, ANTHROPIC_KEY))()).rejects.toThrow("cut off");
    provider(says("반"));
    await expect((await setup(ANTHROPIC, ANTHROPIC_KEY))()).rejects.toThrow("cut off");
  });

  it("asks a local model without a key", async () => {
    const piece = (content: string | null, finish_reason: string | null) => ({ choices: [{ delta: { content }, finish_reason }] });
    const answer = provider(piece("안", null), piece("녕", null), piece(null, "stop"));
    const local = { provider: "local", model: "llama", baseUrl: "http://127.0.0.1:11434/v1/" };
    expect(await (await setup(local, undefined))()).toBe("안녕");
    const [url, init] = answer.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(init.headers).not.toHaveProperty("authorization");
  });

  it("does not repeat what a provider says about a failure", async () => {
    vi.stubGlobal("fetch", async () => new Response("bad key sk-1", { status: 401 }));
    const failure = await (await setup(ANTHROPIC, ANTHROPIC_KEY))().catch(String);
    expect(failure).toContain("401");
    expect(failure).not.toContain("sk-1");
  });
});
