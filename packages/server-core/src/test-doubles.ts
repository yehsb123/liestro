/**
 * Whether plain actors and executors with no isolation behind them are accepted. Off unless a test
 * turns it on.
 *
 * `index.ts` does not export this file and the package exports nothing else, so no other package
 * can reach the switch. No environment variable turns it on either.
 */
let allowed = false;

export function testDoublesAllowed(): boolean {
  return allowed;
}

export function allowTestDoubles(on: boolean): void {
  allowed = on;
}
