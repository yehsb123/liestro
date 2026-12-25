import { describe, it, expect } from "vitest";
import { AuditRecord, type AutonomyLevel } from "@particle/contracts";
import {
  APPROVAL_TTL_MS,
  COMMAND_ACTORS,
  MAX_OPEN_TASKS,
  SessionState,
  applyCommand,
  createSession,
  isFinished,
  riskOf,
  startBlockedBy,
  type Actor,
  type ServerAction,
  type SessionCommand,
  type TaskApproval,
  type TaskStatus,
} from "./index";

const START = Date.parse("2026-12-24T00:00:00.000Z");
const at = (ms = 0) => new Date(START + ms).toISOString();

const owner: Actor = { kind: "user", id: "owner", deviceId: "phone" };
const agent: Actor = { kind: "agent", id: "agent" };
const system: Actor = { kind: "system", id: "runner" };

const READ: ServerAction = { kind: "file.read", path: "a.md" };
const WRITE: ServerAction = { kind: "file.write", path: "a.md", text: "secret text" };
const SEND: ServerAction = { kind: "browser.click", element: "send-button" };
const DELETE: ServerAction = { kind: "file.delete", path: "a.md" };

/** A session driven step by step, collecting every record on the way. */
class Run {
  constructor(
    public state: SessionState,
    public audit: AuditRecord[],
  ) {}

  /** The refusal code, or "ok". */
  send(actor: Actor, command: unknown, ms = 0): string {
    const step = applyCommand(this.state, command, { now: at(ms), actor });
    this.state = step.state;
    this.audit = [...this.audit, ...step.audit];
    return step.ok ? "ok" : step.code;
  }

  submit(taskId: string, action: ServerAction, by: Actor = agent): string {
    return this.send(by, { type: "task.submit", taskId, action, reasonSummary: "because" });
  }

  status(taskId: string): TaskStatus | undefined {
    return this.state.tasks.find((t) => t.id === taskId)?.status;
  }

  approval(taskId: string): TaskApproval | undefined {
    return this.state.approvals.find((a) => a.taskId === taskId);
  }
}

function session(level: AutonomyLevel = 2, ready = true): Run {
  const made = createSession({ sessionId: "s", autonomyLevel: level }, { now: at(), actor: owner });
  if (!made.ok) throw new Error(made.code);
  const run = new Run(made.state, made.audit);
  if (ready) run.send(system, { type: "session.ready" });
  return run;
}

describe("a risky task", () => {
  it.each([["external effect", SEND], ["deletion", DELETE]])("waits for a person at every level: %s", (_name, action) => {
    for (const level of [2, 3, 4] as const) {
      const s = session(level);
      expect(s.submit("t", action)).toBe("ok");
      expect(s.status("t")).toBe("awaiting_approval");
      expect(s.send(system, { type: "task.start", taskId: "t" })).toBe("approval_required");
      expect(s.status("t")).toBe("awaiting_approval");
    }
  });

  it("runs once the owner has approved it, and only once", () => {
    const s = session();
    s.submit("t", SEND);
    expect(s.send(owner, { type: "approval.approve", taskId: "t" })).toBe("ok");
    expect(s.status("t")).toBe("queued");
    expect(s.send(system, { type: "task.start", taskId: "t" })).toBe("ok");
    expect(s.send(system, { type: "task.start", taskId: "t" })).toBe("wrong_task_status");
    expect(s.send(system, { type: "task.succeed", taskId: "t", outputRef: "out-1" })).toBe("ok");
    expect(s.send(system, { type: "task.start", taskId: "t" })).toBe("wrong_task_status");
    expect(s.state.tasks[0]).toMatchObject({ status: "succeeded", outputRef: "out-1" });
    expect(s.approval("t")?.decidedBy).toEqual(owner);
  });

  it("cannot be approved by the agent, the server or somebody else", () => {
    const s = session();
    s.submit("t", SEND);
    const approve = { type: "approval.approve", taskId: "t" };
    expect(s.send(agent, approve)).toBe("actor_not_allowed");
    expect(s.send(system, approve)).toBe("actor_not_allowed");
    expect(s.send({ kind: "user", id: "stranger" }, approve)).toBe("not_owner");
    // a command that names its own sender is unreadable, not believed
    expect(s.send(agent, { ...approve, actor: owner })).toBe("invalid_command");
    expect(s.approval("t")?.status).toBe("pending");
  });

  it("answers a stranger the same whatever they send, so that nothing tells them there is a session", () => {
    const s = session();
    for (const command of [{ type: "secret text" }, { type: "session.ready" }, { type: "session.pause" }]) {
      expect(s.send({ kind: "user", id: "stranger" }, command), command.type).toBe("not_owner");
      expect(s.audit.at(-1)?.detail).toMatchObject({ code: "not_owner" });
    }
    expect(JSON.stringify(s.audit)).not.toContain("secret text");
    expect(s.send(owner, { type: "secret text" })).toBe("invalid_command");
    expect(s.send(owner, { type: "session.ready" })).toBe("actor_not_allowed");
  });

  it("stays refused after a no", () => {
    const s = session();
    s.submit("t", SEND);
    s.send(owner, { type: "approval.reject", taskId: "t" });
    expect(s.status("t")).toBe("rejected");
    expect(s.send(owner, { type: "approval.approve", taskId: "t" })).toBe("approval_not_pending");
    expect(s.send(system, { type: "task.start", taskId: "t" })).toBe("wrong_task_status");
    expect(s.submit("t", SEND)).toBe("duplicate_task");
  });

  it("is asked for even when the owner submitted it", () => {
    const s = session(4);
    s.submit("t", DELETE, owner);
    expect(s.status("t")).toBe("awaiting_approval");
  });
});

