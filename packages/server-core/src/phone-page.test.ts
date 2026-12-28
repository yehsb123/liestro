import { describe, expect, it } from "vitest";
import { phoneFiles, phonePage } from "./index";

/** As much of an element as the page's script touches. What it looks like is not tested here. */
class FakeElement {
  hidden = false;
  textContent = "";
  value = "";
  children: unknown[] = [];
  onclick?: () => void;
  onchange?: (event: unknown) => void;
  onsubmit?: (event: unknown) => void;
  append(...more: unknown[]) { this.children.push(...more); }
  replaceChildren(...all: unknown[]) { this.children = all; }
  querySelectorAll() { return []; }
  reset() {}
}

type Answer = { status?: number; body: unknown };
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((done) => setImmediate(done));
};
const events = (...told: { type: string }[]) => told.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

/** The page's own script, run against `answer`, which stands in for the server. */
async function openPage(answer: (request: string, body: any, credential: string) => Answer | Promise<Answer> | undefined, credential?: string) {
  const html = phonePage("n", phoneFiles());
  const elements = new Map<string, any>();
  for (const [tag, id] of html.matchAll(/<\w+ [^>]*?id="(\w+)"[^>]*>/g)) {
    elements.set(id!, Object.assign(new FakeElement(), { hidden: / hidden/.test(tag) }));
  }
  elements.get("hosts").hosts = new FakeElement();
  const storage = new Map<string, string>(credential ? [["liestro.credential", credential]] : []);
  const asked: { request: string; body: any }[] = [];
  let intervals = 0;
  const session = (id: string) => ({ id, status: "ready", autonomyLevel: 2 });
  const sessions = ["one"];
  const usual = (request: string): Answer => {
    // no two credentials of a server are the same
    if (request === "POST /v1/renew") return { body: { credential: `renewed-${asked.length}`, deviceId: "phone" } };
    if (request === "GET /v1/sessions") return { body: sessions.map(session) };
    if (request === "POST /v1/sessions") return sessions.push("two"), { body: { session: session("two") } };
    if (/^GET \/v1\/sessions\/\w+$/.test(request)) return { body: { session: session("x"), approvals: [], tasks: [] } };
    if (request === "GET /v1/connections") return { body: { gmail: { available: false, connected: false } } };
    if (request === "GET /v1/presence") return { body: null };
    if (request.endsWith("/egress")) return { body: { hosts: [], connections: [] } };
    return { body: request === "GET /v1/push" ? { publicKey: null } : [] };
  };
  const world = {
    document: { getElementById: (id: string) => elements.get(id), createElement: () => new FakeElement(), activeElement: null },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
    fetch: async (path: string, { method, headers, body }: { method: string; headers: Record<string, string>; body?: string }) => {
      const request = `${method} ${path}`;
      const sent = body === undefined ? undefined : JSON.parse(body);
      asked.push({ request, body: sent });
      if (request === "GET /v1/events") return new Response(new ReadableStream());
      const { status = 200, body: told } = (await answer(request, sent, headers.authorization!.slice(7))) ?? usual(request);
      return new Response(typeof told === "string" ? told : JSON.stringify(told), { status });
    },
    location: { hash: "", origin: "https://liestro.example" },
    navigator: { userAgent: "iPhone" },
    window: {},
    Option: class extends FakeElement { constructor(readonly text: string, override readonly value: string) { super(); } },
    setInterval: () => (intervals += 1),
  };
  const script = /<script nonce="n">([\s\S]*)<\/script>/.exec(html)![1]!;
  new Function(...Object.keys(world), script)(...Object.values(world));
  await settle();
  const $ = (id: string) => elements.get(id);
  const submit = async (id: string, fields: Record<string, string>) => {
    const form = Object.assign($(id), Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { value }])));
    form.onsubmit({ preventDefault: () => undefined, target: form });
    await settle();
  };
  return {
    $, submit, asked, intervals: () => intervals,
    click: async (id: string) => ($(id).onclick(), await settle()),
    choose: async (id: string) => ($("sessions").onchange({ target: { value: id } }), await settle()),
    chat: () => $("chat").children.map((line: FakeElement) => line.textContent),
  };
}

const refused = (code: string): Answer => ({ status: 401, body: { code } });
const paired: Answer = { status: 201, body: { credential: "good", deviceId: "phone-2" } };

