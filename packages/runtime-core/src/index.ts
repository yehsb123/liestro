import type {
  AttentionState,
  AuditRecord,
  AutonomyLevel,
  SessionSummary,
  MatterEvent,
  ModelRouteDecision,
  RuntimeDecision,
  SignificanceResult,
  UIBlueprint,
  UIPatch,
  WorldState,
} from "@particle/contracts";
import { emptyWorldState, isStructuralOp, WorldState as WorldStateSchema, UIBlueprint as UIBlueprintSchema } from "@particle/contracts";
import { reduce } from "@particle/world-model";
import {
  evaluateSignificance,
  nextPresence,
  type PresenceState,
  type SignificanceConfig,
} from "@particle/significance-engine";
import { DecisionEngine, withoutUnregistered } from "@particle/decision-engine";
import {
  CapabilityExecutor,
  CapabilityRegistry,
  type ExecutionOutcome,
} from "@particle/capability-core";
import { evaluatePlan, canReshape, ApprovalStore, MAX_APPROVALS, type PermissionEvaluation, type PermissionItem } from "@particle/permission-engine";
import {
  applyPatch,
  MorphApplyError,
  guardPatch,
  MorphHistory,
  DEFAULT_MORPH_POLICY,
  type MorphPolicy,
  type ApplyResult,
} from "@particle/morph-engine";
import { developmentBlueprint, planMorph } from "@particle/ui-registry";
import { MemorySystem, type PatternCandidate, type Preference } from "@particle/memory";
export type ExportedMemory = { preferences: Preference[]; patterns: PatternCandidate[] };
import { inferIntent, intentChanged } from "@particle/intent-engine";
import type { ApprovalRequest } from "@particle/contracts";

export type RuntimeClock = { iso: () => string; ms: () => number };

export type RuntimeCoreDeps = {
  decisionEngine: DecisionEngine;
  registry: CapabilityRegistry;
  clock: RuntimeClock;
  policy?: MorphPolicy;
  significanceConfig?: SignificanceConfig;
  autonomyLevel?: AutonomyLevel;
  /**
   * Permissions someone has actually granted. A capability that declares one it does not have
   * asks before it runs, however low its risk: wiring an MCP server in is what grants
   * `mcpPermission(serverId)`, and until then its tools are somebody else's tools.
   */
  grantedPermissions?: readonly string[];
};

export type MorphOutcome = {
  applied: boolean;
  patch?: UIPatch;
  guardReasonCodes: string[];
  dropped: string[];
};

export type IngestResult = {
  sessionId: string;
  worldState: WorldState;
  significance: SignificanceResult;
  deliberated: boolean;
  decision?: RuntimeDecision;
  route?: ModelRouteDecision;
  providerId?: string;
  usedFallback?: boolean;
  permission?: PermissionEvaluation;
  capabilityRuns: ExecutionOutcome[];
  morph: MorphOutcome;
  blueprint: UIBlueprint;
  presence: PresenceState;
  audit: AuditRecord[];
  /** reusable-template suggestions surfaced by pattern detection this step (§20) */
  patternSuggestions: PatternCandidate[];
  /** approval requests created this step for risky capabilities awaiting a human decision */
  pendingApprovals: ApprovalRequest[];
  /** set when a morph was withheld because the person kept dismissing that kind (Concept v2 P4) */
  learned?: { suppressed: string; dismissals: number };
  /**
   * set when the guard held a wanted morph purely on timing (cooldown / dwell): the host should
   * ingest a `runtime.reconcile` event after this many ms so the body catches up with the world
   */
  retryAfterMs?: number;
};

/** Undos of the same augmentation variant after which the runtime stops offering it (per session). */
export const DISMISS_THRESHOLD = 2;

type SessionState = {
  world: WorldState;
  blueprint: UIBlueprint;
  history: MorphHistory;
  /** what each entry in `history` undid (parallel stack) — lets undo teach a preference */
  morphMeta: { intent: string; variant?: string; componentIds: string[]; refund?: string }[];
  /** undone morphs waiting to be re-applied; cleared by any NEW action (morph or dismissal) */
  redoStack: { patch: UIPatch; meta: { intent: string; variant?: string; componentIds: string[]; refund?: string }; unlearn?: string; relearn?: string }[];
  lastMorphAt?: number;
  lastMajorMorphAt?: number;
  /** a return to normal was held, and the panel of a finished problem is still up */
  owesRestore?: boolean;
  presence: PresenceState;
  memory: MemorySystem;
  /** how many audit records this session has been given; see `record` */
  auditSeq: number;
  /** serializes ingest per session so concurrent events don't interleave shared state */
  queue: Promise<unknown>;
};

