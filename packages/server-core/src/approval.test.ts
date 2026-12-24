import { describe, it, expect } from "vitest";
import {
  APPROVAL_TTL_MS,
  approvalDigest,
  applyCommand,
  createSession,
  findRunningTask,
  isPublicHost,
  startBlockedBy,
  type Actor,
  type ServerAction,
  type SessionState,
} from "./index";

const START = Date.parse("2026-12-24T00:00:00.000Z");
const at = (ms = 0) => new Date(START + ms).toISOString();
const owner: Actor = { kind: "user", id: "owner" };
const agent: Actor = { kind: "agent", id: "agent" };
const system: Actor = { kind: "system", id: "runner" };
const SEND: ServerAction = { kind: "browser.click", element: "send-button" };
const DELETE: ServerAction = { kind: "file.delete", path: "a.md" };

function step(state: SessionState, actor: Actor, command: unknown, ms = 0) {
  return applyCommand(state, command, { now: at(ms), actor });
}

function must(state: SessionState, actor: Actor, command: unknown, ms = 0): SessionState {
  const result = step(state, actor, command, ms);
  if (!result.ok) throw new Error(result.code);
  return result.state;
}

function asked(action: ServerAction = SEND): SessionState {
  const made = createSession({ sessionId: "s" }, { now: at(), actor: owner });
  if (!made.ok) throw new Error(made.code);
  const ready = must(made.state, system, { type: "session.ready" });
  return must(ready, agent, { type: "task.submit", taskId: "t", action, reasonSummary: "because" });
}

const approve = { type: "approval.approve", taskId: "t" };
const start = { type: "task.start", taskId: "t" };
const approved = () => must(asked(), owner, approve);

/** The state with its one task and approval changed behind the engine's back. */
function edited(state: SessionState, change: (s: SessionState) => void): SessionState {
  const copy = structuredClone(state);
  change(copy);
  return copy;
}
const blocked = (state: SessionState, ms = 0) => startBlockedBy(state, state.tasks[0]!, at(ms));

describe("a changed approval", () => {
  it("does not start the task when action and approval were swapped together", () => {
    const state = edited(approved(), (s) => {
      s.tasks[0]!.action = DELETE;
      s.approvals[0]!.action = DELETE;
    });
    expect(blocked(state)).toBe("approval_tampered");
  });

  it("does not start the task when its expiry or its risk was moved", () => {
    expect(blocked(edited(approved(), (s) => (s.approvals[0]!.expiresAt = at(APPROVAL_TTL_MS * 10))))).toBe("approval_tampered");
    expect(blocked(edited(approved(), (s) => (s.approvals[0]!.risk = "read")))).toBe("approval_tampered");
  });

  it("is refused for a longer life even with a digest that fits it", () => {
    const state = edited(approved(), (s) => {
      const approval = s.approvals[0]!;
      approval.expiresAt = at(APPROVAL_TTL_MS * 10);
      approval.digest = approvalDigest(approval);
    });
    expect(blocked(state)).toBe("approval_tampered");
  });

  it("does not count when somebody other than the owner is written in as the approver", () => {
    expect(blocked(edited(approved(), (s) => (s.approvals[0]!.decidedBy = { kind: "user", id: "stranger" })))).toBe("approval_required");
  });

  it("does not count without a decision made while the question was open", () => {
    expect(blocked(edited(approved(), (s) => delete s.approvals[0]!.decidedAt))).toBe("approval_tampered");
    expect(blocked(edited(approved(), (s) => (s.approvals[0]!.decidedAt = at(-1))))).toBe("approval_tampered");
  });

  it("cannot be said yes to, and can still be said no to", () => {
    const state = edited(asked(), (s) => {
      s.tasks[0]!.action = DELETE;
      s.approvals[0]!.action = DELETE;
    });
    expect(step(state, owner, approve)).toMatchObject({ ok: false, code: "approval_tampered" });
    expect(step(edited(asked(), (s) => (s.tasks[0]!.action = DELETE)), owner, approve)).toMatchObject({ ok: false, code: "approval_mismatch" });
    expect(step(state, owner, { type: "approval.reject", taskId: "t" }).ok).toBe(true);
  });
});

describe("a used approval", () => {
  it("starts nothing again when the finished task is put back in the queue", () => {
    let state = must(approved(), system, start, 5);
    expect(state.approvals[0]!.usedAt).toBe(at(5));
    state = must(state, system, { type: "task.succeed", taskId: "t" });
    const replayed = edited(state, (s) => (s.tasks[0]!.status = "queued"));
    expect(step(replayed, system, start, 6)).toMatchObject({ ok: false, code: "approval_used" });
  });

  it("is lent to a driver only while its task runs", () => {
    expect(findRunningTask(asked(), "t")).toEqual({ ok: false, code: "approval_required" });
    expect(findRunningTask(approved(), "t")).toEqual({ ok: false, code: "wrong_task_status" });
    const running = must(approved(), system, start);
    expect(findRunningTask(running, "t").ok).toBe(true);
    const done = must(running, system, { type: "task.succeed", taskId: "t" });
    expect(findRunningTask(done, "t")).toEqual({ ok: false, code: "wrong_task_status" });
  });

  it("has to have been spent by a start, in time", () => {
    const running = must(approved(), system, start);
    expect(findRunningTask(edited(running, (s) => delete s.approvals[0]!.usedAt), "t")).toEqual({ ok: false, code: "approval_tampered" });
    expect(findRunningTask(edited(running, (s) => (s.approvals[0]!.usedAt = at(APPROVAL_TTL_MS))), "t")).toEqual({ ok: false, code: "approval_tampered" });
  });
});

describe("an expired approval", () => {
  it("is good until the last millisecond and not after", () => {
    expect(blocked(approved(), APPROVAL_TTL_MS - 1)).toBeUndefined();
    expect(blocked(approved(), APPROVAL_TTL_MS)).toBe("approval_expired");
  });
});

describe("addresses nobody can approve", () => {
  it.each([
    "http://localhost:3000/",
    "http://127.0.0.1/",
    "http://2130706433/", // 127.0.0.1 as one number
    "http://0x7f.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/",
    "http://172.20.0.2/",
    "http://192.168.0.1/",
    "http://[::1]/",
    "http://printer/",
    "http://db.internal./",
  ])("refuses %s", (url) => {
    const made = createSession({ sessionId: "s", autonomyLevel: 4 }, { now: at(), actor: owner });
    if (!made.ok) throw new Error(made.code);
    const command = { type: "task.submit", taskId: "t", action: { kind: "browser.open", url }, reasonSummary: "r" };
    expect(step(made.state, owner, command)).toMatchObject({ ok: false, code: "policy_denied", state: { tasks: [] } });
  });

  it("leaves public ones to the person", () => {
    for (const host of ["example.com", "8.8.8.8", "172.32.0.1", "localhost.example.com"]) expect(isPublicHost(host), host).toBe(true);
  });
});
