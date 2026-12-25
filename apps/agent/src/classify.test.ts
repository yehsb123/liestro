import { describe, it, expect } from "vitest";
import { classifyLine, OutputTracker } from "./shape";

/**
 * The agent reads whatever you pipe into it, and a test run's output is mixed with the
 * application's own logging. Anything that is not a run changing state must stay silent —
 * otherwise the body opens an incident because a request in an integration test returned 500.
 */
describe("classifyLine — an app log is not a test result", () => {
  const quiet = [
    "GET /users/42 failed with 500",
    "Error: 3 failed login attempts detected",
    "warn: 2 failing health checks in cluster",
    "TODO: fix the failed migration script",
    "Downloaded 42 passed certificates",
    "[particle-agent] runtime rejected development.test_failed: 401",
    "npm ERR! code ELIFECYCLE",
    "at Object.<anonymous> (/app/test.js:1:1)",
    "const password = 'hunter2'",
    "",
    "   ",
  ];

  it("stays silent on prose, log lines and stack frames", () => {
    for (const line of quiet) expect(classifyLine(line), line).toBeNull();
  });

  it("still recognises the summary lines of every runner we support", () => {
    const summaries: [string, ReturnType<typeof classifyLine>][] = [
      ["      Tests  1 failed | 17 passed (18)", "test_fail"],
      ["      Tests  18 passed (18)", "test_pass"],
      ["Tests:       2 failed, 5 passed, 7 total", "test_fail"],
      ["Tests:       7 passed, 7 total", "test_pass"],
      ["  1 failing", "test_fail"],
      ["  3 passing (40ms)", "test_pass"],
      ["  1 failed", "test_fail"],
      ["  15 passed (1.1m)", "test_pass"],
      [" FAIL  src/shape.test.ts > x", "test_fail"],
    ];
    for (const [line, expected] of summaries) expect(classifyLine(line), line).toBe(expected);
  });

  it("reads a compiler error as a build failure, not a test failure", () => {
    expect(classifyLine("src/a.ts(3,5): error TS2345: Argument of type")).toBe("build_fail");
    expect(classifyLine("Found 2 errors in 1 file.")).toBe("build_fail");
    expect(classifyLine("Failed to compile.")).toBe("build_fail");
    expect(classifyLine(" ✓ Compiled successfully in 4.2s")).toBe("build_ok");
    expect(classifyLine("✓ built in 812ms")).toBe("build_ok");
  });
});

describe("a compiler that found nothing wrong", () => {
  it("is a build that passed, not one that failed with zero errors", () => {
    // what `tsc --watch` prints every time the project compiles
    expect(classifyLine("[3:41:07 PM] Found 0 errors. Watching for file changes.")).toBe("build_ok");
    expect(classifyLine("Found 0 errors.")).toBe("build_ok");
    expect(classifyLine("Found 10 errors in 2 files.")).toBe("build_fail");
    expect(classifyLine("Found 1 error in src/a.ts:3")).toBe("build_fail");
  });

  it("says nothing on a clean start, and is the recovery after a broken build", () => {
    const t = new OutputTracker();
    expect(t.feed("Found 0 errors. Watching for file changes.")).toBeNull();
    expect(t.feed("Found 2 errors. Watching for file changes.")).toMatchObject({ type: "development.build_failed", payload: { errors: 2 } });
    expect(t.feed("Found 0 errors. Watching for file changes.")?.type).toBe("development.build_succeeded");
  });
});

describe("OutputTracker — a watch run reports transitions, not every line", () => {
  it("stays quiet while the state holds and speaks only when it flips", () => {
    const t = new OutputTracker();
    const say = (line: string) => t.feed(line)?.type ?? null;

    // a long failing watch session: only the first line is news
    expect(say("      Tests  2 failed | 5 passed (7)")).toBe("development.test_failed");
    expect(say("      Tests  2 failed | 5 passed (7)")).toBeNull();
    expect(say("      Tests  3 failed | 4 passed (7)")).toBeNull();
    expect(say("GET /users failed with 500")).toBeNull(); // app noise never moves the state

    // it goes green: that is a recovery
    expect(say("      Tests  7 passed (7)")).toBe("development.test_passed");
    expect(say("      Tests  7 passed (7)")).toBeNull();
    // and red again
    expect(say("      Tests  1 failed | 6 passed (7)")).toBe("development.test_failed");
  });

  it("tracks the build and the tests independently", () => {
    const t = new OutputTracker();
    expect(t.feed("Found 3 errors in 2 files.")?.type).toBe("development.build_failed");
    expect(t.feed("      Tests  1 failed | 1 passed (2)")?.type).toBe("development.test_failed");
    expect(t.feed(" ✓ Compiled successfully")?.type).toBe("development.build_succeeded");
    expect(t.feed("      Tests  2 passed (2)")?.type).toBe("development.test_passed");
  });

  it("carries the count from the summary line", () => {
    const t = new OutputTracker();
    expect(t.feed("      Tests  4 failed | 1 passed (5)")?.payload).toEqual({ failing: 4 });
    const b = new OutputTracker();
    expect(b.feed("Found 7 errors in 3 files.")?.payload).toEqual({ errors: 7 });
  });

  it("a first-ever green run is not news, a recovery is", () => {
    const fresh = new OutputTracker();
    expect(fresh.feed("      Tests  9 passed (9)")).toBeNull(); // nothing was broken
    expect(fresh.feed("Compiled successfully")).toBeNull();
    const broken = new OutputTracker();
    broken.feed("      Tests  1 failed | 8 passed (9)");
    expect(broken.feed("      Tests  9 passed (9)")?.type).toBe("development.test_passed");
  });

  it("sends every signal as development-sourced, with a sensible severity", () => {
    const t = new OutputTracker();
    const fail = t.feed("      Tests  1 failed | 0 passed (1)")!;
    expect(fail.source).toBe("development");
    expect(fail.severity).toBe("warning");
    const pass = t.feed("      Tests  1 passed (1)")!;
    expect(pass.severity).toBe("info");
  });
});

