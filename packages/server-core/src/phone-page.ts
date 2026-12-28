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
<section id="enrol" hidden><p>이 기기에서 승인하려면 화면 잠금을 등록하세요. 기기를 추가한 뒤 10분 안에만 할 수 있습니다.</p><button id="lock">화면 잠금 등록</button></section>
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
  <section><h2>코딩</h2><div id="codings"></div>
    <form id="coding"><label>만들 것 <textarea name="goal" required></textarea></label>
    <label>작업 폴더 <input name="folder" required value="app" autocomplete="off"></label><button>코드 쓰게 하기</button></form>
    <small>파일을 쓰고 문법을 검사합니다. main.mjs 같은 시작 파일이 있으면 승인을 받아 네트워크와 자격증명이 없는 격리된 곳에서 실행합니다. 실행된 코드는 이 세션의 작업 파일을 모두 읽고 바꿀 수 있습니다. "고치게 하기"를 누르면 쓴 파일과 실행 출력을 모델에 보냅니다.</small></section>
  <section><h2>브라우저에서 할 일</h2><div id="screenRuns"></div>
    <form id="screenRun"><label>목표 <textarea name="goal" required></textarea></label>
    <label>시작할 주소 (비우면 지금 열린 페이지) <input name="url" type="url" autocomplete="off" placeholder="https://"></label><button>시작</button></form>
    <small>페이지를 읽을 때마다 멈추고, "판단시키기"를 누르면 페이지 내용을 모델에 보냅니다. 주소 열기, 누르기, 입력은 매번 승인을 받습니다.</small></section>
  <section><h2>작업</h2><div id="tasks"></div></section>
  <section><h2>데스크톱 화면</h2>
    <div class="row"><button id="watch">보기</button><button id="steer">직접 조작</button><button id="leave" hidden>닫기</button></div>
    <video id="screen" hidden autoplay playsinline muted tabindex="0" aria-label="가상 데스크톱 화면"></video>
    <form id="typing" hidden><label>보낼 글 <input name="text" autocomplete="off"></label>
    <div class="row"><button>보내기</button><button type="button" value="Enter">Enter</button><button type="button" value="Backspace">지우기</button><button type="button" value="Tab">Tab</button><button type="button" value="Escape">Esc</button></div></form>
    <small>직접 조작하는 동안에는 에이전트가 데스크톱을 쓰지 않고 기다립니다.</small></section>
  <section><h2>Space</h2><div id="spaces"></div></section>
  <section><h2>예약</h2><div id="schedules"></div>
    <form id="direct"><label>작업 데이터(JSON) <textarea name="action" required>{"kind":"memory.search","query":""}</textarea></label>
    <label>매일 실행할 시각 (비우면 지금 한 번) <input name="time" type="time"></label><button>넣기</button></form></section>
  <section><h2>Gmail</h2><div class="row"><span id="gmail"></span><button id="signin" hidden>Gmail 로그인</button></div></section>
  <section><h2>자격증명</h2><div id="secrets"></div>
    <form id="secret"><label>이름 <input name="ref" required></label>
    <label>보낼 곳 <input name="origin" required placeholder="https://api.anthropic.com"></label>
    <label>쓰는 도구 <select name="use"><option value="anthropic model.call">Anthropic 모델</option><option value="openai model.call">OpenAI 모델</option>
    <option value="local model.call">직접 띄운 모델</option><option value="connector connector.call">Gmail, GitHub 연결</option><option value="chromium browser.fill_credential">브라우저 로그인</option></select></label>
    <label>값 <input name="value" type="password" required autocomplete="off"></label><button>저장</button></form></section>
  <section><h2>접속 허용 목록</h2>
    <form id="hosts"><label>이 세션의 브라우저와 데스크톱이 접속할 수 있는 사이트 (한 줄에 하나, 비우면 모두 막음) <textarea name="hosts" placeholder="example.com&#10;*.example.com"></textarea></label><button>저장</button></form>
    <details><summary>연결 기록</summary><div class="card"><pre id="connections"></pre></div></details></section>
  <section><h2>감사 기록</h2><div class="row"><button id="audit">기록 보기</button><button id="check">기록이 바뀌지 않았는지 확인</button></div><div id="records"></div></section>
  <section><h2>기기</h2><div id="devices"></div><div class="row"><button id="pair">기기 추가</button><button id="push" hidden>알림 켜기</button><button id="quiet" hidden>알림 끄기</button><button id="forget" class="risky">이 기기 끊기</button></div><p id="code"></p></section>
  <section><h2>내 데이터</h2><p><small>내보낸 파일에는 세션, 파일, 기억, 기록이 암호화되지 않은 채로 들어 있습니다. 자격증명의 값은 들어 있지 않습니다.</small></p>
    <div class="row"><button id="export">모두 내보내기</button><button id="erase" class="risky">모두 삭제</button></div></section>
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
video { width: 100%; margin: .5rem 0; background: #000; border-radius: .5rem; } .steered { touch-action: none; cursor: crosshair; }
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
const KEY = "liestro.credential", DEVICE = "liestro.device";
let current = "", reading, pushKey, lock = null, desk = null;
const say = (text) => { $("message").textContent = text; };
const RISK = { read: "읽기", safe_write: "저장", external_effect: "외부에 영향", destructive: "되돌릴 수 없음" };
const STATE = { awaiting_approval: "승인 대기", queued: "대기 중", running: "실행 중", succeeded: "완료", failed: "실패", cancelled: "취소함",
  rejected: "거절함", denied: "허용 안 됨", expired: "시간 지남", unknown: "결과를 알 수 없음", ready: "준비됨", paused: "일시정지", stopped: "종료됨", provisioning: "준비 중" };
const WHY = { unauthenticated: "기기를 다시 등록하세요.", identity_expired: "기기를 다시 등록하세요.", identity_revoked: "끊긴 기기입니다.",
  approval_expired: "승인 시간이 지났습니다. 작업을 다시 요청하세요.", sandbox_unavailable: "이 서버에는 아직 이 기능을 실행할 곳이 없습니다.",
  session_stopped: "종료된 세션입니다.", session_not_ready: "세션이 멈춰 있습니다. 다시 시작한 뒤 시도하세요.", invalid_command: "입력한 내용을 확인하세요.",
  pairing_refused: "등록 코드가 틀렸거나 시간이 지났습니다.", presence_required: "본인 확인이 되지 않아 거절했습니다. 이 서버에 본인 확인이 준비돼 있는지 확인하세요.",
  approval_mismatch: "요청 내용이 화면과 달라졌습니다. 새로 고친 뒤 다시 확인하세요.", approval_not_pending: "이미 처리된 요청입니다.",
  coding_off: "이 서버에서는 코딩 에이전트를 쓸 수 없습니다.",
  screen_runs_off: "이 서버에는 브라우저가 없어 이 기능을 쓸 수 없습니다.",
  resource_busy: "브라우저, 데스크톱, 폴더 중 하나를 다른 작업이 쓰고 있습니다. 잠시 뒤 다시 시도하세요.",
  key_refused: "화면 잠금을 등록하지 못했습니다. 기기를 추가한 지 10분이 지났으면 기기를 끊고 다시 추가하세요.",
  data_off: "이 서버에서는 전체 내보내기와 삭제를 쓸 수 없습니다.", google_off: "이 서버에는 Gmail 로그인이 설정돼 있지 않습니다.",
  sign_in_refused: "Gmail 로그인이 끝나지 않았습니다. 요청한 권한을 모두 허용했는지 확인하고 다시 시도하세요." };
const KIND = { "session.created": "세션 만듦", "session.status_changed": "세션 상태 바뀜", "session.autonomy_changed": "자율 단계 바뀜",
  "session.hosts_changed": "접속 허용 목록 바뀜", "task.submitted": "작업 요청", "task.status_changed": "작업 상태 바뀜", "task.lost": "작업 결과를 알 수 없음",
  "approval.requested": "승인 요청", "approval.status_changed": "승인 상태 바뀜", "access.revoked": "접근 권한 거둠", "desktop.share": "데스크톱 공유", "command.refused": "거절한 명령" };
const CODING = { planning: "코드를 쓰는 중", writing: "파일 저장 중", checking: "문법 검사 중", running: "코드 실행 중", waiting: "확인 필요", done: "끝남", stopped: "멈춤" };
const CODING_ASKS = { writing: "파일 저장 승인 대기", checking: "문법 검사 승인 대기", running: "실행 승인 대기" };
const CODING_WHY = { no_answer: "모델이 답하지 않았습니다.", unreadable_answer: "모델의 답을 파일로 읽을 수 없었습니다.", interrupted: "코드를 쓰던 중에 끊겼습니다.",
  broken_files: "문법이 틀린 파일이 있습니다.", too_many_rounds: "여러 번 고쳤지만 문법 검사나 실행을 통과하지 못했습니다.",
  failed_run: "코드를 실행했지만 정상으로 끝나지 않았습니다. 출력은 실행 작업의 결과 보기에 있습니다.", unreadable_run: "실행 결과를 읽을 수 없어 성공으로 보지 않았습니다.",
  not_allowed: "거절됐거나 승인 시간이 지났거나 허용되지 않은 작업이 있습니다.", task_failed: "실패한 작업이 있습니다.",
  outcome_unknown: "결과를 알 수 없는 작업이 있습니다.", unreadable_check: "검사 결과를 읽을 수 없어 통과로 보지 않았습니다.",
  session_stopped: "세션이 종료됐습니다.", cancelled: "취소했습니다." };
const SCREEN = { acting: "페이지 조작 중", reading: "페이지 읽는 중", judging: "판단하는 중", waiting: "확인 필요", done: "끝남", stopped: "멈춤" };
const SCREEN_ASKS = { acting: "페이지 조작 승인 대기", reading: "페이지 읽기 승인 대기" };
const SCREEN_WHY = { screen_read: "페이지를 읽었습니다. 목표에 닿았는지 판단시킬 수 있습니다.", judge_stuck: "사람이 봐야 합니다. 로그인처럼 필요한 일을 한 뒤 다시 읽게 하세요.",
  no_answer: "모델이 답하지 않았습니다.", unreadable_answer: "모델의 답이 페이지와 맞지 않아 쓰지 않았습니다.", interrupted: "판단하던 중에 끊겼습니다.",
  too_many_steps: "정해진 단계 수 안에 끝내지 못했습니다.", not_allowed: "거절됐거나 승인 시간이 지났거나 허용되지 않은 작업이 있습니다.",
  task_failed: "페이지를 읽지 못했습니다. 열린 페이지가 없으면 시작할 주소를 적고, 적은 주소가 열리지 않았으면 접속 허용 목록에 있는지 확인하세요.", outcome_unknown: "결과를 알 수 없는 작업이 있습니다.",
  unreadable_screen: "읽은 페이지를 불러올 수 없습니다.", session_stopped: "세션이 종료됐습니다.", cancelled: "취소했습니다." };
const WHO = { user: "사람", agent: "에이전트", system: "서버" };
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
  $("app").hidden = $("enrol").hidden = true;
}
const api = async (method, path, body) => (await request(method, path, body)).json();
const here = (rest) => "/v1/sessions/" + encodeURIComponent(current) + (rest || "");