/**
 * Resolve data bindings in a desired patch against capability outputs (spec §5).
 * Source format: `capability:<capabilityId>:<field>` — when the capability ran and the field
 * exists on its output, the bound prop is overwritten with live data. Pure (clones the patch).
 */
/** Prop names that mean something to the language rather than to a component. */
const UNBINDABLE_PROPS = new Set(["__proto__", "constructor", "prototype"]);

export function resolvePatchBindings(patch: UIPatch, lookup: Map<string, unknown>): UIPatch {
  const next: UIPatch = structuredClone(patch);
  const resolveNode = (node: { bindings?: { prop: string; source: string }[]; props?: Record<string, unknown>; children?: unknown[] }) => {
    for (const b of node.bindings ?? []) {
      const m = /^capability:([^:]+):(.+)$/.exec(b.source);
      if (!m) continue;
      // The binding is written by the model, so both halves are read carefully: only the
      // capability's OWN fields count (asking for `toString` used to hand back a function off
      // the prototype and put it in props), and a prop named after a language feature is not a
      // prop — `__proto__` survives a spread but changes an object's prototype under assign.
      if (UNBINDABLE_PROPS.has(b.prop)) continue;
      const output = lookup.get(m[1]!);
      if (typeof output !== "object" || output === null) continue;
      const field = m[2]!;
      if (!Object.hasOwn(output, field)) continue;
      const value = (output as Record<string, unknown>)[field];
      if (value !== undefined) {
        node.props = { ...(node.props ?? {}), [b.prop]: value };
      }
    }
    for (const c of (node.children ?? []) as typeof node[]) resolveNode(c);
  };
  for (const op of next.operations) {
    if (op.op === "add" || op.op === "replace") resolveNode(op.component);
  }
  return next;
}

/**
 * The canonical runtime loop, shared by the server and the web app:
 * perception → world → significance → (deliberate) decision → permission → capability →
 * morphology → guard → apply → audit. Deterministic given a fixed clock and the mock brain.
 */
export class RuntimeCore {
  private sessions = new Map<string, SessionState>();
  private executor: CapabilityExecutor;
  private autonomyLevel: AutonomyLevel;
  private readonly granted: ReadonlySet<string>;
  readonly approvals = new ApprovalStore();
  /** pending capability executions awaiting approval, keyed by approval id */
  private pendingExecutions = new Map<string, { capabilityId: string; input?: unknown; sessionId: string }>();

  constructor(private readonly deps: RuntimeCoreDeps) {
    this.executor = new CapabilityExecutor(deps.registry, deps.clock.iso);
    this.autonomyLevel = deps.autonomyLevel ?? 2;
    this.granted = new Set(deps.grantedPermissions ?? []);
  }

  /** Sessions are bounded (LRU): anything can name a new session id, nothing may exhaust memory. */
  static readonly MAX_SESSIONS = 500;

