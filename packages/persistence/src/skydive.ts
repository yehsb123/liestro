import type { Actor, Judge } from "@particle/server-core";

/**
 * The judge that Skydive answers for. There is none yet, so the server's own model judges.
 *
 * Nothing in this repository says what Skydive's interface is, so none was made up. This is the only place
 * that changes when it is known: see `docs/adr/0023-screen-runs-and-the-judge.md` for what has to be known.
 * It is made for one person, because a key it needs is lent to that person only.
 */
export const skydiveJudge: ((owner: Actor) => Judge) | undefined = undefined;