describe("a phone whose credential is no longer good", () => {
  it.each(["identity_expired", "identity_revoked", "unauthenticated"])("asks for a new pairing code after %s, and goes on with it", async (code) => {
    const page = await openPage((request, _body, credential) => {
      if (request === "POST /v1/pair") return paired;
      return credential === "old" ? refused(code) : undefined;
    }, "old");
    expect([page.$("join").hidden, page.$("app").hidden]).toEqual([false, true]);
    expect(page.$("message").textContent).not.toBe("");

    await page.submit("join", { code: "https://liestro.example/#pair=abc" });
    expect(page.asked.find((a) => a.request === "POST /v1/pair")?.body.code).toBe("abc");
    expect([page.$("join").hidden, page.$("app").hidden]).toEqual([true, false]);
  });

  it("asks for one while it is open too, and then listens and renews once, not twice", async () => {
    let cutOff = false;
    const page = await openPage((request) => {
      if (request === "POST /v1/pair") return (cutOff = false), paired;
      return cutOff ? refused("unauthenticated") : undefined;
    }, "old");
    expect([page.$("join").hidden, page.$("app").hidden]).toEqual([true, false]);
    cutOff = true;
    await page.click("pause");
    expect([page.$("join").hidden, page.$("app").hidden]).toEqual([false, true]);

    await page.submit("join", { code: "abc" });
    expect([page.$("join").hidden, page.$("app").hidden]).toEqual([true, false]);
    expect(page.asked.filter((a) => a.request === "GET /v1/events")).toHaveLength(1);
    expect(page.intervals()).toBe(1);
  });

  it("is not sent back by a late answer to the credential it had before", async () => {
    let answerLate = (_answer: Answer) => {};
    let cutOff = false;
    const page = await openPage((request) => {
      if (request === "POST /v1/pair") return (cutOff = false), paired;
      if (request.endsWith("/pause")) return new Promise((done) => (answerLate = done));
      return cutOff ? refused("unauthenticated") : undefined;
    }, "old");
    await page.click("pause");
    cutOff = true;
    await page.click("resume");
    await page.submit("join", { code: "abc" });
    answerLate(refused("unauthenticated"));
    await settle();
    expect([page.$("join").hidden, page.$("app").hidden]).toEqual([true, false]);
  });

  it("keeps the page as it is when a request fails for another reason", async () => {
    const page = await openPage((request) => (request.endsWith("/pause") ? { status: 503, body: { code: "check_failed" } } : undefined), "old");
    await page.click("pause");
    expect([page.$("join").hidden, page.$("app").hidden]).toEqual([true, false]);
  });
});

/** Every word that is shown in an element, whatever it is nested in. */
const words = (node: any): string => [node.textContent, ...node.children.map(words)].filter(Boolean).join("\n");