const encode = (buffer) => btoa(Array.from(new Uint8Array(buffer), (b) => String.fromCharCode(b)).join("")).replace(/[+]/g, "-").replace(/[/]/g, "_").replace(/=/g, "");
const decode = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const fromHex = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));

/** Has the person unlock this device for one challenge. For an approval that is the digest of the question. */
async function unlock(challenge) {
  if (!lock || !navigator.credentials) throw new Error("이 서버나 브라우저에서는 화면 잠금으로 본인 확인을 할 수 없습니다.");
  if (!lock.credentialId) throw new Error(lock.canRegister ? "먼저 위에서 화면 잠금을 등록하세요." : "이 기기에는 등록된 화면 잠금이 없습니다. 기기를 끊고 다시 추가하세요.");
  const { response } = await navigator.credentials.get({ publicKey: { challenge: fromHex(challenge), rpId: lock.rpId, userVerification: "required",
    allowCredentials: [{ type: "public-key", id: decode(lock.credentialId) }] } }).catch(() => { throw new Error("본인 확인을 마치지 않았습니다."); });
  return { clientDataJSON: encode(response.clientDataJSON), authenticatorData: encode(response.authenticatorData), signature: encode(response.signature) };
}
/** The same for something that has no digest: the server makes up a challenge for it. */
async function unlockFor(purpose) {
  const { challenge } = await api("POST", "/v1/presence/challenge", { for: purpose });
  return { challenge, assertion: await unlock(challenge) };
}
async function prepareLock() {
  lock = await api("GET", "/v1/presence");
  $("enrol").hidden = !lock || !lock.canRegister;
}
$("lock").onclick = () => run(async () => {
  if (!navigator.credentials) throw new Error("이 브라우저에서는 화면 잠금을 등록할 수 없습니다.");
  const { challenge } = await api("POST", "/v1/presence/challenge", { for: "key" });
  const { response } = await navigator.credentials.create({ publicKey: { challenge: fromHex(challenge), rp: { id: lock.rpId, name: "Liestro" },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "Liestro", displayName: "Liestro" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }], attestation: "none",
    authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "discouraged", userVerification: "required" } } })
    .catch(() => { throw new Error("화면 잠금 등록을 마치지 않았습니다."); });
  await api("POST", "/v1/presence", { challenge, response: { clientDataJSON: encode(response.clientDataJSON),
    authenticatorData: encode(response.getAuthenticatorData()), publicKey: encode(response.getPublicKey()) } });
  await prepareLock();
  say("이제 이 기기의 화면 잠금으로 승인할 수 있습니다.");
});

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

