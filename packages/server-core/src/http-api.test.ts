import { createSecretKey, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DesktopSharing,
  DeviceKeys,
  EncryptedSecretBroker,
  InMemorySecretVault,
  MockChatModel,
  MockCoder,
  MockJudge,
  MockPlanner,
  SecretValue,
  authenticate,
  createApiHandler,
  createNoticeHub,
  createPairings,
  encodeCredential,
  revokeAccess,
  signIdentity,
  subjectKey,
  vapidKey,
  withNotices,
  WebPush,
  type ApiDeps,
  type CodingView,
  type DeviceKeyRecord,
  type DeviceRecord,
  type DeviceView,
  type PushSubscriptionRecord,
  type Schedule,
  type ScreenRunView,
  type SessionView,
} from "./index";
import { createAuthenticator } from "./integration/authenticator";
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

async function setup(confirmPresence: ApiDeps["confirmPresence"] = async () => true, more: Partial<ApiDeps> = {}) {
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
  const devices = new Map<string, DeviceRecord>();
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
    devices: {
      put: async (key, record) => void devices.set(key, record),
      get: async (key) => devices.get(key),
      list: async () => [...devices.values()],
      delete: async (key) => devices.delete(key),
    },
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
  /** A code for one more device, the way the page asks for it. */
  const offer = async (by = owner) => {
    const { body } = await by.ask("POST", "/v1/devices/challenge");
    return by.ask("POST", "/v1/devices", { challenge: body.challenge });
  };
  return { base, keys, clock, as, owner, stranger, pairings, kicked, said, offer, store: world.store };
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
    const { as, owner, offer } = await setup();
    const { code } = (await offer()).body;
    const nobody = as(undefined);
    const paired = await nobody.ask("POST", "/v1/pair", { code });
    expect(paired.status).toBe(201);
    expect((await nobody.ask("POST", "/v1/pair", { code })).status).toBe(403);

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

    const approved = await owner.ask("POST", "/v1/sessions/s/tasks/t/approve", { digest: view.approvals[0]?.digest });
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

  it("approves nothing and adds no device when nobody can check the person", async () => {
    const { owner, offer, store } = await setup(undefined, { confirmPresence: undefined });
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const { body } = await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "t", ...DELETE });
    const refused = { status: 403, body: { code: "presence_required" } };
    const { digest } = body.approvals[0];
    expect(await owner.ask("POST", "/v1/sessions/s/tasks/t/approve", { digest, assertion: "yes" })).toEqual(refused);
    expect((await owner.ask("GET", "/v1/sessions/s")).body.tasks[0].status).toBe("awaiting_approval");
    expect((await store.listAudit("s")).at(-1)).toMatchObject({ kind: "command.refused", detail: { code: "presence_required", taskId: "t" } });

    expect(await owner.ask("POST", "/v1/devices/challenge")).toEqual(refused);
    expect(await offer()).toEqual(refused);
    // saying no needs nobody's proof
    expect((await owner.ask("POST", "/v1/sessions/s/tasks/t/reject", {})).body.tasks[0].status).toBe("rejected");
  });

  it("has the device unlocked for the very question that is open, and takes a yes to no other", async () => {
    const asked: unknown[] = [];
    const { owner } = await setup(async (actor, assertion, challenge) => (asked.push([actor.id, assertion, challenge]), assertion === challenge));
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "t", ...DELETE });
    const { body } = await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "u", ...DELETE, action: { kind: "file.delete", path: "b.txt" } });
    const digestOf = (taskId: string) => (body as SessionView).approvals.find((a) => a.taskId === taskId)!.digest;
    const approve = (digest: string, assertion: string) => owner.ask("POST", "/v1/sessions/s/tasks/t/approve", { digest, assertion });

    expect(await approve(digestOf("u"), digestOf("u"))).toEqual({ status: 409, body: { code: "approval_mismatch" } });
    expect(asked).toEqual([]);
    expect((await approve(digestOf("t"), digestOf("u"))).status).toBe(403);
    expect((await approve(digestOf("t"), digestOf("t"))).status).toBe(200);
    expect(asked.at(-1)).toEqual(["owner", digestOf("t"), digestOf("t")]);
  });

  it("takes a challenge for a new device once, and only from the device it was made for", async () => {
    const { owner, as, pairings } = await setup();
    const tablet = as(encodeCredential(pairings.renew("owner", "tablet")));
    const { challenge } = (await owner.ask("POST", "/v1/devices/challenge")).body;
    expect((await owner.ask("POST", "/v1/devices", {})).status).toBe(403);
    expect((await tablet.ask("POST", "/v1/devices", { challenge })).status).toBe(403);
    expect((await owner.ask("POST", "/v1/devices", { challenge })).status).toBe(201);
    expect((await owner.ask("POST", "/v1/devices", { challenge })).status).toBe(403);
  });

  it("lists a person's devices, and one that is cut off leaves no code behind", async () => {
    const { as, owner, stranger, offer } = await setup();
    await owner.ask("POST", "/v1/renew");
    await stranger.ask("POST", "/v1/renew");
    const nobody = as(undefined);
    const { body: paired } = await nobody.ask("POST", "/v1/pair", { code: (await offer()).body.code, name: "iPhone" });
    const phone = as(paired.credential);
    const listed = (await phone.ask("GET", "/v1/devices")).body as DeviceView[];
    expect(listed).toHaveLength(2);
    expect(listed.find((d) => d.current)).toMatchObject({ deviceId: paired.deviceId, name: "iPhone", expired: false });
    expect(JSON.stringify(listed)).not.toContain(paired.credential);

    // renewing keeps the name
    await phone.ask("POST", "/v1/renew");
    expect(((await phone.ask("GET", "/v1/devices")).body as DeviceView[]).find((d) => d.current)?.name).toBe("iPhone");

    const left = (await offer(phone)).body.code;
    await owner.ask("POST", `/v1/devices/${paired.deviceId}/revoke`);
    expect((await owner.ask("GET", "/v1/devices")).body).toMatchObject([{ deviceId: "phone", current: true }]);
    expect((await nobody.ask("POST", "/v1/pair", { code: left })).status).toBe(403);
  });

  it("keeps a list of hosts for a session, which only its owner sets", async () => {
    const connections = [{ at: "2026-12-25T00:00:00.000Z", sessionId: "s", via: "proxy" as const, host: "example.com", outcome: "allowed" as const }];
    const { owner, stranger } = await setup(undefined, { egress: { list: async () => connections } });
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    expect((await owner.ask("GET", "/v1/sessions/s/egress")).body).toEqual({ hosts: [], connections });
    expect((await owner.ask("POST", "/v1/sessions/s/egress", { hosts: ["Example.com", "*.example.com", "example.com"] })).status).toBe(200);
    expect((await owner.ask("GET", "/v1/sessions/s/egress")).body.hosts).toEqual(["*.example.com", "example.com"]);
    for (const bad of ["*", "*.com", "https://example.com", "10.0.0.1", "db.internal", "localhost", "a b.com"]) {
      expect((await owner.ask("POST", "/v1/sessions/s/egress", { hosts: [bad] })).status, bad).toBe(400);
    }
    expect((await stranger.ask("GET", "/v1/sessions/s/egress")).status).toBe(404);
    expect((await stranger.ask("POST", "/v1/sessions/s/egress", { hosts: [] })).status).toBe(404);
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

  it("streams a stranger the same for a session of somebody else and for none", async () => {
    const { owner, stranger } = await setup();
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const heard = async (id: string) =>
      (await stranger.call("POST", `/v1/sessions/${id}/chat`, { messages: [{ role: "user", text: "hello" }] })).text();
    const theirs = await heard("s");
    expect(theirs).toContain("session_not_found");
    expect(theirs).toBe(await heard("none"));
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

  it("has code written for the owner of a session, and shows the runs to nobody else", async () => {
    const calls: unknown[] = [];
    const view = { id: "r", status: "planning" } as CodingView;
    const answer = async (what: string, ...about: unknown[]) => (calls.push([what, ...about]), { ok: true as const, run: view });
    const coding: ApiDeps["coding"] = {
      runs: {
        start: (id, input, { actor }) => answer("start", id, input, actor.id),
        resume: (id, runId, { actor }) => answer("resume", id, runId, actor.id),
        cancel: async () => ({ ok: false, code: "wrong_task_status" }),
        list: async () => [view],
      },
      coder: () => new MockCoder(),
    };
    const { owner, stranger, kicked } = await setup(undefined, { coding });
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const request = { goal: "Add.", folder: "app" };
    expect(await owner.ask("POST", "/v1/sessions/s/coding", request)).toEqual({ status: 201, body: view });
    expect((await owner.ask("POST", "/v1/sessions/s/coding/r/continue", {})).status).toBe(200);
    expect(calls).toEqual([["start", "s", request, "owner"], ["resume", "s", "r", "owner"]]);
    expect(kicked).toContain("s");
    expect(await owner.ask("POST", "/v1/sessions/s/coding/r/cancel", {})).toEqual({ status: 409, body: { code: "wrong_task_status" } });
    expect((await owner.ask("GET", "/v1/sessions/s/coding")).body).toEqual([view]);
    expect((await stranger.ask("GET", "/v1/sessions/s/coding")).status).toBe(404);

    const without = (await setup()).owner;
    await without.ask("POST", "/v1/sessions", { sessionId: "s" });
    expect((await without.ask("GET", "/v1/sessions/s/coding")).body).toEqual([]);
    expect((await without.ask("POST", "/v1/sessions/s/coding", request)).body).toEqual({ code: "coding_off" });
  });

  it("has a goal worked towards in the browser for the owner of a session, and for nobody else", async () => {
    const calls: unknown[] = [];
    const view = { id: "r", status: "waiting" } as ScreenRunView;
    const answer = async (...about: unknown[]) => (calls.push(about), { ok: true as const, run: view });
    const judge = new MockJudge();
    const screenRuns: ApiDeps["screenRuns"] = {
      runs: {
        start: (id, input, { actor }) => answer("start", id, input, actor.id),
        resume: (id, runId, { actor }, asked) => answer("resume", id, runId, actor.id, asked === judge),
        cancel: async () => ({ ok: false, code: "wrong_task_status" }),
        list: async () => [view],
      },
      judge: () => judge,
    };
    const { owner, stranger, kicked } = await setup(undefined, { screenRuns });
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const path = "/v1/sessions/s/screen-runs";
    const request = { goal: "Look.", url: "https://example.com/" };
    expect(await owner.ask("POST", path, request)).toEqual({ status: 201, body: view });
    expect((await owner.ask("POST", `${path}/r/continue`, {})).status).toBe(200);
    expect(calls).toEqual([["start", "s", request, "owner"], ["resume", "s", "r", "owner", true]]);
    expect(kicked).toContain("s");
    expect(await owner.ask("POST", `${path}/r/cancel`, {})).toEqual({ status: 409, body: { code: "wrong_task_status" } });
    expect((await owner.ask("GET", path)).body).toEqual([view]);
    expect((await stranger.ask("GET", path)).status).toBe(404);

    const without = (await setup()).owner;
    await without.ask("POST", "/v1/sessions", { sessionId: "s" });
    expect((await without.ask("GET", path)).body).toEqual([]);
    expect((await without.ask("POST", path, request)).body).toEqual({ code: "screen_runs_off" });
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

  it("registers a device's lock, approves with it, and forgets it with the device", async () => {
    const at = { origin: "https://liestro.example", rpId: "liestro.example" };
    const lock = createAuthenticator(at);
    const held = new Map<string, DeviceKeyRecord>();
    const pairedAt = new Date().toISOString();
    const keys = new DeviceKeys({
      store: { put: async (key, record) => void held.set(key, record), get: async (key) => held.get(key), delete: async (key) => held.delete(key) },
      devices: { get: async () => ({ ownerId: "owner", deviceId: "phone", pairedAt, renewedAt: pairedAt }) },
      address: at,
      clock: () => new Date().toISOString(),
    });
    const { owner } = await setup(keys.confirm, { deviceKeys: keys });
    expect((await owner.ask("GET", "/v1/presence")).body).toEqual({ rpId: at.rpId, canRegister: true });
    const { challenge } = (await owner.ask("POST", "/v1/presence/challenge", { for: "key" })).body;
    const response = lock.create(challenge);
    expect((await owner.ask("POST", "/v1/presence", { challenge, response })).status).toBe(201);
    expect(await owner.ask("POST", "/v1/presence", { challenge, response })).toEqual({ status: 403, body: { code: "key_refused" } });

    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const { digest } = (await owner.ask("POST", "/v1/sessions/s/tasks", { taskId: "t", ...DELETE })).body.approvals[0];
    const approve = (assertion: unknown) => owner.ask("POST", "/v1/sessions/s/tasks/t/approve", { digest, assertion });
    expect((await approve(lock.get("ab".repeat(32)))).status).toBe(403);
    expect((await approve(lock.get(digest))).body.tasks[0].status).toBe("queued");

    await owner.ask("POST", "/v1/devices/phone/revoke");
    expect(held.size).toBe(0);
  });

  it("offers no lock where there is none", async () => {
    const { owner } = await setup(undefined, { confirmPresence: undefined });
    expect(await owner.ask("GET", "/v1/presence")).toEqual({ status: 200, body: null });
    expect((await owner.ask("POST", "/v1/presence/challenge", { for: "key" })).status).toBe(403);
  });

  it("hands over and erases everything of a person, each only for a proof of its own", async () => {
    const erased: unknown[] = [];
    const data: ApiDeps["data"] = {
      async *export(ownerId) {
        yield { format: "liestro-export-1", ownerId, createdAt: "2026-12-25T00:00:00.000Z" };
        yield { end: true, items: 0, skipped: [] };
      },
      erase: async (...who) => (erased.push(who), true),
    };
    const { owner, stranger } = await setup(async (_actor, assertion, challenge) => assertion === challenge, { data });
    const proof = async (purpose: string, by = owner) => {
      const { challenge } = (await by.ask("POST", "/v1/presence/challenge", { for: purpose })).body;
      return { challenge, assertion: challenge };
    };
    expect((await owner.ask("POST", "/v1/erase", {})).status).toBe(403);
    expect((await owner.ask("POST", "/v1/erase", await proof("export"))).status).toBe(403);
    expect((await owner.ask("POST", "/v1/erase", await proof("erase", stranger))).status).toBe(403);
    expect((await owner.ask("POST", "/v1/export", { ...(await proof("export")), assertion: "yes" })).status).toBe(403);
    expect(erased).toEqual([]);

    const exported = await owner.call("POST", "/v1/export", await proof("export"));
    expect(exported.headers.get("content-disposition")).toContain("attachment");
    const lines = (await exported.text()).trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(lines).toMatchObject([{ ownerId: "owner" }, { end: true }]);
    expect(await owner.ask("POST", "/v1/erase", await proof("erase"))).toEqual({ status: 200, body: { done: true } });
    expect(erased).toEqual([["owner", "phone"]]);

    const without = (await setup()).owner;
    for (const path of ["/v1/export", "/v1/erase"]) expect((await without.ask("POST", path, {})).body).toEqual({ code: "data_off" });
  });

  it("breaks off an export that fails, so that it does not look whole", async () => {
    const data: ApiDeps["data"] = {
      async *export(ownerId) {
        yield { format: "liestro-export-1", ownerId, createdAt: "2026-12-25T00:00:00.000Z" };
        throw new Error("a disk that failed");
      },
      erase: async () => true,
    };
    const { owner } = await setup(undefined, { data });
    const { challenge } = (await owner.ask("POST", "/v1/presence/challenge", { for: "export" })).body;
    await expect(owner.call("POST", "/v1/export", { challenge }).then((r) => r.text())).rejects.toThrow();
  });

  it("signs in to Gmail and keeps what comes back as a secret", async () => {
    const google: ApiDeps["google"] = {
      start: () => "https://accounts.google.com/x",
      finish: async (_actor, { state }) => (state === "good" ? new SecretValue("google-refresh:very-secret") : undefined),
    };
    const { owner, stranger } = await setup(undefined, { google });
    expect((await owner.ask("GET", "/v1/connections")).body).toEqual({ gmail: { available: true, connected: false } });
    expect((await owner.ask("POST", "/v1/connections/gmail", {})).body).toEqual({ url: "https://accounts.google.com/x" });
    expect((await owner.ask("POST", "/v1/connections/gmail/finish", { state: "bad", code: "c" })).status).toBe(403);
    const finished = await owner.ask("POST", "/v1/connections/gmail/finish", { state: "good", code: "c" });
    expect(finished.status).toBe(201);
    expect((await owner.ask("GET", "/v1/connections")).body.gmail.connected).toBe(true);
    expect((await stranger.ask("GET", "/v1/connections")).body.gmail.connected).toBe(false);
    const listed = (await owner.ask("GET", "/v1/secrets")).body;
    expect(listed).toMatchObject([{ ref: "gmail", origins: ["https://gmail.googleapis.com"], scope: { actions: ["connector.call"] } }]);
    expect(JSON.stringify([finished, listed])).not.toContain("very-secret");

    expect((await (await setup()).owner.ask("POST", "/v1/connections/gmail", {})).body).toEqual({ code: "google_off" });
  });

  it("tells the owner whether the audit trail still holds together", async () => {
    const { owner, stranger, store } = await setup();
    await owner.ask("POST", "/v1/sessions", { sessionId: "s" });
    const records = (await store.listAudit("s")).length;
    expect((await owner.ask("GET", "/v1/sessions/s/audit/check")).body).toEqual({ ok: true, records });
    expect((await stranger.ask("GET", "/v1/sessions/s/audit/check")).status).toBe(404);

    const chain = await store.listAuditChain("s");
    chain[1]!.record.kind = "nothing.happened";
    store.listAuditChain = async () => chain;
    expect((await owner.ask("GET", "/v1/sessions/s/audit/check")).body).toEqual({ ok: false, reason: "edited", seq: 2 });
  });
});

describe("a device that is cut off while it registers its lock", () => {
  it("leaves no key behind", async () => {
    const at = { origin: "https://liestro.example", rpId: "liestro.example" };
    const held = new Map<string, DeviceKeyRecord>();
    const pairedAt = new Date().toISOString();
    const keys = new DeviceKeys({
      store: { put: async (key, record) => void held.set(key, record), get: async (key) => held.get(key), delete: async (key) => held.delete(key) },
      devices: { get: async () => ({ ownerId: "owner", deviceId: "phone", pairedAt, renewedAt: pairedAt }) },
      address: at,
      clock: () => new Date().toISOString(),
    });
    let cutOff = async (): Promise<unknown> => undefined;
    const deviceKeys = {
      of: keys.of.bind(keys),
      remove: keys.remove.bind(keys),
      // the key was checked, and the device is cut off before it is saved
      register: async (...asked: Parameters<typeof keys.register>) => (await cutOff(), keys.register(...asked)),
    };
    const { owner, as, pairings } = await setup(keys.confirm, { deviceKeys });
    const tablet = as(encodeCredential(pairings.renew("owner", "tablet")));
    cutOff = () => tablet.ask("POST", "/v1/devices/phone/revoke");
    const { challenge } = (await owner.ask("POST", "/v1/presence/challenge", { for: "key" })).body;
    const answer = await owner.ask("POST", "/v1/presence", { challenge, response: createAuthenticator(at).create(challenge) });
    expect(answer.status).toBe(401);
    expect(held.size).toBe(0);
  });
});

describe("a device that is cut off while it adds another", () => {
  /** `cutOff` is called at the moment the test is about. */
  async function race(when: "unlocking" | "checking") {
    let cutOff = async (): Promise<unknown> => undefined;
    let armed = false;
    const revoked = new Set<string>();
    const { keys, clock, ...made } = await setup(async () => (when === "unlocking" ? await cutOff() : (armed = true), true), {
      authenticate: (credential) => {
        const isRevoked = async (_id: string, subjects: readonly string[]) => {
          const answer = subjects.some((subject) => revoked.has(subject));
          // the ledger has answered, and the device is cut off before the answer arrives
          if (armed) {
            armed = false;
            await cutOff();
          }
          return answer;
        };
        return authenticate(credential, { keys, isRevoked }, clock());
      },
      revoke: async () => (revoked.add(subjectKey({ kind: "device", userId: "owner", deviceId: "phone" })), { ok: true, sessions: [], pending: [] }),
    });
    const tablet = made.as(encodeCredential(made.pairings.renew("owner", "tablet")));
    cutOff = () => tablet.ask("POST", "/v1/devices/phone/revoke");
    return made.offer();
  }

  it.each(["unlocking", "checking"] as const)("gets no code when that happens during %s", async (when) => {
    expect(await race(when)).toEqual({ status: 401, body: { code: "identity_revoked" } });
  });
});
