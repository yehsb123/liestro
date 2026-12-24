import { z } from "zod";

const Repo = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/, { message: "must be owner/name" });
const Line = z.string().min(1).max(200).refine((s) => !/[\u0000-\u001F\u007F-\u009F]/.test(s), { message: "must be one line" });
const Body = z.string().max(20_000);
/** One plain address. Nothing that could end a header or add a second recipient. */
const MailAddress = z.string().max(254).regex(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/);

/**
 * Everything that can be asked of a service outside. A fixed list with typed fields: there is no way
 * to name an address, a method or a header, so a model cannot aim a person's token anywhere else.
 */
export const ConnectorCall = z.discriminatedUnion("op", [
  z.object({ op: z.literal("github.list_issues"), repo: Repo }).strict(),
  z.object({ op: z.literal("github.create_issue"), repo: Repo, title: Line, body: Body }).strict(),
  z.object({ op: z.literal("gmail.search"), query: Line }).strict(),
  z.object({ op: z.literal("gmail.read"), messageId: z.string().regex(/^[0-9A-Za-z]{1,64}$/) }).strict(),
  z.object({ op: z.literal("gmail.send"), to: MailAddress, subject: Line, body: Body }).strict(),
]);
export type ConnectorCall = z.infer<typeof ConnectorCall>;

/** The request a call stands for. The token is not in it: whoever sends it adds that last. */
export type ConnectorRequest = {
  method: "GET" | "POST";
  origin: string;
  /** path and query */
  path: string;
  headers: Readonly<Record<string, string>>;
  body?: string;
};

const GITHUB = {
  origin: "https://api.github.com",
  headers: { accept: "application/vnd.github+json", "user-agent": "liestro", "x-github-api-version": "2022-11-28" },
} as const;
const GMAIL = { origin: "https://gmail.googleapis.com", headers: { accept: "application/json" } } as const;

const json = (value: unknown) => ({ "content-type": "application/json", body: JSON.stringify(value) });

export function requestFor(call: ConnectorCall): ConnectorRequest {
  const post = (service: typeof GITHUB | typeof GMAIL, path: string, value: unknown): ConnectorRequest => {
    const { body, ...type } = json(value);
    return { method: "POST", origin: service.origin, path, headers: { ...service.headers, ...type }, body };
  };
  switch (call.op) {
    case "github.list_issues":
      return { method: "GET", ...GITHUB, path: `/repos/${call.repo}/issues?state=open&per_page=30` };
    case "github.create_issue":
      return post(GITHUB, `/repos/${call.repo}/issues`, { title: call.title, body: call.body });
    case "gmail.search":
      return { method: "GET", ...GMAIL, path: `/gmail/v1/users/me/messages?maxResults=20&q=${encodeURIComponent(call.query)}` };
    case "gmail.read":
      return { method: "GET", ...GMAIL, path: `/gmail/v1/users/me/messages/${call.messageId}?format=full` };
    case "gmail.send":
      return post(GMAIL, "/gmail/v1/users/me/messages/send", { raw: Buffer.from(mail(call), "utf8").toString("base64url") });
  }
}

function mail({ to, subject, body }: Extract<ConnectorCall, { op: "gmail.send" }>): string {
  const encoded = Buffer.from(body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return [
    `To: ${to}`,
    `Subject: ${headerText(subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    encoded,
  ].join("\r\n");
}

/** RFC 2047. An encoded word may be 75 characters long, so the text is cut between characters. */
function headerText(text: string): string {
  const letters = [...text];
  const words: string[] = [];
  for (let i = 0; i < letters.length; i += 10) {
    words.push(`=?UTF-8?B?${Buffer.from(letters.slice(i, i + 10).join(""), "utf8").toString("base64")}?=`);
  }
  return words.join("\r\n ");
}
