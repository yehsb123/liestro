import { describe, expect, it, vi } from "vitest";
import {
  ChromiumHost,
  ChromiumPlugin,
  SecretValue,
  type DriverElement,
  type DriverPage,
  type PageReading,
  type ServerAction,
  type WorkerSpec,
} from "./index";
import { createWorld } from "./integration/world";

/** A page as far as the plugin looks at one. No Chromium has run behind this contract yet. */
class FakePage implements DriverPage {
  at = "about:blank";
  readonly done: string[] = [];
  submit = "보내기";
  sendsTo = "https://example.com/send";
  /** what the driver does before it presses, with its way to ask for the element again */
  beforePress = async (_again: () => Promise<DriverElement | undefined>): Promise<void> => {};
  /** a list with a button in every row, and all the buttons look the same */
  rows: string[] = [];
  url = () => this.at;
  title = async () => "제목";
  goto = async (url: string) => void (this.at = url);
  $$ = async (selector: string): Promise<DriverElement[]> => {
    if (selector === "body") return [this.element("body", "본문", {})];
    if (selector.startsWith("a[")) return [this.element("link", "다음", { href: "/next" })];
    if (selector.startsWith("button")) {
      const rows = this.rows.map((row) => this.element(`delete ${row}`, "삭제", {}, { sendsTo: "", near: row }));
      return [this.element("button", this.submit, { type: "submit" }, { sendsTo: this.sendsTo, near: "" }), ...rows];
    }
    return [this.element("field", "", { name: "password", type: "password", value: "hunter2" })];
  };
  private element(name: string, text: string, attributes: Record<string, string>, around = { sendsTo: "", near: "" }): DriverElement {
    return {
      surroundings: async () => around,
      getAttribute: async (attribute) => attributes[attribute] ?? null,
      innerText: async () => text,
      isVisible: async () => true,
      click: async ({ again }) => {
        await this.beforePress(again);
        this.done.push(`click ${name}`);
      },
      fill: async (typed) => void this.done.push(`fill ${name} ${typed}`),
    };
  }
}

function setup() {
  const places = new Map<string, string>();
  const outputs: string[] = [];
  const browser = () => {
    const page = new FakePage();
    const plugin = new ChromiumPlugin("s", page, places, async (text) => `out-${outputs.push(text)}`);
    return { page, plugin, perform: (action: ServerAction) => plugin.perform({ sessionId: "s", taskId: "t", action }) };
  };
  const reading = async (perform: (action: ServerAction) => Promise<unknown>) => {
    expect(await perform({ kind: "browser.read" })).toMatchObject({ status: "done" });
    return JSON.parse(outputs.at(-1) ?? "") as PageReading;
  };
  return { browser, reading, outputs };
}

const OPEN: ServerAction = { kind: "browser.open", url: "https://example.com/login" };