const card = (title, action, ...rest) =>
  el("div", { className: "card" }, el("strong", { textContent: title }), el("pre", { textContent: JSON.stringify(action, null, 1) }), ...rest);
const ELEMENT = { link: "링크", button: "버튼", field: "입력칸" };
/** What would be pressed or filled in. The words are the page's own, so they stand in quotes, and it says so. */
function seenLines(seen) {
  if (seen === undefined) return [];
  if (seen === null) return [el("p", { className: "risky", textContent: "어떤 요소인지 확인하지 못했습니다. 브라우저가 읽은 기록에 없습니다. 무엇인지 모르면 거절하세요." })];
  const quoted = (text) => "“" + text + "”";
  const name = seen.text || seen.label;
  const lines = ["대상: " + ELEMENT[seen.kind] + " " + (name ? quoted(name) : "(글자 없음)") + ((seen.type || "").toLowerCase() === "password" ? " · 비밀번호 칸" : "")];
  if (seen.text) lines.push("페이지가 따로 붙인 이름: " + quoted(seen.label));
  if (seen.near) lines.push("같은 줄의 글: " + quoted(seen.near));
  if (seen.of) lines.push("구별되지 않는 요소 " + seen.of + "개 중 " + seen.nth + "번째");
  if (seen.target) lines.push({ link: "열리는 주소: ", button: "양식을 보내는 주소: ", field: "칸 이름: " }[seen.kind] + quoted(seen.target));
  lines.push("페이지: " + seen.page + " · " + new Date(seen.readAt).toLocaleTimeString() + "에 읽음");
  return [...lines.map((text) => el("p", { textContent: text })), el("small", { textContent: "따옴표 안의 글은 페이지가 쓴 것입니다." })];
}
const answer = (taskId, what, body) => async () => { draw(await api("POST", here("/tasks/" + encodeURIComponent(taskId) + "/" + what), body || {})); };
const approve = (a) => async () => { await answer(a.taskId, "approve", { digest: a.digest, assertion: await unlock(a.digest) })(); };

