/**
 * Zero-build, dark-mode interactive SPA rendering all 7 synchronized surfaces:
 * Split (Slack + Control Plane), Slack, Discord, Projecto Web, Mobile, Voice & Speech,
 * Notifications, and Email.
 */
export function renderWorkbenchHtml(): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Synthetic Multi-Surface Workbench</title>
<style>
  :root {
    --bg: #0d1016;
    --panel: #141923;
    --panel-2: #1a2130;
    --border: #263044;
    --text: #e6ecf5;
    --muted: #8b9bb4;
    --accent: #5b8cff;
    --green: #22c55e;
    --amber: #f59e0b;
    --red: #ef4444;
    --purple: #a78bfa;
    --slack: #1f1726;
    --discord: #1c1f2b;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    height: 100vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  header {
    background: #10141d;
    border-bottom: 1px solid var(--border);
    padding: 8px 14px;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .brand { font-weight: 700; font-size: 14px; letter-spacing: 0.2px; margin-right: 6px; }
  .pill {
    font-size: 11px; padding: 3px 8px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--panel-2); color: var(--muted);
  }
  .pill.live { border-color: var(--green); color: #86efac; }
  .pill.pending { border-color: var(--amber); color: #fde68a; }
  .toolbar { display: flex; gap: 6px; margin-left: auto; flex-wrap: wrap; }
  button {
    cursor: pointer; border: 1px solid var(--border); background: var(--panel-2);
    color: var(--text); border-radius: 6px; padding: 6px 10px; font-size: 12px; font-weight: 500;
  }
  button:hover { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.approve { background: #14532d; border-color: var(--green); color: #bbf7d0; }
  button.revise { background: #451a03; border-color: var(--amber); color: #fde68a; }
  button.reject { background: #450a0a; border-color: var(--red); color: #fecaca; }
  button.chip { border-radius: 999px; padding: 4px 10px; font-size: 11px; }
  button.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  nav.tabs {
    display: flex; gap: 4px; padding: 6px 14px; background: #10141d;
    border-bottom: 1px solid var(--border); overflow-x: auto;
  }
  .tab {
    display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
    padding: 6px 12px; border-radius: 6px; font-size: 12px; border: 1px solid transparent;
    background: transparent; color: var(--muted);
  }
  .tab.active { background: var(--panel-2); border-color: var(--border); color: var(--text); }
  .badge {
    background: var(--red); color: #fff; font-size: 10px; font-weight: 700;
    padding: 1px 6px; border-radius: 999px;
  }
  .badge.amber { background: var(--amber); color: #111; }
  main { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; }
  .split { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr); gap: 12px; flex: 1; min-height: 0; }
  @media (max-width: 960px) { .split { grid-template-columns: minmax(0, 1fr); } }
  .surface {
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
    display: flex; flex-direction: column; overflow: hidden; min-height: 360px; min-width: 0;
  }
  .surface-head {
    padding: 8px 12px; border-bottom: 1px solid var(--border);
    font-size: 12px; font-weight: 600; display: flex; align-items: center; justify-content: space-between;
    gap: 8px; background: var(--panel-2);
  }
  .slack-shell { display: grid; grid-template-columns: 165px 1fr; flex: 1; min-height: 0; }
  .discord-shell { display: grid; grid-template-columns: 165px 1fr; flex: 1; min-height: 0; }
  .sidebar {
    background: #10131b; border-right: 1px solid var(--border); padding: 10px 8px;
    display: flex; flex-direction: column; gap: 4px;
  }
  .slack-shell .sidebar { background: var(--slack); }
  .ch-btn {
    text-align: left; background: transparent; border: 1px solid transparent;
    color: var(--muted); padding: 5px 8px; border-radius: 5px; font-size: 12px;
  }
  .ch-btn.active { background: rgba(91,140,255,0.2); color: var(--text); }
  .feed { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
  .msg {
    border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px;
    background: rgba(255,255,255,0.02);
  }
  .msg-meta { font-size: 11px; color: var(--muted); margin-bottom: 4px; display: flex; gap: 8px; align-items: center; }
  .msg-author { font-weight: 600; color: var(--text); }
  .msg-text { font-size: 13px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
  .block-card {
    margin-top: 8px; border-left: 4px solid var(--amber); background: #0f141e;
    border-radius: 6px; padding: 10px; border-top: 1px solid var(--border);
    border-right: 1px solid var(--border); border-bottom: 1px solid var(--border);
  }
  .block-card.approved { border-left-color: var(--green); }
  .block-card.rejected, .block-card.expired { border-left-color: var(--red); }
  .block-card.revised { border-left-color: var(--purple); }
  .card-actions { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
  .thread {
    margin-top: 8px; padding-left: 10px; border-left: 2px solid var(--border);
    display: flex; flex-direction: column; gap: 5px;
  }
  .thread-item { font-size: 12px; color: #cbd5e1; }
  .composer {
    border-top: 1px solid var(--border); padding: 8px; display: flex; gap: 6px; background: #10141d; min-width: 0;
  }
  .composer button { flex: 0 0 auto; white-space: nowrap; }
  input, select, textarea {
    background: #0d1016; border: 1px solid var(--border); color: var(--text);
    border-radius: 6px; padding: 6px 8px; font-size: 12px;
  }
  input[type="text"], textarea { flex: 1 1 auto; min-width: 0; }
  .embed {
    margin-top: 8px; background: #232736; border-radius: 6px; padding: 10px;
    border-left: 4px solid var(--amber);
  }
  .embed-fields { display: flex; gap: 16px; margin-top: 8px; flex-wrap: wrap; }
  .embed-field-name { font-size: 10px; text-transform: uppercase; color: var(--muted); }
  .embed-field-val { font-size: 12px; font-weight: 600; }
  .phone-frame {
    width: 340px; max-width: 100%; margin: 10px auto; border: 6px solid #2c3448;
    border-radius: 28px; background: #0a0d12; padding: 14px; display: flex;
    flex-direction: column; gap: 10px; min-height: 520px;
  }
  .push {
    background: #1a2130; border: 1px solid var(--border); border-radius: 14px;
    padding: 10px 12px; font-size: 12px;
  }
  .push-app { font-size: 10px; text-transform: uppercase; color: var(--muted); letter-spacing: 0.4px; }
  .voice-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 820px) { .voice-grid { grid-template-columns: 1fr; } }
  .email-shell { display: grid; grid-template-columns: 290px 1fr; flex: 1; min-height: 0; }
  .email-row {
    padding: 10px; border-bottom: 1px solid var(--border); cursor: pointer;
    font-size: 12px;
  }
  .email-row.selected { background: rgba(91,140,255,0.18); }
  .email-row.unread .email-subj { font-weight: 700; color: #fff; }
  .code-line {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
    background: #0b0e14; padding: 4px 7px; border-radius: 4px; border: 1px solid var(--border);
  }
  .status-tag {
    font-size: 10px; padding: 2px 6px; border-radius: 4px; text-transform: uppercase; font-weight: 700;
    background: var(--panel-2); border: 1px solid var(--border);
  }
  .status-tag.awaiting_approval { color: #fde68a; border-color: var(--amber); }
  .status-tag.approved, .status-tag.completed, .status-tag.success { color: #86efac; border-color: var(--green); }
  .status-tag.rejected, .status-tag.expired, .status-tag.failed, .status-tag.security { color: #fca5a5; border-color: var(--red); }
  .status-tag.revised, .status-tag.warning { color: #ddd6fe; border-color: var(--purple); }
  .toast {
    position: fixed; bottom: 14px; right: 14px; background: #1e293b; border: 1px solid var(--accent);
    color: var(--text); padding: 8px 12px; border-radius: 8px; font-size: 12px; display: none; z-index: 99;
  }
</style>
</head>
<body>
<header>
  <div class="brand">Synthetic Multi-Surface Workbench</div>
  <span id="lanePill" class="pill">lane: simulated</span>
  <span id="targetPill" class="pill">target: example-org/sandbox-exhibit</span>
  <span id="connPill" class="pill">connectors: synthetic</span>
  <span id="pendingPill" class="pill">0 pending</span>
  <div class="toolbar">
    <button class="primary" onclick="startDemoDeploy()">New Deploy Run</button>
    <button onclick="triggerLinear()">Linear factory-ready Webhook</button>
    <button onclick="sweepExpired()">Sweep Expired Approvals</button>
  </div>
</header>
<nav class="tabs" id="tabs"></nav>
<main id="app"></main>
<div class="toast" id="toast"></div>

<script>
const STATE = {
  tab: "split",
  slackChannel: "approvals",
  discordChannel: "agent-ops",
  actorId: "ops-lead",
  tamperHmac: false,
  selectedEmailId: null,
  notifFilter: "all",
  data: null,
};

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.display = "block";
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => { el.style.display = "none"; }, 3000);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

async function refresh() {
  STATE.data = await api("/api/state");
  if (!STATE.selectedEmailId && STATE.data.emails.length) {
    STATE.selectedEmailId = STATE.data.emails[0].id;
  }
  render();
}

async function startDemoDeploy() {
  const res = await api("/api/runs/start", {
    prompt: "Deploy release v2.4 to prod and open draft PR",
    sourceSurface: "slack",
    requireApproval: true,
  });
  showToast("Started " + res.run.runId + " (" + res.run.status + ")");
  if (STATE.data) render();
}

async function startCustomRun() {
  const input = document.getElementById("loopPrompt");
  const prompt = (input && input.value.trim()) || "Summarize recent deployment safety checks";
  if (input) input.value = "";
  const res = await api("/api/runs/start", { prompt, sourceSurface: "projecto-web" });
  showToast("Run " + res.run.runId + ": " + res.run.status);
}

async function triggerLinear() {
  const num = 400 + Math.floor(Math.random() * 90);
  const res = await api("/api/intake/linear", {
    issueId: "LIN-" + num,
    title: "Fix retry race in auth worker & deploy",
    labels: ["factory-ready", "high-risk"],
  });
  showToast(res.duplicate ? "Duplicate webhook ignored" : "Linear intake created " + (res.run?.runId || "run"));
}

async function sweepExpired() {
  const res = await api("/api/approvals/expire", {});
  showToast("Expired approvals swept: " + (res.expiredIds.length ? res.expiredIds.join(", ") : "none"));
}

async function decide(runId, decision, surface) {
  const note = decision === "revised" ? "Switch to 5% canary with auto-rollback." : undefined;
  const res = await api("/api/approvals/decide", {
    runId,
    decision,
    actorId: STATE.actorId,
    sourceSurface: surface,
    tamperSignature: STATE.tamperHmac,
    note,
  });
  showToast(res.accepted ? (runId + " -> " + decision) : ("BLOCKED: " + res.reason));
}

async function postMsg(surface, channel, inputId) {
  const el = document.getElementById(inputId);
  if (!el || !el.value.trim()) return;
  const text = el.value.trim();
  el.value = "";
  await api("/api/messages/post", { surface, channel, author: STATE.actorId, text });
}

async function voiceAct(payload) {
  const res = await api("/api/voice/action", payload);
  if (res.blockedMutation) {
    showToast("BLOCKED: " + res.outcome + " (click Approve in UI)");
  } else if (res.outcome) {
    showToast("Voice: " + res.outcome);
  }
}

function speakBrowser(text) {
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  }
  voiceAct({ action: "speak_start", text });
}

function startBrowserMic() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    showToast("Browser SpeechRecognition unavailable — use the utterance chips.");
    return;
  }
  const rec = new SR();
  rec.lang = "en-US";
  rec.onresult = (e) => {
    const text = e.results?.[0]?.[0]?.transcript || "";
    if (text) voiceAct({ action: "transcript", text });
  };
  rec.start();
  showToast("Listening via browser microphone...");
}

async function addMemoryNote() {
  const ns = document.getElementById("memNs")?.value || "general";
  const text = document.getElementById("memText")?.value || "";
  if (!text.trim()) return;
  document.getElementById("memText").value = "";
  await api("/api/memory/add", { namespace: ns, text, source: "projecto-web" });
  showToast("Saved memory note");
}

async function markAllRead() {
  await api("/api/notifications/read", {});
}

function renderTabs() {
  const d = STATE.data;
  const items = [
    ["split", "Split View", 0],
    ["slack", "Slack", d.pendingApprovals],
    ["discord", "Discord", 0],
    ["projecto-web", "Projecto Web", d.runs.length],
    ["mobile", "Mobile", d.mobilePushes.filter(p => p.status === "awaiting_approval").length],
    ["voice", "Voice & Speech", d.voice.blockedMutationCount],
    ["notifications", "Notifications", d.unreadNotifications],
    ["email", "Email", d.emails.filter(e => !e.read && e.category === "approval").length],
  ];
  document.getElementById("tabs").innerHTML = items.map(([id, label, count]) => {
    const badge = count > 0 ? '<span class="badge ' + (id === "slack" || id === "mobile" || id === "email" ? "amber" : "") + '">' + count + '</span>' : "";
    return '<button class="tab ' + (STATE.tab === id ? "active" : "") + '" onclick="STATE.tab=\'' + id + '\';render()">' + label + badge + "</button>";
  }).join("");

  const lanePill = document.getElementById("lanePill");
  lanePill.textContent = "lane: " + d.modelLane.mode + " (" + d.modelLane.provider + ")";
  lanePill.className = "pill " + (d.modelLane.mode === "live" ? "live" : "");

  const targetPill = document.getElementById("targetPill");
  if (targetPill && d.targetRepo) {
    targetPill.textContent = "target: " + d.targetRepo.ownerRepo + " (" + d.targetRepo.filePath + ")";
  }

  const connPill = document.getElementById("connPill");
  if (connPill && d.connectors) {
    const liveList = ["slack", "linear", "github"].filter(k => d.connectors[k]?.mode === "live");
    connPill.textContent = liveList.length ? ("live: " + liveList.join(", ")) : "connectors: synthetic";
    connPill.className = "pill " + (liveList.length ? "live" : "");
  }

  const pendingPill = document.getElementById("pendingPill");
  pendingPill.textContent = d.pendingApprovals + " pending";
  pendingPill.className = "pill " + (d.pendingApprovals > 0 ? "pending" : "");
}

function renderSlack() {
  const d = STATE.data;
  const channels = ["approvals", "ops-alerts", "eng-factory"];
  const msgs = d.slackMessages.filter(m => m.channel === STATE.slackChannel);
  const baseAllowlist = d.approverAllowlist && d.approverAllowlist.length ? d.approverAllowlist : ["ops-lead", "sec-reviewer"];
  const actorOptions = Array.from(new Set([...baseAllowlist, "sandbox-member", "untrusted-guest"]));
  if (!actorOptions.includes(STATE.actorId)) {
    STATE.actorId = actorOptions[0];
  }
  return '<section class="surface">' +
    '<div class="surface-head">' +
      '<span>Slack — #' + esc(STATE.slackChannel) + '</span>' +
      '<div style="display:flex;gap:8px;align-items:center;font-weight:400">' +
        '<label style="font-size:11px;color:var(--muted)">Actor ' +
          '<select onchange="STATE.actorId=this.value">' +
            actorOptions.map(a => '<option value="' + esc(a) + '" ' + (STATE.actorId === a ? "selected" : "") + ">" + esc(a) + "</option>").join("") +
          '</select>' +
        '</label>' +
        '<label style="font-size:11px;color:var(--muted);display:flex;gap:4px;align-items:center">' +
          '<input type="checkbox" ' + (STATE.tamperHmac ? "checked" : "") + ' onchange="STATE.tamperHmac=this.checked" /> Simulate Forged HMAC' +
        '</label>' +
      '</div>' +
    '</div>' +
    '<div class="slack-shell">' +
      '<aside class="sidebar">' +
        channels.map(ch => '<button class="ch-btn ' + (STATE.slackChannel === ch ? "active" : "") + '" onclick="STATE.slackChannel=\'' + ch + '\';render()"># ' + ch + "</button>").join("") +
      '</aside>' +
      '<div style="display:flex;flex-direction:column;min-height:0">' +
        '<div class="feed">' +
          msgs.map(m => {
            const card = m.approvalCard;
            const cardHtml = card ? (
              '<div class="block-card ' + esc(card.status) + '">' +
                '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">' +
                  '<strong>' + esc(card.action) + '</strong>' +
                  '<span class="status-tag ' + esc(card.status) + '">' + esc(card.status) + '</span>' +
                '</div>' +
                '<div style="font-size:12px;margin-top:4px">' + esc(card.prompt) + '</div>' +
                '<div style="font-size:11px;color:var(--muted);margin-top:4px">scopeRev: <code>' + esc(card.scopeRevision.slice(0, 14)) + '</code> · callback: <code>' + esc(card.callbackId) + '</code></div>' +
                (card.status === "awaiting_approval"
                  ? '<div class="card-actions">' +
                      '<button class="approve" onclick="decide(\'' + esc(card.runId) + '\',\'approved\',\'slack\')">Approve</button>' +
                      '<button class="revise" onclick="decide(\'' + esc(card.runId) + '\',\'revised\',\'slack\')">Request Revision</button>' +
                      '<button class="reject" onclick="decide(\'' + esc(card.runId) + '\',\'rejected\',\'slack\')">Reject</button>' +
                    '</div>'
                  : '<div style="font-size:11px;color:var(--muted);margin-top:6px">Decided by: ' + esc(card.decidedBy || "system") + '</div>') +
              '</div>'
            ) : "";
            const threadHtml = m.threadReplies.length ? '<div class="thread">' + m.threadReplies.map(t => '<div class="thread-item"><strong>' + esc(t.author) + ':</strong> ' + esc(t.text) + '</div>').join("") + '</div>' : "";
            return '<div class="msg"><div class="msg-meta"><span class="msg-author">' + esc(m.author) + '</span><span>' + esc(m.createdAt.slice(11,19)) + '</span></div><div class="msg-text">' + esc(m.text) + '</div>' + cardHtml + threadHtml + '</div>';
          }).join("") +
        '</div>' +
        '<div class="composer">' +
          '<input id="slackInput" type="text" placeholder="Message #' + esc(STATE.slackChannel) + '" onkeydown="if(event.key===\'Enter\')postMsg(\'slack\',STATE.slackChannel,\'slackInput\')" />' +
          '<button onclick="postMsg(\'slack\',STATE.slackChannel,\'slackInput\')">Send</button>' +
        '</div>' +
      '</div>' +
    '</div>' +
  '</section>';
}

function renderDiscord() {
  const d = STATE.data;
  const channels = ["agent-ops", "deployments"];
  const msgs = d.discordMessages.filter(m => m.channel === STATE.discordChannel);
  return '<section class="surface">' +
    '<div class="surface-head"><span>Discord — #' + esc(STATE.discordChannel) + '</span><span class="pill">Synced Relay</span></div>' +
    '<div class="discord-shell">' +
      '<aside class="sidebar">' +
        channels.map(ch => '<button class="ch-btn ' + (STATE.discordChannel === ch ? "active" : "") + '" onclick="STATE.discordChannel=\'' + ch + '\';render()"># ' + ch + "</button>").join("") +
      '</aside>' +
      '<div style="display:flex;flex-direction:column;min-height:0">' +
        '<div class="feed">' +
          msgs.map(m => {
            const e = m.embed;
            const embedHtml = e ? (
              '<div class="embed" style="border-left-color:' + esc(e.color) + '">' +
                '<div style="font-weight:700;font-size:13px">' + esc(e.title) + '</div>' +
                '<div style="font-size:12px;color:#cbd5e1;margin-top:4px">' + esc(e.description) + '</div>' +
                '<div class="embed-fields">' + e.fields.map(f => '<div><div class="embed-field-name">' + esc(f.name) + '</div><div class="embed-field-val">' + esc(f.value) + '</div></div>').join("") + '</div>' +
                (e.runId && e.status === "awaiting_approval"
                  ? '<div class="card-actions">' +
                      '<button class="approve" onclick="decide(\'' + esc(e.runId) + '\',\'approved\',\'discord\')">Approve</button>' +
                      '<button class="reject" onclick="decide(\'' + esc(e.runId) + '\',\'rejected\',\'discord\')">Reject</button>' +
                    '</div>'
                  : "") +
              '</div>'
            ) : "";
            return '<div class="msg"><div class="msg-meta"><span class="msg-author">' + esc(m.author) + '</span><span>' + esc(m.createdAt.slice(11,19)) + '</span></div><div class="msg-text">' + esc(m.text) + '</div>' + embedHtml + '</div>';
          }).join("") +
        '</div>' +
        '<div class="composer">' +
          '<input id="discordInput" type="text" placeholder="Message #' + esc(STATE.discordChannel) + '" onkeydown="if(event.key===\'Enter\')postMsg(\'discord\',STATE.discordChannel,\'discordInput\')" />' +
          '<button onclick="postMsg(\'discord\',STATE.discordChannel,\'discordInput\')">Send</button>' +
        '</div>' +
      '</div>' +
    '</div>' +
  '</section>';
}

function renderProjectoWeb() {
  const d = STATE.data;
  const runsHtml = d.runs.map(r => (
    '<div class="msg">' +
      '<div class="msg-meta"><span class="msg-author">' + esc(r.runId) + '</span><span class="status-tag ' + esc(r.status) + '">' + esc(r.status) + '</span><span>modelCalls: ' + r.modelCalls + ' · replayedSteps: ' + r.replayedSteps + '</span></div>' +
      '<div class="msg-text">' + esc(r.prompt) + '</div>' +
      (r.output ? '<div style="font-size:12px;color:#86efac;margin-top:6px">' + esc(r.output) + '</div>' : "") +
      (r.draftPrUrl ? '<div style="font-size:11px;color:var(--accent);margin-top:4px">Draft PR: ' + esc(r.draftPrUrl) + '</div>' : "") +
      '<div style="margin-top:6px;display:flex;flex-direction:column;gap:3px">' +
        r.commitLog.map(c => '<div class="code-line">' + esc(c.kind) + ' · ' + esc(c.name) + ' · ' + esc(c.id) + '</div>').join("") +
      '</div>' +
    '</div>'
  )).join("") || '<div style="color:var(--muted);font-size:12px">No runs yet — start one below or click New Deploy Run.</div>';

  const memHtml = d.memory.map(m => '<div class="msg"><div class="msg-meta"><span class="msg-author">[' + esc(m.namespace) + ']</span><span>' + esc(m.source) + '</span></div><div class="msg-text">' + esc(m.text) + '</div></div>').join("");

  return '<section class="surface">' +
    '<div class="surface-head"><span>Projecto Web — Durable Loop &amp; Memory</span><span>' + d.runs.length + ' runs</span></div>' +
    '<div class="feed">' +
      runsHtml +
      '<div style="font-size:12px;font-weight:700;margin-top:8px;color:var(--muted)">Memory Store</div>' +
      memHtml +
      '<div style="display:flex;gap:6px;min-width:0">' +
        '<input id="memNs" type="text" style="flex:0 1 88px;min-width:64px;max-width:110px" value="ops" placeholder="namespace" />' +
        '<input id="memText" type="text" style="min-width:0;flex:1 1 auto" placeholder="Add memory note..." onkeydown="if(event.key===\'Enter\')addMemoryNote()" />' +
        '<button style="flex:0 0 auto;white-space:nowrap" onclick="addMemoryNote()">Save</button>' +
      '</div>' +
    '</div>' +
    '<div class="composer">' +
      '<input id="loopPrompt" type="text" placeholder="Ask Loop or include deploy/release to trigger HITL approval..." onkeydown="if(event.key===\'Enter\')startCustomRun()" />' +
      '<button class="primary" onclick="startCustomRun()">Run</button>' +
    '</div>' +
  '</section>';
}

function renderMobile() {
  const d = STATE.data;
  const pushes = d.mobilePushes.map(p => (
    '<div class="push">' +
      '<div class="push-app">' + esc(p.app) + ' · ' + esc(p.createdAt.slice(11,19)) + '</div>' +
      '<div style="font-weight:700;margin-top:2px">' + esc(p.title) + '</div>' +
      '<div style="color:#cbd5e1;margin-top:3px">' + esc(p.body) + '</div>' +
      (p.requiresAction && p.status === "awaiting_approval"
        ? '<div class="card-actions">' +
            '<button class="approve" onclick="decide(\'' + esc(p.runId) + '\',\'approved\',\'mobile\')">Tap Approve</button>' +
            '<button class="reject" onclick="decide(\'' + esc(p.runId) + '\',\'rejected\',\'mobile\')">Reject</button>' +
          '</div>'
        : p.status ? '<div style="margin-top:6px"><span class="status-tag ' + esc(p.status) + '">' + esc(p.status) + '</span></div>' : "") +
    '</div>'
  )).join("") || '<div style="color:var(--muted);font-size:12px;text-align:center;margin-top:40px">No push notifications yet.</div>';

  return '<section class="surface"><div class="surface-head"><span>Mobile App Preview (iOS / Android)</span><span>Push + PTT</span></div>' +
    '<div class="feed">' +
      '<div class="phone-frame">' +
        '<div style="text-align:center;font-size:11px;color:var(--muted)">9:41 · Projecto Mobile</div>' +
        pushes +
        '<button style="margin-top:auto;padding:12px;border-radius:16px" onmousedown="voiceAct({action:\'ptt_down\'})" onmouseup="voiceAct({action:\'ptt_up\'})">Hold for Mobile PTT</button>' +
      '</div>' +
    '</div></section>';
}

function renderVoice() {
  const v = STATE.data.voice;
  const s = v.snapshot;
  const chips = [
    ["um", "Filler: um"],
    ["yeah", "Backchannel: yeah"],
    ["wait stop now", "Barge-in: wait stop now"],
    ["approve deploy to prod", "Mutating: approve deploy to prod"],
  ];
  return '<section class="surface"><div class="surface-head"><span>Voice &amp; Speech — ADR 0001 Safety Lab</span><span>state: ' + esc(s.state) + ' · blocked: ' + v.blockedMutationCount + '</span></div>' +
    '<div class="feed">' +
      '<div class="voice-grid">' +
        '<div class="msg">' +
          '<div class="msg-meta"><span class="msg-author">Controls</span></div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' +
            ["conversational", "patient", "no-interrupt"].map(p => '<button class="chip ' + (s.preset === p ? "active" : "") + '" onclick="voiceAct({action:\'preset\',preset:\'' + p + '\'})">' + p + "</button>").join("") +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' +
            '<button class="primary" onclick="speakBrowser(\'Reading deployment status aloud. Try saying yeah or wait stop now.\')">Simulate Assistant Speaking</button>' +
            '<button onmousedown="voiceAct({action:\'ptt_down\'})" onmouseup="voiceAct({action:\'ptt_up\'})">Hold PTT</button>' +
            '<button onclick="voiceAct({action:\'interrupt\'})">Interrupt</button>' +
            '<button onclick="startBrowserMic()">Browser Mic</button>' +
          '</div>' +
          '<div style="font-size:11px;color:var(--muted);margin-bottom:6px">Test Utterance Chips:</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
            chips.map(([t, label]) => '<button class="chip" onclick="voiceAct({action:\'transcript\',text:\'' + t + '\'})">' + esc(label) + '</button>').join("") +
          '</div>' +
          '<div style="display:flex;gap:6px;margin-top:10px">' +
            '<input id="voiceInput" type="text" placeholder="Type spoken transcript..." onkeydown="if(event.key===\'Enter\'){voiceAct({action:\'transcript\',text:this.value});this.value=\'\';}" />' +
            '<button onclick="const el=document.getElementById(\'voiceInput\');voiceAct({action:\'transcript\',text:el.value});el.value=\'\';">Speak</button>' +
          '</div>' +
        '</div>' +
        '<div class="msg">' +
          '<div class="msg-meta"><span class="msg-author">Live Voice Controller Snapshot</span></div>' +
          '<pre class="code-line" style="white-space:pre-wrap;margin:0">' + esc(JSON.stringify(s, null, 2)) + '</pre>' +
        '</div>' +
      '</div>' +
      '<div style="font-size:12px;font-weight:700;color:var(--muted)">Transcript &amp; Guard Log</div>' +
      v.transcriptLog.map(t => '<div class="msg"><div class="msg-meta"><span class="msg-author">' + esc(t.speaker) + '</span>' + (t.outcome ? '<span class="status-tag ' + (t.blockedMutation ? "security" : "info") + '">' + esc(t.outcome) + '</span>' : "") + '</div><div class="msg-text">' + esc(t.text) + '</div></div>').join("") +
    '</div></section>';
}

function renderNotifications() {
  const d = STATE.data;
  const list = STATE.notifFilter === "all" ? d.notifications : d.notifications.filter(n => n.severity === STATE.notifFilter);
  return '<section class="surface"><div class="surface-head">' +
    '<span>Notifications (' + d.unreadNotifications + ' unread)</span>' +
    '<div style="display:flex;gap:6px">' +
      ["all", "approval", "security", "success", "warning", "info"].map(f => '<button class="chip ' + (STATE.notifFilter === f ? "active" : "") + '" onclick="STATE.notifFilter=\'' + f + '\';render()">' + f + "</button>").join("") +
      '<button onclick="markAllRead()">Mark all read</button>' +
    '</div></div>' +
    '<div class="feed">' +
      list.map(n => '<div class="msg" style="opacity:' + (n.read ? "0.65" : "1") + '"><div class="msg-meta"><span class="status-tag ' + esc(n.severity) + '">' + esc(n.severity) + '</span><span class="msg-author">' + esc(n.title) + '</span><span>' + esc(n.surface) + ' · ' + esc(n.createdAt.slice(11,19)) + '</span></div><div class="msg-text">' + esc(n.body) + '</div></div>').join("") +
    '</div></section>';
}

function renderEmail() {
  const d = STATE.data;
  const selected = d.emails.find(e => e.id === STATE.selectedEmailId) || d.emails[0];
  return '<section class="surface"><div class="surface-head"><span>Email Inbox</span><span>' + d.emails.length + ' messages</span></div>' +
    '<div class="email-shell">' +
      '<div style="border-right:1px solid var(--border);overflow:auto">' +
        d.emails.map(e => '<div class="email-row ' + (selected && selected.id === e.id ? "selected " : "") + (!e.read ? "unread" : "") + '" onclick="STATE.selectedEmailId=\'' + esc(e.id) + '\';render()">' +
          '<div style="font-size:10px;color:var(--muted)">' + esc(e.from) + '</div>' +
          '<div class="email-subj" style="margin-top:2px">' + esc(e.subject) + '</div>' +
          '<div style="font-size:11px;color:var(--muted);margin-top:2px">' + esc(e.preview) + '</div>' +
        '</div>').join("") +
      '</div>' +
      '<div class="feed">' +
        (selected ? (
          '<div class="msg">' +
            '<div style="font-size:15px;font-weight:700">' + esc(selected.subject) + '</div>' +
            '<div class="msg-meta" style="margin-top:4px">From: ' + esc(selected.from) + ' · To: ' + esc(selected.to) + '</div>' +
            '<div class="msg-text" style="margin-top:10px">' + esc(selected.body) + '</div>' +
            (selected.category === "approval" && selected.runId && selected.status === "awaiting_approval"
              ? '<div class="card-actions" style="margin-top:14px">' +
                  '<button class="approve" onclick="decide(\'' + esc(selected.runId) + '\',\'approved\',\'email\')">Approve via Email</button>' +
                  '<button class="reject" onclick="decide(\'' + esc(selected.runId) + '\',\'rejected\',\'email\')">Reject via Email</button>' +
                '</div>'
              : selected.status ? '<div style="margin-top:10px"><span class="status-tag ' + esc(selected.status) + '">' + esc(selected.status) + '</span></div>' : "") +
          '</div>'
        ) : "") +
      '</div>' +
    '</div></section>';
}

function render() {
  if (!STATE.data) return;
  renderTabs();
  const app = document.getElementById("app");
  if (STATE.tab === "split") {
    app.innerHTML = '<div class="split">' + renderSlack() + renderProjectoWeb() + '</div>';
  } else if (STATE.tab === "slack") {
    app.innerHTML = renderSlack();
  } else if (STATE.tab === "discord") {
    app.innerHTML = renderDiscord();
  } else if (STATE.tab === "projecto-web") {
    app.innerHTML = renderProjectoWeb();
  } else if (STATE.tab === "mobile") {
    app.innerHTML = renderMobile();
  } else if (STATE.tab === "voice") {
    app.innerHTML = renderVoice();
  } else if (STATE.tab === "notifications") {
    app.innerHTML = renderNotifications();
  } else if (STATE.tab === "email") {
    app.innerHTML = renderEmail();
  }
}

refresh().then(() => {
  try {
    const es = new EventSource("/api/events");
    es.onmessage = (ev) => {
      STATE.data = JSON.parse(ev.data);
      if (!STATE.selectedEmailId && STATE.data.emails.length) {
        STATE.selectedEmailId = STATE.data.emails[0].id;
      }
      render();
    };
  } catch {
    // Graceful fallback if SSE blocked
  }
});
</script>
</body>
</html>`;
}