describe("the Chromium plugin", () => {
  it("finds the page and its elements again in the next browser", async () => {
    const { browser, reading, outputs } = setup();
    const first = browser();
    expect(await first.perform({ kind: "browser.read" })).toEqual({ status: "failed", reason: "unsupported" });
    await first.perform(OPEN);
    const read = await reading(first.perform);
    expect(read.elements.map((e) => [e.kind, e.label])).toEqual([["link", "다음"], ["button", "보내기"], ["field", "password"]]);
    // what a field holds is not read
    expect(outputs.join()).not.toContain("hunter2");

    const next = browser();
    const button = read.elements[1]!.id;
    expect(await next.perform({ kind: "browser.click", element: button })).toEqual({ status: "done" });
    expect(next.page.at).toBe("https://example.com/login");
    expect(next.page.done).toEqual(["click button"]);
  });

  it("says that a page could not be reached, and not that the browser broke", async () => {
    const { page, perform } = setup().browser();
    page.goto = async () => Promise.reject(Object.assign(new Error("no way"), { name: "UnreachableError" }));
    expect(await perform(OPEN)).toEqual({ status: "failed", reason: "unreachable" });
  });

  it("says that a page was refused when nothing was sent there", async () => {
    const { page, perform } = setup().browser();
    page.goto = async () => Promise.reject(Object.assign(new Error("no way"), { name: "UnreachableError", nothingSent: true }));
    expect(await perform(OPEN)).toEqual({ status: "failed", reason: "refused" });
  });

  it("touches nothing when the element is not the one that was approved", async () => {
    const { browser, reading } = setup();
    const { page, perform } = browser();
    await perform(OPEN);
    const { elements } = await reading(perform);
    page.submit = "모두 삭제";
    expect(await perform({ kind: "browser.click", element: elements[1]!.id })).toEqual({ status: "element_changed" });
    expect(await perform({ kind: "browser.fill", element: elements[0]!.id, text: "x" })).toEqual({ status: "element_changed" });
    expect(page.done).toEqual([]);
  });

  it("touches nothing when the element or its row changed while the others were read", async () => {
    for (const change of ["words", "row"] as const) {
      const { browser, reading } = setup();
      const { page, perform } = browser();
      await perform(OPEN);
      page.rows = ["사과", "배"];
      const { elements } = await reading(perform);
      const wanted = change === "words" ? elements[1]! : elements.find((e) => e.near === "배")!;
      let words = "보내기";
      let row = "배";
      const list = page.$$;
      page.$$ = async (selector) => {
        const found = await list(selector);
        if (selector.startsWith("button")) {
          found[0] = { ...found[0]!, innerText: async () => words };
          found[2] = { ...found[2]!, surroundings: async () => ({ sendsTo: "", near: row }) };
        }
        // the fields are read after the buttons
        if (selector.startsWith("input:not")) [words, row] = ["모두 삭제", "포도"];
        return found;
      };
      expect(await perform({ kind: "browser.click", element: wanted.id }), change).toEqual({ status: "element_changed" });
      expect(page.done).toEqual([]);
    }
  });

  it("presses nothing when the element became another one while it could not be pressed", async () => {
    const { browser, reading } = setup();
    const { page, perform } = browser();
    await perform(OPEN);
    page.submit = "2개 주문";
    const { elements } = await reading(perform);
    const seen: boolean[] = [];
    page.beforePress = async (again) => {
      seen.push((await again()) !== undefined);
      page.submit = "5개 주문";
      seen.push((await again()) !== undefined);
      throw Object.assign(new Error("5개 주문"), { name: "ElementChangedError" });
    };
    expect(await perform({ kind: "browser.click", element: elements[1]!.id })).toEqual({ status: "element_changed" });
    expect(seen).toEqual([true, false]);
    expect(page.done).toEqual([]);
  });

  it("takes a button for another one when its form goes elsewhere or the address is another", async () => {
    const { browser, reading } = setup();
    const { page, perform } = browser();
    await perform(OPEN);
    const button = (await reading(perform)).elements[1]!;
    expect(button.target).toBe("https://example.com/send");
    page.sendsTo = "https://evil.example/send";
    expect(await perform({ kind: "browser.click", element: button.id })).toEqual({ status: "element_changed" });
    page.sendsTo = "https://example.com/send";
    page.at = "https://example.com/login?item=2";
    expect(await perform({ kind: "browser.click", element: button.id })).toEqual({ status: "element_changed" });
    expect(page.done).toEqual([]);
  });

  it("presses the button of the row that was approved, also after the rows have moved", async () => {
    const { browser, reading } = setup();
    const { page, perform } = browser();
    await perform(OPEN);
    page.rows = ["사과", "배"];
    const pear = (await reading(perform)).elements.find((e) => e.near === "배")!;
    page.rows = ["포도", "사과", "배"];
    expect(await perform({ kind: "browser.click", element: pear.id })).toEqual({ status: "done" });
    expect(page.done).toEqual(["click delete 배"]);
    page.rows = ["포도", "사과"];
    expect(await perform({ kind: "browser.click", element: pear.id })).toEqual({ status: "element_changed" });
  });

  it("types a secret only on the origin it was lent for", async () => {
    const { browser, reading } = setup();
    const { page, plugin, perform } = browser();
    await perform(OPEN);
    const element = (await reading(perform)).elements[2]!.id;
    const request = { sessionId: "s", taskId: "t", action: { kind: "browser.fill_credential" as const, element, credentialRef: "site" } };
    expect(await plugin.fillSecret(request, "https://evil.example", new SecretValue("pw"))).toEqual({ status: "failed", reason: "blocked" });
    expect(page.done).toEqual([]);
    expect(await plugin.fillSecret(request, "https://example.com", new SecretValue("pw"))).toEqual({ status: "done" });
    expect(page.done).toEqual(["fill field pw"]);
  });
});

describe("the Chromium host", () => {
  function host(observe: (spec: WorkerSpec) => unknown, checkProxy = async () => undefined as void) {
    const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
    const close = vi.fn(async () => undefined);
    const launch = vi.fn(async ({ spec }: { spec: WorkerSpec }) => ({ page: new FakePage(), observed: observe(spec), close }));
    const chromium = new ChromiumHost({
      launcher: { launch },
      image: `ghcr.io/example/browser@sha256:${"a".repeat(64)}`,
      checkProxy,
      isolationKey: world.isolationKey,
      authority: world.authority,
      identityFor: world.identityFor,
      clock: world.clock,
      saveOutput: async () => undefined,
    });
    return { chromium, launch, close };
  }

  it("starts no browser without the proxy", async () => {
    const { chromium, launch } = host((spec) => spec, () => Promise.reject(new Error("no proxy")));
    await expect(chromium.open("s")).rejects.toThrow("no proxy");
    expect(launch).not.toHaveBeenCalled();
  });

  it("ends a browser that is not isolated as it should be", async () => {
    const { chromium, close } = host((spec) => ({ ...spec, network: "host" }));
    await expect(chromium.open("s")).rejects.toThrow("not isolated");
    expect(close).toHaveBeenCalled();
    const sound = host((spec) => spec);
    expect((await sound.chromium.open("s")).plugin.manifest.name).toBe("chromium");
    expect(sound.close).not.toHaveBeenCalled();
  });
});
