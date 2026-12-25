import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { createPersistence, type Persistence } from "@particle/persistence";
import { describeProviders } from "@particle/intelligence";
import { createEventBus, type EventBus } from "@particle/event-bus";
import type { IngestResult } from "@particle/runtime-core";
import { SessionRuntime } from "./runtime";
import { EventDropped } from "./queue";
import { SIM_EVENTS, simEvent, buildSimEvent, IngestWait, SessionId, MAX_IDENTIFIER, MAX_FAILURE_MESSAGE } from "@particle/contracts";

/**
 * What comes back out of the channel: the loop's answer, or nothing at all when the event had
 * already been folded and the second copy was let go.
 */
export type Folded = IngestResult | undefined;

export type BuildResult = { app: FastifyInstance; runtime: SessionRuntime; persistence: Persistence; bus: EventBus<Folded> };
/** A channel for the tests to drive directly; everything else takes the one the environment says. */
export type BuildOptions = { bus?: EventBus<Folded> };

function isoNow(): string {
  return new Date().toISOString();
}

/**
 * What to answer when an ingest fails. A malformed event is the caller's to fix, so it is told
 * which fields were wrong and why. Anything else — storage down, a bug — is ours: the caller gets
 * a 500 and nothing about our insides, since those messages carry hostnames, ports and query text.
 *
 * It used to hand back the validator's own message, and that message quotes the value it refused.
 * So a two-hundred-kilobyte field came back as a four-hundred-kilobyte error, control characters
 * and all: the failure path answered a bad request by repeating it, larger. What a caller needs in
 * order to fix an event is where it was wrong and what was expected there — never its own content
 * read back to it.
 */
type ZodIssue = { path?: unknown[]; code?: string; expected?: string };
export function ingestFailure(err: unknown): { code: number; body: { error: string } } {
  // A runtime that is behind is not a runtime that broke. 500 tells a sensor nothing it can act
  // on; 503 says the loop is full, which is the one thing that would make it ease off.
  if (err instanceof EventDropped) return { code: 503, body: { error: "the session queue is full" } };
  const name = (err as { name?: string })?.name;
  if (name !== "ZodError") return { code: 500, body: { error: "internal error" } };
  const issues = (err as { issues?: ZodIssue[] }).issues ?? [];
  const said = issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => {
    const where = (issue.path ?? []).map((p) => String(p)).join(".").slice(0, MAX_IDENTIFIER) || "(event)";
    const why = typeof issue.expected === "string" ? `expected ${issue.expected.slice(0, MAX_IDENTIFIER)}` : String(issue.code ?? "invalid");
    return `${where}: ${why}`;
  });
  if (!said.length) return { code: 400, body: { error: "the event did not match the schema" } };
  const more = issues.length > said.length ? ` (and ${issues.length - said.length} more)` : "";
  return { code: 400, body: { error: `${said.join("; ")}${more}`.slice(0, MAX_FAILURE_MESSAGE) } };
}

/** Enough for a caller to see the shape of what is wrong without reading a wall of them. */
const MAX_REPORTED_ISSUES = 10;

/**
 * Did the caller say it is not waiting? A query string is outside data like any other, so it is
 * parsed rather than read: a spelling nobody defined is refused to the caller's face instead of
 * being treated as "wait", which is how somebody writing `wait=false` would have gone on holding
 * the connection open and never found out why.
 */
export function wantsAsync(query: unknown): boolean {
  return IngestWait.parse(query ?? {}).wait === "0";
}

/**
 * A session name arriving in a URL never passes through an event schema, so this is where it is
 * held to the same rule the schema holds it to — one hook rather than a check at each of the
 * dozen routes that take one, so a route added later cannot forget it.
 *
 * Refusing is not extra caution: a name that could never have been created has no belief, trail or
 * snapshot to read, and one carrying control characters was being written into the world state a
 * body draws and into every log line and trace that names the session.
 *
 * Every `:id` this server routes on is a session name; the approval routes use `:aid` and the
 * autonomy route `:level`, and neither is one. The answer says nothing about what was sent.
 */
export function badSessionParam(params: unknown): boolean {
  const id = (params as { id?: unknown } | null)?.id;
  return id !== undefined && !SessionId.safeParse(id).success;
}

/**
 * What to answer a caller whose event was handed to a broker.
 *
 * There is no world state to send: the loop that will run it may be in another process, and an
 * empty one would be read as "nothing is wrong with this session". So the answer says what became
 * of the event and where it went, and the body learns what happened when the runtime that
 * consumed it broadcasts the change.
 */