describe("an approval", () => {
  it("cannot be given after it lapsed", () => {
    const s = session();
    s.submit("t", SEND);
    expect(s.send(owner, { type: "approval.approve", taskId: "t" }, APPROVAL_TTL_MS)).toBe("approval_expired");
    expect(s.status("t")).toBe("awaiting_approval");
  });

  it("does not start a task after it lapsed", () => {
    const s = session();
    s.submit("t", SEND);
    s.send(owner, { type: "approval.approve", taskId: "t" }, APPROVAL_TTL_MS - 1);
    expect(s.send(system, { type: "task.start", taskId: "t" }, APPROVAL_TTL_MS)).toBe("approval_expired");
  });

  it("is swept up with its task when it lapsed, used or not", () => {
    const s = session();
    s.submit("waiting", SEND);
    s.submit("approved", SEND);
    s.submit("running", SEND);
    s.send(owner, { type: "approval.approve", taskId: "approved" });
    s.send(owner, { type: "approval.approve", taskId: "running" });
    s.send(system, { type: "task.start", taskId: "running" });

    const before = s.audit.length;
    expect(s.send(system, { type: "approvals.expire" }, APPROVAL_TTL_MS - 1)).toBe("ok");
    expect(s.audit).toHaveLength(before); // nothing changed, so nothing is claimed

    s.send(system, { type: "approvals.expire" }, APPROVAL_TTL_MS);
    expect(s.status("waiting")).toBe("expired");
    expect(s.status("approved")).toBe("expired");
    expect(s.status("running")).toBe("running");
  });

  it("does not carry over to a different action", () => {
    const s = session();
    s.submit("t", SEND);
    s.send(owner, { type: "approval.approve", taskId: "t" });
    const swapped = structuredClone(s.state);
    swapped.tasks[0]!.action = DELETE;
    expect(startBlockedBy(swapped, swapped.tasks[0]!, at())).toBe("approval_mismatch");
  });

  it("is looked for even when a task claims to be queued", () => {
    const s = session();
    s.submit("t", SEND);
    const forged = structuredClone(s.state);
    forged.tasks[0]!.status = "queued";
    const step = applyCommand(forged, { type: "task.start", taskId: "t" }, { now: at(), actor: system });
    expect(step).toMatchObject({ ok: false, code: "approval_required" });
  });
});

describe("the autonomy level", () => {
  it("lets a read run at once and holds a write until level 3", () => {
    const s = session(2);
    s.submit("read", READ);
    s.submit("write", WRITE);
    expect(s.status("read")).toBe("queued");
    expect(s.status("write")).toBe("awaiting_approval");
    const higher = session(3);
    higher.submit("write", WRITE);
    expect(higher.send(system, { type: "task.start", taskId: "write" })).toBe("ok");
  });

  it("judges queued work again when it is lowered", () => {
    const s = session(3);
    s.submit("read", READ);
    s.submit("write", WRITE);
    s.send(owner, { type: "session.set_autonomy", level: 2 });
    expect(s.status("read")).toBe("queued");
    expect(s.status("write")).toBe("awaiting_approval");
    s.send(owner, { type: "session.set_autonomy", level: 0 });
    expect(s.status("read")).toBe("denied");
    // still there for the owner to answer
    expect(s.send(owner, { type: "approval.approve", taskId: "write" })).toBe("ok");
    expect(s.send(system, { type: "task.start", taskId: "write" })).toBe("ok");
  });

  it("turns the agent away below level 2, on the record", () => {
    const s = session(1);
    s.submit("t", READ);
    expect(s.status("t")).toBe("denied");
    expect(s.audit.at(-1)).toMatchObject({ kind: "task.submitted", detail: { to: "denied" } });
  });

  it("is only the owner's to change", () => {
    const s = session();
    expect(s.send(agent, { type: "session.set_autonomy", level: 4 })).toBe("actor_not_allowed");
    expect(s.state.session.autonomyLevel).toBe(2);
  });
});