  private session(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (s) {
      // refresh recency (Map preserves insertion order → oldest first)
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, s);
      return s;
    }
    if (!s) {
      while (this.sessions.size >= RuntimeCore.MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest === undefined) break;
        this.sessions.delete(oldest);
      }
      s = {
        world: this.freshWorld(sessionId),
        blueprint: developmentBlueprint(this.deps.clock.iso()),
        history: new MorphHistory(),
        morphMeta: [],
        redoStack: [],
        presence: "observing",
        memory: new MemorySystem(),
        auditSeq: 0,
        queue: Promise.resolve(),
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /** What a session believes before anything has happened in it, the level in force included. */
  private freshWorld(sessionId: string): WorldState {
    return { ...emptyWorldState(sessionId, this.deps.clock.iso()), autonomy: { level: this.autonomyLevel } };
  }

  /** Per-session experience (working/episodic/preference/pattern). */
  memoryFor(sessionId: string): MemorySystem {
    return this.session(sessionId).memory;
  }

  getAutonomyLevel(): AutonomyLevel {
    return this.autonomyLevel;
  }
  /**
   * Change the autonomy level — governs which capability risks auto-run vs need approval, and
   * whether the body may be reshaped at all. The belief carries the level to the model and to
   * every watching body, so it is told too.
   */
  setAutonomyLevel(level: AutonomyLevel): void {
    this.autonomyLevel = level;
    for (const s of this.sessions.values()) s.world = { ...s.world, autonomy: { level } };
  }

  getWorld(sessionId: string): WorldState {
    return this.session(sessionId).world;
  }
  getBlueprint(sessionId: string): UIBlueprint {
    return this.session(sessionId).blueprint;
  }
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * Shape-level summary of every live session (for the multi-session view): id, current intent,
   * open problem count, and the layers each sensor reported. Read-only; never creates sessions.
   */
  listSessions(): SessionSummary[] {
    return [...this.sessions.entries()].map(([sessionId, s]) => ({
      sessionId,
      intent: s.world.inferredIntent?.label,
      problems: s.world.activeProblems.length,
      layers: [...new Set(Object.values(s.world.sensing ?? {}).flat())],
    }));
  }
  /**
   * Approvals asked in one session. Matching on the id's prefix used to be close enough — an id
   * reads `appr-<session>-<decision>-<capability>` — but a session called "a" then matched every
   * approval of a session called "a-b", showing one workspace what the runtime had proposed in
   * another. The record says which session it belongs to; that is what is read.
   */
  approvalsFor(sessionId: string): ApprovalRequest[] {
    return this.approvals.list().filter((a) => a.sessionId === sessionId);
  }

  /** Read without creating: an unknown id yields a fresh default and leaves the LRU untouched. */
  peekWorld(sessionId: string): WorldState {
    return this.sessions.get(sessionId)?.world ?? this.freshWorld(sessionId);
  }
  peekBlueprint(sessionId: string): UIBlueprint {
    return this.sessions.get(sessionId)?.blueprint ?? developmentBlueprint(this.deps.clock.iso());
  }

  /** Restore a session's belief state and body from persisted snapshots (resume). */
  hydrate(sessionId: string, state: { world?: WorldState; blueprint?: UIBlueprint }): { world: boolean; blueprint: boolean } {
    const s = this.session(sessionId);
    // A snapshot was written by whichever build was running then, and comes back unchecked from
    // storage. One missing field is enough to break the runtime for that session — a world
    // without its recent events threw inside the significance reflex, failing every ingest — so
    // what does not parse is refused here and the session keeps what it already had.
    const world = state.world ? WorldStateSchema.safeParse(state.world) : undefined;
    const blueprint = state.blueprint ? UIBlueprintSchema.safeParse(state.blueprint) : undefined;
    // the level is this runtime's setting, not something an earlier process gets to put back
    if (world?.success) s.world = { ...world.data, autonomy: { level: this.autonomyLevel } };
    if (blueprint?.success) {
      s.blueprint = blueprint.data;
      // the undo stack described the OLD blueprint — inverses would target ids that may not exist
      s.history = new MorphHistory();
      s.morphMeta = [];
      s.redoStack = [];
      s.lastMorphAt = undefined;
      s.lastMajorMorphAt = undefined;
    }
    return { world: world?.success === true, blueprint: blueprint?.success === true };
  }
  canUndo(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.history.canUndo ?? false; // read-only: never creates
  }
  canRedo(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.redoStack.length ?? 0) > 0; // read-only: never creates
  }
  historyDepth(sessionId: string): number {
    return this.sessions.get(sessionId)?.history.depth ?? 0;
  }
  /** The morph a redo would re-apply (for labeling) — top of the stack, never popped. */
  peekRedo(sessionId: string): { intent: string; variant?: string } | null {
    const e = this.sessions.get(sessionId)?.redoStack.at(-1);
    return e ? { intent: e.meta.intent, variant: e.meta.variant } : null;
  }

  /**
   * Re-apply the most recently undone morph. If that undo taught a dismissal, the lesson is
   * handed back (the person changed their mind) — weights never go below zero.
   */
  redo(sessionId: string): UIBlueprint | null {
    const s = this.sessions.get(sessionId); // an unknown id must not create (and evict) sessions
    if (!s) return null;
    let entry: SessionState["redoStack"][number] | undefined;
    let applied: ReturnType<typeof applyPatch> | undefined;
    // drain stale entries (the tree changed underneath them) in ONE call — a click either
    // redoes something or truthfully leaves canRedo false, never a string of silent no-ops
    while ((entry = s.redoStack[s.redoStack.length - 1])) {
      try {
        applied = applyPatch(s.blueprint, entry.patch, this.deps.clock.iso());
        break;
      } catch {
        s.redoStack.pop();
      }
    }
    if (!entry || !applied) return null;
    s.redoStack.pop();
    s.history.push(applied.inverse);
    s.morphMeta.push(entry.meta);
    while (s.morphMeta.length > s.history.depth) s.morphMeta.shift();
    if (entry.unlearn) s.memory.preferences.reinforce(entry.unlearn, -1);
    if (entry.relearn) s.memory.preferences.reinforce(entry.relearn); // a redone dismissal teaches again
    s.blueprint = applied.next;
    s.lastMorphAt = undefined;
    s.lastMajorMorphAt = undefined;
    return s.blueprint;
  }

