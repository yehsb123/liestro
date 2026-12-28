/**
 * Particle AI desktop agent — streams of readings turned into the moments something CHANGED.
 *
 * Tool output and the window in front both arrive as a line at a time, and neither is worth
 * sending line by line: what the runtime hears is "tests started failing", "the window in front
 * is another one now". Every state machine here is pure, and none of them sends anything — what
 * is built out of a signal and handed over lives in `shape.ts`.
 *
 * Like the rest of the agent this module takes no dependency on the monorepo on purpose.
 */
import { identifier } from "./names";

export type Severity = "debug" | "info" | "warning" | "critical";
export type Source = "user" | "development" | "sensor";

// ── test / build output → transitions ──

export type Outcome = "test_fail" | "test_pass" | "build_fail" | "build_ok";

const FAILED_COUNT = /(\d+)\s+(?:failed|failing)\b/i;
const ERROR_COUNT = /Found\s+(\d+)\s+errors?/i;
/** vitest and jest count files on one line and tests on the next. A file that cannot be loaded has no tests to count. */
const FILES_FAILED = /^\s*Test (?:Files|Suites):?\s+\d+\s+failed\b/;
/** Playwright's last line when a global setup or teardown broke, after a total in which nothing did. */
const OUTSIDE_ANY_TEST = /^\s*\d+ errors? (?:was|were) not a part of any test\b/;

/**
 * Classify one line of tool output. Summary lines only — vitest/jest/mocha/playwright totals,
 * tsc/next/vite build results. Anything else is null (and never sent).
 */
export function classifyLine(line: string): Outcome | null {
  const l = line.trim();
  if (!l) return null;
  // build — checked first: "error TS2345" lines are compiler, not test, failures
  if (/error TS\d+/.test(l) || /Failed to compile/i.test(l) || /Build failed/i.test(l) || /Found (?!0\b)\d+ errors?/i.test(l)) return "build_fail";
  // "Found 0 errors" is the only line a watching tsc prints when the project compiles
  if (/Found 0 errors/i.test(l) || /Compiled successfully/i.test(l) || /✓ Compiled/.test(l) || /Build completed/i.test(l) || /\bbuilt in \d+/.test(l) || /Build succeeded/i.test(l)) return "build_ok";
  // tests — SUMMARY lines only. The bare "<n> failed / failing" forms must begin the line:
  // an app log piped through the agent says things like "GET /users/42 failed with 500" or
  // "3 failed login attempts", and neither is a test run changing state.
  if (
    /\bTests?:?\s+\d+\s+failed/i.test(l) ||
    FILES_FAILED.test(l) ||
    OUTSIDE_ANY_TEST.test(l) ||
    /^\s*FAIL\b/.test(l) ||
    /^\s*\d+\s+failing\b/.test(l) ||
    /^\s*\d+\s+failed\b/.test(l)
  ) {
    return "test_fail";
  }
  if (/\bTests?:?\s+\d+\s+passed/i.test(l) || /^\s*\d+\s+passing\b/.test(l) || /^\s*\d+\s+passed\b/.test(l)) return "test_pass";
  return null;
}

export type Signal = { type: string; source: Source; severity: Severity; payload: Record<string, unknown> };