describe("a session", () => {
  it("starts work only while it is ready", () => {
    const s = session(2, false);
    s.submit("t", READ);
    const start = { type: "task.start", taskId: "t" };
    expect(s.send(system, start)).toBe("session_not_ready");
    s.send(system, { type: "session.ready" });
    s.send(owner, { type: "session.pause" });
    expect(s.send(system, start)).toBe("session_not_ready");
    s.send(owner, { type: "session.resume" });
    expect(s.send(system, start)).toBe("ok");
  });

  it("cancels what is unfinished when it stops, and takes nothing afterwards", () => {
    const s = session();
    s.submit("waiting", SEND);
    s.submit("running", READ);
    s.submit("done", READ);
    s.send(system, { type: "task.start", taskId: "running" });
    s.send(system, { type: "task.start", taskId: "done" });
    s.send(system, { type: "task.succeed", taskId: "done" });
    s.send(owner, { type: "session.stop" });
    expect(s.state.tasks.map((t) => t.status)).toEqual(["cancelled", "cancelled", "succeeded"]);
    expect(s.approval("waiting")?.status).toBe("cancelled");
    expect(s.submit("late", READ)).toBe("session_stopped");
    expect(s.send(system, { type: "task.succeed", taskId: "running" })).toBe("session_stopped");
  });

  it("can only be opened by a person", () => {
    expect(createSession({ sessionId: "s" }, { now: at(), actor: agent })).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(createSession({ sessionId: "" }, { now: at(), actor: owner })).toEqual({ ok: false, code: "invalid_command" });
  });

  it("holds a bounded amount of unfinished work", () => {
    const s = session();
    for (let i = 0; i < MAX_OPEN_TASKS; i += 1) expect(s.submit(`t${i}`, READ)).toBe("ok");
    expect(s.submit("one-more", READ)).toBe("too_many_open_tasks");
    s.send(owner, { type: "task.cancel", taskId: "t0" });
    expect(s.submit("one-more", READ)).toBe("ok");
  });
});