describe("what a card says", () => {
  const element = "e-1";
  const approval = (taskId: string, more: object = {}) => ({
    taskId, action: { kind: "code.run" }, target: "app", risk: "medium", reasonSummary: "because", askedBy: "agent", expiresAt: "2026-12-28T00:15:00.000Z", digest: "d", ...more,
  });
  const shows = (approvals: object[], codings: object[] = [], screenRuns: object[] = []) => openPage((request) => {
    if (request === "GET /v1/sessions/one") return { body: { session: { id: "one", status: "ready", autonomyLevel: 2 }, approvals, tasks: [] } };
    if (request === "GET /v1/sessions/one/screen-runs") return { body: screenRuns };
    return request === "GET /v1/sessions/one/coding" ? { body: codings } : undefined;
  }, "good");

  it("names a password field, however the page writes the type", async () => {
    const seen = { kind: "field", label: "PIN", page: "https://example.com/", readAt: "2026-12-28T00:00:00.000Z" };
    for (const [type, isSecret] of [["password", true], ["PASSWORD", true], ["text", false], [undefined, false]] as const) {
      const page = await shows([approval("t", { action: { kind: "browser.fill", element, text: "x" }, seen: { ...seen, type } })]);
      expect(words(page.$("approvals")).includes("비밀번호 칸"), String(type)).toBe(isSecret);
    }
  });

  it("does not say that code runs while a person has not agreed to it", async () => {
    const run = { id: "r1", goal: "Add.", folder: "app", round: 2, files: [], broken: [], unchecked: [], canContinue: false, canCancel: true, executed: false };
    const title = async (status: string, ...waiting: string[]) =>
      (await shows(waiting.map((id) => approval(id)), [{ ...run, status }])).$("codings").children[0].children[0].textContent;
    expect(await title("running", "code-r1-2-run")).toBe("실행 승인 대기 · Add.");
    expect(await title("running")).toBe("코드 실행 중 · Add.");
    expect(await title("checking", "code-r1-2-check")).toBe("문법 검사 승인 대기 · Add.");
    expect(await title("checking")).toBe("문법 검사 중 · Add.");
    expect(await title("writing", "code-r1-2-w2")).toBe("파일 저장 승인 대기 · Add.");
    expect(await title("writing")).toBe("파일 저장 중 · Add.");
    // what waits belongs to another run, or to another round
    expect(await title("running", "code-r2-2-run", "code-r1-1-run", "code-r1-20-run", "t")).toBe("코드 실행 중 · Add.");
  });

  it("does not say that a page is acted on while a person has not agreed to it", async () => {
    const run = { id: "r1", goal: "Order.", step: 2, moves: [], canContinue: false, canCancel: true };
    const title = async (status: string, ...waiting: string[]) =>
      (await shows(waiting.map((id) => approval(id)), [], [{ ...run, status }])).$("screenRuns").children[0].children[0].textContent;
    expect(await title("acting", "screen-r1-2-act")).toBe("페이지 조작 승인 대기 · Order.");
    expect(await title("acting")).toBe("페이지 조작 중 · Order.");
    expect(await title("reading", "screen-r1-2-read")).toBe("페이지 읽기 승인 대기 · Order.");
    expect(await title("reading")).toBe("페이지 읽는 중 · Order.");
    expect(await title("acting", "screen-r2-2-act", "screen-r1-1-act", "code-r1-2-run")).toBe("페이지 조작 중 · Order.");
  });
});

describe("what is said in a session", () => {
  const reply = (text: string): Answer => ({ body: events({ type: "token", text } as { type: string }, { type: "done" }) });
  const said = (page: Awaited<ReturnType<typeof openPage>>) => page.asked.filter((a) => a.request.endsWith("/chat")).at(-1);

  it("is not sent to the model of a new session, and is still there on the way back", async () => {
    const page = await openPage((request) => (request.endsWith("/chat") ? reply("answer") : undefined), "good");
    await page.submit("ask", { text: "secret of one" });
    await page.click("new");
    expect(page.chat()).toEqual([]);
    await page.submit("ask", { text: "hello two" });
    expect(said(page)).toEqual({ request: "POST /v1/sessions/two/chat", body: { messages: [{ role: "user", text: "hello two" }] } });

    await page.choose("one");
    expect(page.chat()).toEqual(["secret of one", "answer"]);
    await page.submit("ask", { text: "and now" });
    expect(said(page)?.body.messages.map((m: { text: string }) => m.text)).toEqual(["secret of one", "answer", "and now"]);
  });

  it("stays in its session when the answer comes after another one was opened", async () => {
    let finish = (_answer: Answer) => {};
    const page = await openPage((request) => {
      if (request === "POST /v1/sessions/one/chat") return new Promise((done) => (finish = done));
      return request.endsWith("/chat") ? reply("from two") : undefined;
    }, "good");
    await page.submit("ask", { text: "slow question" });
    await page.click("new");
    finish(reply("late answer"));
    await settle();
    expect(page.chat()).toEqual([]);
    await page.submit("ask", { text: "hello two" });
    expect(said(page)?.body.messages).toEqual([{ role: "user", text: "hello two" }]);
    await page.choose("one");
    expect(page.chat()).toEqual(["slow question", "late answer"]);
  });

  it("leaves out what never reached the server from the next question", async () => {
    let down = true;
    const page = await openPage((request) => {
      if (!request.endsWith("/chat")) return undefined;
      return down ? { status: 503, body: { code: "check_failed" } } : { body: events({ type: "done" }) };
    }, "good");
    await page.submit("ask", { text: "lost" });
    down = false;
    await page.submit("ask", { text: "again" });
    const sent = page.asked.filter((a) => a.request.endsWith("/chat")).map((a) => a.body.messages);
    expect(sent[1]).toEqual([{ role: "user", text: "again" }]);
  });
});
