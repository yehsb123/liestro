import { createSecretKey, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DesktopSharing,
  EncryptedSecretBroker,
  InMemorySecretVault,
  MockChatModel,
  MockPlanner,
  authenticate,
  createApiHandler,
  createNoticeHub,
  createPairings,
  encodeCredential,
  revokeAccess,
  signIdentity,
  vapidKey,
  withNotices,
  WebPush,
  type ApiDeps,
  type PushSubscriptionRecord,
  type Schedule,
  type SessionView,
} from "./index";
import { createWorld } from "./integration/world";
import { allowTestDoubles } from "./test-doubles";

// real identities over a real socket; nothing is executed
beforeAll(() => allowTestDoubles(false));
afterAll(() => allowTestDoubles(true));

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

async function setup(confirmPresence?: () => Promise<boolean>, more: Partial<ApiDeps> = {}) {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const newKey = () => createSecretKey(randomBytes(32));
  const keys = { user: newKey(), agent: newKey(), system: newKey(), worker: newKey() };
  const { clock, ledger } = world;
  const notices = createNoticeHub();
  const sessions = withNotices(world.store, notices);
  const system = () => world.actor("system", "server");
  const pairings = createPairings({ keys, clock });
  const vaultKey = newKey();
  const schedules = new Map<string, Schedule>();
  const kicked: string[] = [];
  const said: string[] = [];

  const handler = createApiHandler({
    sessions,
    authenticate: (credential) => authenticate(credential, { keys, isRevoked: (_id, subjects) => ledger.isRevoked(subjects) }, clock()),
    system,
    agentFor: (sessionId, id) => world.actor("agent", id, { sessionId }),
    clock,
    kick: (sessionId) => void kicked.push(sessionId),
    chatModel: () => new MockChatModel(),
    planner: () => new MockPlanner(),
    schedules: {
      put: async (id, schedule) => void schedules.set(id, schedule),
      list: async () => [...schedules.values()],
      delete: async (id) => schedules.delete(id),
    },
    secrets: new EncryptedSecretBroker({
      vault: new InMemorySecretVault(), keys: { currentId: "k", get: () => vaultKey }, sessions, clock, authority: world.authority,
    }),
    sharing: new DesktopSharing({ store: sessions, system, clock }),
    pairings,
    notices,
    readOutput: async () => undefined,
    spaceUrl: ({ name }) => `http://spaces.test/${name}`,
    revoke: async (subject, by) => revokeAccess({ ledger, sessions, system: await system(), clock }, subject, by),
    confirmPresence,
    say: (line) => void said.push(line),
    ...more,
  });
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const as = (credential: string | undefined) => {
    const call = (method: string, path: string, body?: unknown, signal?: AbortSignal) =>
      fetch(base + path, {
        method,
        signal,
        headers: {
          ...(credential ? { authorization: `Bearer ${credential}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return {
      call,
      /** the status and what was answered */
      ask: async (method: string, path: string, body?: unknown) => {
        const response = await call(method, path, body);
        return { status: response.status, body: (await response.json()) as any };
      },
    };
  };
  const owner = as(encodeCredential(pairings.renew("owner", "phone")));
  const stranger = as(encodeCredential(pairings.renew("stranger", "phone-2")));
  return { base, keys, clock, as, owner, stranger, pairings, kicked, said };
}

const DELETE = { action: { kind: "file.delete", path: "a.txt" }, reasonSummary: "The file is not needed." };

describe("the way in over HTTP", () => {
  it("lets in people with a credential, and nobody else", async () => {
    const { as, keys, clock, owner } = await setup();
    expect(await as(undefined).ask("GET", "/v1/sessions")).toEqual({ status: 401, body: { code: "unauthenticated" } });
    const issuedAt = clock();
    const expiresAt = new Date(Date.parse(issuedAt) + 60_000).toISOString();
    const agent = signIdentity({ kind: "agent", id: "a", sessionId: "s", credentialId: randomUUID(), issuedAt, expiresAt }, keys);
    expect((await as(encodeCredential(agent)).ask("GET", "/v1/sessions")).status).toBe(403);
    expect(await owner.ask("GET", "/v1/sessions")).toEqual({ status: 200, body: [] });
  });

  it("makes a phone a device once for each code, until it is withdrawn", async () => {
    const { as, owner } = await setup();
    const { body: offer } = await owner.ask("POST", "/v1/devices", {});
    const nobody = as(undefined);
    const paired = await nobody.ask("POST", "/v1/pair", { code: offer.code });
    expect(paired.status).toBe(201);
    expect((await nobody.ask("POST", "/v1/pair", { code: offer.code })).status).toBe(403);

    const phone = as(paired.body.credential);
    expect((await phone.ask("GET", "/v1/sessions")).status).toBe(200);
    expect((await owner.ask("POST", `/v1/devices/${paired.body.deviceId}/revoke`)).status).toBe(200);
    expect(await phone.ask("GET", "/v1/sessions")).toEqual({ status: 401, body: { code: "unauthenticated" } });
    expect((await phone.ask("POST", "/v1/renew")).status).toBe(401);
  });

  it("holds a risky task until its owner approves it", async () => {
    const { owner, kicked } = await setup();
    expect((await owner.ask("POST", "/v1/sessions", { sessionId: "s" })).status).toBe(201);
    const submitted = await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "t", ...DELETE });
    const view = submitted.body as SessionView;
    expect(view.approvals).toMatchObject([{ taskId: "t", risk: "destructive", reasonSummary: DELETE.reasonSummary }]);
    expect(view.tasks).toMatchObject([{ id: "t", status: "awaiting_approval", canCancel: true }]);

    const approved = await owner.ask("POST", "/v1/sessions/s/tasks/t/approve", {});
    expect(approved.body.approvals).toEqual([]);
    expect(approved.body.tasks[0].status).toBe("queued");
    expect(kicked).toContain("s");
    expect(await owner.ask("POST", "/v1/sessions/s/tasks/t/approve", {})).toEqual({ status: 409, body: { code: "approval_not_pending" } });
  });

  it("approves nothing for a device that is not in its owner's hands", async () => {
    const { owner } = await setup(async () => false);
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "t", ...DELETE });
    expect((await owner.ask("POST", "/v1/sessions/s/tasks/t/approve", {})).status).toBe(403);
    expect((await owner.ask("GET", "/v1/sessions/s")).body.tasks[0].status).toBe("awaiting_approval");
  });

  it("answers a stranger the same for a session of somebody else and for none", async () => {
    const { owner, stranger } = await setup();
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "t", ...DELETE });
    for (const [method, path, body] of [
      ["GET", "", undefined],
      ["GET", "/audit", undefined],
      ["GET", "/tasks/t/output", undefined],
      ["POST", "/tasks/t/approve", {}],
      ["POST", "/agents", { goals: ["x"] }],
      ["POST", "/desktop", { sdp: "v=0", input: true }],
    ] as const) {
      const theirs = await stranger.ask(method, `/v1/sessions/s${path}`, body);
      expect(theirs, path).toEqual({ status: 404, body: { code: "session_not_found" } });
      expect(await stranger.ask(method, `/v1/sessions/none${path}`, body), path).toEqual(theirs);
    }
    expect((await stranger.ask("GET", "/v1/sessions")).body).toEqual([]);
  });

  it("streams an answer as events", async () => {
    const { owner } = await setup();
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const response = await owner.call("POST", "/v1/sessions/s/chat", { messages: [{ role: "user", text: "안녕" }] });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    const events = [...text.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data ?? ""));
    expect(events.flatMap((e) => (e.type === "token" ? [e.text] : [])).join("")).toContain("안녕");
    expect(events.at(-1).type).toBe("done");
  });

  it("tells the owner that something waits for them, and not what", async () => {
    const { owner } = await setup();
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const leave = new AbortController();
    const response = await owner.call("GET", "/v1/events", undefined, leave.signal);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let heard = decoder.decode((await reader.read()).value, { stream: true });
    await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "t", ...DELETE });
    while (!heard.includes("approval_needed")) heard += decoder.decode((await reader.read()).value, { stream: true });
    expect(heard).not.toContain("a.txt");
    leave.abort();
  });

  it("starts an agent for each goal", async () => {
    const { owner } = await setup();
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const { body } = await owner.ask("POST", "/v1/sessions/s/agents", { goals: ["회의", "점심"] });
    expect(body).toMatchObject([{ tasks: [{ status: "queued" }] }, { tasks: [{ status: "queued" }] }]);
    expect(new Set(body.map((a: { agentId: string }) => a.agentId)).size).toBe(2);
  });

  it("takes a secret and never gives it back", async () => {
    const { owner, stranger } = await setup();
    const secret = { ref: "github", origins: ["https://api.github.com"], value: "very-secret" };
    const stored = await owner.ask("POST", "/v1/secrets", secret);
    expect(stored.status).toBe(201);
    const listed = await owner.ask("GET", "/v1/secrets");
    expect(listed.body).toMatchObject([{ ref: "github" }]);
    expect(JSON.stringify([stored, listed])).not.toContain("very-secret");
    expect((await stranger.ask("GET", "/v1/secrets")).body).toEqual([]);
  });

  it("turns away what it cannot read, and does not repeat it", async () => {
    const { base, owner, pairings, said } = await setup();
    const authorization = `Bearer ${encodeCredential(pairings.renew("owner", "phone"))}`;
    const send = (type: string, body: string) =>
      fetch(`${base}/v1/sessions`, { method: "POST", headers: { authorization, "content-type": type }, body });
    expect((await send("text/plain", "{}")).status).toBe(415);
    expect((await send("application/json", "{")).status).toBe(400);
    expect((await send("application/json", `"${"x".repeat(1_100_000)}"`)).status).toBe(413);
    expect(await owner.ask("POST", "/v1/sessions", { ownerId: "else" })).toEqual({ status: 400, body: { code: "invalid_command" } });
    expect((await owner.ask("GET", "/v1/nothing")).status).toBe(404);
    expect(said).toEqual([]);
  });

  it("serves the phone's page with a policy that runs its own script only", async () => {
    const { base } = await setup();
    const response = await fetch(`${base}/`);
    const nonce = /script-src 'nonce-([^']+)'/.exec(response.headers.get("content-security-policy") ?? "")?.[1];
    expect(nonce).toBeTruthy();
    const page = await response.text();
    const script = /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(page);
    expect(script?.[1]).toBe(nonce);
    // only parsed, to find a broken escape in the template it comes from
    expect(() => new Function(script?.[2] ?? "(")).not.toThrow();
  });

  it("lets a cache keep the static files, and nothing that is about somebody", async () => {
    const { base, owner } = await setup();
    const kept = async (path: string) => (await fetch(base + path)).headers.get("cache-control");
    const page = await (await fetch(`${base}/`)).text();
    const css = /href="(\/assets\/phone\.[0-9a-f]{16}\.css)"/.exec(page)?.[1] ?? "";
    expect(await kept(css)).toBe("public, max-age=31536000, immutable");
    expect(await kept("/sw.js")).toBe("no-cache");
    expect(await kept("/manifest.webmanifest")).toBe("no-cache");
    for (const path of ["/", "/health", "/assets/gone.css", "/v1/sessions"]) expect(await kept(path), path).toBe("no-store");
    expect((await owner.call("GET", "/v1/sessions")).headers.get("cache-control")).toBe("no-store");

    const worker = await (await fetch(`${base}/sw.js`)).text();
    expect(() => new Function(worker)).not.toThrow();
  });

  it("takes the static files from a CDN, and still nothing else", async () => {
    const { base } = await setup(undefined, { assetUrl: "https://cdn.example" });
    const response = await fetch(`${base}/`);
    expect(await response.text()).toMatch(/href="https:\/\/cdn\.example\/assets\/phone\.[0-9a-f]{16}\.css" integrity="sha256-/);
    const policy = response.headers.get("content-security-policy") ?? "";
    expect(policy).toContain("img-src https://cdn.example;");
    expect(policy).toContain("worker-src 'self'");
    expect(/script-src ([^;]*)/.exec(policy)?.[1]).not.toContain("cdn");
  });

  it("keeps the address of a device that wants to be woken, until it is withdrawn", async () => {
    const endpoint = "https://fcm.googleapis.com/fcm/send/abc";
    const off = await setup();
    expect((await off.owner.ask("GET", "/v1/push")).body).toEqual({ publicKey: null });
    expect((await off.owner.ask("POST", "/v1/push", { endpoint })).status).toBe(409);

    const held = new Map<string, PushSubscriptionRecord>();
    const key = vapidKey("11".repeat(32));
    const push = new WebPush({
      store: { put: async (id, record) => void held.set(id, record), list: async () => [...held.values()], delete: async (id) => held.delete(id) },
      key, contact: "mailto:ops@example.com", isWithdrawn: async () => false, clock: off.clock, say: () => undefined,
      send: async () => 201,
    });
    const { owner, as } = await setup(undefined, { push });
    expect((await as(undefined).ask("GET", "/v1/push")).status).toBe(401);
    expect((await owner.ask("GET", "/v1/push")).body).toEqual({ publicKey: key.publicKey });
    expect((await owner.ask("POST", "/v1/push", { endpoint: "https://127.0.0.1/x" })).status).toBe(400);
    expect((await owner.ask("POST", "/v1/push", { endpoint })).status).toBe(200);
    expect([...held.values()]).toMatchObject([{ ownerId: "owner", deviceId: "phone", endpoint }]);
    await owner.ask("POST", "/v1/devices/phone/revoke");
    expect(held.size).toBe(0);
  });
});