function draw(view) {
  $("status").textContent = "세션 " + STATE[view.session.status];
  $("level").value = String(view.session.autonomyLevel);
  $("approvals").replaceChildren(...view.approvals.map((a) => card(
    a.reasonSummary, a.action, ...seenLines(a.seen),
    el("p", { textContent: "위험도: " + RISK[a.risk] + " · 요청: " + a.askedBy + " · " + new Date(a.expiresAt).toLocaleTimeString() + "까지" }),
    el("div", { className: "row" }, button("승인", approve(a), a.risk !== "read"), button("거절", answer(a.taskId, "reject"))),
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
  $("records").replaceChildren();
}

const line = (text) => el("p", { textContent: text });
/** A run is in its next stage as soon as that stage's tasks are there, also while they wait for a yes. */
function codingCard(r, approvals) {
  const asks = approvals.some((a) => a.taskId.startsWith("code-" + r.id + "-" + r.round + "-"));
  const move = (what) => async () => { await api("POST", here("/coding/" + r.id + "/" + what), {}); await refresh(); };
  const row = el("div", { className: "row" });
  if (r.canContinue) row.append(button(r.reason === "broken_files" || r.reason === "failed_run" ? "고치게 하기" : "다시 시키기", move("continue")));
  if (r.canCancel) row.append(button("취소", move("cancel")));
  return el("div", { className: "card" }, el("strong", { textContent: ((asks && CODING_ASKS[r.status]) || CODING[r.status]) + " · " + r.goal }),
    line("폴더 " + r.folder + " · " + r.round + "번째 시도"), ...(r.reason ? [line(CODING_WHY[r.reason])] : []),
    ...(r.files.length ? [line("파일: " + r.files.join(", "))] : []), ...(r.broken.length ? [line("문법이 틀린 파일: " + r.broken.join(", "))] : []),
    ...(r.unchecked.length ? [line("검사하지 못하는 파일: " + r.unchecked.join(", "))] : []),
    ...(r.executed ? [line(r.exitCode === null ? "실행이 중간에 끊겼습니다." : "실행이 끝났습니다. 종료 코드: " + r.exitCode)]
      : r.status === "done" ? [line("코드는 실행해 보지 않았습니다.")] : []), row);
}

function screenRunCard(r, approvals) {
  const asks = approvals.some((a) => a.taskId.startsWith("screen-" + r.id + "-" + r.step + "-"));
  const move = (what) => async () => { await api("POST", here("/screen-runs/" + r.id + "/" + what), {}); await refresh(); };
  const row = el("div", { className: "row" });
  if (r.canContinue) row.append(button(r.reason === "judge_stuck" ? "다시 읽기" : "판단시키기", move("continue")));
  if (r.canCancel) row.append(button("취소", move("cancel")));
  return el("div", { className: "card" }, el("strong", { textContent: ((asks && SCREEN_ASKS[r.status]) || SCREEN[r.status]) + " · " + r.goal }), line(r.step + "번째 단계"),
    ...(r.reason ? [line(SCREEN_WHY[r.reason])] : []),
    ...(r.note ? [line(r.status === "done" ? "근거로 든 페이지의 글: “" + r.note + "”" : "모델의 설명: " + r.note)] : []),
    ...r.moves.map((m) => line((m.outcome === "done" ? "함: " : "하지 못함: ") + m.reasonSummary)), row);
}

async function refresh() {
  const sessions = await api("GET", "/v1/sessions");
  if (!sessions.some((s) => s.id === current)) enter((sessions.find((s) => s.status !== "stopped") || sessions[0] || { id: "" }).id);
  $("sessions").replaceChildren(...sessions.map((s) =>
    new Option(s.id.slice(0, 8) + " · " + STATE[s.status] + (s.waiting ? " · 승인 " + s.waiting : ""), s.id, false, s.id === current)));
  $("app").hidden = !current;
  if (desk && desk.path !== here("/desktop")) await leaveDesk();
  if (!current) return say("새 세션을 만들면 시작할 수 있습니다.");
  const [view, spaces, schedules, secrets, devices, egress, connections, codings, screenRuns] = await Promise.all([
    api("GET", here()), api("GET", here("/spaces")), api("GET", "/v1/schedules"), api("GET", "/v1/secrets"),
    api("GET", "/v1/devices"), api("GET", here("/egress")), api("GET", "/v1/connections"), api("GET", here("/coding")), api("GET", here("/screen-runs"))]);
  draw(view);
  $("codings").replaceChildren(...codings.map((r) => codingCard(r, view.approvals)));
  $("screenRuns").replaceChildren(...screenRuns.map((r) => screenRunCard(r, view.approvals)));
  const { available, connected } = connections.gmail;
  $("gmail").textContent = connected ? "연결돼 있습니다. 끊으려면 아래 자격증명에서 gmail을 삭제하세요." : available ? "연결돼 있지 않습니다." : "이 서버에는 Gmail 로그인이 설정돼 있지 않습니다.";
  $("signin").hidden = !available;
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
$("coding").onsubmit = (event) => {
  event.preventDefault();
  const form = event.target, { goal, folder } = Object.fromEntries(new FormData(form));
  run(async () => {
    await api("POST", here("/coding"), { goal, folder });
    form.reset();
    await refresh();
  });
};
$("screenRun").onsubmit = (event) => {
  event.preventDefault();
  const form = event.target, { goal, url } = Object.fromEntries(new FormData(form));
  run(async () => {
    await api("POST", here("/screen-runs"), url ? { goal, url } : { goal });
    form.reset();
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
$("sessions").onchange = (event) => { enter(event.target.value); run(refresh); };
$("new").onclick = () => run(async () => { enter((await api("POST", "/v1/sessions", {})).session.id); await refresh(); });
$("signin").onclick = () => run(async () => { location.href = (await api("POST", "/v1/connections/gmail", {})).url; });

/** The picture comes straight from the desktop, and input goes back on a channel of the same connection. */
async function openDesk(steering) {
  await leaveDesk();
  const path = here("/desktop");
  const { iceServers } = await api("GET", path + "/ice");
  const peer = new RTCPeerConnection({ iceServers });
  const mine = desk = { path, peer, channel: null, shared: false, held: new Map() };
  const early = [];
  // one the server does not take is left out; the others may still do
  const tell = (candidate) => api("POST", path + "/candidates", candidate).catch(() => undefined);
  peer.onicecandidate = ({ candidate }) => {
    if (!candidate) return;
    const found = { candidate: candidate.candidate, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex };
    if (mine.shared) tell(found); else early.push(found);
  };
  peer.ontrack = ({ track }) => { if (desk === mine) $("screen").srcObject = new MediaStream([track]); };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState !== "failed" || desk !== mine) return;
    run(async () => { await leaveDesk(); throw new Error("데스크톱과 연결이 끊겼습니다. 다시 열어 보세요."); });
  };
  peer.addTransceiver("video", { direction: "recvonly" });
  if (steering) mine.channel = peer.createDataChannel("input");
  try {
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const { sdp } = await api("POST", path, { sdp: offer.sdp, input: steering });
    mine.shared = true;
    // it was closed while the server was still opening it
    if (desk !== mine) return void await api("DELETE", path);
    await peer.setRemoteDescription({ type: "answer", sdp });
  } catch (error) {
    if (desk === mine) await leaveDesk();
    throw error;
  }
  early.forEach(tell);
  $("screen").hidden = $("leave").hidden = false;
  $("typing").hidden = !steering;
  $("screen").classList.toggle("steered", steering);
}
async function leaveDesk() {
  const mine = desk;
  if (!mine) return;
  desk = null;
  mine.peer.close();
  $("screen").srcObject = null;
  $("screen").hidden = $("leave").hidden = $("typing").hidden = true;
  if (mine.shared) await api("DELETE", mine.path).catch(() => undefined);
}
for (const [id, steering] of [["watch", false], ["steer", true]]) {
  $(id).onclick = () => run(async () => {
    $("watch").disabled = $("steer").disabled = true;
    try { await openDesk(steering); } finally { $("watch").disabled = $("steer").disabled = false; }
  });
}
$("leave").onclick = () => run(leaveDesk);

const steered = () => Boolean(desk && desk.channel && desk.channel.readyState === "open");
const send = (event) => { if (steered()) desk.channel.send(JSON.stringify(event)); };
/** What is held down is noted by its button, or by the place of its key, with how to let go of it. */
function press(id, event) { desk.held.set(id, event); send({ ...event, down: true }); }
function letGo(id, at) {
  const event = desk && desk.held.get(id);
  if (!event) return;
  desk.held.delete(id);
  send({ ...event, ...at, down: false });
}
const letGoOfAll = () => { if (desk) for (const id of [...desk.held.keys()]) letGo(id); };
const BUTTONS = ["left", "middle", "right"];
const spot = (event) => {
  const box = $("screen").getBoundingClientRect(), part = (value) => Math.min(1, Math.max(0, value));
  return { x: part((event.clientX - box.left) / box.width), y: part((event.clientY - box.top) / box.height) };
};
let moved = null, moving = false;
$("screen").onpointermove = (event) => {
  if (!steered()) return;
  moved = spot(event);
  if (moving) return;
  moving = true;
  // no more often than the page is drawn
  requestAnimationFrame(() => { moving = false; if (moved) send({ type: "move", ...moved }); moved = null; });
};
$("screen").onpointerdown = (event) => {
  const button = BUTTONS[event.button];
  if (!steered() || !button) return;
  event.preventDefault();
  $("screen").focus();
  $("screen").setPointerCapture(event.pointerId);
  moved = null;
  press(button, { type: "button", button, ...spot(event) });
};
$("screen").onpointerup = (event) => { moved = null; letGo(BUTTONS[event.button], spot(event)); };
$("screen").onpointercancel = $("screen").onblur = letGoOfAll;
$("screen").oncontextmenu = (event) => { if (steered()) event.preventDefault(); };
$("screen").onwheel = (event) => {
  if (!steered()) return;
  event.preventDefault();
  const step = event.deltaMode ? 16 : 1, far = (value) => Math.min(2000, Math.max(-2000, value * step));
  send({ type: "wheel", dx: far(event.deltaX), dy: far(event.deltaY) });
};
$("screen").onkeydown = (event) => {
  // Shift and Tab stay the way out for somebody without a mouse
  if (!steered() || event.isComposing || (event.key === "Tab" && event.shiftKey)) return;
  if (["Unidentified", "Dead", "Process"].includes(event.key)) return;
  event.preventDefault();
  press(event.code || event.key, { type: "key", key: event.key });
};
$("screen").onkeyup = (event) => letGo(event.code || event.key);
const tap = (key) => { send({ type: "key", key, down: true }); send({ type: "key", key, down: false }); };
for (const key of $("typing").querySelectorAll("button[value]")) key.onclick = () => tap(key.value);
$("typing").onsubmit = (event) => {
  event.preventDefault();
  const form = event.target, letters = Array.from(form.text.value);
  form.reset();
  run(async () => {
    // the server takes 200 events a second and drops the rest
    while (letters.length) {
      if (!steered()) throw new Error("데스크톱과 연결이 끊겨 글을 끝까지 보내지 못했습니다.");
      letters.splice(0, 40).forEach(tap);
      if (letters.length) await new Promise((resolve) => setTimeout(resolve, 600));
    }
  });
};

/** The newest records first, a hundred at a time. */
$("audit").onclick = () => run(async () => {
  const records = (await api("GET", here("/audit"))).reverse();
  const more = () => {
    const next = records.splice(0, 100).map(({ at, kind, detail: { seq, actor, ...rest } }) => card(
      seq + " · " + (KIND[kind] || kind) + " · " + new Date(at).toLocaleString() + " · " + (WHO[actor.kind] || actor.kind) + " " + actor.id, rest));
    if (records.length) {
      const rest = button("이전 기록 더 보기", async () => { rest.remove(); more(); });
      next.push(rest);
    }
    $("records").append(...next);
  };
  $("records").replaceChildren();
  more();
});
$("check").onclick = () => run(async () => {
  const check = await api("GET", here("/audit/check"));
  say(check.ok ? "기록 " + check.records + "개가 빠짐없이 이어집니다." : check.seq + "번째 기록부터 이어지지 않습니다. 누군가 기록을 바꿨을 수 있습니다. (" + check.reason + ")");
});
$("export").onclick = () => run(async () => {
  const proof = await unlockFor("export");
  say("모으는 중입니다. 양이 많으면 오래 걸립니다.");
  const file = await (await request("POST", "/v1/export", proof)).blob();
  const last = (await file.text()).trimEnd().split("\\n").pop();
  const { end, items, skipped } = JSON.parse(last);
  if (!end) throw new Error("내보내기가 중간에 끊겼습니다. 다시 시도하세요.");
  const href = URL.createObjectURL(file);
  el("a", { href, download: "liestro-export.ndjson" }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60000);
  say(items + "개를 내보냈습니다." + (skipped.length ? " 읽지 못해 빠진 것이 " + skipped.length + "개 있습니다. 파일의 마지막 줄에 이름이 있습니다." : ""));
});
$("erase").onclick = () => {
  if (!confirm("모든 세션, 파일, 기억, 자격증명, 예약, 기록을 지우고 모든 기기를 끊습니다. 되돌릴 수 없습니다. 지울까요?")) return;
  run(async () => {
    const proof = await unlockFor("erase");
    say("실행 중인 작업을 멈추고 지우는 중입니다.");
    const { done } = await api("POST", "/v1/erase", proof);
    const held = await subscribed().catch(() => null);
    if (held) await held.unsubscribe().catch(() => undefined);
    localStorage.clear();
    alert(done ? "모두 지웠습니다." : "모든 기기를 끊는 중이거나 끊었고, 남은 것은 서버가 이어서 지웁니다.");
    location.reload();
  });
};
for (const what of ["pause", "resume", "stop"]) {
  $(what).onclick = () => {
    if (what === "stop" && !confirm("세션을 종료하면 다시 시작할 수 없습니다. 종료할까요?")) return;
    run(async () => draw(await api("POST", here("/" + what), {})));
  };
}
$("level").onchange = (event) => run(async () => draw(await api("POST", here("/autonomy"), { level: Number(event.target.value) })));
$("pair").onclick = () => run(async () => {
  const { challenge } = await api("POST", "/v1/devices/challenge", {});
  const { code } = await api("POST", "/v1/devices", { challenge, assertion: await unlock(challenge) });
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
  run(async () => { await pair(code); $("join").hidden = true; await start(); });
};
/** The name is only there for its owner to tell their devices apart. */
async function pair(code) {
  const kind = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(navigator.userAgent);
  const paired = await api("POST", "/v1/pair", { code, name: kind ? kind[0] : "Browser" });
  keep(paired);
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
  // what Google sends a person back with; it is good once and only for this device
  const back = new URLSearchParams(location.search);
  if (code || location.search) history.replaceState(null, "", "/");
  if (code) await pair(code[1]);
  if (!localStorage.getItem(KEY)) {
    // an app on the home screen has a storage of its own and is not opened by an address
    askToJoin();
    return say("등록된 기기가 아닙니다. 서버나 다른 기기에서 만든 등록 주소를 넣으세요.");
  }
  await start();
  if (!back.get("state")) return;
  let signedIn = WHY.sign_in_refused;
  if (back.get("code")) {
    signedIn = await api("POST", "/v1/connections/gmail/finish", { state: back.get("state"), code: back.get("code") })
      .then(() => "Gmail을 연결했습니다.", (error) => error.message);
  }
  await refresh();
  say(signedIn);
});

/** Also run when a page that was open is paired again, and then these two are still going. */
let renewing, following;
async function start() {
  await renew();
  renewing ??= setInterval(() => run(renew), 6 * 60 * 60 * 1000);
  await Promise.all([prepareLock(), refresh()]);
  following ??= follow();
  await preparePush();
}
`;
