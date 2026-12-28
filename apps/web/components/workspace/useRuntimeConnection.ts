"use client";

/**
 * The body's end of the connected runtime: one socket, one mode, and the patches that arrive on it.
 *
 * Local and connected are two different brains for the same body, and everything that differs
 * between them lives here — which runtime is in charge, whether its socket is up, what to do with
 * a message it pushes, and the shape-level summaries of the other bodies on it. The body keeps
 * its own state; this hook is what writes into it on the runtime's behalf.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ApprovalRequest, AutonomyLevel, SessionSummary, UIBlueprint } from "@particle/contracts";
import type { RuntimeCore } from "@particle/runtime-core";
import type { DebugState } from "../DeveloperInspector";
import { RuntimeClient, type ServerMessage } from "../../lib/runtimeClient";
import { mergeSuggestions, type Suggestion } from "../../lib/suggestions";
import { AUTO_CONNECT, SESSION, whyNot, type Learned, type LogEntry, type Presence } from "./session";

/** Everything the runtime is allowed to change in the body it is driving. */
export type ConnectionBody = {
  core: React.RefObject<RuntimeCore>;
  pushLog: (text: string, kind: LogEntry["kind"]) => void;
  addApprovals: (incoming: ApprovalRequest[]) => void;
  setApprovals: React.Dispatch<React.SetStateAction<ApprovalRequest[]>>;
  setBlueprint: React.Dispatch<React.SetStateAction<UIBlueprint>>;
  setCanUndo: React.Dispatch<React.SetStateAction<boolean>>;
  setCanRedo: React.Dispatch<React.SetStateAction<boolean>>;
  setAutonomy: React.Dispatch<React.SetStateAction<AutonomyLevel>>;
  setPresence: React.Dispatch<React.SetStateAction<Presence>>;
  setDebug: React.Dispatch<React.SetStateAction<DebugState>>;
  setPatternSugs: React.Dispatch<React.SetStateAction<Suggestion[]>>;
  setLearned: React.Dispatch<React.SetStateAction<Learned | null>>;
};

