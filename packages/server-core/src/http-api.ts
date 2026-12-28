import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { AutonomyLevel, Identifier, type RiskLevel } from "@particle/contracts";
import { riskOf, type ServerAction } from "./actions";
import { runAgents, type Planner } from "./agents";
import { streamChat, type ChatModel } from "./chat-stream";
import type { Coder, CodingResult, CodingRuns } from "./coding-runs";
import type { RefusalCode } from "./commands";
import { approvalFor } from "./approval";
import { verifyAuditChain } from "./audit-chain";
import type { DesktopSharing } from "./desktop-share";
import { DeviceName, deviceKey, devicesOf, noteDevice, type DeviceStore } from "./devices";
import { Sha256 } from "./digest";
import { callerFault, dispatch, openSession, recordRefusal } from "./dispatch";
import type { EgressLog } from "./egress-policy";
import { elementOf, elementsSeen, type ElementSeen } from "./element-target";
import { GMAIL_ORIGIN, GMAIL_REF, SignInAnswer, type GoogleSignIn } from "./google-sign-in";
import { isVerifiedOwner, type Authenticated, type SignedIdentity } from "./identity";
import type { NoticeHub } from "./notifications";
import type { ExportLine } from "./owner-data";
import { PAIRING_TTL_MS, type Pairings } from "./pairing";
import { phoneFiles, phonePage } from "./phone-page";
import type { SessionStore } from "./ports";
import { PRESENCE_TTL_MS, createPresenceChallenges, type ConfirmPresence } from "./presence";
import type { RevocationResult } from "./revocation";
import { createSchedule, type ScheduleStore } from "./schedules";
import type { Judge } from "./judge";
import type { ScreenRunResult, ScreenRuns } from "./screen-runs";
import { SecretInfo, SecretValue, type SecretBroker } from "./secrets";
import { spacesOf } from "./space-server";
import { SessionState, isFinished, type Actor, type ServerSession, type TaskStatus } from "./state";
import type { IceServer } from "./desktop-network";
import { PushEndpoint, type WebPush } from "./web-push";
import type { DeviceKeys } from "./webauthn";

const MAX_BODY = 1_000_000;
const HEARTBEAT_MS = 15_000;
/** The newest finished tasks a phone is shown. Everything unfinished is always there. */
const SHOWN_FINISHED = 50;

/** What a phone draws. It is worked out here, so that no client has to know the rules. */
export type SessionView = {
  session: ServerSession;
  /** cards to answer, the one that lapses first at the top */
  approvals: {
    taskId: string; action: ServerAction; target: string; risk: RiskLevel; reasonSummary: string; askedBy: string; expiresAt: string;
    /** names exactly this question. A yes has to send it back, and the person's device has to sign it. */
    digest: string;
    /** The element the action is for, as the browser read it. Null when that is not known, missing when there is none. */
    seen?: ElementSeen | null;
  }[];
  tasks: {
    id: string; action: ServerAction; risk: RiskLevel; status: TaskStatus; reasonSummary: string; askedBy: string;
    updatedAt: string; hasOutput: boolean; canCancel: boolean; failure?: string; outcomeUnknown?: true;
  }[];
};

export function sessionView(state: SessionState): SessionView {
  const open = state.tasks.filter((t) => !isFinished(t.status));
  const finished = state.tasks
    .filter((t) => isFinished(t.status))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, SHOWN_FINISHED);
  return {
    session: state.session,
    approvals: state.approvals
      .filter((a) => a.status === "pending")
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
      .flatMap(({ taskId, action, target, risk, expiresAt, digest }) => {
        const task = state.tasks.find((t) => t.id === taskId);
        return task ? [{ taskId, action, target, risk, expiresAt, digest, reasonSummary: task.reasonSummary, askedBy: task.submittedBy.id }] : [];
      }),
    tasks: [...open, ...finished].map((t) => ({
      id: t.id,
      action: t.action,
      risk: riskOf(t.action),
      status: t.status,
      reasonSummary: t.reasonSummary,
      askedBy: t.submittedBy.id,
      updatedAt: t.updatedAt,
      hasOutput: t.outputRef !== undefined,
      canCancel: !isFinished(t.status),
      ...(t.failure !== undefined ? { failure: t.failure } : {}),
      ...(t.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
    })),
  };
}

