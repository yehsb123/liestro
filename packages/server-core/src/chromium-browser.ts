import type { KeyObject } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { BrowserHost, BrowserPlugin, BrowserPluginManifest, BrowserPluginResult, BrowserRequest, OpenBrowser } from "./browser-plugin";
import { canonicalJson } from "./digest";
import { elementId, tellApart, type ElementLook, type PageElement, type PageReading } from "./element-target";
import type { ExecutionAuthority } from "./execution";
import type { WorkerIdentity } from "./identity";
import { MAX_ISOLATION_PROOF_TTL_MS, signIsolation } from "./isolation-proof";
import { isPublicHost } from "./policy";
import { SandboxUnavailable } from "./sandbox";
import type { SecretValue } from "./secrets";
import { workerSpec, type WorkerSpec } from "./worker-isolation";

const STEP_MS = 20_000;
const MAX_ELEMENTS = 200;
const MAX_LABEL = 200;
const MAX_PAGE_TEXT = 100_000;

/**
 * The parts of a Playwright `Page` and `ElementHandle` this package uses, named as Playwright names
 * them. Only `surroundings` and `again` are ours, so a launcher with the real ones has to add them.
 * Playwright itself is not a dependency here.
 */
export interface DriverPage {
  url(): string;
  title(): Promise<string>;
  goto(url: string, options: { timeout: number; waitUntil: "domcontentloaded" }): Promise<unknown>;
  $$(selector: string): Promise<DriverElement[]>;
}
export interface DriverElement {
  getAttribute(name: string): Promise<string | null>;
  innerText(): Promise<string>;
  isVisible(): Promise<boolean>;
  /**
   * `sendsTo` is the full address a link leads to or a button sends its form to, `near` the words of
   * the row or list item around the element. Either is empty when there is none.
   */
  surroundings(): Promise<{ sendsTo: string; near: string }>;
  /**
   * `again` looks for the element that was approved once more. A driver asks it when the element can be
   * pressed and before the mouse goes there, and rejects with an `ElementChangedError` when the answer is
   * not this element, or when the element itself changed after that.
   */
  click(options: { timeout: number; again: () => Promise<DriverElement | undefined> }): Promise<void>;
  fill(text: string, options: { timeout: number }): Promise<void>;
}

/** What a person can press or fill in. Only the page itself is looked at, not the frames in it. */
const KINDS = {
  link: "a[href]",
  button: "button, [role=button], input[type=submit], input[type=button], input[type=image]",
  field: "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]), textarea, select",
} as const satisfies Record<ElementLook["kind"], string>;
type Kind = ElementLook["kind"];

/** Where each session's browser was last. In memory: an address can hold something private. */
export interface BrowserPlaces {
  get(sessionId: string): string | undefined;
  set(sessionId: string, url: string): void;
}

/**
 * The browser plugin for Chromium, made anew for each task. Where the browser is kept between tasks,
 * the page is still as the last one left it. In a new browser the session's last page is opened again:
 * what was typed is gone then, and so is a sign-in the site made for one visit only. Other cookies are
 * in the profile, which the session's own volume holds.
 *
 * An element's id is made from what the element is, see `elementId`. The same id is found again only
 * while there is the same element at the same address; otherwise the answer is `element_changed` and
 * nothing is done.
 */
export class ChromiumPlugin implements BrowserPlugin {
  readonly manifest: BrowserPluginManifest = {
    contract: 1,
    name: "chromium",
    version: "1",
    actions: ["browser.read", "browser.open", "browser.click", "browser.fill", "browser.fill_credential"],
  };

  constructor(
    private readonly sessionId: string,
    private readonly page: DriverPage,
    private readonly places: BrowserPlaces,
    private readonly saveOutput: (text: string, sessionId: string) => Promise<string | undefined>,
  ) {}

  async currentOrigin(): Promise<string> {
    await this.returnToPage();
    return new URL(this.page.url()).origin;
  }

