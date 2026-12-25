import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { SecretValue } from "./secrets";
import type { Actor } from "./state";

/** How long a person has to finish on Google's page. */
export const SIGN_IN_TTL_MS = 10 * 60 * 1_000;
const CALL_MS = 15_000;

export const GMAIL_ORIGIN = "https://gmail.googleapis.com";
/** The name a signed-in Gmail account is saved under, for `credentialRef`. */
export const GMAIL_REF = "gmail";
/** Exactly what `ConnectorCall` can ask of Gmail. */
const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"];
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";

/** Tells a sign-in from an access token that somebody pasted in by hand. */
const REFRESH = "google-refresh:";

const FirstAnswer = z.object({ refresh_token: z.string().min(1).max(3_000), scope: z.string() });
const LaterAnswer = z.object({ access_token: z.string().min(1).max(4_000) });

/** Sends a form to Google's token address and answers with what came back, or rejects. It must follow no redirect. */
export type PostForm = (url: string, form: Record<string, string>) => Promise<{ status: number; body: unknown }>;

const postForm: PostForm = async (url, form) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams(form),
    redirect: "error",
    signal: AbortSignal.timeout(CALL_MS),
  });
  return { status: response.status, body: await response.json() };
};

/** The two values Google sends back in the address of the page. */
export const SignInAnswer = z.object({ state: z.string().max(200), code: z.string().min(1).max(2_000) }).strict();
export type SignInAnswer = z.infer<typeof SignInAnswer>;

/**
 * Signing in to Gmail with Google's OAuth. Google sends the person back to the phone's page, and the
 * page hands the code over with its own credential. So a sign-in ends on the device it began on, and
 * nobody can have somebody else's account end up as theirs by sending them a link.
 *
 * What is kept is the refresh token, sealed like every other secret and lent only for an approved call.
 * It is traded for an access token here, and that is all a worker is given.
 */
export class GoogleSignIn {
  private readonly open = new Map<string, { state: string; verifier: string; until: number }>();

  constructor(
    private readonly deps: {
      clientId: string;
      clientSecret: string;
      /** the phone's page, written exactly as it is registered with Google */
      redirectUri: string;
      clock: () => string;
      post?: PostForm;
    },
  ) {}

  /** The address to send this device to. It replaces the one before. */
  start(actor: Actor): string {
    const now = Date.parse(this.deps.clock());
    for (const [key, { until }] of this.open) if (now >= until) this.open.delete(key);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    this.open.set(keyOf(actor), { state, verifier, until: now + SIGN_IN_TTL_MS });
    const url = new URL(AUTHORIZE);
    url.search = new URLSearchParams({
      client_id: this.deps.clientId,
      redirect_uri: this.deps.redirectUri,
      response_type: "code",
      scope: GMAIL_SCOPES.join(" "),
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      access_type: "offline",
      // without this Google hands out a refresh token the first time only
      prompt: "consent",
    }).toString();
    return url.href;
  }

  /** What to save for this person, or nothing when Google or the person did not agree to all of it. */
  async finish(actor: Actor, { state, code }: SignInAnswer): Promise<SecretValue | undefined> {
    const held = this.open.get(keyOf(actor));
    if (!held || held.state !== state) return undefined;
    this.open.delete(keyOf(actor));
    if (Date.parse(this.deps.clock()) >= held.until) return undefined;
    const answer = await this.ask({
      grant_type: "authorization_code",
      code,
      code_verifier: held.verifier,
      redirect_uri: this.deps.redirectUri,
    });
    const parsed = FirstAnswer.safeParse(answer);
    if (!parsed.success) return undefined;
    // a person can leave out some of what was asked for
    const granted = parsed.data.scope.split(" ");
    return GMAIL_SCOPES.every((scope) => granted.includes(scope)) ? new SecretValue(REFRESH + parsed.data.refresh_token) : undefined;
  }

  /**
   * What to send to a service in place of the saved secret. Undefined when the sign-in is no longer
   * good or Google cannot be reached; nothing has been sent to the service then.
   */
  readonly tokenFor = async (origin: string, saved: SecretValue): Promise<SecretValue | undefined> => {
    const text = saved.reveal();
    if (!text.startsWith(REFRESH)) return saved;
    if (origin !== GMAIL_ORIGIN) return undefined;
    const answer = await this.ask({ grant_type: "refresh_token", refresh_token: text.slice(REFRESH.length) });
    const parsed = LaterAnswer.safeParse(answer);
    return parsed.success ? new SecretValue(parsed.data.access_token) : undefined;
  };

  /** Errors go no further, because they may quote what was sent. */
  private async ask(form: Record<string, string>): Promise<unknown> {
    const { clientId, clientSecret, post = postForm } = this.deps;
    const answer = await post(TOKEN, { client_id: clientId, client_secret: clientSecret, ...form }).catch(() => undefined);
    return answer?.status === 200 ? answer.body : undefined;
  }
}

const keyOf = ({ id, deviceId }: Actor) => JSON.stringify([id, deviceId ?? null]);