function handedOver(eventId: string, via: string, topic: string): { accepted: true; eventId: string; deliveredTo: string; topic: string } {
  return { accepted: true, eventId, deliveredTo: via, topic };
}

/**
 * What to answer a caller whose event this runtime had already folded.
 *
 * There is no result to hand back: the loop ran this event the first time it arrived and the
 * second copy was let go rather than counted again. Answering with the state of the session
 * instead would read like a second fold that happened to change nothing.
 */
function alreadyFolded(eventId: string): { accepted: true; eventId: string; duplicate: true } {
  return { accepted: true, eventId, duplicate: true };
}

/** The name in a Host header or a setting, without its port and spelled one way; nothing if it is not one. */
function hostName(value: string): string | undefined {
  // a URL would read these as a path, a query or a login, and find a different name behind them
  if (!value || /[\s/\\?#@*%]/.test(value)) return undefined;
  try {
    return new URL(`http://${value}`).hostname;
  } catch {
    return undefined;
  }
}

/**
 * The names this runtime answers to.
 *
 * A page can point its own name at 127.0.0.1. Its reads are then same-origin and carry no Origin
 * for the list below to refuse, and without a token nothing else stood in the way. What such a
 * request cannot hide is the name it was sent to.
 *
 * A setting that is not a host stops the start: skipped, it would look like a host that was let in.
 */
function hostCheck(env: NodeJS.ProcessEnv, origins: Iterable<string>): (host: string | undefined) => boolean {
  const names = new Set(["localhost", "[::1]"]);
  for (const origin of origins) if (URL.canParse(origin)) names.add(new URL(origin).hostname);
  for (const entry of (env.DM_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const name = hostName(entry);
    if (!name) throw new Error(`DM_ALLOWED_HOSTS: ${JSON.stringify(entry)} is not a host name`);
    names.add(name);
  }
  return (host) => {
    const name = hostName(host ?? "");
    return name !== undefined && (names.has(name) || /^127(\.\d+){3}$/.test(name));
  };
}

export async function buildServer(options: BuildOptions = {}): Promise<BuildResult> {
  // The router refuses a path parameter longer than this before any handler sees it. Left at the
  // framework default it was a hundred, below what a session name may be — so a session that could
  // be created could not be read back, and the answer for one too long came from Fastify rather
  // than from the rule. One limit, named once.
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: MAX_IDENTIFIER } });
  const persistence = await createPersistence(process.env.DATABASE_URL);
  const runtime = new SessionRuntime(isoNow, persistence.events, persistence.snapshots);
  // Events reach the loop through a channel rather than through a call. By default the channel is
  // nothing at all — the publisher calls the loop — and with DM_EVENT_BUS=kafka the same two ends
  // are a producer and a consumer. Created before anything is served: asking for a broker that is
  // not there has to be a runtime that did not start, not one that is quietly running without it.
  const bus =
    options.bus ??
    // Everything the channel cannot carry is handed back through these, and until they were
    // wired to something they were three ways of losing a message without a trace.
    (await createEventBus<Folded>(process.env, {
      onRefused: (refusal) => runtime.noteChannel("topic_message_refused", { ...refusal }),
      onFailed: (failure) => runtime.noteChannel("consumed_event_failed", { ...failure }),
      onGroupUnchecked: (unchecked) => runtime.noteChannel("consumer_group_unchecked", { ...unchecked }),
    }));
  await bus.subscribe((event) => runtime.fold(event));
  app.addHook("onClose", async () => {
    await bus.close();
    await persistence.close();
  });

  // Browser access is allow-listed: the body (web) and the extension. Any other page's fetch gets
  // no CORS grant AND an explicit 403 on writes, so a random site cannot inject events into your
  // runtime. Non-browser clients (agent, curl) carry no Origin and are governed by the token.
  const allowedOrigins = new Set(
    (process.env.DM_ALLOWED_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000").split(",").map((s) => s.trim()).filter(Boolean),
  );
  const originAllowed = (o: string | undefined): boolean => !!o && (allowedOrigins.has(o) || o.startsWith("chrome-extension://"));
  const hostAllowed = hostCheck(process.env, allowedOrigins);
  const token = process.env.DM_INGEST_TOKEN;
  app.addHook("onRequest", async (req, reply) => {
    if (!hostAllowed(req.headers.host)) return reply.code(403).send({ error: "host not allowed" });
    const origin = req.headers.origin;
    if (originAllowed(origin)) {
      reply.header("access-control-allow-origin", origin!);
      reply.header("vary", "origin");
    }
    reply.header("access-control-allow-headers", "content-type, x-particle-token");
    reply.header("access-control-allow-methods", "GET,POST,OPTIONS");
    // MUST return the reply to short-circuit the OPTIONS lifecycle (else double-send error).
    if (req.method === "OPTIONS") return reply.code(204).send();
    // A browser page that is not the body/extension gets nothing — reads included (WebSocket
    // upgrades are not covered by CORS, and world state lists every host you visited).
    if (origin && !originAllowed(origin)) return reply.code(403).send({ error: "origin not allowed" });
    // Shared secret (when configured) guards every read and write except the health probe.
    // WebSocket clients cannot set headers → `?token=` is accepted for the upgrade.
    if (token && req.url !== "/health") {
      // ?token= only for the WS upgrade (browsers cannot set headers there); everything else uses the header
      const q = req.url.startsWith("/ws/") ? new URL(req.url, "http://local").searchParams.get("token") : null;
      if (req.headers["x-particle-token"] !== token && q !== token) return reply.code(401).send({ error: "token required" });
    }
  });

  // Never leak internal/DB error messages; map validation to 400, everything else to 500.
  app.setErrorHandler((err, _req, reply) => {
    const e = err as { name?: string; statusCode?: number };
    if (e.name === "ZodError" || e.statusCode === 400) {
      reply.code(400).send({ error: "invalid request" });
      return;
    }
    reply.code(e.statusCode && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500)
      .send({ error: "internal error" });
  });

  // The default 404 body echoes the path and names the framework; say only what happened.
  app.setNotFoundHandler((_req, reply) => {
    reply.code(404).send({ error: "not found" });
  });

  await app.register(websocket);

  app.addHook("preHandler", async (req, reply) => {
    if (badSessionParam(req.params)) {
      reply.code(400);
      return reply.send({ error: "not a session name" });
    }
  });

  // The queue is in here because a runtime that is dropping events is still "ok" by every other
  // measure it reports: the process is up, the database answers, and part of what happened to
  // somebody never reached their body. A probe that cannot see that is a probe that reassures.
  app.get("/health", async () => ({
    ok: true,
    events: runtime.store.count(),
    backend: persistence.backend,
    queue: { waiting: runtime.queues.waiting(), dropped: runtime.queues.dropped(), queueMax: runtime.queues.limit },
  }));

  app.get("/api/brain", async () => ({ providers: await describeProviders(process.env) }));

  app.get("/api/autonomy", async () => ({ level: runtime.getAutonomy() }));
  app.post<{ Params: { level: string } }>("/api/autonomy/:level", async (req, reply) => {
    const n = Number(req.params.level);
    if (![0, 1, 2, 3, 4].includes(n)) { reply.code(400); return { error: "level must be 0-4" }; }
    runtime.setAutonomy(n as 0 | 1 | 2 | 3 | 4);
    return { level: n };
  });

  app.post("/api/events", async (req, reply) => {
    try {
      const letGo = wantsAsync(req.query);
      // Validated before anything is queued: a caller that is not waiting for the loop still has
      // to hear that what it sent was malformed, since nothing else will ever tell it.
      const event = runtime.parse(req.body);
      if (letGo) {
        // Nobody is left to hand a failure to, so it goes to the runtime's own log.
        void bus.publish(event).catch((err: unknown) => runtime.noteUndelivered(event, err));
        reply.code(202);
        // With a broker in the middle the event is not in this runtime's lane, so this runtime's
        // losses say nothing about it; what the sender is told instead is where it went.
        if (bus.via !== "inproc") return { accepted: true, eventId: event.id, deliveredTo: bus.via };
        // The acknowledgement is the only thing that still travels back to a sender that no
        // longer waits, so what this session has LOST rides on it. Read after the event is
        // queued, because queueing it is what may have pushed an older one out.
        return { accepted: true, eventId: event.id, dropped: runtime.queues.droppedFor(event.sessionId) };
      }
      const delivery = await bus.publish(event);
      if (!delivery.handled) {
        reply.code(202);
        return handedOver(event.id, delivery.via, delivery.topic);
      }
      const result = delivery.result;
      if (!result) return alreadyFolded(event.id);
      return { event, worldState: result.worldState, morph: result.morph, decision: result.decision, deliberated: result.deliberated, pendingApprovals: result.pendingApprovals, patternSuggestions: result.patternSuggestions, learned: result.learned, retryAfterMs: result.retryAfterMs };
    } catch (err) {
      const { code, body } = ingestFailure(err);
      reply.code(code);
      return body;
    }
  });

  // multi-session view: what THIS runtime currently senses, per session (shape only, read-only)
  app.get("/api/sessions", async () => ({ sessions: runtime.core.listSessions() }));

  app.get<{ Params: { id: string } }>("/api/sessions/:id/state", async (req) => runtime.peekWorld(req.params.id));
  // Read from the log that outlives the process, not from this run's mirror. The mirror is empty
  // at startup, so a restarted runtime answered for every session it had ever served with an empty
  // trail while the rows sat in the database — and the trail is what a person opens to find out
  // why their body changed. With no DATABASE_URL both are the same in-memory log anyway.
  app.get<{ Params: { id: string } }>("/api/sessions/:id/events", async (req) => ({ events: await persistence.events.listBySession(req.params.id) }));
  app.get<{ Params: { id: string } }>("/api/sessions/:id/ui", async (req) => runtime.peekUI(req.params.id));
  app.get<{ Params: { id: string } }>("/api/sessions/:id/decisions", async (req) => ({ audit: runtime.audit.list(req.params.id) }));
  app.get<{ Params: { id: string } }>("/api/sessions/:id/traces", async (req) => ({ traces: runtime.traces.list(req.params.id) }));
  app.get<{ Params: { id: string } }>("/api/sessions/:id/approvals", async (req) => ({
    approvals: runtime.core.approvalsFor(req.params.id), // by the session on the record, not by its id
  }));
  app.get<{ Params: { id: string } }>("/api/sessions/:id/snapshots", async (req) => ({ snapshots: await persistence.snapshots.list(req.params.id) }));

  app.get("/api/sim", async () => ({
    events: SIM_EVENTS.map((s) => ({ key: s.key, label: s.label, type: s.type })),
  }));

  app.post<{ Params: { id: string; key: string } }>("/api/sim/:id/:key", async (req, reply) => {
    const spec = simEvent(req.params.key);
    if (!spec) {
      reply.code(404);
      return { error: `unknown sim event: ${String(req.params.key).slice(0, 40)}` };
    }
    try {
      const event = runtime.parse(buildSimEvent(spec, req.params.id, crypto.randomUUID(), isoNow()));
      const delivery = await bus.publish(event);
      if (!delivery.handled) {
        reply.code(202);
        return handedOver(event.id, delivery.via, delivery.topic);
      }
      const result = delivery.result;
      if (!result) return alreadyFolded(event.id);
      return { event, worldState: result.worldState, morph: result.morph, deliberated: result.deliberated, pendingApprovals: result.pendingApprovals, patternSuggestions: result.patternSuggestions, learned: result.learned, retryAfterMs: result.retryAfterMs };
    } catch (err) {
      // The same answer the events route gives. Without this a simulated event that the loop let
      // go came back as a 500 that blames the server, for the one failure that means the opposite.
      const { code, body } = ingestFailure(err);
      reply.code(code);
      return body;
    }
  });

  app.post<{ Params: { id: string }; Body: { componentId?: unknown; learn?: unknown } | null }>("/api/morph/:id/undo", async (req) => {
    // attribution travels with the gesture: which card was dismissed, and whether it should teach
    const body = (req.body ?? {}) as { componentId?: unknown; learn?: unknown };
    const blueprint = runtime.undo(req.params.id, {
      componentId: typeof body.componentId === "string" ? body.componentId : undefined,
      learn: typeof body.learn === "boolean" ? body.learn : undefined,
    });
    return { undone: !!blueprint, blueprint };
  });

  app.post<{ Params: { id: string } }>("/api/morph/:id/redo", async (req) => {
    const blueprint = runtime.redo(req.params.id);
    return { redone: !!blueprint, blueprint };
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/resume", async (req) => {
    const blueprint = await runtime.resume(req.params.id);
    return { resumed: !!blueprint, blueprint };
  });

  app.post<{ Params: { aid: string } }>("/api/approvals/:aid/approve", async (req, reply) => {
    const outcome = await runtime.approve(req.params.aid);
    if (!outcome) { reply.code(404); return { error: "not found or already decided" }; }
    return { approved: true, capabilityId: outcome.capabilityId, result: outcome.result };
  });
  app.post<{ Params: { aid: string } }>("/api/approvals/:aid/reject", async (req, reply) => {
    const r = runtime.reject(req.params.aid);
    if (!r) { reply.code(404); return { error: "not found" }; }
    return r;
  });

  app.get<{ Params: { id: string } }>("/ws/sessions/:id", { websocket: true }, (socket, req) => {
    const sessionId = req.params.id;
    socket.send(JSON.stringify({ kind: "world_state_changed", sessionId, worldState: runtime.peekWorld(sessionId) }));
    const off = runtime.onMessage((msg) => {
      if (msg.sessionId === sessionId) {
        try { socket.send(JSON.stringify(msg)); } catch { /* closing */ }
      }
    });
    socket.on("close", off);
  });

  return { app, runtime, persistence, bus };
}