  /** What the runtime has learned about this person that should outlive the session (P4). */
  exportMemory(sessionId: string): ExportedMemory {
    const m = this.session(sessionId).memory;
    return { preferences: m.preferences.entries(), patterns: m.patterns.entries() };
  }
  /**
   * Bring learned memory back (e.g. from a durable snapshot). Patterns restore with their
   * `suggested` flag, so a restart never re-offers a template the person already saw.
   * NOTE: a host that also REPLAYS the event log must import preferences only — replay
   * re-observes the patterns, and importing them too would double-count.
   */
  importMemory(sessionId: string, memory: { preferences?: Preference[]; patterns?: PatternCandidate[] } | null | undefined): void {
    if (!memory) return;
    const m = this.session(sessionId).memory;
    if (memory.preferences?.length) m.preferences.load(memory.preferences);
    if (memory.patterns?.length) m.patterns.load(memory.patterns);
  }

  /**
   * Public entry: serialize ingests per session so concurrent events cannot interleave.
   *
   * A body that knows where its own cursor is passes `attention`. A host that does not is judged
   * by what the belief was told through `user.focus_changed`; assuming nobody is typing instead
   * switched focus protection off everywhere but in the browser.
   */
  ingest(event: MatterEvent, attention?: AttentionState): Promise<IngestResult> {
    const s = this.session(event.sessionId);
    const run = s.queue.then(() => this.runIngest(event, attention));
    // keep the chain alive even if a run rejects, so later ingests still serialize
    s.queue = run.catch(() => undefined);
    return run;
  }