describe("the audit trail", () => {
  it("records the whole life of a task, in order", () => {
    const s = session();
    s.submit("t", SEND);
    s.send(owner, { type: "approval.approve", taskId: "t" });
    s.send(system, { type: "task.start", taskId: "t" });
    s.send(system, { type: "task.fail", taskId: "t", message: "password was hunter2" });
    expect(s.audit.map((r) => [r.kind, r.detail.to])).toEqual([
      ["session.created", "provisioning"],
      ["session.status_changed", "ready"],
      ["task.submitted", "awaiting_approval"],
      ["approval.requested", undefined],
      ["approval.status_changed", "approved"],
      ["task.status_changed", "queued"],
      ["task.status_changed", "running"],
      ["task.status_changed", "failed"],
    ]);
    expect(s.audit.map((r) => r.detail.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(s.audit[4]?.detail.actor).toEqual(owner);
    for (const record of s.audit) expect(AuditRecord.safeParse(record).success).toBe(true);
    // the person can read the message on the task; the trail does not repeat it
    expect(s.state.tasks[0]?.failure).toContain("hunter2");
    expect(JSON.stringify(s.audit)).not.toContain("hunter2");
  });

  it("records a refused attempt without changing anything else", () => {
    const s = session();
    s.submit("t", SEND);
    const before = s.state;
    s.send(system, { type: "task.start", taskId: "t" });
    expect(s.audit.at(-1)).toMatchObject({
      kind: "command.refused",
      detail: { code: "approval_required", command: "task.start", taskId: "t" },
    });
    expect({ ...s.state, auditSeq: before.auditSeq }).toEqual(before);
  });

  it("keeps content and unreadable commands out", () => {
    const s = session();
    s.submit("t", WRITE);
    s.send(agent, { type: "secret text" });
    s.send(agent, "secret text");
    expect(s.audit.filter((r) => r.detail.code === "invalid_command")).toHaveLength(2);
    expect(JSON.stringify(s.audit)).not.toContain("secret text");
  });
});

describe("the engine is pure", () => {
  it("leaves its input alone and answers the same way twice", () => {
    const s = session();
    s.submit("t", SEND);
    const before = structuredClone(s.state);
    const step = () => applyCommand(s.state, { type: "approval.approve", taskId: "t" }, { now: at(), actor: owner });
    expect(step()).toEqual(step());
    expect(s.state).toEqual(before);
  });

  it("throws on a clock it cannot read instead of letting approvals live for ever", () => {
    const s = session();
    expect(() => applyCommand(s.state, { type: "approvals.expire" }, { now: "soon", actor: system })).toThrow();
  });
});

describe("state read back from storage", () => {
  it("is refused when a risky task runs without a person's approval", () => {
    const s = session();
    s.submit("t", SEND);
    expect(SessionState.safeParse(s.state).success).toBe(true);
    const running = structuredClone(s.state);
    running.tasks[0]!.status = "running";
    expect(SessionState.safeParse(running).success).toBe(false);
    running.approvals[0]!.status = "approved";
    running.approvals[0]!.decidedBy = agent;
    expect(SessionState.safeParse(running).success).toBe(false);
    running.approvals[0]!.decidedBy = owner;
    expect(SessionState.safeParse(running).success).toBe(true);
  });
});

/**
 * Thousands of commands in an order nobody planned, from every kind of caller. The seed is fixed,
 * so a failure repeats.
 */
describe("any order of commands", () => {
  it("never runs a risky task unapproved, and never changes anything off the record", () => {
    let seed = 20261224;
    const pick = <T,>(items: readonly T[]): T => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return items[Math.floor((seed / 2 ** 32) * items.length)]!;
    };
    let riskyRuns = 0;

    for (let round = 0; round < 100; round += 1) {
      const s = session(pick([0, 1, 2, 3, 4] as const));
      let clock = 0;
      for (let i = 0; i < 100; i += 1) {
        clock += pick([0, 0, 0, 0, 1_000, 1_000, 1_000, 1_000, 60_000, APPROVAL_TTL_MS / 3]);
        const taskId = pick(["a", "b", "c"]);
        // approving and starting come up more often, so that risky work does get as far as running
        const command = pick<SessionCommand>([
          { type: "task.submit", taskId, action: pick([READ, WRITE, SEND, DELETE]), reasonSummary: "r" },
          { type: "approval.approve", taskId },
          { type: "approval.approve", taskId },
          { type: "approval.approve", taskId },
          { type: "approval.reject", taskId },
          { type: "task.start", taskId },
          { type: "task.start", taskId },
          { type: "task.start", taskId },
          { type: "task.succeed", taskId },
          { type: "task.fail", taskId, message: "m" },
          { type: "task.cancel", taskId },
          { type: "approvals.expire" },
          { type: "session.pause" },
          { type: "session.resume" },
          { type: "session.set_autonomy", level: pick([0, 1, 2, 3, 4] as const) },
        ]);
        const before = s.state;
        const seen = s.audit.length;
        // mostly somebody who may send it, sometimes somebody who may not
        const kind = pick([...COMMAND_ACTORS[command.type], ...COMMAND_ACTORS[command.type], pick(["user", "agent", "system"] as const)]);
        s.send({ user: owner, agent, system }[kind], command, clock);

        const written = s.audit.length - seen;
        expect(s.state.auditSeq).toBe(before.auditSeq + written);
        if (written === 0) expect(s.state).toEqual(before);

        for (const task of s.state.tasks) {
          const previous = before.tasks.find((t) => t.id === task.id)?.status;
          if (previous === task.status) continue;
          const recorded = previous ? "task.status_changed" : "task.submitted";
          expect(
            s.audit.slice(seen).some((r) => r.kind === recorded && r.detail.taskId === task.id && r.detail.to === task.status),
          ).toBe(true);
          if (previous) expect(isFinished(previous)).toBe(false);
          const risk = riskOf(task.action);
          if (task.status === "running" && (risk === "external_effect" || risk === "destructive")) {
            riskyRuns += 1;
            expect(s.approval(task.id)).toMatchObject({ status: "approved", decidedBy: { kind: "user" } });
          }
        }
        expect(SessionState.safeParse(s.state).success).toBe(true);
      }
    }
    expect(riskyRuns).toBeGreaterThan(0); // otherwise the walk proved nothing
  }, 30_000);
});
