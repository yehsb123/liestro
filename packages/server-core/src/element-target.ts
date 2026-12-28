import { z } from "zod";
import { Identifier } from "@particle/contracts";
import type { ServerAction } from "./actions";
import { canonicalJson, digestOf } from "./digest";
import type { SessionState } from "./state";

/** The newest readings an element is looked for in. An older one is about a page that is long gone. */
const MAX_READINGS = 10;

/**
 * What an element is, as far as somebody who decides about it has to know. A page wrote all of it.
 * Everything in here goes into the element's id, so nothing of it can change behind the same id.
 */
const ElementLook = z
  .object({
    kind: z.enum(["link", "button", "field"]),
    label: z.string(),
    /** what is written on it, where the label says something else */
    text: z.string().optional(),
    type: z.string().optional(),
    /** where a link leads or a button sends its form, in full; for a field, its name */
    target: z.string().optional(),
    /** the row or list item it is in, when the page has another that looks the same */
    near: z.string().optional(),
    /** its place among those that cannot be told apart even by that, and how many there are */
    nth: z.number().int().positive().optional(),
    of: z.number().int().positive().optional(),
  })
  .strict();
export type ElementLook = z.infer<typeof ElementLook>;

export const PageElement = ElementLook.extend({ id: Identifier }).strict();
export type PageElement = z.infer<typeof PageElement>;

/** The type is as the page wrote it, and to a browser `PASSWORD` is the same as `password`. */
export const isPasswordField = ({ kind, type }: ElementLook): boolean => kind === "field" && type?.toLowerCase() === "password";

/** What a `browser.read` leaves in `task_output`. A page wrote all of it: data, never instructions. */
export const PageReading = z
  .object({ url: z.string(), title: z.string(), text: z.string(), elements: z.array(PageElement) })
  .strict();
export type PageReading = z.infer<typeof PageReading>;

/**
 * The id of an element is a digest of the page's address and of what the element is. An approval
 * names the id, so a yes is to this description and to no other. 160 bits, because a page chooses
 * what goes in and could search a shorter one for two buttons with the same id.
 */
export function elementId(url: string, look: ElementLook): string {
  return `e-${digestOf("liestro.element.v2", { url, look }).slice(0, 40)}`;
}

/**
 * Tells apart what looks the same: by what stands around it, and only where that is the same too by
 * its place. "The second of three" is another element as soon as there are four.
 */
export function tellApart(found: readonly { look: ElementLook; near: string }[]): ElementLook[] {
  const count = (keys: string[]) => {
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  };
  const plain = found.map(({ look }) => canonicalJson(look));
  const alike = count(plain);
  const placed = found.map(({ look, near }, i): ElementLook => ((alike.get(plain[i]!) ?? 0) > 1 && near ? { ...look, near } : look));
  const keys = placed.map((look) => canonicalJson(look));
  const same = count(keys);
  const passed = new Map<string, number>();
  return placed.map((look, i) => {
    const key = keys[i]!;
    const of = same.get(key) ?? 1;
    if (of === 1) return look;
    const nth = (passed.get(key) ?? 0) + 1;
    passed.set(key, nth);
    return { ...look, nth, of };
  });
}

/** What a person is shown of the element an approval is about. The words in it are the page's. */
export type ElementSeen = ElementLook & {
  /** the page it was read on, and when */
  page: string;
  readAt: string;
};

export function elementOf(action: ServerAction): string | undefined {
  return "element" in action ? action.element : undefined;
}

/**
 * Finds the elements with these ids in what the session's browser has read. The id is worked out again
 * from the description, so one that does not belong to it is left out. An agent that made an id up, or
 * a reading that is gone, leaves nothing to show, and the caller has to say so.
 */
export async function elementsSeen(
  state: SessionState,
  ids: readonly string[],
  readOutput: (sessionId: string, outputRef: string) => Promise<string | undefined>,
): Promise<Map<string, ElementSeen>> {
  const seen = new Map<string, ElementSeen>();
  const wanted = new Set(ids);
  if (wanted.size === 0) return seen;
  const readings = state.tasks
    .filter((t) => t.action.kind === "browser.read" && t.status === "succeeded" && t.outputRef !== undefined)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_READINGS);
  for (const { outputRef = "", updatedAt } of readings) {
    if (wanted.size === 0) break;
    const reading = await load(() => readOutput(state.session.id, outputRef));
    for (const { id, ...look } of reading?.elements ?? []) {
      if (!reading || !wanted.has(id) || elementId(reading.url, look) !== id) continue;
      wanted.delete(id);
      seen.set(id, shown(look, reading.url, updatedAt));
    }
  }
  return seen;
}

/** One that is damaged, or from before ids were made this way, is as good as none. */
async function load(read: () => Promise<string | undefined>): Promise<PageReading | undefined> {
  try {
    return PageReading.parse(JSON.parse((await read()) ?? "null"));
  } catch {
    return undefined;
  }
}

function shown(look: ElementLook, page: string, readAt: string): ElementSeen {
  const { kind, label, text, type, target, near, nth, of } = look;
  return {
    kind,
    label: plainText(label),
    ...(text !== undefined ? { text: plainText(text) } : {}),
    ...(type !== undefined ? { type: plainText(type) } : {}),
    ...(target !== undefined ? { target: plainText(target) } : {}),
    ...(near !== undefined ? { near: plainText(near) } : {}),
    ...(nth !== undefined && of !== undefined ? { nth, of } : {}),
    page: plainText(page),
    readAt,
  };
}

/** On one line, and without characters that cannot be seen or that turn the order of the others around. */
function plainText(text: string): string {
  return text.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
}