export function useRuntimeConnection(body: ConnectionBody) {
  const { core, pushLog, addApprovals, setApprovals, setBlueprint, setCanUndo, setCanRedo, setAutonomy, setPresence, setDebug, setPatternSugs, setLearned } = body;
  const [mode, setMode] = useState<"local" | "connected">("local");
  const [connected, setConnected] = useState(false);
  const [otherSessions, setOtherSessions] = useState<SessionSummary[]>([]);
  const client = useRef<RuntimeClient | null>(null);
  /** Whether a runtime switch is already in flight; see toggleMode. */
  const switching = useRef<object | null>(null);

  /** Counts the frames that change what `readServer` reads; see there. */
  const frames = useRef(0);

  const handleServerMessage = useCallback(
    (m: ServerMessage) => {
      if (m.kind === "ui_patch" || m.kind === "approval_asked" || m.kind === "approval_decided") frames.current++;
      if (m.kind === "ui_patch") {
        setBlueprint(m.blueprint);
        setCanUndo(true);
        setPresence("acting");
        pushLog("server morph → ui_patch", "morph");
        setTimeout(() => setPresence("observing"), 600);
      } else if (m.kind === "world_state_changed") {
        setDebug((d) => ({ ...d, worldState: m.worldState }));
        setAutonomy(m.worldState.autonomy.level);
      } else if (m.kind === "ai_presence_changed") {
        setPresence(m.state);
      } else if (m.kind === "pattern_suggestions") {
        setPatternSugs((p) => mergeSuggestions(p, m.suggestions));
      } else if (m.kind === "learned") {
        setLearned(m.learned);
      } else if (m.kind === "decision_created") {
        setDebug((d) => ({ ...d, audit: [...m.audit, ...d.audit].slice(0, 60) }));
        pushLog("server decision", "note");
      } else if (m.kind === "approval_asked") {
        // this body may not be the one whose event caused the question
        addApprovals(m.approvals);
      } else if (m.kind === "approval_decided") {
        // somebody decided this one — here, in another tab, or in the side panel
        setApprovals((a) => a.filter((x) => x.id !== m.approvalId));
        pushLog(`approval ${m.decision} (server)`, m.decision === "approved" ? "morph" : "note");
      }
    },
    [pushLog, addApprovals, setApprovals, setBlueprint, setCanUndo, setAutonomy, setPresence, setDebug, setPatternSugs, setLearned],
  );

  /**
   * The body and the open questions as the runtime has them now. False when it could not be read.
   *
   * The socket only carries what happens while it is up, so this runs on connecting and again
   * each time a dropped socket comes back.
   */
  const readServer = useCallback(
    async (c: RuntimeClient): Promise<boolean> => {
      try {
        let heard: number;
        let ui: UIBlueprint | null;
        let open: ApprovalRequest[];
        do {
          // a frame that lands while the answer travels is newer than the answer: ask again
          heard = frames.current;
          [ui, open] = await Promise.all([c.getUI(), c.approvals()]);
          if (client.current !== c) return true; // superseded while we waited
        } while (heard !== frames.current);
        setApprovals(open);
        // Keeping what is on screen beats replacing it with nothing: the socket may still bring
        // a patch this build can read, and an unreadable answer is a different thing from
        // silence.
        if (ui) setBlueprint(ui);
        else pushLog("runtime answered with a body this build cannot read", "blocked");
        return true;
      } catch (err) {
        if (client.current === c) pushLog(`could not reach runtime server (pnpm runtime) — ${whyNot(err)}`, "blocked");
        return false;
      }
    },
    [pushLog, setApprovals, setBlueprint],
  );

  const toggleMode = useCallback(async () => {
    // One switch at a time. `mode` is state, and the switch awaits the runtime's first answer
    // before it is written, so a second entry in that window still read "local", built a second
    // client over the first and left the first socket with nobody holding a handle to close it —
    // two sockets pushing patches into one body.
    if (switching.current) return;
    const turn = {};
    switching.current = turn;
    try {
      // approvals/audit are per-runtime; clear cross-mode state when switching runtimes.
      setApprovals([]);
      if (mode === "local") {
        const c = new RuntimeClient(SESSION);
        client.current?.disconnect(); // never leave one open with nothing pointing at it
        client.current = c;
        // What happens between the first read and the socket coming up reaches nobody, so the
        // first time it opens counts as coming back too.
        let missed = true;
        c.connect(handleServerMessage, (open) => {
          setConnected(open);
          if (!open) missed = true;
          else if (missed) {
            missed = false;
            void readServer(c).then((read) => { if (!read) missed = true; });
          }
        });
        setMode("connected"); // committed before the await: nothing below changes it
        await readServer(c);
      } else {
        client.current?.disconnect();
        client.current = null;
        setConnected(false);
        setMode("local");
        setBlueprint(core.current.getBlueprint(SESSION));
        setCanUndo(core.current.canUndo(SESSION));
        setCanRedo(core.current.canRedo(SESSION));
        setAutonomy(core.current.getAutonomyLevel());
        setPresence((p) => (p === "evaluating" ? "observing" : p)); // the server's verdict will not be drawn
        // the core still holds these questions, and nothing else would ever show them again
        setApprovals(core.current.approvalsFor(SESSION).filter((a) => a.status === "pending"));
        pushLog("switched to local runtime", "note");
      }
    } finally {
      if (switching.current === turn) switching.current = null; // a remount may have started its own
    }
  }, [mode, handleServerMessage, readServer, pushLog, core, setApprovals, setBlueprint, setCanUndo, setCanRedo, setAutonomy, setPresence]);

  // Multi-session view: while connected, poll the runtime's shape-level session summaries.
  useEffect(() => {
    if (mode !== "connected") {
      setOtherSessions([]);
      return;
    }
    let alive = true;
    const tick = () => {
      void client.current?.sessions().then((list) => {
        if (alive) setOtherSessions(list);
      }).catch(() => undefined);
    };
    tick();
    const t = setInterval(tick, 8_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [mode]);

  // Embedded body (extension side panel opens /?connect=1&session=ext): connect to the runtime once.
  const toggleModeRef = useRef(toggleMode);
  toggleModeRef.current = toggleMode;
  useEffect(() => {
    if (AUTO_CONNECT) void toggleModeRef.current();
    // Strict mode mounts, unmounts and mounts again before the first switch is answered. What is
    // closed here has to stop counting as a switch in flight, or the second mount is turned away
    // and the body says "server" with no socket behind it.
    return () => {
      client.current?.disconnect();
      client.current = null;
      switching.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { mode, connected, client, otherSessions, toggleMode };
}
