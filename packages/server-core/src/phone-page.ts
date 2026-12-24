/**
 * The phone's screen: one page without a build, a library or a request to anybody else. Everything
 * that came from a task or a model is set as text and never as markup. The policy it is served with
 * lets only this script run.
 *
 * The credential is in the browser's storage for this origin, which is why nothing else, a Space
 * above all, may be served from it.
 */
export function phonePage(nonce: string): string {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Liestro</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header><h1>Liestro</h1><select id="sessions" aria-label="세션"></select><button id="new">새 세션</button></header>
<p id="message" role="status"></p>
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
  <section><h2>기기</h2><div class="row"><button id="pair">기기 추가</button><button id="forget" class="risky">이 기기 끊기</button></div><p id="code"></p></section>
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

/** Inside a template literal: no backquote and no dollar sign before a brace. */
const SCRIPT = `
"use strict";
const $ = (id) => document.getElementById(id);
const KEY = "liestro.credential", DEVICE = "liestro.device";
let current = "", talk = [], reading;
const say = (text) => { $("message").textContent = text; };
const RISK = { read: "읽기", safe_write: "저장", external_effect: "외부에 영향", destructive: "되돌릴 수 없음" };
const STATE = { awaiting_approval: "승인 대기", queued: "대기 중", running: "실행 중", succeeded: "완료", failed: "실패", cancelled: "취소함",
  rejected: "거절함", denied: "허용 안 됨", expired: "시간 지남", unknown: "결과를 알 수 없음", ready: "준비됨", paused: "일시정지", stopped: "종료됨", provisioning: "준비 중" };
const WHY = { unauthenticated: "기기를 다시 등록하세요.", identity_expired: "기기를 다시 등록하세요.", identity_revoked: "끊긴 기기입니다.",
  approval_expired: "승인 시간이 지났습니다. 작업을 다시 요청하세요.", sandbox_unavailable: "이 서버에는 아직 이 기능을 실행할 곳이 없습니다.",
  session_stopped: "종료된 세션입니다.", session_not_ready: "세션이 멈춰 있습니다. 다시 시작한 뒤 시도하세요.", invalid_command: "입력한 내용을 확인하세요.",
  pairing_refused: "등록 코드가 틀렸거나 시간이 지났습니다.", presence_required: "기기 잠금을 확인하지 못했습니다." };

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
  const headers = { authorization: "Bearer " + (localStorage.getItem(KEY) || "") };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  if (res.ok) return res;
  const { code } = await res.json().catch(() => ({ code: "" }));
  throw new Error(WHY[code] || "요청을 처리하지 못했습니다. (" + (code || res.status) + ")");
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

const card = (title, action, ...rest) =>
  el("div", { className: "card" }, el("strong", { textContent: title }), el("pre", { textContent: JSON.stringify(action, null, 1) }), ...rest);
const answer = (taskId, what) => async () => { draw(await api("POST", here("/tasks/" + encodeURIComponent(taskId) + "/" + what), {})); };

function draw(view) {
  $("status").textContent = "세션 " + STATE[view.session.status];
  $("level").value = String(view.session.autonomyLevel);
  $("approvals").replaceChildren(...view.approvals.map((a) => card(
    a.reasonSummary, a.action,
    el("p", { textContent: "위험도: " + RISK[a.risk] + " · 요청: " + a.askedBy + " · " + new Date(a.expiresAt).toLocaleTimeString() + "까지" }),
    el("div", { className: "row" }, button("승인", answer(a.taskId, "approve"), a.risk !== "read"), button("거절", answer(a.taskId, "reject"))),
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

async function refresh() {
  const sessions = await api("GET", "/v1/sessions");
  if (!sessions.some((s) => s.id === current)) current = (sessions.find((s) => s.status !== "stopped") || sessions[0] || { id: "" }).id;
  $("sessions").replaceChildren(...sessions.map((s) =>
    new Option(s.id.slice(0, 8) + " · " + STATE[s.status] + (s.waiting ? " · 승인 " + s.waiting : ""), s.id, false, s.id === current)));
  $("app").hidden = !current;
  if (!current) return say("새 세션을 만들면 시작할 수 있습니다.");
  const [view, spaces, schedules, secrets] = await Promise.all([
    api("GET", here()), api("GET", here("/spaces")), api("GET", "/v1/schedules"), api("GET", "/v1/secrets")]);
  draw(view);
  const link = (text, href) => el("a", { href, textContent: text, target: "_blank", rel: "noreferrer noopener" });
  $("spaces").replaceChildren(...spaces.map((s) => el("div", { className: "card row" }, el("strong", { textContent: s.name }),
    link("미리 보기", s.previewUrl), ...(s.publicUrl ? [link("공개된 주소", s.publicUrl)] : []))));
  $("schedules").replaceChildren(...schedules.map((s) => card("다음 실행 " + new Date(s.nextRunAt).toLocaleString(), s.action,
    button("예약 삭제", async () => { await api("DELETE", "/v1/schedules/" + s.id); await refresh(); }))));
  $("secrets").replaceChildren(...secrets.map((s) => el("div", { className: "card row" }, el("span", { textContent: s.ref + " · " + s.origins.join(", ") }),
    button("삭제", async () => { await api("DELETE", "/v1/secrets/" + encodeURIComponent(s.ref)); await refresh(); }, true))));
}

async function chat(text) {
  talk.push({ role: "user", text });
  const reply = el("p", {});
  $("chat").append(el("p", { className: "mine", textContent: text }), reply);
  let failed = "대답이 중간에 끊겼습니다.";
  await listen(await request("POST", here("/chat"), { messages: talk.slice(-50) }), (type, event) => {
    if (type === "token") reply.textContent += event.text;
    if (type === "done") failed = "";
    if (type === "refused") failed = WHY[event.code] || "지금은 대화할 수 없습니다.";
    if (type === "failed") failed = "모델이 대답하지 못했습니다. (" + event.reason + ")";
  });
  if (!failed) return void talk.push({ role: "assistant", text: reply.textContent.slice(0, 20000) });
  talk.pop();
  throw new Error(failed);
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
    else await api("POST", here("/tasks"), { action: data });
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
$("sessions").onchange = (event) => { current = event.target.value; talk = []; $("chat").replaceChildren(); run(refresh); };
$("new").onclick = () => run(async () => { current = (await api("POST", "/v1/sessions", {})).session.id; await refresh(); });
for (const what of ["pause", "resume", "stop"]) {
  $(what).onclick = () => {
    if (what === "stop" && !confirm("세션을 종료하면 다시 시작할 수 없습니다. 종료할까요?")) return;
    run(async () => draw(await api("POST", here("/" + what), {})));
  };
}
$("level").onchange = (event) => run(async () => draw(await api("POST", here("/autonomy"), { level: Number(event.target.value) })));
$("pair").onclick = () => run(async () => {
  const { code } = await api("POST", "/v1/devices", {});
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
    keep(await api("POST", "/v1/pair", { code: code[1] }));
  }
  if (!localStorage.getItem(KEY)) return say("등록된 기기가 아닙니다. 서버나 다른 기기에서 만든 등록 주소로 여세요.");
  await renew();
  setInterval(() => run(renew), 6 * 60 * 60 * 1000);
  await refresh();
  follow();
});
`;
