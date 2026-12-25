import { StaticFiles, type StaticFile } from "./static-files";

/**
 * What the page needs besides itself, the same for everybody. The style and the icon have hashed
 * addresses and may come from a CDN at `base`. The service worker and the manifest may not: a browser
 * takes a worker from the page's own origin only, and asks for it at the same address for ever.
 */
export function phoneFiles(base = ""): StaticFiles {
  const icon: StaticFile = { name: "icon.svg", type: "image/svg+xml", content: ICON };
  const manifest = {
    id: "/",
    name: "Liestro",
    start_url: "/",
    display: "standalone",
    icons: [{ src: new StaticFiles([icon], base).asset("icon.svg").url, type: "image/svg+xml", sizes: "any" }],
  };
  return new StaticFiles(
    [
      icon,
      { name: "phone.css", type: "text/css; charset=utf-8", content: STYLE },
      { name: "manifest.webmanifest", type: "application/manifest+json", content: JSON.stringify(manifest), fixed: true },
      { name: "sw.js", type: "text/javascript; charset=utf-8", content: SERVICE_WORKER, fixed: true },
    ],
    base,
  );
}

/**
 * The phone's screen: one page without a build or a library. Everything that came from a task or a
 * model is set as text and never as markup. The policy it is served with lets only this script run.
 * The script stays in the page, so that a CDN never holds what can read the credential.
 *
 * The credential is in the browser's storage for this origin, which is why nothing else, a Space
 * above all, may be served from it.
 */
export function phonePage(nonce: string, files: StaticFiles): string {
  const css = files.asset("phone.css");
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Liestro</title>
<link rel="stylesheet" nonce="${nonce}" href="${css.url}" integrity="${css.integrity}" crossorigin="anonymous">
<link rel="icon" type="image/svg+xml" href="${files.asset("icon.svg").url}">
<link rel="manifest" href="${files.asset("manifest.webmanifest").url}">
</head>
<body>
<header><h1>Liestro</h1><select id="sessions" aria-label="세션"></select><button id="new">새 세션</button></header>
<p id="message" role="status"></p>
<form id="join" hidden><label>등록 주소나 코드 <input name="code" required autocomplete="off"></label><button>이 기기 등록</button></form>
<form id="lock" hidden><p>이 기기로 승인하려면 화면 잠금(지문, 얼굴, PIN)을 등록하세요. 등록은 기기를 추가한 뒤 2분 안에 한 번만 할 수 있습니다.</p><button>화면 잠금 등록</button></form>
<main id="app" hidden>
  <section><h2 id="status"></h2>
    <div class="row"><button id="pause">일시정지</button><button id="resume">다시 시작</button><button id="stop" class="risky">세션 종료</button>
    <label>자율 단계 <select id="level"><option>0</option><option>1</option><option>2</option><option>3</option><option>4</option></select></label></div>
  </section>
  <section><h2>승인 요청</h2><div id="approvals"></div></section>
  <section><h2>대화</h2><div id="chat" aria-live="polite"></div>
    <form id="ask"><textarea name="text" required aria-label="메시지"></textarea>
    <div class="row"><button name="do" value="chat">보내기</button><button name="do" value="agent">에이전트에게 맡기기</button></div>
    <small>에이전트에게 맡길 때 한 줄에 하나씩 적으면 여러 에이전트가 나눠서 합니다.</small></form></section>
  <section><h2>작업</h2><div id="tasks"></div></section>
  <section><h2>Space</h2><div id="spaces"></div></section>
  <section><h2>예약</h2><div id="schedules"></div>
    <form id="direct"><label>작업 데이터(JSON) <textarea name="action" required>{"kind":"memory.search","query":""}</textarea></label>
    <label>매일 실행할 시각 (비우면 지금 한 번) <input name="time" type="time"></label><button>넣기</button></form></section>
  <section><h2>자격증명</h2><div id="secrets"></div>
    <form id="secret"><label>이름 <input name="ref" required></label>
    <label>보낼 곳 <input name="origin" required placeholder="https://api.anthropic.com"></label>
    <label>쓰는 도구 <select name="use"><option value="anthropic model.call">Anthropic 모델</option><option value="openai model.call">OpenAI 모델</option>
    <option value="local model.call">직접 띄운 모델</option><option value="connector connector.call">Gmail, GitHub 연결</option><option value="chromium browser.fill_credential">브라우저 로그인</option></select></label>
    <label>값 <input name="value" type="password" required autocomplete="off"></label><button>저장</button></form></section>
  <section><h2>접속 허용 목록</h2>
    <form id="hosts"><label>이 세션의 브라우저와 데스크톱이 접속할 수 있는 사이트 (한 줄에 하나, 비우면 모두 막음) <textarea name="hosts" placeholder="example.com&#10;*.example.com"></textarea></label><button>저장</button></form>
    <details><summary>연결 기록</summary><div class="card"><pre id="connections"></pre></div></details></section>
  <section><h2>기기</h2><div id="devices"></div><div class="row"><button id="pair">기기 추가</button><button id="push" hidden>알림 켜기</button><button id="quiet" hidden>알림 끄기</button><button id="forget" class="risky">이 기기 끊기</button></div><p id="code"></p></section>
</main>
<dialog id="output"><pre></pre><form method="dialog"><button>닫기</button></form></dialog>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}