/** The same with what each approval would press or fill in, looked up in what the browser has read. */
export async function sessionViewWithElements(state: SessionState, readOutput: ApiDeps["readOutput"]): Promise<SessionView> {
  const view = sessionView(state);
  const ids = view.approvals.flatMap(({ action }) => elementOf(action) ?? []);
  const seen = await elementsSeen(state, ids, readOutput);
  const approvals = view.approvals.map((approval) => {
    const id = elementOf(approval.action);
    return id === undefined ? approval : { ...approval, seen: seen.get(id) ?? null };
  });
  return { ...view, approvals };
}

export type ApiDeps = {
  sessions: SessionStore;
  authenticate: (credential: unknown) => Promise<Authenticated>;
  system: () => Promise<Actor>;
  agentFor: (sessionId: string, agentId: string) => Promise<Actor>;
  clock: () => string;
  /** called after anything that may have queued work */
  kick: (sessionId: string) => void;
  /** both are made for one person, because the key they are asked with belongs to that person */
  chatModel: (owner: Actor) => ChatModel;
  planner: (owner: Actor) => Planner;
  /** without it nobody is offered to have code written */
  coding?: { runs: Pick<CodingRuns, "start" | "resume" | "cancel" | "list">; coder: (owner: Actor) => Coder };
  /** without it nobody is offered to have a goal worked towards in the browser */
  screenRuns?: { runs: Pick<ScreenRuns, "start" | "resume" | "cancel" | "list">; judge: (owner: Actor) => Judge };
  schedules: ScheduleStore;
  secrets: SecretBroker;
  sharing: DesktopSharing;
  pairings: Pairings;
  devices: DeviceStore;
  /** without it nobody is shown where a session's workers connected to */
  egress?: Pick<EgressLog, "list">;
  notices: NoticeHub;
  readOutput: (sessionId: string, outputRef: string) => Promise<string | undefined>;
  /** the full address of a Space, on its own origin */
  spaceUrl: (space: { sessionId: string; name: string }, preview: boolean) => string;
  revoke: (subject: unknown, by: Actor) => Promise<RevocationResult>;
  /** Asked before every approval and before a new device is let in. Without it both are refused. */
  confirmPresence?: ConfirmPresence;
  /** Where devices register the key that `confirmPresence` checks. Without it the page offers no lock. */
  deviceKeys?: Pick<DeviceKeys, "of" | "register" | "remove">;
  /** without it Gmail can only be used with an access token somebody saves by hand */
  google?: Pick<GoogleSignIn, "start" | "finish">;
  /** Everything about one person at once. Without it a person can neither take it along nor have it erased here. */
  data?: {
    export(ownerId: string): AsyncIterable<ExportLine>;
    /** false when something is left, which the server goes on with by itself */
    erase(ownerId: string, byDeviceId: string | undefined): Promise<boolean>;
  };
  /** without it a notice reaches an open page only, and the page offers nothing else */
  push?: WebPush;
  /** the relays a viewer of a desktop may use; without it, direct connections only */
  iceServers?: (actor: Actor) => IceServer[];
  /** the origin a CDN serves `/assets/` on; without it the page takes them from here */
  assetUrl?: string;
  /** for whoever runs the server; it is never given what a request said */
  say: (line: string) => void;
};

/** How a credential travels: `Authorization: Bearer <this>`. */
export function encodeCredential(credential: SignedIdentity): string {
  return Buffer.from(JSON.stringify(credential), "utf8").toString("base64url");
}

function credentialIn(req: IncomingMessage): unknown {
  const text = /^Bearer ([A-Za-z0-9_-]{1,8000})$/.exec(req.headers.authorization ?? "")?.[1];
  try {
    return text && JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });

const STATUS: Partial<Record<RefusalCode, number>> = {
  invalid_command: 400,
  unauthenticated: 401,
  identity_expired: 401,
  identity_revoked: 401,
  actor_not_allowed: 403,
  presence_required: 403,
  wrong_session: 403,
  session_not_found: 404,
  task_not_found: 404,
  too_many_open_tasks: 429,
  check_failed: 503,
  sandbox_unavailable: 503,
};

/** A stranger is not told which sessions there are. */
const toldOf = (code: RefusalCode): RefusalCode => (code === "not_owner" ? "session_not_found" : code);

function refusal(code: RefusalCode): Reply {
  const told = toldOf(code);
  return { status: STATUS[told] ?? 409, body: { code: told } };
}