  async perform({ action }: BrowserRequest): Promise<unknown> {
    try {
      if (action.kind === "browser.open") {
        await this.go(action.url);
        return { status: "done" };
      }
      if (!(await this.returnToPage())) return { status: "failed", reason: "unsupported" };
      if (action.kind === "browser.read") {
        const outputRef = await this.saveOutput(JSON.stringify(await this.read()), this.sessionId);
        return { status: "done", ...(outputRef !== undefined ? { outputRef } : {}) };
      }
      if (action.kind !== "browser.click" && action.kind !== "browser.fill") return { status: "failed", reason: "unsupported" };
      const again = () => this.find(action.element, action.kind === "browser.fill" ? "field" : undefined);
      const element = await again();
      if (!element) return { status: "element_changed" };
      if (action.kind === "browser.fill") await element.fill(action.text, { timeout: STEP_MS });
      else await element.click({ timeout: STEP_MS, again });
      this.remember();
      return { status: "done" };
    } catch (error) {
      return failure(error);
    }
  }

  async fillSecret({ action }: BrowserRequest, origin: string, secret: SecretValue): Promise<unknown> {
    if (action.kind !== "browser.fill_credential") return { status: "failed", reason: "unsupported" };
    try {
      const element = await this.find(action.element, "field");
      if (!element) return { status: "element_changed" };
      // last, because the page may have moved on while the element was looked for
      if (new URL(this.page.url()).origin !== origin) return { status: "failed", reason: "blocked" };
      await element.fill(secret.reveal(), { timeout: STEP_MS });
      return { status: "done" };
    } catch (error) {
      return failure(error);
    }
  }

  /** The host ends the whole worker, and that is what stops a task. */
  async cancel(): Promise<void> {}

  private async go(url: string): Promise<void> {
    await this.page.goto(url, { timeout: STEP_MS, waitUntil: "domcontentloaded" });
    this.remember();
  }

  /** Open the session's page if this browser is new. False when the session has not opened one yet. */
  private async returnToPage(): Promise<boolean> {
    if (isWebPage(this.page.url())) return true;
    const last = this.places.get(this.sessionId);
    if (last === undefined) return false;
    await this.go(last);
    return true;
  }

  private remember(): void {
    const url = this.page.url();
    if (isWebPage(url)) this.places.set(this.sessionId, url);
  }

  private async read(): Promise<PageReading> {
    const [body] = await this.page.$$("body");
    const text = (await body?.innerText()) ?? "";
    const { url, found } = await this.elements();
    const elements = found.map(({ info }) => info);
    return { url, title: (await this.page.title()).slice(0, MAX_LABEL), text: text.slice(0, MAX_PAGE_TEXT), elements };
  }

  /** Reading all the elements takes a while, so the one that was found is read once more at the end. */
  private async find(id: string, kind?: Kind): Promise<DriverElement | undefined> {
    const match = (await this.elements()).found.find(({ info }) => info.id === id && (!kind || info.kind === kind));
    if (!match) return undefined;
    const { near: row, nth, of, kind: found } = match.info;
    const { look, near } = await describe(match.element, found);
    // its place among those that look the same is not worked out again
    const now: ElementLook = { ...look, ...(row !== undefined ? { near } : {}), ...(nth !== undefined ? { nth, of } : {}) };
    return elementId(this.page.url(), now) === id ? match.element : undefined;
  }

  /** `url` is the address the ids were made with: the page may have moved on since. */
  private async elements(): Promise<{ url: string; found: { info: PageElement; element: DriverElement }[] }> {
    const url = this.page.url();
    const visible = await this.visible();
    const looks = tellApart(visible);
    const found = visible.map(({ element }, i) => {
      const look = looks[i]!;
      return { info: { id: elementId(url, look), ...look }, element };
    });
    return { url, found };
  }

  private async visible(): Promise<{ look: ElementLook; near: string; element: DriverElement }[]> {
    const visible: { look: ElementLook; near: string; element: DriverElement }[] = [];
    for (const kind of Object.keys(KINDS) as Kind[]) {
      for (const element of await this.page.$$(KINDS[kind])) {
        if (visible.length >= MAX_ELEMENTS) return visible;
        if (await element.isVisible()) visible.push({ ...(await describe(element, kind)), element });
      }
    }
    return visible;
  }
}

/** What a field holds is left out, since it may be a password. */
async function describe(element: DriverElement, kind: Kind): Promise<{ look: ElementLook; near: string }> {
  const attribute = async (name: string) => (await element.getAttribute(name)) || undefined;
  const { sendsTo, near } = await element.surroundings();
  let written = kind === "field" ? undefined : (await element.innerText()).trim();
  // on an `input` that is a button, its value is what a person reads
  if (kind === "button") written ||= (await attribute("value")) || (await attribute("alt"));
  const called = await attribute("aria-label");
  const label = (called || written || (await attribute("placeholder")) || (await attribute("name")) || "").slice(0, MAX_LABEL);
  // a page can call a button something else than what is written on it
  const text = called && written?.slice(0, MAX_LABEL);
  const type = await attribute("type");
  const target = kind === "field" ? await attribute("name") : sendsTo;
  const look: ElementLook = {
    kind,
    label,
    ...(text && text !== label ? { text } : {}),
    ...(type ? { type } : {}),
    ...(target ? { target } : {}),
  };
  return { look, near };
}