/**
 * Two runners spread one result over several lines, and read a line at a time each of those looks
 * like a run of its own. Playwright writes what failed and then what passed; Mocha writes what
 * passed and then what failed. Either way a run that failed was reported as a recovery.
 */
describe("a run whose summary takes more than one line", () => {
  const said = (t: OutputTracker, lines: string[]) => [...lines.map((l) => t.feed(l)), ...t.end()].flatMap((s) => (s ? [s.type] : []));
  const FAILED = "development.test_failed";
  const PASSED = "development.test_passed";

  // copied from generateSummaryMessage in playwright 1.62.1
  const playwrightRed = [
    "",
    "Running 6 tests using 1 worker",
    "",
    "  1 failed",
    "    [chromium] › a.spec.ts:3:1 › pays ─────────",
    "  1 flaky",
    "    [chromium] › b.spec.ts:9:1 › logs in ──────",
    "  2 skipped",
    "  5 passed (3.2s)",
  ];
  const playwrightGreen = ["", "Running 6 tests using 1 worker", "", "  6 passed (3.1s)"];
  const mochaRed = ["", "  3 passing (40ms)", "  1 pending", "  1 failing", "", "  1) cart", "       adds:", "     Error: no", ""];
  const mochaGreen = ["", "  4 passing (38ms)", ""];

  it("is one failure in Playwright's order, with the recovery left to the next run", () => {
    const t = new OutputTracker();
    expect(said(t, playwrightRed)).toEqual([FAILED]);
    expect(said(t, playwrightRed)).toEqual([]); // still red: nothing changed
    expect(said(t, playwrightGreen)).toEqual([PASSED]);
  });

  it("is one failure when the two lines stand next to each other", () => {
    expect(said(new OutputTracker(), ["1 failed", "5 passed"])).toEqual([FAILED]);
  });

  it("does not swallow the recovery after a Playwright run in which nothing passed", () => {
    const t = new OutputTracker();
    expect(said(t, ["Running 1 test using 1 worker", "", "  1 failed", "    a.spec.ts:3:1 › pays ─────"])).toEqual([FAILED]);
    expect(said(t, playwrightGreen)).toEqual([PASSED]);
  });

  it("is one failure in Mocha's order, and still red is still nothing new", () => {
    const t = new OutputTracker();
    expect(said(t, mochaRed)).toEqual([FAILED]);
    expect(said(t, mochaRed)).toEqual([]);
    expect(said(t, mochaGreen)).toEqual([PASSED]);
  });

  it("reports a Mocha recovery when the output ends on the passing line", () => {
    const t = new OutputTracker();
    said(t, mochaRed);
    expect(said(t, ["  4 passing (38ms)"])).toEqual([PASSED]);
  });

  it("is a failure when a file could not be loaded and every test that ran passed", () => {
    // copied from vitest 2.1.9, which left with exit code 1, and jest's way of writing the same
    const vitestRed = [" FAIL  bad.test.ts [ bad.test.ts ]", "", " Test Files  1 failed | 1 passed (2)", "      Tests  1 passed (1)", "   Duration  1.2s"];
    const jestRed = ["Test Suites: 1 failed, 1 passed, 2 total", "Tests:       1 passed, 1 total"];
    for (const red of [vitestRed, jestRed]) {
      const t = new OutputTracker();
      expect(said(t, red)).toEqual([FAILED]);
      expect(said(t, [" Test Files  2 passed (2)", "      Tests  2 passed (2)"])).toEqual([PASSED]);
    }
  });

  it("is no recovery when a Playwright run was cut short", () => {
    const t = new OutputTracker();
    said(t, playwrightRed);
    expect(said(t, ["  1 interrupted", "    [chromium] › a.spec.ts:3:1 › pays ─────", "  5 passed (3.2s)"])).toEqual([]);
  });

  it("is a failure when Playwright adds an error outside any test", () => {
    const red = ["  5 passed (3.2s)", "  1 error was not a part of any test, see above for details"];
    const t = new OutputTracker();
    expect(said(t, red)).toEqual([FAILED]);
    expect(said(t, red)).toEqual([]);
    expect(said(t, playwrightGreen)).toEqual([PASSED]);
  });

  it("loses neither signal when the line that settles a recovery is news itself", () => {
    const t = new OutputTracker();
    said(t, mochaRed);
    expect(said(t, ["  4 passing (38ms)", "Failed to compile."])).toEqual([PASSED, "development.build_failed"]);
  });
});