const STYLE = `
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
body { margin: 0 auto; max-width: 42rem; padding: 0 1rem 4rem; }
header, .row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
h1 { font-size: 1.25rem; margin-right: auto; } h2 { font-size: 1rem; margin: 1.5rem 0 .5rem; }
button, select, input, textarea { font: inherit; min-height: 2.75rem; box-sizing: border-box; }
textarea, form input:not([type=time]) { width: 100%; } textarea { min-height: 5rem; } label { display: block; margin: .5rem 0; }
.card { border: 1px solid #8886; border-radius: .5rem; padding: .75rem; margin: .5rem 0; overflow-wrap: anywhere; }
.card pre, dialog pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 50vh; overflow: auto; }
.risky { color: #b3261e; } .mine { text-align: right; } small { opacity: .75; } dialog { max-width: 90vw; }
@media (prefers-color-scheme: dark) { .risky { color: #ffb4ab; } }
`;

const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1f2937"/>' +
  '<path d="M22 14v32h22" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * Shows that a push came, and opens the page. A push of this server is empty, so the words are fixed.
 * It answers no request and keeps nothing: an old copy of this page must not outlive its server's.
 */
const SERVICE_WORKER = `
"use strict";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("push", (event) => {
  event.waitUntil(self.registration.showNotification("Liestro", { body: "확인할 일이 있습니다.", tag: "liestro", renotify: true }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then((open) => (open[0] ? open[0].focus() : self.clients.openWindow("/"))));
});
`;