function isWebPage(raw: string): boolean {
  const url = new URL(raw);
  return (url.protocol === "https:" || url.protocol === "http:") && isPublicHost(url.hostname);
}

/** The driver's own words may quote the page or what was typed, so only the kind of failure is kept. */
function failure(error: unknown): BrowserPluginResult {
  const name = error instanceof Error ? error.name : "";
  if (name === "ElementChangedError") return { status: "element_changed" };
  if (name === "UnreachableError" && (error as { nothingSent?: unknown }).nothingSent === true) return { status: "failed", reason: "refused" };
  return { status: "failed", reason: name === "TimeoutError" ? "timeout" : name === "UnreachableError" ? "unreachable" : "crashed" };
}

/**
 * Starts one Chromium in a worker made from `spec` and hands over its page. `createBrowserLauncher`
 * is one, and leaves open only what runs the worker. `observed` is what was read back from the
 * running worker, not the spec it was given.
 */
export interface BrowserLauncher {
  launch(input: { sessionId: string; workerId: string; spec: WorkerSpec }): Promise<{
    page: DriverPage;
    observed: unknown;
    /** Reads it back once more, or rejects. Without this the browser is good for one task. */
    inspect?(): Promise<unknown>;
    /** Resolves only when nothing of the worker is running any more. May be called more than once. */
    close(): Promise<void>;
  }>;
}

export type ChromiumHostDeps = {
  launcher: BrowserLauncher;
  /** pinned by digest */
  image: string;
  /**
   * Rejects unless this session's own egress proxy answers, and refuses a private address and a host that
   * is not on the session's list. Asked before every start. Only a launcher that makes a proxy for each
   * worker, and tries it before Chromium starts, may do without: `BwrapBrowserWorkers` does.
   */
  checkProxy?: (sessionId: string) => Promise<void>;
  /** the name of the next worker, in the form that what runs the workers can find again */
  nextWorkerId?: () => string;
  isolationKey: KeyObject;
  authority: ExecutionAuthority;
  identityFor: (workerId: string, sessionId: string) => Promise<WorkerIdentity>;
  clock: () => string;
  saveOutput: (text: string, sessionId: string) => Promise<string | undefined>;
};

/** Opens browsers, and none without a working proxy or in a worker that differs from its spec. */
export class ChromiumHost implements BrowserHost {
  private readonly places = new Map<string, string>();

  constructor(private readonly deps: ChromiumHostDeps) {}

  async open(sessionId: string): Promise<OpenBrowser> {
    const { launcher, image, checkProxy, isolationKey, authority, identityFor, clock, saveOutput } = this.deps;
    await checkProxy?.(sessionId);
    const spec = workerSpec({ profile: "browser", image, sessionId });
    const workerId = this.deps.nextWorkerId?.() ?? `c-${randomUUID()}`;
    const launched = await launcher.launch({ sessionId, workerId, spec });
    const handOut = async (observed: unknown): Promise<OpenBrowser> => {
      if (canonicalJson(observed ?? null) !== canonicalJson(spec)) {
        throw new SandboxUnavailable("the browser is not isolated");
      }
      const plugin = new ChromiumPlugin(sessionId, launched.page, this.places, saveOutput);
      const observedAt = clock();
      const expiresAt = new Date(Date.parse(observedAt) + MAX_ISOLATION_PROOF_TTL_MS).toISOString();
      const report = { workerId, sessionId, tool: plugin.manifest.name, spec, observedAt, expiresAt };
      const identity = await identityFor(workerId, sessionId);
      const { inspect } = launched;
      const renew = inspect && (async () => {
        await checkProxy?.(sessionId);
        return handOut(await inspect());
      });
      return {
        plugin,
        worker: { authority, identity, isolation: signIsolation(report, isolationKey) },
        close: () => launched.close(),
        ...(renew ? { renew } : {}),
      };
    };
    try {
      return await handOut(launched.observed);
    } catch (error) {
      await launched.close();
      throw error;
    }
  }
}
