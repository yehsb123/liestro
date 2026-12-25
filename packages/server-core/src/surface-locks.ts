import type { ServerActionKind } from "./actions";

/** What a session has one of: one browser profile, and one screen with one pointer and one keyboard. */
export type Surface = "browser" | "desktop";

export function surfaceOf(kind: ServerActionKind): Surface | undefined {
  if (kind.startsWith("browser.")) return "browser";
  return kind.startsWith("desktop.") ? "desktop" : undefined;
}

/**
 * Who is using a session's browser or desktop in this process. It is taken before a worker is opened,
 * because two Chromiums on one profile damage it, and a click lands somewhere else when somebody moves
 * the window in between. Reads count as well: they open the page again.
 *
 * It does not reach other processes. There the claim in the ledger does the same, one step later: see
 * `resourceKey` in `execution.ts`.
 */
export class SurfaceLocks {
  private readonly held = new Set<string>();

  /** A function that gives it back, or nothing when somebody else has it. Nobody is made to wait. */
  tryHold(sessionId: string, surface: Surface): (() => void) | undefined {
    const key = JSON.stringify([sessionId, surface]);
    if (this.held.has(key)) return undefined;
    this.held.add(key);
    let mine = true;
    return () => {
      // a second call must not take it away from whoever has it by then
      if (mine) this.held.delete(key);
      mine = false;
    };
  }
}