/** Inside a template literal: no backquote and no dollar sign before a brace. */
const SCRIPT = `
"use strict";
const $ = (id) => document.getElementById(id);
const KEY = "liestro.credential", DEVICE = "liestro.device", LOCK = "liestro.lock";
let current = "", reading, pushKey, invitation;
const say = (text) => { $("message").textContent = text; };
const RISK = { read: "읽기", safe_write: "저장", external_effect: "외부에 영향", destructive: "되돌릴 수 없음" };
const STATE = { awaiting_approval: "승인 대기", queued: "대기 중", running: "실행 중", succeeded: "완료", failed: "실패", cancelled: "취소함",
  rejected: "거절함", denied: "허용 안 됨", expired: "시간 지남", unknown: "결과를 알 수 없음", ready: "준비됨", paused: "일시정지", stopped: "종료됨", provisioning: "준비 중" };
const WHY = { unauthenticated: "기기를 다시 등록하세요.", identity_expired: "기기를 다시 등록하세요.", identity_revoked: "끊긴 기기입니다.",
  approval_expired: "승인 시간이 지났습니다. 작업을 다시 요청하세요.", sandbox_unavailable: "이 서버에는 아직 이 기능을 실행할 곳이 없습니다.",
  session_stopped: "종료된 세션입니다.", session_not_ready: "세션이 멈춰 있습니다. 다시 시작한 뒤 시도하세요.", invalid_command: "입력한 내용을 확인하세요.",
  pairing_refused: "등록 코드가 틀렸거나 시간이 지났습니다.", presence_required: "본인 확인이 되지 않아 거절했습니다. 이 서버에 본인 확인이 준비돼 있는지 확인하세요.",
  lock_refused: "화면 잠금을 등록하지 못했습니다. 새 등록 주소를 만들어 이 기기를 다시 추가하세요.",
  approval_mismatch: "요청 내용이 화면과 달라졌습니다. 새로 고친 뒤 다시 확인하세요.", approval_not_pending: "이미 처리된 요청입니다.",
  resource_busy: "브라우저나 데스크톱을 다른 작업이 쓰고 있습니다. 잠시 뒤 다시 시도하세요." };
const OUTCOME = { allowed: "허용함", malformed: "주소 오류", port: "막은 포트", private: "사설 주소", not_allowed: "허용 안 됨", unresolved: "주소를 찾지 못함" };

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
function button(text, action, risky) {
  return el("button", { type: "button", textContent: text, className: risky ? "risky" : "", onclick: () => run(action) });
}
async function run(action) {
  say("");
  try { await action(); } catch (error) { say(error.message); }
}
async function request(method, path, body, signal) {
  const credential = localStorage.getItem(KEY);
  const headers = { authorization: "Bearer " + (credential || "") };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  if (res.ok) return res;
  // unless this browser was paired again while the answer was on its way
  if (res.status === 401 && credential === localStorage.getItem(KEY)) askToJoin();
  const { code } = await res.json().catch(() => ({ code: "" }));
  throw new Error(WHY[code] || "요청을 처리하지 못했습니다. (" + (code || res.status) + ")");
}
/** Without a good credential nothing else on the page works, and a new code is the only way back in. */
function askToJoin() {
  $("join").hidden = false;
  $("app").hidden = $("lock").hidden = true;
}
const api = async (method, path, body) => (await request(method, path, body)).json();
const here = (rest) => "/v1/sessions/" + encodeURIComponent(current) + (rest || "");

/** Reads server-sent events from a request, because EventSource cannot send the credential. */
async function listen(res, on) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let held = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const parts = (held + value).split("\\n\\n");
    held = parts.pop();
    for (const part of parts) {
      const type = /^event: (.*)$/m.exec(part), data = /^data: (.*)$/m.exec(part);
      if (type && data) on(type[1], JSON.parse(data[1]));
    }
  }
}

const bytesOf = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
const packed = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/[+]/g, "-").replace(/[/]/g, "_").replace(/=/g, "");
const unpacked = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
/** The browser's own words for a prompt that was closed are in English and say little. */
const prompted = (asking) => asking.catch((error) => {
  throw new Error("화면 잠금을 확인하지 못했습니다. 창을 닫았거나 시간이 지났으면 다시 누르세요. (" + error.name + ")");
});
/** Has this device unlocked for exactly this value, which is what the server checks the answer against. */
async function unlocked(challenge) {
  const held = JSON.parse(localStorage.getItem(LOCK) || "null");
  if (!held && !$("lock").hidden) throw new Error("먼저 바로 아래에서 이 기기의 화면 잠금을 등록하세요.");
  if (!held) throw new Error("이 기기에는 등록된 화면 잠금이 없습니다. 새 등록 주소를 만들어 이 기기를 다시 추가하세요.");
  const { response } = await prompted(navigator.credentials.get({ publicKey: { challenge: bytesOf(challenge), rpId: held.rpId,
    allowCredentials: [{ type: "public-key", id: unpacked(held.id), transports: ["internal"] }], userVerification: "required", timeout: 60000 } }));
  return { id: held.id, clientDataJSON: packed(response.clientDataJSON), authenticatorData: packed(response.authenticatorData), signature: packed(response.signature) };
}
$("lock").onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    if (!window.PublicKeyCredential) throw new Error("이 브라우저에서는 화면 잠금을 등록할 수 없습니다.");
    const { challenge, rpId } = invitation;
    // the id is the device's and not the person's: one person's keys may be synced, and a second key with the same id replaces the first
    const user = { id: new TextEncoder().encode(localStorage.getItem(DEVICE)), name: "Liestro", displayName: "Liestro" };
    const made = await prompted(navigator.credentials.create({ publicKey: { challenge: bytesOf(challenge), rp: { id: rpId, name: "Liestro" }, user,
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }], attestation: "none", timeout: 60000,
      authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "discouraged", userVerification: "required" } } }));
    await api("POST", "/v1/devices/lock", { clientDataJSON: packed(made.response.clientDataJSON), authenticatorData: packed(made.response.getAuthenticatorData()) });
    $("lock").hidden = true;
    localStorage.setItem(LOCK, JSON.stringify({ id: packed(made.rawId), rpId }));
    say("화면 잠금을 등록했습니다. 승인할 때마다 화면 잠금을 확인합니다.");
  });
};

const card = (title, action, ...rest) =>
  el("div", { className: "card" }, el("strong", { textContent: title }), el("pre", { textContent: JSON.stringify(action, null, 1) }), ...rest);
const answer = (taskId, what, body) => async () => { draw(await api("POST", here("/tasks/" + encodeURIComponent(taskId) + "/" + what), body || {})); };

function draw(view) {
  $("status").textContent = "세션 " + STATE[view.session.status];
  $("level").value = String(view.session.autonomyLevel);
  $("approvals").replaceChildren(...view.approvals.map((a) => card(
    a.reasonSummary, a.action,
    el("p", { textContent: "위험도: " + RISK[a.risk] + " · 요청: " + a.askedBy + " · " + new Date(a.expiresAt).toLocaleTimeString() + "까지" }),
    el("div", { className: "row" }, button("승인", async () => answer(a.taskId, "approve", { digest: a.digest, assertion: await unlocked(a.digest) })(), a.risk !== "read"), button("거절", answer(a.taskId, "reject"))),
  )));
  if (!view.approvals.length) $("approvals").textContent = "기다리는 요청이 없습니다.";
  $("tasks").replaceChildren(...view.tasks.map((t) => {
    const row = el("div", { className: "row" });
    if (t.canCancel) row.append(button("취소", answer(t.id, "cancel")));
    if (t.hasOutput) row.append(button("결과 보기", async () => {
      const { text } = await api("GET", here("/tasks/" + encodeURIComponent(t.id) + "/output"));
      $("output").querySelector("pre").textContent = text;
      $("output").showModal();
    }));
    const end = STATE[t.status] + (t.outcomeUnknown ? " (실행됐을 수도 있습니다)" : "");
    return card(end + " · " + t.reasonSummary, t.action, ...(t.failure ? [el("p", { textContent: t.failure })] : []), row);
  }));
  if (!view.tasks.length) $("tasks").textContent = "아직 작업이 없습니다.";
}

/** For each session what was said, which is all its model is ever sent, and the lines that show it. */
const talks = new Map();
function talkOf(id) {
  if (!talks.has(id)) talks.set(id, { said: [], lines: [] });
  return talks.get(id);
}
function enter(id) {
  current = id;
  $("chat").replaceChildren(...talkOf(id).lines);
}

async function refresh() {
  const sessions = await api("GET", "/v1/sessions");
  if (!sessions.some((s) => s.id === current)) enter((sessions.find((s) => s.status !== "stopped") || sessions[0] || { id: "" }).id);
  $("sessions").replaceChildren(...sessions.map((s) =>
    new Option(s.id.slice(0, 8) + " · " + STATE[s.status] + (s.waiting ? " · 승인 " + s.waiting : ""), s.id, false, s.id === current)));
  $("app").hidden = !current;
  if (!current) return say("새 세션을 만들면 시작할 수 있습니다.");
  const [view, spaces, schedules, secrets, devices, egress] = await Promise.all([
    api("GET", here()), api("GET", here("/spaces")), api("GET", "/v1/schedules"), api("GET", "/v1/secrets"),
    api("GET", "/v1/devices"), api("GET", here("/egress"))]);
  draw(view);
  const when = (time) => new Date(time).toLocaleString();
  $("devices").replaceChildren(...devices.map((d) => el("div", { className: "card row" },
    el("span", { textContent: (d.name || "이름 없는 기기") + (d.current ? " (이 기기)" : "") + (d.expired ? " · 만료됨" : "") + " · 등록 " + when(d.pairedAt) + " · 마지막 연결 " + when(d.renewedAt) }),
    ...(d.current ? [] : [button("끊기", async () => {
      if (!confirm("이 기기를 끊으면 그 기기로 시킨 끝나지 않은 작업도 취소됩니다. 끊을까요?")) return;
      await api("POST", "/v1/devices/" + encodeURIComponent(d.deviceId) + "/revoke", {});
      await refresh();
    }, true)]))));
  // what somebody is typing is left alone
  if (document.activeElement !== $("hosts").hosts) $("hosts").hosts.value = egress.hosts.join("\\n");
  $("connections").textContent = egress.connections.map((c) => when(c.at) + " · " + (c.host || "?") + " · " + OUTCOME[c.outcome]).join("\\n") || "연결 기록이 없습니다.";
  const link = (text, href) => el("a", { href, textContent: text, target: "_blank", rel: "noreferrer noopener" });
  $("spaces").replaceChildren(...spaces.map((s) => el("div", { className: "card row" }, el("strong", { textContent: s.name }),
    link("미리 보기", s.previewUrl), ...(s.publicUrl ? [link("공개된 주소", s.publicUrl)] : []))));
  $("schedules").replaceChildren(...schedules.map((s) => card("다음 실행 " + new Date(s.nextRunAt).toLocaleString(), s.action,
    button("예약 삭제", async () => { await api("DELETE", "/v1/schedules/" + s.id); await refresh(); }))));
  $("secrets").replaceChildren(...secrets.map((s) => el("div", { className: "card row" }, el("span", { textContent: s.ref + " · " + s.origins.join(", ") }),
    button("삭제", async () => { await api("DELETE", "/v1/secrets/" + encodeURIComponent(s.ref)); await refresh(); }, true))));
}

async function chat(text) {
  // held on to, because another session may be on the screen when the answer comes
  const { said, lines } = talkOf(current);
  said.push({ role: "user", text });
  const reply = el("p", {});
  lines.push(el("p", { className: "mine", textContent: text }), reply);
  $("chat").replaceChildren(...lines);
  let failed = "대답이 중간에 끊겼습니다.";
  try {
    await listen(await request("POST", here("/chat"), { messages: said.slice(-50) }), (type, event) => {
      if (type === "token") reply.textContent += event.text;
      if (type === "done") failed = "";
      if (type === "refused") failed = WHY[event.code] || "지금은 대화할 수 없습니다.";
      if (type === "failed") failed = "모델이 대답하지 못했습니다. (" + event.reason + ")";
    });
    if (failed) throw new Error(failed);
  } catch (error) {
    said.pop(); // unanswered, so the next question goes without it
    throw error;
  }
  said.push({ role: "assistant", text: reply.textContent.slice(0, 20000) });
}

$("ask").onsubmit = (event) => {
  event.preventDefault();
  const form = event.target, text = form.text.value.trim();
  if (!text) return;
  form.reset();
  run(async () => {
    if (event.submitter && event.submitter.value === "agent") {
      const goals = text.split("\\n").map((line) => line.trim()).filter(Boolean);
      say("에이전트가 할 일을 나누고 있습니다.");
      const agents = await api("POST", here("/agents"), { goals });
      const failed = agents.filter((a) => a.failed).length;
      say(failed ? failed + "개는 계획을 끝까지 세우지 못했습니다." : "작업을 넣었습니다.");
      await refresh();
    } else await chat(text);
  });
};
$("direct").onsubmit = (event) => {
  event.preventDefault();
  const { action, time } = Object.fromEntries(new FormData(event.target));
  run(async () => {
    let data;
    try { data = JSON.parse(action); } catch { throw new Error("작업 데이터가 올바른 JSON이 아닙니다."); }
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (time) await api("POST", here("/schedules"), { when: { type: "daily", time, timeZone }, action: data, reasonSummary: "매일 " + time + " 예약" });
    else await api("POST", here("/tasks"), { action: data, reasonSummary: "직접 넣은 작업" });
    await refresh();
  });
};
$("secret").onsubmit = (event) => {
  event.preventDefault();
  const form = event.target, { ref, origin, use, value } = Object.fromEntries(new FormData(form));
  const [tool, action] = use.split(" ");
  run(async () => {
    await api("POST", "/v1/secrets", { ref, origins: [origin], scope: { tools: [tool], actions: [action] }, value });
    form.reset();
    await refresh();
  });
};
$("hosts").onsubmit = (event) => {
  event.preventDefault();
  const hosts = event.target.hosts.value.split("\\n").map((line) => line.trim()).filter(Boolean);
  run(async () => { draw(await api("POST", here("/egress"), { hosts })); say("접속 허용 목록을 저장했습니다."); });
};
$("sessions").onchange =(event) => { enter(event.target.value); run(refresh); };
$("new").onclick = () => run(async () => { enter((await api("POST", "/v1/sessions", {})).session.id); await refresh(); });
for (const what of ["pause", "resume", "stop"]) {
  $(what).onclick = () => {
    if (what === "stop" && !confirm("세션을 종료하면 다시 시작할 수 없습니다. 종료할까요?")) return;
    run(async () => draw(await api("POST", here("/" + what), {})));
  };
}
$("level").onchange = (event) => run(async () => draw(await api("POST", here("/autonomy"), { level: Number(event.target.value) })));
$("pair").onclick = () => run(async () => {
  const { challenge } = await api("POST", "/v1/devices/challenge", {});
  const { code } = await api("POST", "/v1/devices", { challenge, assertion: await unlocked(challenge) });
  $("code").textContent = "10분 안에 새 기기에서 여세요: " + location.origin + "/#pair=" + code;
});
$("forget").onclick = () => {
  if (!confirm("이 기기를 끊으면 이 기기로 시킨 끝나지 않은 작업도 취소됩니다. 끊을까요?")) return;
  run(async () => {
    await api("POST", "/v1/devices/" + encodeURIComponent(localStorage.getItem(DEVICE)) + "/revoke", {});
    localStorage.clear();
    location.reload();
  });
};

const canPush = "serviceWorker" in navigator && "PushManager" in window;
const subscribed = async () => {
  const worker = canPush && await navigator.serviceWorker.getRegistration();
  return worker ? worker.pushManager.getSubscription() : null;
};
/** Offers notices where the server has them, and tells it when the browser has changed the address. */
async function preparePush() {
  pushKey = (await api("GET", "/v1/push")).publicKey;
  const held = await subscribed();
  $("push").hidden = !pushKey || Boolean(held);
  $("quiet").hidden = !held;
  if (pushKey && held) await api("POST", "/v1/push", { endpoint: held.endpoint });
}
$("push").onclick = () => run(async () => {
  if (!canPush) throw new Error("이 브라우저에서는 알림을 받을 수 없습니다. iPhone과 iPad에서는 홈 화면에 추가한 뒤 그 아이콘으로 여세요.");
  // first, because a browser asks only right after a press
  if (await Notification.requestPermission() !== "granted") throw new Error("알림이 막혀 있습니다. 브라우저 설정에서 허용한 뒤 다시 시도하세요.");
  await navigator.serviceWorker.register("/sw.js");
  const { pushManager } = await navigator.serviceWorker.ready;
  await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushKey });
  await preparePush();
  say("화면을 닫아 두어도 알림이 옵니다.");
});
$("quiet").onclick = () => run(async () => {
  await api("DELETE", "/v1/push");
  const held = await subscribed();
  if (held) await held.unsubscribe();
  await preparePush();
});
$("join").onsubmit = (event) => {
  event.preventDefault();
  const code = event.target.code.value.split("#pair=").pop().trim();
  // without a reload, which would lose the invitation to enrol the lock
  run(async () => { await pair(code); $("join").hidden = true; await start(); });
};
/** The name is only there for its owner to tell their devices apart. */
async function pair(code) {
  const kind = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(navigator.userAgent);
  const paired = await api("POST", "/v1/pair", { code, name: kind ? kind[0] : "Browser" });
  keep(paired);
  // it belonged to the device this browser was before
  localStorage.removeItem(LOCK);
  invitation = paired.lock;
  $("lock").hidden = !invitation;
}

function keep({ credential, deviceId }) { localStorage.setItem(KEY, credential); localStorage.setItem(DEVICE, deviceId); }
const renew = async () => keep(await api("POST", "/v1/renew", {}));

/** Stays connected, and draws again whenever something changed. */
async function follow() {
  for (;;) {
    try {
      await listen(await request("GET", "/v1/events"), (type) => {
        if (type !== "notice") return;
        clearTimeout(reading);
        reading = setTimeout(() => run(refresh), 150);
      });
    } catch { /* tried again below */ }
    await new Promise((resolve) => setTimeout(resolve, 5000));
    await run(refresh);
  }
}

run(async () => {
  const code = /^#pair=(.+)$/.exec(location.hash);
  if (code) {
    history.replaceState(null, "", "/");
    await pair(code[1]);
  }
  if (!localStorage.getItem(KEY)) {
    // an app on the home screen has a storage of its own and is not opened by an address
    askToJoin();
    return say("등록된 기기가 아닙니다. 서버나 다른 기기에서 만든 등록 주소를 넣으세요.");
  }
  await start();
});

/** Also run when a page that was open is paired again, and then these two are still going. */
let renewing, following;
async function start() {
  await renew();
  renewing ??= setInterval(() => run(renew), 6 * 60 * 60 * 1000);
  await refresh();
  following ??= follow();
  await preparePush();
}
`;
