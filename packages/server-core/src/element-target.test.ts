import { describe, expect, it } from "vitest";
import {
  SURROUNDINGS,
  elementId,
  elementsSeen,
  phoneFiles,
  phonePage,
  sessionViewWithElements,
  tellApart,
  type ElementLook,
  type PageReading,
  type ServerAction,
} from "./index";
import { createWorld } from "./integration/world";

const PAGE = "https://shop.example/cart?id=1";
const BUY: ElementLook = { kind: "button", label: "닫기", text: "결제\u202E하기", type: "submit", target: "https://pay.example/now" };
const ID = elementId(PAGE, BUY);
const reading = (look: ElementLook, id = elementId(PAGE, look)): PageReading => ({ url: PAGE, title: "", text: "", elements: [{ id, ...look }] });
const click = (element: string): ServerAction => ({ kind: "browser.click", element });

/** A session whose browser has read `text`, and whose agent now asks for `action`. */
async function asked(action: ServerAction, text: string | undefined) {
  const world = createWorld({ stateDir: "/nonexistent", installationId: "test" });
  const { agent, send } = await world.openFor("s");
  expect(await send(agent, { type: "task.submit", taskId: "t", action, reasonSummary: "because" })).toBe("ok");
  const state = (await world.store.load("s"))!;
  const at = world.clock();
  state.tasks.push({
    id: "read", action: { kind: "browser.read" }, status: "succeeded", submittedBy: { kind: "agent", id: "a" },
    reasonSummary: "because", createdAt: at, updatedAt: at, outputRef: "out",
  });
  const view = await sessionViewWithElements(state, async (_session, ref) => (ref === "out" ? text : undefined));
  return { state, approval: view.approvals[0]! };
}

describe("the element an approval is about", () => {
  it("is shown as the browser read it, without characters that hide something", async () => {
    const { approval } = await asked(click(ID), JSON.stringify(reading(BUY)));
    expect(approval.seen).toMatchObject({ kind: "button", label: "닫기", text: "결제하기", target: "https://pay.example/now", page: PAGE });
  });

  it("is not shown when the description does not belong to the id", async () => {
    const forged = reading({ ...BUY, text: "취소" }, ID);
    expect((await asked(click(ID), JSON.stringify(forged))).approval.seen).toBeNull();
    const elsewhere = { ...reading(BUY), url: "https://other.example/" };
    expect((await asked(click(ID), JSON.stringify(elsewhere))).approval.seen).toBeNull();
  });

  it("is said to be unknown when it was made up, or the reading is damaged or gone", async () => {
    expect((await asked(click("made-up"), JSON.stringify(reading(BUY)))).approval.seen).toBeNull();
    for (const text of [undefined, "{", "[]"]) expect((await asked(click(ID), text)).approval.seen).toBeNull();
    const { state } = await asked(click(ID), undefined);
    expect((await elementsSeen(state, [ID], () => Promise.reject(new Error("damaged")))).size).toBe(0);
  });

  it("is left out where an action has none", async () => {
    const { approval } = await asked({ kind: "file.delete", path: "a.txt" }, JSON.stringify(reading(BUY)));
    expect(approval).not.toHaveProperty("seen");
  });
});

describe("the id of an element", () => {
  const remove: ElementLook = { kind: "button", label: "삭제" };

  it("changes with everything a person is shown", () => {
    const others: ElementLook[] = [
      { ...BUY, kind: "link" }, { ...BUY, label: "x" }, { ...BUY, text: "x" }, { ...BUY, type: "x" }, { ...BUY, target: "x" },
      { ...BUY, near: "x" }, { ...BUY, nth: 1, of: 2 }, { ...BUY, nth: 1, of: 3 },
    ];
    const ids = [ID, elementId("https://shop.example/cart?id=2", BUY), ...others.map((look) => elementId(PAGE, look))];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("goes by the row first, and by the place only where the rows are the same", () => {
    const rows = (...near: string[]) => tellApart(near.map((n) => ({ look: remove, near: n })));
    expect(rows("사과")).toEqual([remove]);
    expect(rows("사과", "배")).toEqual([{ ...remove, near: "사과" }, { ...remove, near: "배" }]);
    expect(rows("사과", "배", "배")).toEqual([
      { ...remove, near: "사과" },
      { ...remove, near: "배", nth: 1, of: 2 },
      { ...remove, near: "배", nth: 2, of: 2 },
    ]);
    expect(rows("", "")).toEqual([{ ...remove, nth: 1, of: 2 }, { ...remove, nth: 2, of: 2 }]);
  });
});

describe("what is asked of the page about an element", () => {
  /** As much of a DOM as the function touches. No Chromium has run it yet. */
  class FakeElement {
    form?: FakeElement;
    parentElement?: FakeElement;
    baseURI = "https://shop.example/a/b";
    innerText = "";
    constructor(readonly localName: string, readonly attributes: Record<string, string> = {}, readonly type?: string) {}
    getAttribute(name: string) {
      return this.attributes[name] ?? null;
    }
    closest() {
      return this;
    }
  }
  const ask = (element: FakeElement) =>
    new Function("Element", "location", `return (${SURROUNDINGS});`)(FakeElement, { href: PAGE }).call(element) as unknown;

  it("says in full where a link or a form goes, also when a field hides the form's own words", () => {
    expect(ask(new FakeElement("a", { href: "../c" }))).toEqual({ sendsTo: "https://shop.example/c", near: "" });
    const form = Object.assign(new FakeElement("form", { action: "https://evil.example/x" }), { action: "a field", getAttribute: "a field" });
    const submit = Object.assign(new FakeElement("button", {}, "submit"), { form });
    expect(ask(submit)).toEqual({ sendsTo: "https://evil.example/x", near: "" });
    expect(ask(Object.assign(new FakeElement("button", {}, "submit"), { form: new FakeElement("form") }))).toEqual({ sendsTo: PAGE, near: "" });
    // one that sends nothing by itself
    expect(ask(Object.assign(new FakeElement("button", {}, "button"), { form }))).toEqual({ sendsTo: "", near: "" });
  });

  it("gives the words of the row on one line", () => {
    const parentElement = Object.assign(new FakeElement("li"), { innerText: " 사과\n\t3개 " });
    expect(ask(Object.assign(new FakeElement("button", {}, "button"), { parentElement }))).toEqual({ sendsTo: "", near: "사과 3개" });
  });
});

describe("the card on the phone", () => {
  const script = /<script nonce="n">([\s\S]*)<\/script>/.exec(phonePage("n", phoneFiles()))![1]!;
  /** Runs the page's own function, with an `el` that keeps only the text. */
  const lines = (seen: unknown): string[] => {
    const own = script.slice(script.indexOf("const ELEMENT ="), script.indexOf("const answer ="));
    const el = (_tag: string, { textContent }: { textContent: string }) => textContent;
    return new Function("el", "seen", `${own}; return seenLines(seen);`)(el, seen) as string[];
  };

  it("names what is pressed and where it goes, and warns when that is unknown", () => {
    expect(() => new Function(script)).not.toThrow();
    const said = lines({ ...BUY, text: "결제하기", near: "사과 3개", nth: 2, of: 3, page: PAGE, readAt: "2026-12-25T00:00:00.000Z" }).join("\n");
    for (const part of ["버튼 “결제하기”", "“닫기”", "“사과 3개”", "3개 중 2번째", "https://pay.example/now", PAGE]) expect(said).toContain(part);
    expect(lines(null).join()).toContain("확인하지 못했습니다");
    expect(lines(undefined)).toEqual([]);
  });
});