const DATA_OFF: Reply = { status: 409, body: { code: "data_off" } };
const CODING_OFF: Reply = { status: 409, body: { code: "coding_off" } };
const SCREEN_RUNS_OFF: Reply = { status: 409, body: { code: "screen_runs_off" } };
const GOOGLE_OFF: Reply = { status: 409, body: { code: "google_off" } };

class BadRequest extends Error {
  constructor(readonly status: number) {
    super("the request cannot be read");
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw new BadRequest(415);
  // said before any of it is read; one that hides its length is cut off below, without an answer
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) throw new BadRequest(413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest(413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest(400);
  }
}

const NewSession = z.object({ sessionId: Identifier.optional(), autonomyLevel: AutonomyLevel.optional() }).strict();
const NewTask = z.object({ taskId: Identifier.optional(), action: z.unknown(), reasonSummary: z.string().optional() }).strict();
const NewSecret = SecretInfo.omit({ ownerId: true, createdAt: true }).extend({ value: z.string().min(1).max(4_000) }).strict();
const Approve = z.object({ digest: Sha256.optional(), assertion: z.unknown() }).strict();
const Unlocked = z.object({ challenge: Sha256.optional(), assertion: z.unknown() }).strict();
/** What a person unlocks their device for, when it is not an approval. A yes to one is none to another. */
const Purpose = z.enum(["key", "export", "erase"]);
const NewKey = z.object({ challenge: Sha256, response: z.unknown() }).strict();
const Pair = z.object({ code: z.string(), name: DeviceName.optional() }).strict();

type Call = {
  actor: Actor;
  req: IncomingMessage;
  res: ServerResponse;
  /** fires when the caller hangs up */
  left: AbortSignal;
  body<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T>;
};
/** Answers with nothing when it has written the response itself. `a` and `b` are the parts of the path. */
type Handler = (call: Call, a: string, b: string) => Promise<Reply | undefined>;

/**
 * The way in over HTTP, as a listener for `node:http`. It says who is calling and passes on what they
 * want; what is allowed is decided behind it. Only people come in here: an agent's or a worker's
 * credential is refused, and nobody can act as the server.
 *
 * It has no TLS. It is meant for loopback, with a private network or a TLS proxy in front. Only what
 * `StaticFiles` answers may be cached on the way; `docs/CDN_AND_PROXY.md` has the rules for both.
 */
export function createApiHandler(deps: ApiDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const files = phoneFiles(deps.assetUrl);
  const { sessions, clock, kick, schedules, secrets, sharing, pairings, devices, notices } = deps;
  const newChallenges = () => createPresenceChallenges(clock);
  const challenges = { device: newChallenges(), key: newChallenges(), export: newChallenges(), erase: newChallenges() };
  const contextOf = ({ actor }: Call) => ({ now: clock(), actor });

  const owned = async ({ actor }: Call, sessionId: string): Promise<SessionState | undefined> => {
    const loaded = await sessions.load(sessionId);
    if (!loaded) return undefined;
    const state = SessionState.parse(loaded);
    return state.session.ownerId === actor.id ? state : undefined;
  };
  const withOwned = async (call: Call, sessionId: string, answer: (state: SessionState) => Promise<Reply> | Reply): Promise<Reply> => {
    const state = await owned(call, sessionId);
    return state ? answer(state) : refusal("session_not_found");
  };
  const viewed = async (state: SessionState): Promise<Reply> => ok(await sessionViewWithElements(state, deps.readOutput));
  const send = async (call: Call, sessionId: string, command: unknown): Promise<Reply> => {
    const saved = await dispatch(sessions, sessionId, command, contextOf(call));
    if (!saved.ok) return refusal(saved.code);
    kick(sessionId);
    return viewed(saved.state);
  };
  /** Only a plain yes counts, and without anybody to ask there is none. */
  const present = async (actor: Actor, assertion: unknown, challenge: string): Promise<boolean> =>
    deps.confirmPresence !== undefined && (await deps.confirmPresence(actor, assertion, challenge)) === true;
  /** The same for something that has no digest: the challenge has to be the one this device got for it. */
  const presentFor = async (call: Call, purpose: "device" | "export" | "erase"): Promise<boolean> => {
    const { challenge, assertion } = await call.body(Unlocked);
    if (challenge === undefined || !challenges[purpose].take(call.actor, challenge)) return false;
    return present(call.actor, assertion, challenge);
  };

  /**
   * A yes to one question. The digest in the request has to be that of the question that is open, the
   * device has to have been unlocked for that digest, and the engine compares it once more as it saves.
   */
  const approve = async (call: Call, sessionId: string, taskId: string, state: SessionState): Promise<Reply> => {
    const approval = approvalFor(state, taskId);
    if (!approval) return refusal(state.tasks.some((t) => t.id === taskId) ? "approval_not_pending" : "task_not_found");
    const refuse = async (code: RefusalCode): Promise<Reply> => {
      await recordRefusal(sessions, sessionId, code, { command: "approval.approve", taskId }, contextOf(call));
      return refusal(code);
    };
    const { digest, assertion } = await call.body(Approve);
    if (approval.status !== "pending") return refuse("approval_not_pending");
    if (digest === undefined) return refuse("presence_required");
    if (digest !== approval.digest) return refuse("approval_mismatch");
    if (!(await present(call.actor, assertion, digest))) return refuse("presence_required");
    return send(call, sessionId, { type: "approval.approve", taskId, digest });
  };
  const runAnswer = (id: string, result: CodingResult | ScreenRunResult, status = 200): Reply => {
    if (!result.ok) return refusal(result.code);
    kick(id);
    return { status, body: result.run };
  };
  const simple = (type: string): Handler => (call, id) => send(call, id, { type });

  const routes: Record<string, Handler> = {
    "GET /v1/sessions": async (call) => {
      const found = await Promise.all((await sessions.list({ ownerId: call.actor.id })).map((id) => owned(call, id)));
      return ok(
        found.flatMap((state) =>
          state ? [{ ...state.session, waiting: state.approvals.filter((a) => a.status === "pending").length }] : [],
        ),
      );
    },
    "POST /v1/sessions": async (call) => {
      const { sessionId = randomUUID(), autonomyLevel } = await call.body(NewSession);
      const opened = await openSession(sessions, { sessionId, autonomyLevel }, contextOf(call));
      if (!opened.ok) return refusal(opened.code);
      // the sandbox makes a session's folders when it needs them, so there is nothing to wait for
      const ready = await dispatch(sessions, sessionId, { type: "session.ready" }, { now: clock(), actor: await deps.system() });
      return ready.ok ? { status: 201, body: sessionView(ready.state) } : refusal(ready.code);
    },
    "GET /v1/sessions/:a": (call, id) => withOwned(call, id, viewed),
    "POST /v1/sessions/:a/pause": simple("session.pause"),
    "POST /v1/sessions/:a/resume": simple("session.resume"),
    "POST /v1/sessions/:a/stop": simple("session.stop"),
    "POST /v1/sessions/:a/autonomy": async (call, id) => {
      const { level } = await call.body(z.object({ level: AutonomyLevel }).strict());
      return send(call, id, { type: "session.set_autonomy", level });
    },
    /** the hosts the session's browser and desktop may reach, and what its workers tried to reach */
    "GET /v1/sessions/:a/egress": (call, id) =>
      withOwned(call, id, async ({ session }) =>
        ok({ hosts: session.allowedHosts ?? [], connections: (await deps.egress?.list(id)) ?? [] }),
      ),
    "POST /v1/sessions/:a/egress": async (call, id) => {
      const { hosts } = await call.body(z.object({ hosts: z.unknown() }).strict());
      return send(call, id, { type: "session.set_hosts", hosts });
    },
    "GET /v1/sessions/:a/audit": (call, id) => withOwned(call, id, async () => ok(await sessions.listAudit(id))),
    /** Whether the records still follow from one another. Someone who wrote all of them anew is not found out by this. */
    "GET /v1/sessions/:a/audit/check": (call, id) =>
      withOwned(call, id, async () => {
        const check = verifyAuditChain(id, await sessions.listAuditChain(id));
        return ok(check.ok ? { ok: true, records: check.head.seq } : { ok: false, reason: check.reason, seq: check.seq });
      }),

    "POST /v1/sessions/:a/tasks": async (call, id) => {
      const { taskId = randomUUID(), action, reasonSummary = "The owner asked for this." } = await call.body(NewTask);
      return send(call, id, { type: "task.submit", taskId, action, reasonSummary });
    },
    "POST /v1/sessions/:a/tasks/:b/approve": (call, id, taskId) =>
      withOwned(call, id, (state) => approve(call, id, taskId, state)),
    "POST /v1/sessions/:a/tasks/:b/reject": (call, id, taskId) => send(call, id, { type: "approval.reject", taskId }),
    "POST /v1/sessions/:a/tasks/:b/cancel": (call, id, taskId) => send(call, id, { type: "task.cancel", taskId }),
    "GET /v1/sessions/:a/tasks/:b/output": (call, id, taskId) =>
      withOwned(call, id, async (state) => {
        const ref = state.tasks.find((t) => t.id === taskId)?.outputRef;
        const text = ref && (await deps.readOutput(id, ref));
        // inside JSON, so that a page or a file somebody else wrote is never shown as a document
        return typeof text === "string" ? ok({ text }) : refusal("task_not_found");
      }),

    "POST /v1/sessions/:a/chat": async (call, id) => {
      const { messages } = await call.body(z.object({ messages: z.unknown() }).strict());
      const write = eventStream(call);
      const chat = { store: sessions, model: deps.chatModel(call.actor), signal: call.left };
      for await (const event of streamChat(chat, id, messages, contextOf(call))) {
        await write(event.type, event.type === "refused" ? { ...event, code: toldOf(event.code) } : event);
      }
      call.res.end();
      return undefined;
    },
    "POST /v1/sessions/:a/agents": async (call, id) => {
      const { goals } = await call.body(z.object({ goals: z.unknown() }).strict());
      const team = { store: sessions, planner: deps.planner(call.actor), agentFor: deps.agentFor, clock };
      const result = await runAgents(team, id, goals, contextOf(call), call.left);
      if (!result.ok) return refusal(result.code);
      kick(id);
      return ok(result.agents);
    },

    "GET /v1/sessions/:a/coding": (call, id) => withOwned(call, id, async () => ok((await deps.coding?.runs.list(id)) ?? [])),
    /** Answers before the code is there: a phone may be put away while a model writes. */
    "POST /v1/sessions/:a/coding": async (call, id) => {
      const input = await call.body(z.unknown());
      if (!deps.coding) return CODING_OFF;
      const { runs, coder } = deps.coding;
      return runAnswer(id, await runs.start(id, input, contextOf(call), coder(call.actor)), 201);
    },
    "POST /v1/sessions/:a/coding/:b/continue": async (call, id, runId) => {
      if (!deps.coding) return CODING_OFF;
      const { runs, coder } = deps.coding;
      return runAnswer(id, await runs.resume(id, runId, contextOf(call), coder(call.actor)));
    },
    "POST /v1/sessions/:a/coding/:b/cancel": async (call, id, runId) =>
      deps.coding ? runAnswer(id, await deps.coding.runs.cancel(id, runId, contextOf(call))) : CODING_OFF,

    "GET /v1/sessions/:a/screen-runs": (call, id) =>
      withOwned(call, id, async () => ok((await deps.screenRuns?.runs.list(id)) ?? [])),
    "POST /v1/sessions/:a/screen-runs": async (call, id) => {
      const input = await call.body(z.unknown());
      return deps.screenRuns ? runAnswer(id, await deps.screenRuns.runs.start(id, input, contextOf(call)), 201) : SCREEN_RUNS_OFF;
    },
    /** Has the page judged, and answers before the judge has. */
    "POST /v1/sessions/:a/screen-runs/:b/continue": async (call, id, runId) => {
      if (!deps.screenRuns) return SCREEN_RUNS_OFF;
      const { runs, judge } = deps.screenRuns;
      return runAnswer(id, await runs.resume(id, runId, contextOf(call), judge(call.actor)));
    },
    "POST /v1/sessions/:a/screen-runs/:b/cancel": async (call, id, runId) =>
      deps.screenRuns ? runAnswer(id, await deps.screenRuns.runs.cancel(id, runId, contextOf(call))) : SCREEN_RUNS_OFF,

    "GET /v1/schedules": async ({ actor }) => ok((await schedules.list()).filter((s) => s.ownerId === actor.id)),
    "POST /v1/sessions/:a/schedules": async (call, id) => {
      const made = await createSchedule({ store: sessions, schedules }, id, await call.body(z.unknown()), contextOf(call));
      return made.ok ? { status: 201, body: made.schedule } : refusal(made.code);
    },
    "DELETE /v1/schedules/:a": async ({ actor }, id) => {
      const held = (await schedules.list()).find((s) => s.id === id && s.ownerId === actor.id);
      return held && (await schedules.delete(id)) ? ok({}) : { status: 404, body: { code: "schedule_not_found" } };
    },

    "GET /v1/sessions/:a/spaces": (call, id) =>
      withOwned(call, id, (state) =>
        ok(
          spacesOf(state).map(({ name, publishedRef }) => ({
            name,
            previewUrl: deps.spaceUrl({ sessionId: id, name }, true),
            ...(publishedRef ? { publicUrl: deps.spaceUrl({ sessionId: id, name }, false) } : {}),
          })),
        ),
      ),

    "POST /v1/sessions/:a/desktop": async (call, id) => {
      const opened = await sharing.open(id, await call.body(z.unknown()), contextOf(call));
      return opened.ok ? ok({ sdp: opened.sdp }) : refusal(opened.code);
    },
    "POST /v1/sessions/:a/desktop/candidates": async (call, id) => {
      const code = await sharing.addCandidate(id, await call.body(z.unknown()), contextOf(call));
      return code ? refusal(code) : ok({});
    },
    // asked before the offer is made, because a browser gathers its candidates through these
    "GET /v1/sessions/:a/desktop/ice": (call, id) =>
      withOwned(call, id, () => ok({ iceServers: deps.iceServers?.(call.actor) ?? [] })),
    "DELETE /v1/sessions/:a/desktop": (call, id) =>
      withOwned(call, id, async () => {
        await sharing.close(id);
        return ok({});
      }),

    "GET /v1/secrets": async ({ actor }) => ok(await secrets.list(actor.id, actor)),
    "POST /v1/secrets": async (call) => {
      const { value, ...info } = await call.body(NewSecret);
      return { status: 201, body: await secrets.store({ ...info, ownerId: call.actor.id, value: new SecretValue(value) }, call.actor) };
    },
    "DELETE /v1/secrets/:a": async ({ actor }, ref) =>
      (await secrets.remove(actor.id, ref, actor)) ? ok({}) : { status: 404, body: { code: "secret_not_found" } },

    "GET /v1/devices": async ({ actor }) => ok(await devicesOf(devices, actor, clock())),
    // a new device has no digest to unlock for, so it gets something to use once
    "POST /v1/devices/challenge": async ({ actor }) =>
      deps.confirmPresence ? ok({ challenge: challenges.device.issue(actor), expiresInMs: PRESENCE_TTL_MS }) : refusal("presence_required"),
    "POST /v1/devices": async (call) => {
      if (!(await presentFor(call, "device"))) return refusal("presence_required");
      // unlocking takes as long as the person does, and the device may have been cut off in the meantime
      const cutOff = await callerFault(contextOf(call), "");
      if (cutOff) return refusal(cutOff);
      const code = pairings.offer(call.actor.id, call.actor.deviceId);
      // or while that answer was on its way, with its codes withdrawn before this one was made
      const late = await callerFault(contextOf(call), "");
      if (late) {
        if (call.actor.deviceId !== undefined) pairings.withdraw(call.actor.id, call.actor.deviceId);
        return refusal(late);
      }
      return { status: 201, body: { code, expiresInMs: PAIRING_TTL_MS } };
    },
    "POST /v1/devices/:a/revoke": async ({ actor }, deviceId) => {
      const result = await deps.revoke({ kind: "device", userId: actor.id, deviceId }, actor);
      if (!result.ok) return refusal(result.code);
      pairings.withdraw(actor.id, deviceId);
      // the access is gone by now; a list that could not be written shows a device too many
      await devices.delete(deviceKey(actor.id, deviceId)).catch(() => deps.say("a withdrawn device is still on the list"));
      // if this fails, it is removed when the next push asks about the device
      await deps.push?.unsubscribe(actor.id, deviceId).catch(() => undefined);
      // a key without its device opens nothing
      await deps.deviceKeys?.remove(actor.id, deviceId).catch(() => deps.say("the key of a withdrawn device is still kept"));
      return ok({ sessions: result.sessions, pending: result.pending });
    },

    /** null when this server cannot check a device's lock */
    "GET /v1/presence": async ({ actor }) => ok((await deps.deviceKeys?.of(actor)) ?? null),
    "POST /v1/presence/challenge": async (call) => {
      const { for: purpose } = await call.body(z.object({ for: Purpose }).strict());
      if (purpose !== "key" && !deps.data) return DATA_OFF;
      if (!(purpose === "key" ? deps.deviceKeys : deps.confirmPresence)) return refusal("presence_required");
      return ok({ challenge: challenges[purpose].issue(call.actor), expiresInMs: PRESENCE_TTL_MS });
    },
    "POST /v1/presence": async (call) => {
      const { challenge, response } = await call.body(NewKey);
      const registered = challenges.key.take(call.actor, challenge) && (await deps.deviceKeys?.register(call.actor, response, challenge));
      if (!registered) return { status: 403, body: { code: "key_refused" } };
      // it may have been cut off, and its key removed, before this one was saved
      const fault = await callerFault(contextOf(call), "");
      if (fault) {
        if (call.actor.deviceId !== undefined) await deps.deviceKeys?.remove(call.actor.id, call.actor.deviceId);
        return refusal(fault);
      }
      return { status: 201, body: {} };
    },

    "GET /v1/connections": async ({ actor }) => {
      const connected = (await secrets.list(actor.id, actor)).some((s) => s.ref === GMAIL_REF && s.origins.includes(GMAIL_ORIGIN));
      return ok({ gmail: { available: deps.google !== undefined, connected } });
    },
    "POST /v1/connections/gmail": async ({ actor }) => (deps.google ? ok({ url: deps.google.start(actor) }) : GOOGLE_OFF),
    /** The page brings back what Google put into its address. It counts only for the device that began. */
    "POST /v1/connections/gmail/finish": async (call) => {
      const answer = await call.body(SignInAnswer);
      if (!deps.google) return GOOGLE_OFF;
      const value = await deps.google.finish(call.actor, answer);
      if (!value) return { status: 403, body: { code: "sign_in_refused" } };
      const scope = { tools: ["connector"], actions: ["connector.call" as const] };
      await secrets.store({ ref: GMAIL_REF, origins: [GMAIL_ORIGIN], scope, ownerId: call.actor.id, value }, call.actor);
      return { status: 201, body: {} };
    },

    /** One JSON value per line. An export that broke off has no last line that says so, and no good end either. */
    "POST /v1/export": async (call) => {
      if (!deps.data) return DATA_OFF;
      if (!(await presentFor(call, "export"))) return refusal("presence_required");
      const { res, left, actor } = call;
      const about = { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": 'attachment; filename="liestro-export.ndjson"' };
      res.writeHead(200, { ...HEADERS, "cache-control": "no-store, no-transform", ...about });
      for await (const line of deps.data.export(actor.id)) {
        if (left.aborted) return undefined;
        if (!res.write(`${JSON.stringify(line)}\n`)) await once(res, "drain", { signal: left }).catch(() => undefined);
      }
      res.end();
      return undefined;
    },
    "POST /v1/erase": async (call) => {
      if (!deps.data) return DATA_OFF;
      if (!(await presentFor(call, "erase"))) return refusal("presence_required");
      const { actor } = call;
      // a code that is still open would let a device in again
      for (const { deviceId } of await devicesOf(devices, actor, clock())) pairings.withdraw(actor.id, deviceId);
      if (actor.deviceId !== undefined) pairings.withdraw(actor.id, actor.deviceId);
      return ok({ done: await deps.data.erase(actor.id, actor.deviceId) });
    },

    "GET /v1/push": async () => ok({ publicKey: deps.push?.publicKey ?? null }),
    "POST /v1/push": async (call) => {
      const { endpoint } = await call.body(z.object({ endpoint: PushEndpoint }).strict());
      if (!deps.push) return { status: 409, body: { code: "push_off" } };
      if (call.actor.deviceId === undefined) return refusal("actor_not_allowed");
      await deps.push.subscribe(call.actor.id, call.actor.deviceId, endpoint);
      return ok({});
    },
    "DELETE /v1/push": async ({ actor }) => {
      if (actor.deviceId !== undefined) await deps.push?.unsubscribe(actor.id, actor.deviceId);
      return ok({});
    },

    "POST /v1/renew": async (call) => {
      const { id: ownerId, deviceId } = call.actor;
      if (deviceId === undefined) return refusal("actor_not_allowed");
      await noteDevice(devices, { ownerId, deviceId }, clock());
      // it may have been withdrawn while it was being put on the list
      const fault = await callerFault(contextOf(call), "");
      if (fault) {
        await devices.delete(deviceKey(ownerId, deviceId));
        return refusal(fault);
      }
      return ok({ credential: encodeCredential(pairings.renew(ownerId, deviceId)), deviceId });
    },

    "GET /v1/events": async (call) => {
      const write = eventStream(call);
      const stop = notices.subscribe(call.actor.id, (notice) => void write("notice", notice));
      // access may be withdrawn while this is open
      const beat = setInterval(() => {
        callerFault(contextOf(call), "").then(
          (fault) => (fault ? call.res.end() : void write("beat", {})),
          () => call.res.end(),
        );
      }, HEARTBEAT_MS);
      try {
        await write("beat", {});
        await new Promise<void>((resolve) => {
          if (call.left.aborted) resolve();
          call.left.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        clearInterval(beat);
        stop();
      }
      return undefined;
    },
  };
  const table = Object.entries(routes).map(([route, handler]) => {
    const [method = "", path = ""] = route.split(" ");
    return { method, pattern: new RegExp(`^${path.replace(/:[ab]/g, "([^/]+)")}$`), handler };
  });

  const handle = async (req: IncomingMessage, res: ServerResponse, left: AbortSignal): Promise<Reply | undefined> => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (req.method === "GET" && path === "/health") return ok({ ok: true });
    if (req.method === "GET" && path === "/") {
      const nonce = randomBytes(16).toString("base64");
      const policy = pagePolicy(nonce, files.base || "'self'");
      res.writeHead(200, { ...HEADERS, "content-type": "text/html; charset=utf-8", "content-security-policy": policy });
      res.end(phonePage(nonce, files));
      return undefined;
    }
    if (files.answer(req, res)) return undefined;
    if (req.method === "POST" && path === "/v1/pair") {
      const { code, name } = Pair.parse(await readJson(req));
      const credential = pairings.redeem(code);
      const deviceId = credential?.claims.deviceId;
      if (!credential || deviceId === undefined) return { status: 403, body: { code: "pairing_refused" } };
      // before it is let in, so that there is no device its owner cannot see
      await noteDevice(devices, { ownerId: credential.claims.id, deviceId, ...(name ? { name } : {}) }, clock());
      return { status: 201, body: { credential: encodeCredential(credential), deviceId } };
    }

    const who = await deps.authenticate(credentialIn(req));
    if (!who.ok) return refusal(who.code);
    if (who.kind !== "actor" || !isVerifiedOwner(who.actor, who.actor.id, clock())) return refusal("actor_not_allowed");

    for (const { method, pattern, handler } of table) {
      const match = method === req.method ? pattern.exec(path) : null;
      if (!match) continue;
      const [a = "", b = ""] = match.slice(1).map(decodeURIComponent);
      const call: Call = { actor: who.actor, req, res, left, body: async (schema) => schema.parse(await readJson(req)) };
      return handler(call, a, b);
    }
    return { status: 404, body: { code: "no_such_route" } };
  };

  return (req, res) => {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    res.on("error", () => gone.abort());
    handle(req, res, gone.signal)
      .catch((error: unknown): Reply => {
        if (error instanceof BadRequest) return { status: error.status, body: { code: "invalid_command" } };
        // an address that cannot be decoded, or a body that is not what it should be
        if (error instanceof z.ZodError || error instanceof URIError) return refusal("invalid_command");
        deps.say("a request failed inside the server");
        return refusal("check_failed");
      })
      .then((reply) => {
        if (!reply || res.writableEnded) return;
        // a stream that broke half way cannot be given another status
        if (res.headersSent) return void res.destroy();
        res.writeHead(reply.status, { ...HEADERS, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(reply.body));
      })
      .catch(() => res.destroy());
  };
}

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } as const;

const pagePolicy = (nonce: string, assets: string) =>
  `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src ${assets}; connect-src 'self'; ` +
  "manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Server-sent events. A write waits while the reader is behind, and ends when they are gone. */
function eventStream({ res, left }: Call): (type: string, data: unknown) => Promise<void> {
  // a proxy or a CDN that collects the answer first, to send or to compress it, would undo the streaming
  const streamed = { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" };
  res.writeHead(200, { ...HEADERS, ...streamed, "content-type": "text/event-stream; charset=utf-8" });
  return async (type, data) => {
    if (left.aborted || res.writableEnded) return;
    if (!res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)) {
      await once(res, "drain", { signal: left }).catch(() => undefined);
    }
  };
}
