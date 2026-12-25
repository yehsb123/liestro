import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Identifier, IsoTimestamp, MAX_REASON_SUMMARY, SessionId } from "@particle/contracts";
import { ServerAction } from "./actions";
import { ownerFault } from "./chat-stream";
import type { RefusalCode } from "./commands";
import { dispatch, recordRefusal } from "./dispatch";
import type { CommandContext } from "./engine";
import type { SessionStore } from "./ports";
import type { Actor } from "./state";

export const MAX_SCHEDULES = 50;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const TimeZone = z.string().max(60).refine(
  (zone) => {
    try {
      return Boolean(new Intl.DateTimeFormat("en-US", { timeZone: zone }));
    } catch {
      return false;
    }
  },
  { message: "not a known time zone" },
);

export const ScheduleTime = z.discriminatedUnion("type", [
  z.object({ type: z.literal("once"), at: IsoTimestamp }).strict(),
  z.object({ type: z.literal("every"), minutes: z.number().int().min(5).max(60 * 24 * 31) }).strict(),
  z
    .object({
      type: z.literal("daily"),
      /** on the clock of `timeZone` */
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      timeZone: TimeZone,
      /** 0 is Sunday; left out, every day */
      weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    })
    .strict(),
]);
export type ScheduleTime = z.infer<typeof ScheduleTime>;

const ScheduleInput = z
  .object({ when: ScheduleTime, action: ServerAction, reasonSummary: z.string().min(1).max(MAX_REASON_SUMMARY) })
  .strict();

export const Schedule = ScheduleInput.extend({
  id: z.string().uuid(),
  sessionId: SessionId,
  ownerId: Identifier,
  createdAt: IsoTimestamp,
  nextRunAt: IsoTimestamp,
}).strict();
export type Schedule = z.infer<typeof Schedule>;

export interface ScheduleStore {
  /** With `onlyIfThere` nothing is written when it was deleted, also while this is going on. */
  put(id: string, schedule: Schedule, options?: { onlyIfThere?: boolean }): Promise<void>;
  list(): Promise<Schedule[]>;
  delete(id: string): Promise<boolean>;
}

/** The clock on the wall of `timeZone` at a moment, written as if it were UTC. */
function wallClock(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(at);
  const of = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(of("year"), of("month") - 1, of("day"), of("hour"), of("minute"), of("second"));
}

/** The first run after `after`, or nothing when there is none left. Pure. */
export function nextRun(when: ScheduleTime, after: string): string | undefined {
  const from = Date.parse(after);
  if (when.type === "once") return Date.parse(when.at) > from ? new Date(when.at).toISOString() : undefined;
  if (when.type === "every") return new Date(from + when.minutes * MINUTE).toISOString();

  const [hour = 0, minute = 0] = when.time.split(":").map(Number);
  const today = Math.floor(wallClock(from, when.timeZone) / DAY) * DAY;
  // eight days, because today's time may have passed on the only weekday there is
  for (let day = 0; day <= 8; day += 1) {
    const wall = today + day * DAY + (hour * 60 + minute) * MINUTE;
    if (when.weekdays && !when.weekdays.includes(new Date(wall).getUTCDay())) continue;
    // the offset is looked up twice, since it may change between the first guess and the answer
    const guess = wall - (wallClock(wall, when.timeZone) - wall);
    const at = wall - (wallClock(guess, when.timeZone) - guess);
    if (at > from) return new Date(at).toISOString();
  }
  return undefined;
}

export type ScheduleResult = { ok: true; schedule: Schedule } | { ok: false; code: RefusalCode };

export async function createSchedule(
  deps: { store: SessionStore; schedules: ScheduleStore },
  sessionId: string,
  input: unknown,
  context: CommandContext,
): Promise<ScheduleResult> {
  const refuse = async (code: RefusalCode): Promise<ScheduleResult> => {
    await recordRefusal(deps.store, sessionId, code, { command: "schedule" }, context);
    return { ok: false, code };
  };
  const fault = await ownerFault(deps.store, sessionId, context);
  if (fault) return refuse(fault);
  const parsed = ScheduleInput.safeParse(input);
  const nextRunAt = parsed.success ? nextRun(parsed.data.when, context.now) : undefined;
  if (!parsed.success || !nextRunAt) return refuse("invalid_command");
  const held = (await deps.schedules.list()).filter((s) => s.ownerId === context.actor.id);
  if (held.length >= MAX_SCHEDULES) return refuse("too_many_open_tasks");

  const schedule: Schedule = {
    ...parsed.data, id: randomUUID(), sessionId, ownerId: context.actor.id, createdAt: context.now, nextRunAt,
  };
  await deps.schedules.put(schedule.id, schedule);
  return { ok: true, schedule };
}

/** Said by the engine about this one run. Any other refusal may be over by the next look. */
const SETTLED: ReadonlySet<RefusalCode> = new Set<RefusalCode>([
  "duplicate_task", "policy_denied", "outcome_unknown", "too_many_open_tasks", "invalid_command",
]);

/**
 * Submit what is due. Nobody is present then, so the task comes from the agent and not from the
 * person who set the schedule up: a risky one waits for an approval every single time.
 *
 * The task is named after the run, so a server that dies in between submits it once and not twice.
 * Runs missed while the server was away are made up for by one.
 */
export async function runDueSchedules(deps: {
  store: SessionStore;
  schedules: ScheduleStore;
  agentFor: (sessionId: string, agentId: string) => Promise<Actor>;
  clock: () => string;
  /** told about each session that got a task */
  submitted: (sessionId: string) => void;
  say: (line: string) => void;
}): Promise<void> {
  const { store, schedules, agentFor, clock } = deps;
  const now = clock();
  for (const schedule of await schedules.list()) {
    const { id, sessionId, when, action, reasonSummary, nextRunAt } = schedule;
    if (Date.parse(nextRunAt) > Date.parse(now)) continue;
    try {
      const session = (await store.load(sessionId))?.session;
      if (!session || session.status === "stopped") {
        await schedules.delete(id); // a stopped session never starts again
        continue;
      }
      const actor = await agentFor(sessionId, "scheduler");
      const taskId = `schedule-${id}-${Date.parse(nextRunAt)}`;
      const saved = await dispatch(store, sessionId, { type: "task.submit", taskId, action, reasonSummary }, { now, actor });
      if (!saved.ok && !SETTLED.has(saved.code)) throw new Error(saved.code);
      const next = nextRun(when, now);
      if (next) await schedules.put(id, { ...schedule, nextRunAt: next }, { onlyIfThere: true }); // its owner may have deleted it by now
      else await schedules.delete(id);
      if (saved.ok) deps.submitted(sessionId);
    } catch {
      deps.say("a schedule could not be run, trying again");
    }
  }
}