/** Playwright's own line for what failed or was cut short, alone on it. Its titles and its other totals follow. */
const FAILED_ALONE = /^\s*\d+\s+(?:failed|interrupted)\s*$/;
const TESTS_PASSED = /^\s*Tests:?\s+\d+\s+passed\b/;
const PASSED_ALONE = /^\s*\d+\s+passed\b/;
/** Mocha's totals, in the order it writes them: passing, then pending, then failing. */
const PASSING = /^\s*\d+\s+passing\b/;
/** Playwright's total, told by the time after it. An error outside any test may follow. */
const PASSED_TIMED = /^\s*\d+\s+passed\s+\(/;
const PENDING = /^\s*\d+\s+pending\b/;
const FAILING = /^\s*\d+\s+failing\b/;

/**
 * Turns a stream of output lines into TRANSITIONS: the runtime hears "tests started failing"
 * and "tests pass again", not every line. Pure state machine.
 *
 * Runners write one result over several lines, so a line is not always a whole result.
 *
 * vitest and jest write `Test Files 1 failed` and then `Tests 5 passed` when a file did not load.
 *
 * Playwright writes `1 failed`, the indented titles of what failed, and then `5 passed`. The
 * passed line belongs to the failed one as long as every line between them is indented; a blank
 * line or one that starts in the first column (`Running 6 tests using 1 worker`) is the next run.
 *
 * Mocha writes `3 passing` first and `1 failing` after it, so when the passing line arrives the
 * result is not known yet. It is held until the next line settles it. Mocha always writes one
 * more line, and `end()` settles it when the output stops there. Playwright's `5 passed (3.2s)`
 * is held the same way, for the line about errors outside any test.
 */
export class OutputTracker {
  private tests: "failing" | "passing" | null = null;
  private build: "failing" | "passing" | null = null;
  /** Inside a Playwright summary that already said something failed. */
  private inFailedSummary = false;
  /** The line before said that whole files failed. */
  private filesFailed = false;
  /** Mocha or Playwright said tests pass, and has not said yet whether something else failed. */
  private heldPassing = false;
  /** One line can settle a held result and be news itself; the second signal waits its turn. */
  private readonly waiting: Signal[] = [];

  feed(line: string): Signal | null {
    this.read(line);
    return this.waiting.shift() ?? null;
  }

  /** The output is over: whatever was still held or waiting, in order. */
  end(): Signal[] {
    this.settlePassing();
    return this.waiting.splice(0);
  }

  private read(line: string): void {
    if (this.heldPassing && !PENDING.test(line)) {
      if (FAILING.test(line) || OUTSIDE_ANY_TEST.test(line)) this.heldPassing = false; // the same run failed: it never passed
      else this.settlePassing();
    }
    if (this.inFailedSummary) {
      const sameSummary = PASSED_ALONE.test(line);
      if (sameSummary || !/^\s+\S/.test(line)) this.inFailedSummary = false;
      if (sameSummary) return;
    }
    const sameRun = this.filesFailed && TESTS_PASSED.test(line);
    this.filesFailed = FILES_FAILED.test(line);
    if (sameRun) return;
    if (FAILED_ALONE.test(line)) this.inFailedSummary = true;
    if (PASSING.test(line) || PASSED_TIMED.test(line)) {
      this.heldPassing = true;
      return;
    }
    const outcome = classifyLine(line);
    if (outcome) this.apply(outcome, line);
  }

  private settlePassing(): void {
    if (!this.heldPassing) return;
    this.heldPassing = false;
    this.apply("test_pass", "");
  }

  private apply(outcome: Outcome, line: string): void {
    const signal = this.transition(outcome, line);
    if (signal) this.waiting.push(signal);
  }

  private transition(o: Outcome, line: string): Signal | null {
    switch (o) {
      case "build_fail": {
        const n = Number(ERROR_COUNT.exec(line)?.[1] ?? 1);
        if (this.build === "failing") return null;
        this.build = "failing";
        return { type: "development.build_failed", source: "development", severity: "warning", payload: { errors: n } };
      }
      case "build_ok": {
        if (this.build === "passing") return null;
        const was = this.build;
        this.build = "passing";
        // a first-ever success is not news; a recovery is
        return was === "failing"
          ? { type: "development.build_succeeded", source: "development", severity: "info", payload: {} }
          : null;
      }
      case "test_fail": {
        const n = Number(FAILED_COUNT.exec(line)?.[1] ?? 1);
        if (this.tests === "failing") return null;
        this.tests = "failing";
        return { type: "development.test_failed", source: "development", severity: "warning", payload: { failing: n } };
      }
      case "test_pass": {
        if (this.tests === "passing") return null;
        const was = this.tests;
        this.tests = "passing";
        return was === "failing"
          ? { type: "development.test_passed", source: "development", severity: "info", payload: {} }
          : null;
      }
    }
  }
}

// ── the window in front → a shape ──

/**
 * Browsers, which this sensor says nothing about, whatever engine they run.
 *
 * What a browser window is called is the title of the page somebody is reading, and this agent's
 * README promises that is neither sent nor photographed. Where the browser extension runs it
 * already reports the same moment by tab and by host, so the copy this sensor could send would
 * only be a second, coarser one. The list held the Chromium family alone, which is where the
 * extension runs, and every other browser's page titles went out.
 *
 * Matched on the whole program name, since "chromedriver" and "operator-console" are not browsers.
 */
const BROWSER_APPS = new Set([
  "chrome", "msedge", "brave", "chromium", "vivaldi", "opera", "whale", "arc", "thorium", "duckduckgo",
  "firefox", "librewolf", "waterfox", "zen", "floorp", "palemoon", "seamonkey", "mullvadbrowser",
  "iexplore", "microsoftedge", "aside", "comet", "maxthon",
  "browser", // Yandex's
]);

/** What this sensor will say about the window in front: which program, and what the window is called. */
export type WindowShape = { app: string; window: string };

/**
 * One reading as the sensor prints it: the program name, a tab, then the window title.
 *
 * A title can hold a tab of its own, so only the FIRST one separates — splitting on every tab
 * would cut a title in half and report the half as a window.
 */
export function parseWindowLine(line: unknown): { app: string; title: string } | null {
  if (typeof line !== "string") return null;
  const at = line.indexOf("\t");
  if (at < 0) return null;
  return { app: line.slice(0, at), title: line.slice(at + 1) };
}

/**
 * A reading made fit to send, or nothing when there is nothing to say about it.
 *
 * Both names come from outside this process — a program names its own window, and a window title
 * is unbounded and may carry an escape sequence — so both go through identifier(), the same way
 * a branch name and a path do.
 */
export function windowShape(app: unknown, title: unknown): WindowShape | null {
  const name = identifier(app);
  if (!name) return null; // a window whose program has no name is not a window this can report
  if (BROWSER_APPS.has(name.toLowerCase().replace(/\.exe$/, ""))) return null;
  return { app: name, window: identifier(title) };
}

/**
 * Everything in a title that is not a letter or a digit. Measured on a real desktop: a terminal
 * running this repository alternated its title between two spinner characters twice a second, so
 * a sensor comparing titles letter for letter reported a window switch every half second, for as
 * long as the command ran. An editor does the same quieter, with a dot or an asterisk for unsaved
 * work. None of that is the person moving to another window.
 *
 * Digits are kept, so "(3) general" and "(11) general" read as a change although they are one
 * window: an unread count is the part of such a title that means something, and being wrong this
 * way costs one event rather than a stream of them. A title that is nothing but decoration — a
 * bare spinner — has nothing left to tell two readings apart, which is right: it is one window.
 */
const TITLE_DECORATION = /[^\p{L}\p{N}]+/gu;

function titleKey(title: string): string {
  return title.replace(TITLE_DECORATION, "").toLowerCase();
}

/** Whether two readings are the same window: the same program, and the same title under its decoration. */
export function sameWindow(a: WindowShape, b: WindowShape): boolean {
  return a.app === b.app && titleKey(a.window) === titleKey(b.window);
}

/**
 * Turns a stream of readings into the moments the window in front CHANGED — the same bargain the
 * OutputTracker makes with test output. A reading that is the window already reported says
 * nothing, however many times it arrives.
 *
 * A browser reading leaves the remembered window alone rather than clearing it: this sensor has
 * nothing to say about browsers at all, including that the person went to one, and re-reporting
 * the editor on the way back would be announcing a switch it is not allowed to have seen.
 */
export class WindowTracker {
  private current: WindowShape | null = null;

  feed(line: string): Signal | null {
    const read = parseWindowLine(line);
    if (!read) return null;
    const shape = windowShape(read.app, read.title);
    return shape ? this.feedShape(shape) : null;
  }

  /**
   * The same decision from a reading somebody already parsed.
   *
   * The screen layer rides on the same line stream and needs every reading, not only the ones
   * that are a change, so the caller parses once and both senses are handed the result.
   */
  feedShape(shape: WindowShape): Signal | null {
    if (this.current && sameWindow(this.current, shape)) return null;
    this.current = shape;
    return { type: "user.focused_window", source: "user", severity: "debug", payload: { ...shape } };
  }
}

/**
 * The script that reads the window in front, once every interval, and prints the program name and
 * the window title.
 *
 * It is PowerShell because that is how this agent reaches UI Automation without taking a native
 * dependency — the agent has no runtime dependencies on purpose, since somebody runs it on their
 * own machine and what it can do should be readable in one file.
 *
 * The interval and the agent's own process id are the only things this process puts into a script
 * another program runs, so both are refused unless they are whole numbers. A string would be a way
 * into this machine.
 *
 * What the script may read is the whole privacy story of this sense: a window handle, the process
 * behind it, and the name the window gives itself. Not its contents, not its text patterns, not
 * the clipboard.
 */
export function windowScript(intervalMs: number, parentPid: number): string {
  for (const [label, value] of [["polling interval", intervalMs], ["parent process id", parentPid]] as const) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      throw new Error(`window ${label} must be a whole number; got ${JSON.stringify(value)}`);
    }
  }
  return [
    // the titles on this desktop are not ASCII; without this they arrive here as question marks
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName UIAutomationClient",
    "Add-Type -AssemblyName UIAutomationTypes",
    "Add-Type -Namespace ParticleAgent -Name Window -MemberDefinition @\"",
    "[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
    "\"@",
    "while ($true) {",
    // this reader sees the whole desktop and nobody can see IT: when the agent is gone, so is it
    `  if (-not (Get-Process -Id ${parentPid} -ErrorAction SilentlyContinue)) { break }`,
    "  $app = $null",
    "  $title = $null",
    "  try {",
    "    $handle = [ParticleAgent.Window]::GetForegroundWindow()",
    "    if ($handle -ne [IntPtr]::Zero) {",
    "      $element = [System.Windows.Automation.AutomationElement]::FromHandle($handle)",
    "      $owner = Get-Process -Id $element.Current.ProcessId -ErrorAction SilentlyContinue",
    "      if ($owner) { $app = $owner.ProcessName; $title = $element.Current.Name }",
    "    }",
    // a window that closed between the handle and the read is read next tick; a sensor that
    // cannot see something says nothing about it rather than stopping
    "  } catch { }",
    // outside that catch on purpose: a write that fails is the agent's end of the pipe gone,
    // and this process ending is the right answer to it
    "  if ($app) { Write-Output (\"{0}`t{1}\" -f $app, $title) }",
    `  Start-Sleep -Milliseconds ${intervalMs}`,
    "}",
  ].join("\n");
}