  private async runIngest(event: MatterEvent, attention?: AttentionState): Promise<IngestResult> {
    const s = this.session(event.sessionId);
    const audit: AuditRecord[] = [];

    // Reflex significance is judged against the world BEFORE the event is folded in — that is
    // what tells us the event matters (e.g. a recovery closes a problem that is still open here).
    let significance = evaluateSignificance(event, s.world, this.deps.significanceConfig);

    // Perception → world → continuous intent (Concept v2: always present, no error needed)
    const prevIntent = s.world.inferredIntent;
    s.world = reduce(s.world, event);
    const nextIntent = inferIntent(s.world);
    s.world = { ...s.world, inferredIntent: nextIntent };
    // Some intents can only be seen AFTER the event is folded in (e.g. the 6th alternation that
    // makes "switching"). An intent transition is itself significant — deliberate on it.
    if (!significance.shouldDeliberate && intentChanged(prevIntent, nextIntent) && nextIntent.label === "switching") {
      significance = { ...significance, shouldDeliberate: true, reasonCodes: [...significance.reasonCodes.filter((c) => c !== "reflex_only"), "intent_transition", "deliberate"] };
    }
    // The problem is over, so the tick alone would find nothing to do and its panel would stay for good.
    if (event.type === "runtime.reconcile" && s.owesRestore && s.world.activeProblems.length === 0) {
      significance = { ...significance, shouldDeliberate: true, reasonCodes: [...significance.reasonCodes.filter((c) => c !== "reflex_only"), "restore_held", "deliberate"] };
    }
    s.presence = nextPresence(s.presence, significance);

    const base: IngestResult = {
      sessionId: event.sessionId,
      worldState: s.world,
      significance,
      deliberated: false,
      capabilityRuns: [],
      morph: { applied: false, guardReasonCodes: [], dropped: [] },
      blueprint: s.blueprint,
      presence: s.presence,
      audit,
      patternSuggestions: [],
      pendingApprovals: [],
    };

    if (!significance.shouldDeliberate) {
      return base;
    }

    // Deliberation → structured decision
    const { decision: decided, route, providerId, usedFallback } = await this.deps.decisionEngine.evaluate({
      event,
      worldState: s.world,
      significance,
    });
    const { decision: known, unregistered } = withoutUnregistered(decided, (id) => this.deps.registry.has(id));
    // Approvals and the trail are keyed by this name. A model that used one twice had its second
    // question taken for one already asked, so the name is the event's and never the model's.
    const decision = { ...known, id: `dec-${event.id}` };
    audit.push(this.record(event.sessionId, "decision", { id: decision.id, reasonSummary: decision.reasonSummary, providerId, usedFallback }));
    // By name only: the input a model wrote for something that does not exist is not worth keeping.
    if (unregistered.length > 0) {
      audit.push(this.record(event.sessionId, "capability_unregistered", { decisionId: decision.id, capabilityIds: unregistered }));
    }

    // Permission → capability execution (only authorized, read-only in MVP)
    const items = decision.capabilityPlan.capabilities.map((c) => ({
      capabilityId: c.capabilityId,
      risk: this.deps.registry.riskOf(c.capabilityId) ?? ("external_effect" as const),
      // what the capability itself says it needs, read from the registry rather than the plan:
      // the plan is written by the model, the manifest by whoever registered the capability
      requiredPermissions: this.deps.registry.permissionsOf(c.capabilityId),
    }));
    const permission = evaluatePlan(items, this.autonomyLevel, this.granted);
    // by the item and not by its name: a plan may name one capability twice, with two inputs
    const planned = new Map(
      items.map((item, i) => [
        item as PermissionItem,
        {
          input: decision.capabilityPlan.capabilities[i]?.input,
          missingPermissions: permission.verdicts[i]?.missingPermissions ?? [],
          nth: items.slice(0, i).filter((other) => other.capabilityId === item.capabilityId).length + 1,
        },
      ]),
    );
    const capabilityRuns = await this.executor.executeMany(
      permission.authorized.map((i) => ({ capabilityId: i.capabilityId, input: planned.get(i)?.input })),
      { sessionId: event.sessionId, worldState: s.world, now: this.deps.clock.iso() },
    );

    // Risky capabilities do not auto-run — create an approval request a human must decide on.
    const pendingApprovals: ApprovalRequest[] = [];
    for (const item of permission.needsApproval) {
      const { input, missingPermissions = [], nth = 1 } = planned.get(item) ?? {};
      const id = `appr-${event.sessionId}-${decision.id}-${item.capabilityId}${nth > 1 ? `-${nth}` : ""}`;
      if (this.approvals.get(id)) continue;
      // A person asked to approve something is owed the actual reason. Blaming the autonomy
      // level for a capability that was stopped by an ungranted permission would be the wrong
      // reason, and the one thing they need to know to decide.
      const req = this.approvals.create({
        id,
        sessionId: event.sessionId,
        capabilityId: item.capabilityId,
        risk: item.risk,
        reasonCode: missingPermissions.length > 0 ? "permission_not_granted" : "risk_above_autonomy",
        missingPermissions,
        reason:
          missingPermissions.length > 0
            ? `capability needs a permission that has not been granted: ${missingPermissions.join(", ")}`
            : `${item.risk} capability requires approval at autonomy level ${this.autonomyLevel}`,
        createdAt: this.deps.clock.iso(),
      });
      this.pendingExecutions.set(id, { capabilityId: item.capabilityId, input, sessionId: event.sessionId });
      // The approval store forgets answered questions at its ceiling. A plan still waiting on one
      // that is gone can never run again, so it goes with it rather than sitting here holding its
      // input for the life of the process.
      if (this.pendingExecutions.size > MAX_APPROVALS) {
        for (const key of [...this.pendingExecutions.keys()]) {
          if (!this.approvals.get(key)) this.pendingExecutions.delete(key);
        }
      }
      pendingApprovals.push(req);
      audit.push(this.record(event.sessionId, "approval_required", { approvalId: id, capabilityId: item.capabilityId, risk: item.risk }));
    }

    // Morphology → guard → apply
    const intent = decision.uiPlan?.intent ?? "none";
    // Experience shapes the body: if episodic memory has seen this situation before, the
    // incident surfaces WITH that knowledge (a "recurring ×N" badge). Episodes are recorded
    // after a morph applies, so past occurrences + this one = recurrence.
    const morphContext = `${decision.recommendedMode ?? "development"}.${intent}`;
    const recurrence =
      intent === "surface_incident" ? s.memory.episodic.search(morphContext).length + 1 : 0;

    const morph: MorphOutcome = { applied: false, guardReasonCodes: [], dropped: [] };
    let learned: IngestResult["learned"];
    let retryAfterMs: number | undefined;

    // Learning (Concept v2 P4): a person who keeps dismissing a kind of augmentation has told
    // us something. After DISMISS_THRESHOLD undos of the same variant, the runtime stops
    // offering it in this session — the body adapts to the person, not only to the situation.
    const prefKey = `dismissed:${intent}:${decision.uiPlan?.variant ?? ""}`;
    const dismissals = s.memory.preferences.weightOf(prefKey);
    const learnedSuppress = intent === "augment" && dismissals >= DISMISS_THRESHOLD;
    if (learnedSuppress) {
      learned = { suppressed: `${intent}:${decision.uiPlan?.variant ?? ""}`, dismissals };
      morph.guardReasonCodes.push("learned_preference");
      audit.push(this.record(event.sessionId, "morph_suppressed", { intent, variant: decision.uiPlan?.variant, dismissals, reason: "learned_preference" }));
    }

    let desired = learnedSuppress ? null : planMorph(s.blueprint, intent, decision.id, decision.uiPlan?.variant, recurrence, s.world.activeProblems);
    // Feedback into the body: capability outputs resolve declared data bindings (spec §5),
    // so the morphed workspace shows LIVE diagnostics, not placeholder content.
    if (desired) {
      const lookup = new Map(capabilityRuns.filter((r) => r.result.ok).map((r) => [r.capabilityId, r.result.output]));
      desired = resolvePatchBindings(desired, lookup);
    }
    let patternSuggestions: PatternCandidate[] = [];

    if (desired && !canReshape(this.autonomyLevel)) {
      if (intent === "restore_normal") s.owesRestore = true;
      morph.guardReasonCodes.push("autonomy_below_adaptive");
      morph.dropped = desired.operations.map((op) => `${op.op}:autonomy_below_adaptive`);
      audit.push(
        this.record(event.sessionId, "morph_blocked", {
          intent,
          reasonCodes: ["autonomy_below_adaptive"],
          autonomyLevel: this.autonomyLevel,
        }),
      );
    } else if (desired) {
      const deEscalation = intent === "restore_normal";
      // De-escalations (reducing the UI back to normal) are not rate-limited — neither by the
      // major-change dwell time nor by the cooldown — since they reduce, not add, complexity.
      const policy = deEscalation
        ? { ...(this.deps.policy ?? DEFAULT_MORPH_POLICY), majorDwellMs: 0, cooldownMs: 0 }
        : this.deps.policy ?? DEFAULT_MORPH_POLICY;
      const guard = guardPatch({
        currentUI: s.blueprint,
        desiredPatch: desired,
        attention: attention ?? s.world.attention,
        confidence: decision.uiPlan?.confidence ?? significance.score,
        severity: event.severity,
        now: this.deps.clock.ms(),
        lastMorphAt: s.lastMorphAt,
        lastMajorMorphAt: s.lastMajorMorphAt,
        policy,
      });
      morph.guardReasonCodes = guard.reasonCodes;
      morph.dropped = guard.dropped.map((d) => `${d.op.op}:${d.reason}`);
      // What an incident or a recovery does to the layout around it (folding the files away,
      // opening them again) only makes sense next to the panel arriving or leaving. With that part
      // held, the rest is a change nobody decided on, and may point at a panel that never came.
      const structural = (patch: UIPatch) => patch.operations.some((op) => isStructuralOp(op.op));
      const allowed = guard.allowed && (structural(guard.patch) || !structural(desired));
      if (!allowed) {
        if (deEscalation) s.owesRestore = true;
        // timing holds are temporary — tell the host when to try again (as an EVENT, so replay sees it too)
        const now = this.deps.clock.ms();
        if (guard.reasonCodes.includes("cooldown_active") && s.lastMorphAt !== undefined) {
          retryAfterMs = Math.max(250, policy.cooldownMs - (now - s.lastMorphAt) + 100);
        } else if (guard.reasonCodes.includes("major_dwell_active") && s.lastMajorMorphAt !== undefined) {
          retryAfterMs = Math.max(250, policy.majorDwellMs - (now - s.lastMajorMorphAt) + 100);
        }
      }

      // A patch can pass the guard and still be impossible against this tree: a target that
      // moved, an id the tree already uses. Refuse it the way the guard would rather than
      // letting it out of ingest — an unusable body is worse than an unchanged one.
      let applied: ApplyResult | null = null;
      let applyError: string | undefined;
      if (allowed) {
        try {
          applied = applyPatch(s.blueprint, guard.patch, this.deps.clock.iso());
        } catch (err) {
          applyError = err instanceof MorphApplyError ? err.message : `apply failed: ${String(err)}`;
        }
      }

      if (applied) {
        const { next, inverse } = applied;
        s.history.push(inverse);
        s.morphMeta.push({
          intent,
          variant: decision.uiPlan?.variant,
          componentIds: guard.patch.operations.flatMap((op) => (op.op === "add" || op.op === "replace" ? [op.component.id] : [])),
        });
        while (s.morphMeta.length > s.history.depth) s.morphMeta.shift(); // stays paired with the bounded MorphHistory
        s.redoStack = []; // a new morph invalidates anything waiting to be redone
        s.blueprint = next;
        const t = this.deps.clock.ms();
        s.lastMorphAt = t;
        if (deEscalation) s.owesRestore = false;
        if (!deEscalation) s.lastMajorMorphAt = t;
        morph.applied = true;
        morph.patch = guard.patch;
        s.presence = "acting";
        audit.push(this.record(event.sessionId, "ui_morph", { intent, patchId: guard.patch.patchId }));

        // Experience: remember this situation, reinforce the preference, and detect patterns.
        const iso = this.deps.clock.iso();
        s.memory.episodic.record({
          id: decision.id,
          at: iso,
          context: `${decision.recommendedMode ?? "development"}.${intent}`,
          summary: decision.reasonSummary,
          eventTypes: [event.type],
        });
        s.memory.preferences.reinforce(`morph:${intent}`);
        // system-internal ticks (reconcile) are not the person's behavior — never a pattern
        if (event.source !== "system") s.memory.patterns.observe(`${event.type}->${intent}`, iso);
        patternSuggestions = s.memory.patterns.takeSuggestions();
      } else if (applyError !== undefined) {
        morph.guardReasonCodes = [...morph.guardReasonCodes, "structurally_impossible"];
        morph.dropped = [...morph.dropped, `patch:${applyError}`];
        audit.push(
          this.record(event.sessionId, "morph_blocked", {
            intent,
            reasonCodes: ["structurally_impossible"],
            detail: applyError,
          }),
        );
      } else {
        audit.push(this.record(event.sessionId, "morph_blocked", { intent, reasonCodes: guard.reasonCodes }));
      }
    }

    this.reflectApprovalPresence(s, pendingApprovals, morph.applied);

    return {
      ...base,
      worldState: s.world,
      deliberated: true,
      decision,
      route,
      providerId,
      usedFallback,
      permission,
      capabilityRuns,
      morph,
      blueprint: s.blueprint,
      presence: s.presence,
      patternSuggestions,
      pendingApprovals,
      learned,
      retryAfterMs,
    };
  }

