import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { DriverElement } from "./chromium-browser";
import type { DriverContext, DriverTab } from "./chromium-launch";

const CALL_MS = 20_000;
/** What the page says after a click is waited for this long, before it is asked whether it is loading. */
const SETTLE_MS = 1_000;
const RETRY_MS = 100;
/** How long an element that was found again may be followed while it moves, before it is looked for once more. */
const FOLLOW_MS = 1_000;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_MATCHES = 2_000;
const MAX_TEXT = 200_000;
const MAX_ATTRIBUTE = 2_000;
const MAX_NEAR = 200;
const MAX_OWN_TEXT = 200;
/** Far more of a row than is shown, so that what comes in under the mouse does not push the shown words out. */
const MAX_ROW = 10_000;
/** Outside the page, where the mouse is over nothing. */
const AWAY = { x: -1, y: -1 };
/** The world our own functions run in: they see the page's elements, and the page cannot change them. */
const WORLD = "liestro";
/** What the program in the worker says when Chromium could not lock its own processes in. */
export const NO_CHROMIUM_SANDBOX = "Worker.noChromiumSandbox";

/** Everything Chromium sends is data. It is read as this and nothing more. */
const Message = z.object({
  id: z.number().int().optional(),
  method: z.string().optional(),
  sessionId: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
type CdpEvent = { method: string; params: unknown; sessionId?: string };

const Attached = z.object({
  sessionId: z.string(),
  targetInfo: z.object({ targetId: z.string(), type: z.string() }),
});
const Detached = z.object({ sessionId: z.string() });
const Frame = z.object({ id: z.string(), parentId: z.string().optional(), loaderId: z.string(), url: z.string(), urlFragment: z.string().optional() });
const FrameTree = z.object({ frameTree: z.object({ frame: Frame }) });
const OfFrame = z.object({ frameId: z.string() });
const Lifecycle = z.object({ frameId: z.string(), loaderId: z.string(), name: z.string() });
const Moved = z.object({ frameId: z.string(), url: z.string() });
const Requested = z.object({ requestId: z.string(), loaderId: z.string(), redirectResponse: z.unknown().optional() });
const Dialog = z.object({ type: z.string() });
const Navigated = z.object({ loaderId: z.string().optional(), errorText: z.string().optional() });
const World = z.object({ executionContextId: z.number().int() });
const Evaluated = z.object({
  result: z.object({ value: z.unknown().optional(), objectId: z.string().optional() }),
  exceptionDetails: z.unknown().optional(),
});
const Properties = z.object({
  result: z.array(z.object({ name: z.string(), value: z.object({ objectId: z.string().optional() }).optional() })),
});
const Surroundings = z.object({ sendsTo: z.string(), near: z.string() });
const Spot = z.object({ x: z.number(), y: z.number(), look: z.string(), row: z.array(z.string()) }).nullable();

/** Named as Playwright names it, because `ChromiumPlugin` tells it apart by that. */
class TimeoutError extends Error {
  override readonly name = "TimeoutError";
}

/** The proxy had no way there: the host is not on the session's list, or it does not answer. */
class UnreachableError extends Error {
  override readonly name = "UnreachableError";

  constructor(
    message: string,
    /** It is certain that no site was asked for anything. */
    readonly nothingSent: boolean,
  ) {
    super(message);
  }
}

/** What would be pressed is not the element that was approved any more. Nothing was pressed. */
class ElementChangedError extends Error {
  override readonly name = "ElementChangedError";
}

type Waiting = { resolve: (result: unknown) => void; reject: (error: Error) => void; sessionId?: string };

/**
 * Chromium's own protocol over two pipes, one JSON message after the other with a zero byte behind
 * each. No port is open, so nobody else can reach it. An error never repeats what was sent or what
 * came back: a password may have been in it.
 */
export class CdpConnection {
  private next = 1;
  private readonly waiting = new Map<number, Waiting>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private parts: Buffer[] = [];
  private size = 0;
  private over?: Error;
  private reason = "Chromium ended";
  private readonly input: Writable;
  private readonly output: Readable;
  /** Resolves when nothing more can come. */
  readonly ended: Promise<void>;

  constructor({ input, output }: { input: Writable; output: Readable }) {
    this.input = input;
    this.output = output;
    this.ended = new Promise((resolve) => {
      const end = () => {
        this.fail(this.reason);
        resolve();
      };
      output.on("end", end);
      output.on("close", end);
      output.on("error", end);
      input.on("error", end);
    });
    output.on("data", (chunk: Buffer) => this.take(chunk));
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method: string, params: object = {}, options: { sessionId?: string; timeoutMs?: number } = {}): Promise<unknown> {
    const { sessionId, timeoutMs = CALL_MS } = options;
    if (this.over) return Promise.reject(this.over);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new TimeoutError(`${method} took too long`));
      }, timeoutMs);
      this.waiting.set(id, {
        sessionId,
        resolve: (result) => (clearTimeout(timer), resolve(result)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.input.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  /** Nothing is answered any more for a tab that is gone. */
  forget(sessionId: string): void {
    for (const [id, waiting] of this.waiting) {
      if (waiting.sessionId !== sessionId) continue;
      this.waiting.delete(id);
      waiting.reject(new Error("the tab is gone"));
    }
  }

  private fail(why: string): void {
    this.over ??= new Error(why);
    for (const { reject } of this.waiting.values()) reject(this.over);
    this.waiting.clear();
    this.parts = [];
  }

  private take(chunk: Buffer): void {
    if (this.over) return;
    let rest = chunk;
    for (let at = rest.indexOf(0); at >= 0; at = rest.indexOf(0)) {
      const text = Buffer.concat([...this.parts, rest.subarray(0, at)]).toString("utf8");
      this.parts = [];
      this.size = 0;
      rest = rest.subarray(at + 1);
      this.read(text);
      if (this.over) return;
    }
    this.size += rest.length;
    if (this.size > MAX_MESSAGE_BYTES) {
      this.fail("Chromium sent too much at once");
      this.output.destroy();
      return;
    }
    if (rest.length > 0) this.parts.push(rest);
  }

  private read(text: string): void {
    let message: z.infer<typeof Message>;
    try {
      message = Message.parse(JSON.parse(text));
    } catch {
      this.fail("Chromium sent something that cannot be read");
      this.output.destroy();
      return;
    }
    const { id, method, params, sessionId, result, error } = message;
    if (id !== undefined) {
      const waiting = this.waiting.get(id);
      this.waiting.delete(id);
      if (error !== undefined) waiting?.reject(new Error("Chromium refused a command"));
      else waiting?.resolve(result);
    } else if (method === NO_CHROMIUM_SANDBOX) {
      this.reason = "Chromium cannot make its own sandbox on this machine, see docs/INSTALL_SERVER.md";
    } else if (method !== undefined) {
      for (const listener of this.listeners) listener({ method, params, sessionId });
    }
  }
}

/** What the proxy let this browser through to: whether a host was ever among it, and how often it did so far. */
export type LetThrough = { has(host: string): boolean; times(): number };

/** One tab. `start` has to be awaited before anything else is asked of it. */
class CdpPage implements DriverTab {
  private frameId = "";
  private address = "about:blank";
  /** the document that is shown, and the last one that had been read to its end */
  private loader = "";
  private loadedLoader = "";
  private loading = false;
  /** the documents asked for since the last `goto` began; a redirect is told of once more under the same id */
  private requested: { loaderId: string; isRedirect: boolean }[] = [];
  private readonly shown = new Set<string>();
  private readonly watchers = new Set<() => void>();
  /** the mouse of the last press stays where it was, also when the next task begins */
  mouseIsOver = false;

  constructor(
    private readonly connection: CdpConnection,
    readonly sessionId: string,
    readonly targetId: string,
    private readonly letThrough: LetThrough | undefined,
  ) {}

  send(method: string, params: object = {}, timeoutMs?: number): Promise<unknown> {
    return this.connection.send(method, params, { sessionId: this.sessionId, timeoutMs });
  }

  /** The tab may be waiting for us, and answers some of these only once it goes on. */
  async start(): Promise<void> {
    const [, tree] = await Promise.all([
      this.send("Page.enable"),
      this.send("Page.getFrameTree"),
      this.send("Page.setLifecycleEventsEnabled", { enabled: true }),
      // A service worker would answer in place of the site. None is asked, and none can be registered.
      this.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }),
      this.send("Network.setBypassServiceWorker", { bypass: true }),
      this.send("Page.addScriptToEvaluateOnNewDocument", { source: NO_SERVICE_WORKER }),
      this.send("Runtime.runIfWaitingForDebugger"),
    ]);
    const { frame } = FrameTree.parse(tree).frameTree;
    if (this.frameId === "") this.show(frame);
  }

  hear({ method, params }: CdpEvent): void {
    if (method === "Page.frameNavigated") {
      const { frame } = z.object({ frame: Frame }).parse(params);
      if (frame.parentId === undefined) this.show(frame);
    } else if (method === "Page.navigatedWithinDocument") {
      const { frameId, url } = Moved.parse(params);
      if (frameId === this.frameId) this.address = url;
    } else if (method === "Page.lifecycleEvent") {
      const { frameId, loaderId, name } = Lifecycle.parse(params);
      if (frameId === this.frameId && name === "DOMContentLoaded") {
        this.loadedLoader = loaderId;
        this.loading = false;
      }
    } else if (method === "Page.frameStartedLoading" || method === "Page.frameStoppedLoading") {
      if (OfFrame.parse(params).frameId === this.frameId) this.loading = method === "Page.frameStartedLoading";
    } else if (method === "Network.requestWillBeSent") {
      const { requestId, loaderId, redirectResponse } = Requested.parse(params);
      // the request for a document goes by the name of its loader, and those for what is in it do not
      if (requestId === loaderId) this.requested.push({ loaderId, isRedirect: redirectResponse !== undefined });
    } else if (method === "Page.javascriptDialogOpening") {
      // nobody is there to answer, so the answer is no, except to "leave this page?"
      const accept = Dialog.parse(params).type === "beforeunload";
      void this.send("Page.handleJavaScriptDialog", { accept }).catch(() => undefined);
    }
    for (const watcher of this.watchers) watcher();
  }

  url(): string {
    return this.address;
  }

  async title(): Promise<string> {
    const { result } = await this.evaluate(`document.title.slice(0, ${MAX_ATTRIBUTE})`);
    return z.string().parse(result.value);
  }

  async goto(url: string, { timeout }: { timeout: number }): Promise<void> {
    const deadline = Date.now() + timeout;
    const before = this.letThrough?.times();
    this.requested = [];
    // what Chromium says went wrong may quote the address, which may hold something private
    const { loaderId, errorText } = Navigated.parse(await this.send("Page.navigate", { url }, timeout));
    if (errorText === "net::ERR_TUNNEL_CONNECTION_FAILED") {
      const isFirst = this.letThrough?.times() === before && this.wentNowhere(new URL(url).hostname, loaderId);
      throw new UnreachableError("the page could not be reached", isFirst);
    }
    if (errorText) throw new Error("the page could not be opened");
    if (loaderId === undefined) return; // only the part after the # is another
    // a page may lead on to the next one before it is there itself
    const there = () => this.shown.has(loaderId) && this.loadedLoader === this.loader;
    if (!(await this.until(there, deadline))) throw new TimeoutError("the page took too long");
  }

  /**
   * Whether a page that could not be reached was the first one asked for, at a host the proxy never let
   * this browser through to. The proxy alone cannot tell: a redirect may come out of the cache an earlier
   * browser left, and lead to a host whose connection is still open. Chromium tells of every request of a
   * navigation, and of each redirect, before it says how it ended. When it told of none, nothing is certain.
   */
  private wentNowhere(host: string, loaderId: string | undefined): boolean {
    const steps = this.requested.filter((asked) => asked.loaderId === loaderId);
    return this.letThrough?.has(host) === false && steps.length === 1 && !steps[0]?.isRedirect;
  }

  async $$(selector: string): Promise<DriverElement[]> {
    const found = await this.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).slice(0, ${MAX_MATCHES})`);
    const list = z.string().parse(found.result.objectId);
    const { result } = Properties.parse(await this.send("Runtime.getProperties", { objectId: list, ownProperties: true }));
    return result.flatMap(({ name, value }) => (/^\d+$/.test(name) && value?.objectId ? [new CdpElement(this, value.objectId)] : []));
  }

  async close(): Promise<void> {
    await this.connection.send("Target.closeTarget", { targetId: this.targetId });
  }

  /** After a click: a page that began to load is given until `deadline`, because closing it would cut it off. */
  async settle(deadline: number): Promise<void> {
    await pause(SETTLE_MS);
    await this.until(() => !this.loading, deadline);
  }

  /** `source` is one of ours. Nothing a page or a model wrote is ever put into it. */
  private async evaluate(source: string): Promise<z.infer<typeof Evaluated>> {
    const world = await this.send("Page.createIsolatedWorld", { frameId: this.frameId, worldName: WORLD });
    const { executionContextId } = World.parse(world);
    return answered(await this.send("Runtime.evaluate", { expression: source, contextId: executionContextId }));
  }

  private show({ id, loaderId, url, urlFragment = "" }: z.infer<typeof Frame>): void {
    this.frameId = id;
    this.loader = loaderId;
    this.shown.add(loaderId);
    this.address = url + urlFragment;
  }

  private until(test: () => boolean, deadline: number): Promise<boolean> {
    if (test()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (result: boolean) => {
        clearTimeout(timer);
        this.watchers.delete(watcher);
        resolve(result);
      };
      const watcher = () => {
        if (test()) done(true);
      };
      const timer = setTimeout(() => done(false), Math.max(0, deadline - Date.now()));
      this.watchers.add(watcher);
    });
  }
}

class CdpElement implements DriverElement {
  constructor(
    private readonly page: CdpPage,
    private readonly objectId: string,
  ) {}

  async getAttribute(name: string): Promise<string | null> {
    return z.string().nullable().parse(await this.call(GET_ATTRIBUTE, [name]));
  }

  async innerText(): Promise<string> {
    return z.string().parse(await this.call(INNER_TEXT));
  }

  async isVisible(): Promise<boolean> {
    return z.boolean().parse(await this.call(IS_VISIBLE));
  }

  async surroundings(): Promise<{ sendsTo: string; near: string }> {
    return Surroundings.parse(await this.call(SURROUNDINGS));
  }

  /**
   * Press the element with the mouse, in its middle, and only while it is what lies there on top. That
   * is asked again once the mouse is over it, because a page may react to that by moving something.
   *
   * Whether it is still the approved one is asked before the mouse comes: a row that shows more under the
   * mouse would be taken for another one. The mouse of an earlier press may be there already, and is taken
   * away when the element is not found. That is not done first, because some are there only under the mouse.
   * From then on what the element itself says must stay the same, and its row may only get more words. Both
   * are read together with where it is, right before the press.
   */
  async click({ timeout, again }: Parameters<DriverElement["click"]>[0]): Promise<void> {
    const deadline = Date.now() + timeout;
    let approved: { look: string; row: string[]; until: number } | undefined;
    for (;;) {
      const spot = await this.whereToClick();
      if (spot) {
        if (!approved || Date.now() > approved.until) {
          if (!(await this.isSame(await again()))) {
            if (!this.page.mouseIsOver) throw new ElementChangedError("the element changed before it was pressed");
            await this.mouse("mouseMoved", AWAY);
            continue;
          }
          // read before it was looked for, so a change during that shows below
          approved = { look: spot.look, row: shownOf(spot.row), until: Date.now() + FOLLOW_MS };
        }
        await this.mouse("mouseMoved", spot);
        const still = await this.whereToClick();
        if (still && (still.look !== approved.look || !hasInOrder(still.row, approved.row))) throw new ElementChangedError("the element changed before it was pressed");
        if (still?.x === spot.x && still.y === spot.y && Date.now() <= deadline) {
          await this.mouse("mousePressed", spot);
          await this.mouse("mouseReleased", spot);
          return this.page.settle(deadline);
        }
      } else {
        approved = undefined; // it may be another one when it comes back
      }
      if (Date.now() > deadline) throw new TimeoutError("the element could not be clicked");
      await pause(RETRY_MS);
    }
  }

  async fill(text: string, { timeout }: { timeout: number }): Promise<void> {
    if ((await this.call(FILL, [text], timeout)) !== true) throw new Error("the field cannot be filled in");
  }

  private async whereToClick(): Promise<z.infer<typeof Spot>> {
    return Spot.parse(await this.call(WHERE_TO_CLICK));
  }

  /** The same words may be on another element by now, so it is not enough that there is one. */
  private async isSame(other: DriverElement | undefined): Promise<boolean> {
    if (other === this) return true;
    if (!(other instanceof CdpElement)) return false;
    return z.boolean().parse(await this.callWith(IS_SAME, [{ objectId: other.objectId }]));
  }

  private async mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", { x, y }: { x: number; y: number }): Promise<void> {
    const button = type === "mouseMoved" ? {} : { button: "left", clickCount: 1 };
    await this.page.send("Input.dispatchMouseEvent", { type, x, y, ...button });
    this.page.mouseIsOver = x >= 0;
  }

  /** `source` is one of the functions below; what was approved goes in as an argument, never as code. */
  private call(source: string, values: readonly string[] = [], timeoutMs?: number): Promise<unknown> {
    return this.callWith(source, values.map((value) => ({ value })), timeoutMs);
  }

  private async callWith(source: string, args: readonly ({ value: string } | { objectId: string })[], timeoutMs?: number): Promise<unknown> {
    const params = { objectId: this.objectId, functionDeclaration: source, arguments: args, returnByValue: true };
    return answered(await this.page.send("Runtime.callFunctionOn", params, timeoutMs)).result.value;
  }
}

/** A browser with its tabs, as far as `createBrowserLauncher` looks at one. */
export class CdpBrowser implements DriverContext {
  private readonly tabs = new Map<string, CdpPage>();
  private readonly starting: Promise<void>[] = [];
  private onPage?: (page: DriverTab) => void;

  private constructor(
    private readonly connection: CdpConnection,
    private readonly letThrough: LetThrough | undefined,
  ) {
    connection.on((event) => this.hear(event));
  }

  /** Without `letThrough` it is never certain that nothing was sent. */
  static async connect(connection: CdpConnection, letThrough?: LetThrough): Promise<CdpBrowser> {
    const browser = new CdpBrowser(connection, letThrough);
    await connection.send("Browser.setDownloadBehavior", { behavior: "deny" });
    // the tabs that are there are announced before this is answered; one that comes later waits for us
    await connection.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await Promise.all(browser.starting);
    return browser;
  }

  pages(): DriverTab[] {
    return [...this.tabs.values()];
  }

  async newPage(): Promise<DriverTab> {
    const created = await this.connection.send("Target.createTarget", { url: "about:blank" });
    const { targetId } = z.object({ targetId: z.string() }).parse(created);
    const tab = [...this.tabs.values()].find((t) => t.targetId === targetId);
    if (!tab) throw new Error("the new tab did not come");
    await Promise.all(this.starting);
    return tab;
  }

  /** From then on a new tab is handed over as it is: it has loaded nothing, and never does if it is closed. */
  on(_event: "page", listener: (page: DriverTab) => void): void {
    this.onPage = listener;
  }

  /** Resolves when Chromium has written down its profile and is gone. */
  async close(): Promise<void> {
    await this.connection.send("Browser.close");
    await this.connection.ended;
  }

  private hear(event: CdpEvent): void {
    try {
      this.handle(event);
    } catch {
      // an event that does not look as it should is left out; what waits for it runs out of time
    }
  }

  private handle(event: CdpEvent): void {
    if (event.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo } = Attached.parse(event.params);
      if (targetInfo.type !== "page") return; // a worker without a page stays where it waits
      const tab = new CdpPage(this.connection, sessionId, targetInfo.targetId, this.letThrough);
      this.tabs.set(sessionId, tab);
      if (this.onPage) return this.onPage(tab);
      const started = tab.start();
      started.catch(() => undefined); // whoever waits for it is told as well
      this.starting.push(started);
    } else if (event.method === "Target.detachedFromTarget") {
      const { sessionId } = Detached.parse(event.params);
      this.tabs.delete(sessionId);
      this.connection.forget(sessionId);
    } else if (event.sessionId !== undefined) {
      this.tabs.get(event.sessionId)?.hear(event);
    }
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function answered(raw: unknown): z.infer<typeof Evaluated> {
  const evaluated = Evaluated.parse(raw);
  // what was thrown may quote the page
  if (evaluated.exceptionDetails !== undefined) throw new Error("the page did not answer as it should");
  return evaluated;
}

// What runs in the page. Each is a constant, and `this` is the element.

const NO_SERVICE_WORKER = `if (navigator.serviceWorker) {
  navigator.serviceWorker.register = () => Promise.reject(new Error("not available"));
}`;

const GET_ATTRIBUTE = `function (name) {
  const value = this.getAttribute(name);
  return value === null ? null : value.slice(0, ${MAX_ATTRIBUTE});
}`;

const INNER_TEXT = `function () {
  return String(this.innerText ?? this.textContent ?? "").slice(0, ${MAX_TEXT});
}`;

const IS_SAME = `function (other) {
  return this === other;
}`;

const IS_VISIBLE = `function () {
  if (!this.isConnected || getComputedStyle(this).visibility !== "visible") return false;
  const box = this.getBoundingClientRect();
  return box.width > 0 && box.height > 0;
}`;

const ROW = "li, tr, article, fieldset, [role=row], [role=listitem]";

/**
 * A field that is called like one of its form's properties hides that property, also from us. So a
 * form is asked through `Element.prototype` and never directly.
 */
export const SURROUNDINGS = `function () {
  const read = (node, name) => Element.prototype.getAttribute.call(node, name);
  const isLink = this.localName === "a";
  const sends = !isLink && this.form && (this.type === "submit" || this.type === "image");
  let sendsTo = "";
  if (isLink || sends) {
    const written = (isLink ? read(this, "href") : read(this, "formaction") || read(this.form, "action")) || "";
    try {
      // a form without an address sends to the page's own
      sendsTo = written || isLink ? new URL(written, this.baseURI).href : location.href;
    } catch {
      sendsTo = written;
    }
  }
  const around = this.parentElement && Element.prototype.closest.call(this.parentElement, ${JSON.stringify(ROW)});
  const near = around ? String(around.innerText || "").replace(/\\s+/g, " ").trim() : "";
  return { sendsTo: sendsTo.slice(0, ${MAX_ATTRIBUTE}), near: near.slice(0, ${MAX_NEAR}) };
}`;

/** The words of a row a person is shown: those that begin within the length of `near`. */
function shownOf(row: readonly string[]): string[] {
  let length = 0;
  return row.filter((word) => {
    const begins = length;
    length += word.length + 1;
    return begins < MAX_NEAR;
  });
}

function hasInOrder(row: readonly string[], words: readonly string[]): boolean {
  let found = 0;
  for (const word of row) if (word === words[found]) found += 1;
  return found === words.length;
}

/**
 * Where to press, and in the same moment `look`: all of the element itself that goes into its id, and the
 * address of the page. What a list or a text field holds is left out. `row` is the words of the row around it,
 * taken from each text by itself: `innerText` writes two buttons without a space between them as one word.
 */
const WHERE_TO_CLICK = `function () {
  if (!this.isConnected || this.disabled) return null;
  this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  // a link that goes over two lines has nothing of itself in the middle of both
  const box = Array.from(this.getClientRects()).find((b) => b.width > 0 && b.height > 0);
  if (!box) return null;
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const top = document.elementFromPoint(x, y);
  if (!top || !this.contains(top)) return null;
  const holds = this.localName === "select" || this.localName === "textarea";
  const text = holds ? "" : String(this.innerText || "").trim().slice(0, ${MAX_OWN_TEXT});
  const names = ["role", "type", "aria-label", "value", "alt", "placeholder", "name"];
  const own = names.map((name) => (this.getAttribute(name) || "").slice(0, ${MAX_ATTRIBUTE}));
  const { sendsTo } = (${SURROUNDINGS}).call(this);
  const around = this.parentElement && Element.prototype.closest.call(this.parentElement, ${JSON.stringify(ROW)});
  const row = [];
  const texts = around ? document.createTreeWalker(around, NodeFilter.SHOW_TEXT) : null;
  for (let left = ${MAX_ROW}; texts && left > 0 && texts.nextNode(); ) {
    const { data, parentElement } = texts.currentNode;
    if (!data.trim() || !parentElement.checkVisibility({ visibilityProperty: true })) continue;
    row.push(...data.slice(0, left).trim().split(/\\s+/));
    left -= data.length;
  }
  return { x, y, look: JSON.stringify([location.href, this.localName, text, own, sendsTo]), row };
}`;

/** The value is set past whatever the page put in the way, and then the page is told of it. */
const FILL = `function (text) {
  if (!this.isConnected || this.disabled || this.readOnly) return false;
  this.scrollIntoView({ block: "center", behavior: "instant" });
  this.focus();
  if (this instanceof HTMLSelectElement) {
    const option = Array.from(this.options).find((o) => o.value === text || o.label.trim() === text);
    if (!option || option.disabled) return false;
    this.value = option.value;
  } else if (this instanceof HTMLTextAreaElement) {
    this.value = text;
  } else {
    if (!(this instanceof HTMLInputElement) || /^(checkbox|radio|file|button|submit|reset|image|hidden)$/.test(this.type)) return false;
    this.value = text;
    if (this.value !== text) return false; // a date that is none, for example
  }
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;