  /** Reflect pending approvals in the AI presence (no morph applied but consent is needed). */
  private reflectApprovalPresence(s: SessionState, pending: ApprovalRequest[], morphed: boolean): void {
    if (pending.length > 0 && !morphed) s.presence = "waiting_for_approval";
  }

  /** Approve a pending capability and execute it (records an audit run). */
  async approve(approvalId: string): Promise<(ExecutionOutcome & { sessionId: string }) | null> {
    const pending = this.pendingExecutions.get(approvalId);
    const req = this.approvals.approve(approvalId);
    if (!pending || !req) return null;
    this.pendingExecutions.delete(approvalId);
    const s = this.session(pending.sessionId);
    const outcome = await this.executor.execute(pending.capabilityId, pending.input, {
      sessionId: pending.sessionId,
      worldState: s.world,
      now: this.deps.clock.iso(),
    });
    return { ...outcome, sessionId: pending.sessionId };
  }

  /** Reject a pending capability; it will not run. */
  reject(approvalId: string): ApprovalRequest | undefined {
    this.pendingExecutions.delete(approvalId);
    const req = this.approvals.reject(approvalId);
    // Drop the record so the same capability can be re-offered if the situation recurs.
    this.approvals.delete(approvalId);
    return req;
  }

  /**
   * Revert the most recent morph.
   * - `learn` (default true): count this as a dismissal of that morph's kind (see DISMISS_THRESHOLD).
   *   Multi-step "go back" gestures should pass `learn: false`.
   * - `componentId`: the card the person actually dismissed. If the top morph did not introduce
   *   that component, the undo still happens but is NOT counted as a dismissal of it.
   */
  undo(sessionId: string, opts: { learn?: boolean; componentId?: string } = {}): UIBlueprint | null {
    const s = this.sessions.get(sessionId); // an unknown id must not create (and evict) sessions
    if (!s) return null;
    const inverse = s.history.peek();
    if (!inverse) return null;
    const top = s.morphMeta[s.morphMeta.length - 1];
    if (opts.componentId && top && !top.componentIds.includes(opts.componentId)) {
      // The person dismissed a specific card that is NOT the newest morph. Popping the stack would
      // revert something else, so remove just that card (itself an undoable step) and count the
      // dismissal against the morph that introduced it.
      const owner = [...s.morphMeta].reverse().find((m) => m.componentIds.includes(opts.componentId!));
      if (!owner) return null; // nothing we introduced has that id — refuse rather than guess
      const remove: UIPatch = {
        patchId: `patch-dismiss-${opts.componentId}`,
        fromWorkspaceId: "ws-dev",
        decisionId: "user-dismiss",
        operations: [{ op: "remove", targetId: opts.componentId }],
      };
      let applied: ReturnType<typeof applyPatch>;
      try {
        applied = applyPatch(s.blueprint, remove, this.deps.clock.iso());
      } catch {
        return null; // stale click — the card is already gone; nothing to do, nothing to learn
      }
      const { next, inverse: inv } = applied;
      s.history.push(inv);
      const taught = (opts.learn ?? true) ? `dismissed:${owner.intent}:${owner.variant ?? ""}` : undefined;
      s.morphMeta.push({ intent: "dismiss", variant: opts.componentId, componentIds: [opts.componentId], refund: taught });
      while (s.morphMeta.length > s.history.depth) s.morphMeta.shift();
      s.redoStack = []; // a dismissal is a new action — nothing older may be redone over it
      if (taught) s.memory.preferences.reinforce(taught);
      s.blueprint = next;
      s.lastMorphAt = undefined;
      s.lastMajorMorphAt = undefined;
      return s.blueprint;
    }
    // apply FIRST — if the inverse cannot apply, nothing is popped and nothing is learned.
    // Refuse it the way the three other callers of applyPatch do. This one has an HTTP route
    // directly in front of it, so a throw here is a 500 on a button a person pressed, and the
    // session is left with its stack and its tree out of step.
    let applied: ReturnType<typeof applyPatch>;
    try {
      applied = applyPatch(s.blueprint, inverse, this.deps.clock.iso());
    } catch {
      return null;
    }
    const { next, inverse: redoPatch } = applied;
    s.history.pop();
    const meta = s.morphMeta.pop();
    const learn = (opts.learn ?? true) && meta?.intent !== "dismiss" && (!opts.componentId || !!meta?.componentIds.includes(opts.componentId));
    const unlearn = meta && learn ? `dismissed:${meta.intent}:${meta.variant ?? ""}` : undefined;
    if (unlearn) s.memory.preferences.reinforce(unlearn);
    // undoing a DISMISSAL brings the card back — the lesson it taught is handed back too,
    // and redoing that dismissal re-teaches it (symmetry: no weight from mind-changing loops)
    const relearn = meta?.intent === "dismiss" ? meta.refund : undefined;
    if (relearn) s.memory.preferences.reinforce(relearn, -1);
    if (meta) {
      // no meta = pairing invariant broken — offering no redo beats guessing (junk keys)
      s.redoStack.push({ patch: redoPatch, meta, unlearn, relearn });
      if (s.redoStack.length > 50) s.redoStack.shift();
    }
    s.blueprint = next;
    // Undo is a deliberate user action — clear morph timing so a re-morph isn't rate-limited.
    s.lastMorphAt = undefined;
    s.lastMajorMorphAt = undefined;
    return s.blueprint;
  }

  /**
   * One entry in a session's audit trail.
   *
   * The number is the session's own, not this core's. It used to be a counter across every
   * session the core was serving, and an event log is one session's — so replaying a log taken
   * off a busy runtime produced a different set of numbers from the ones that were recorded,
   * and "replay the log and compare the audit trail" did not hold. The session is in the id as
   * well as the record, so two sessions still cannot be handed the same one.
   */
  private record(sessionId: string, kind: string, detail: Record<string, unknown>): AuditRecord {
    const s = this.session(sessionId);
    return { id: `aud-${sessionId}-${++s.auditSeq}`, at: this.deps.clock.iso(), sessionId, kind, detail };
  }
}

export * from "./factory";
export * from "./replay";
