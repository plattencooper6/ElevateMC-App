// Elevate MC Workspace. Vanilla ES module SPA (no build step, no CDN assets).
// Sections: core utils · shell/status · router · views (home, search, ask, files, doc, settings panels)

/* ============================================================ core utils */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const main = $("#main");

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, opts = {}) {
  const init = { headers: {}, ...opts };
  if (opts.body && typeof opts.body !== "string") {
    init.body = JSON.stringify(opts.body);
    init.headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch { /* non-json */ }
  if (!res.ok) {
    const err = new Error((data && data.detail) || `${res.status} ${res.statusText}`);
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

function toast(msg, kind = "info", ms = 4200) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = `<div>${msg}</div>`;
  $("#toasts").appendChild(el);
  setTimeout(() => { el.style.transition = "opacity .3s"; el.style.opacity = "0"; setTimeout(() => el.remove(), 300); }, ms);
}

function modal(title, bodyHtml, { wide = false, actions = "" } = {}) {
  const back = document.createElement("div");
  back.className = "modal-back";
  back.innerHTML = `<div class="modal" role="dialog" aria-modal="true" style="${wide ? "width:min(1180px,100%)" : ""}">
      <div class="card-head"><h2>${title}</h2><div class="row">${actions}<button class="btn ghost sm" data-close id="modal-close">✕</button></div></div>
      <div class="modal-body">${bodyHtml}</div></div>`;
  const close = () => back.remove();
  back.addEventListener("click", (e) => { if (e.target === back || e.target.closest("[data-close]")) close(); });
  document.addEventListener("keydown", function onKey(e) { if (e.key === "Escape") { close(); document.removeEventListener("keydown", onKey); } });
  document.body.appendChild(back);
  return { el: back, close };
}

function confirmBox(title, msg, okLabel = "Confirm") {
  return new Promise((resolve) => {
    const m = modal(title, `<p style="margin:0 0 18px;line-height:1.55">${msg}</p>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button>
      <button class="btn primary" id="confirm-ok">${okLabel}</button></div>`);
    m.el.querySelector(".modal").style.width = "min(520px,100%)";
    $("#confirm-ok", m.el).onclick = () => { m.close(); resolve(true); };
    m.el.addEventListener("click", (e) => { if (e.target.closest("[data-close]") || e.target === m.el) resolve(false); });
  });
}

const spinner = '<span class="spin"></span>';
async function busy(btn, fn) {
  const html = btn.innerHTML; btn.disabled = true; btn.innerHTML = `${spinner} ${btn.dataset.busy || "Working…"}`;
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = html; }
}

const fmtSize = (b) => b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
function ago(ts) {
  if (!ts) return "never";
  const s = (Date.now() / 1000) - ts;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
const fmtIso = (iso) => iso ? new Date(iso).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" }) : "";
const extOf = (n) => (n.split(".").pop() || "").toLowerCase();
const fileIcon = (ext) => `<div class="filetype ${ext}">${{ docx: "W", xlsx: "X", pdf: "P" }[ext] || "?"}</div>`;
const folderOf = (p) => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "Workspace";
const openLabel = (ext) => ext === ".pdf" || ext === "pdf" ? "Open PDF" : ext === ".xlsx" || ext === "xlsx" ? "Open in Excel" : "Open in Word";
const highlight = (s) => esc(s).replace(/\[\[/g, "<mark>").replace(/\]\]/g, "</mark>");

// Word-level diff (LCS) for live before/after highlighting
function wordDiff(a, b) {
  const A = String(a ?? "").split(/(\s+)/), B = String(b ?? "").split(/(\s+)/);
  if (A.length * B.length > 250000) return `<del>${esc(a)}</del> <ins>${esc(b)}</ins>`;
  const m = A.length, n = B.length, dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--)
    dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  let i = 0, j = 0, out = "";
  while (i < m && j < n) {
    if (A[i] === B[j]) { out += esc(A[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out += `<del>${esc(A[i])}</del>`; i++; }
    else { out += `<ins>${esc(B[j])}</ins>`; j++; }
  }
  while (i < m) out += `<del>${esc(A[i++])}</del>`;
  while (j < n) out += `<ins>${esc(B[j++])}</ins>`;
  return out.replace(/<\/del><del>/g, "").replace(/<\/ins><ins>/g, "");
}
const onlyDel = (html) => html.replace(/<ins>.*?<\/ins>/g, "");
const onlyIns = (html) => html.replace(/<del>.*?<\/del>/g, "");

const icons = {
  doc: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/></svg>',
  spark: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l1.9 5.6L19.5 9.5 13.9 11.4 12 17l-1.9-5.6L4.5 9.5l5.6-1.9zM19 15l.9 2.6 2.6.9-2.6.9L19 22l-.9-2.6-2.6-.9 2.6-.9z"/></svg>',
  phone: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>',
  pc: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  shield: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="m9 12 2 2 4-4"/></svg>',
  open: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  restore: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  dl: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 4v12M6 11l6 6 6-6M4 20h16"/></svg>',
  eye: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>',
};

/* ============================================================ shell / status */
const state = { health: null, settings: null, pull: null, install: null };

async function refreshHealth() {
  try {
    const h = await api("/api/health");
    state.health = h;
    const pill = $("#ai-status");
    if (h.ai.online && h.ai.model_installed) { pill.className = "pill ok"; pill.lastElementChild.textContent = "Local AI ready"; }
    else if (h.ai.online) { pill.className = "pill warn"; pill.lastElementChild.textContent = "Local AI · model needed"; }
    else { pill.className = "pill bad"; pill.lastElementChild.textContent = "Local AI not running"; }
    pill.title = h.ai.message || "Open Settings to set up Local AI.";
    const provider = `${h.provider_label || "Workspace"} • ${h.documents} file${h.documents === 1 ? "" : "s"}`;
    $("#provider-text").textContent = provider;
    $("#provider-pill").title = h.workspace || h.root || provider;
    $("#provider-pill").dataset.path = h.workspace || h.root || "";
    $("#index-stats").textContent = `${h.documents} files · ${h.chunks} passages`;
    $("#conflict-badge").classList.toggle("hidden", !h.open_conflicts);
    $("#conflict-badge").title = h.open_conflicts ? `${h.open_conflicts} unresolved sync conflict${h.open_conflicts === 1 ? "" : "s"}` : "";
  } catch { /* server restarting */ }
}

function applyTheme(t) {
  const theme = t === "light" ? "light" : "charcoal";
  document.documentElement.dataset.theme = theme;
}

/* Auto-collapsing sidebar: 64px rail, 220px on hover, optional pin. */
const appShell = $("#app");
let sidebarPinned = localStorage.getItem("elevate-sidebar-pinned") === "1";
function setSidebar(open) {
  appShell.classList.toggle("nav-expanded", Boolean(open || sidebarPinned));
  $("#nav-pin").classList.toggle("pinned", sidebarPinned);
  $("#nav-pin").title = sidebarPinned ? "Unpin sidebar" : "Keep the sidebar open";
}
$("#sidenav").addEventListener("mouseenter", () => setSidebar(true));
$("#sidenav").addEventListener("mouseleave", () => setSidebar(false));
$("#nav-pin").onclick = () => {
  sidebarPinned = !sidebarPinned;
  localStorage.setItem("elevate-sidebar-pinned", sidebarPinned ? "1" : "0");
  setSidebar(sidebarPinned);
};
$("#provider-pill").onclick = () => go("settings?tab=workspace");
setSidebar(false);

/* ============================================================ router */
const routes = {};
function route() {
  const hash = location.hash.slice(1) || "readiness";
  const [path, qs] = hash.split("?");
  const parts = path.split("/");
  const name = parts[0] || "readiness";
  const id = parts.slice(1).join("/");
  const params = new URLSearchParams(qs || "");
  const navName = { doc: "files", conflict: "settings" }[name] || (["conflicts", "vault", "audit"].includes(name) ? "settings" : name);
  $$(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.route === navName));
  const fn = routes[name] || routes.readiness;
  main.scrollTop = 0;
  fn(id, params);
}
const go = (h) => { if (location.hash === `#${h}`) route(); else location.hash = h; };

/* ============================================================ home / radar */
routes.home = async () => {
  const hr = new Date().getHours();
  const greet = hr < 12 ? "Good morning" : hr < 17 ? "Good afternoon" : "Good evening";
  main.innerHTML = `<div class="view">
    <section class="hero">
      <h1>${greet}. Pick up right where you left off.</h1>
      <p>Your Active Work Radar ranks files by what you saved, opened and edited most recently. Ask anything across your Word, Excel and PDF files. Nothing leaves this PC.</p>
      <form class="hero-ask" id="hero-ask"><input id="hero-q" placeholder="e.g. What is the fixed fee in the SA Water proposal?" aria-label="Ask a question">
        <button class="btn" type="submit">${icons.spark} Ask</button></form>
    </section>
    <div class="grid cols-4" id="stats" style="margin-bottom:22px"></div>
    <div class="view-head"><div><h2>Active Work Radar</h2><p>Your most likely current documents, ranked by recent activity.</p></div>
      <button class="btn" id="radar-refresh">${icons.restore} Refresh</button></div>
    <div class="radar-list" id="radar"></div></div>`;
  $("#hero-ask").onsubmit = (e) => { e.preventDefault(); const q = $("#hero-q").value.trim(); if (q) go(`ask?q=${encodeURIComponent(q)}`); };
  $("#radar-refresh").onclick = () => loadRadar();
  renderStats();
  loadRadar();
};

function renderStats() {
  const h = state.health || { documents: "–", chunks: "–", open_conflicts: "–", ai: {} };
  const aiTxt = h.ai.online ? (h.ai.model_installed ? "Ready" : "Pull model") : "Offline";
  const s = [
    ["Files indexed", h.documents, icons.doc],
    ["Searchable passages", h.chunks, '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h16M4 18h10"/></svg>'],
    ["Open sync conflicts", h.open_conflicts, '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="18" r="3"/><circle cx="18" cy="6" r="3"/><path d="M6 3v12M18 9a9 9 0 0 1-9 9"/></svg>'],
    [`Local AI · ${h.ai.model || ""}`, aiTxt, icons.spark],
  ];
  $("#stats").innerHTML = s.map(([l, v, ic]) => `<div class="card stat"><div class="stat-icon">${ic}</div><div><div class="stat-val">${esc(v)}</div><div class="stat-lbl">${esc(l)}</div></div></div>`).join("");
}

async function loadRadar() {
  const el = $("#radar");
  const items = await api("/api/radar?limit=9");
  if (!items.length) { el.innerHTML = `<div class="card empty">No documents yet. Add .docx, .xlsx or .pdf files to your selected workspace folder.</div>`; return; }
  const max = Math.max(...items.map((i) => i.score), 0.01);
  el.innerHTML = items.map((d, i) => `<article class="card radar-card ${i === 0 ? "top" : ""}" data-id="${d.id}" id="radar-${d.id}">
      ${d.open_now ? '<span class="tag ok live-badge">● Open now</span>' : i === 0 ? '<span class="tag live-badge" style="background:var(--brand-soft);color:var(--brand)">Most likely</span>' : ""}
      <div class="row">${fileIcon(d.ext.slice(1))}<div style="min-width:0"><div class="title">${esc(d.name)}</div><div class="path">${esc(folderOf(d.rel_path))} · ${fmtSize(d.size)}</div></div></div>
      <div class="score-bar"><i style="width:${Math.round((d.score / max) * 100)}%"></i></div>
      <div class="reasons">${(d.reasons.length ? d.reasons : [`Modified ${ago(d.mtime)}`]).map((r) => `<span class="tag">${esc(r)}</span>`).join("")}</div>
      <div class="row"><button class="btn sm primary" data-act="open">Open</button>
        ${d.ext !== ".pdf" ? `<button class="btn sm" data-act="edit">${icons.spark} Edit with AI</button>` : ""}
        <span class="spacer"></span><button class="btn sm ghost" data-act="office" title="${esc(openLabel(d.ext))}" aria-label="${esc(openLabel(d.ext))}">${icons.open}</button></div>
    </article>`).join("");
  $$(".radar-card", el).forEach((c) => c.addEventListener("click", async (e) => {
    const id = c.dataset.id, act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "office") { e.stopPropagation(); await openInOffice(id); return; }
    go(`doc/${id}${act === "edit" ? "?tab=edit" : ""}`);
  }));
}

async function openInOffice(id) {
  try { await api(`/api/docs/${id}/open`, { method: "POST" }); toast("Opening in your desktop app…", "ok"); }
  catch (e) { toast(esc(e.message), "bad"); }
}

/* ============================================================ AI readiness */
const RW_STEPS = [
  ["setup", "Setup"],
  ["readiness", "Readiness"],
  ["development", "Development"],
  ["summary", "Summary"],
];
const RW_STAGE_LABELS = { pilot: "Pilot", build_at_scale: "Build at Scale", wider_rollout: "Wider Roll-out" };
const RW_DEV_STATUSES = [
  ["not_started", "Not Started"],
  ["in_progress", "In Progress"],
  ["complete", "Complete"],
  ["na", "N/A"],
];
const RW_DEV_FILTERS = [
  ["all", "All"],
  ["must", "Must-Have Before Pilot"],
  ["partly", "Partly Before / During Pilot"],
  ["later", "Can Wait Until After Pilot"],
];
const RW_STATUS_LABELS = { draft: "Draft", in_progress: "In progress", complete: "Complete" };
const RW = {
  schema: null, assessments: [], id: null, data: null, tab: "readiness", level: 0,
  devFilter: "all", explanations: {}, plan: null, planError: "", printAfterSummary: false,
  timers: new Map(), chains: new Map(),
};

async function rwLoadSchema() {
  if (!RW.schema) RW.schema = await api("/api/readiness/schema");
  return RW.schema;
}
const rwStage = () => RW.data?.assessment?.target_stage || "pilot";
const rwStageLabel = () => RW_STAGE_LABELS[rwStage()] || "Pilot";
const rwMin = (q) => q.minimum_scores?.[rwStage()] ?? null;
const rwQuestions = () => RW.schema?.readiness_questions || [];
const rwDevelopment = () => RW.schema?.development_questions || [];
function rwResp(qid) { return (RW.data.readiness_responses[qid] ||= { score: null, notes: "" }); }
function rwDev(qid) { return (RW.data.development_responses[qid] ||= { status: "not_started", response_text: "", owner: "" }); }
function rwQuestion(qid) { return rwQuestions().find((q) => q.id === qid); }
function rwAnswered() { return rwQuestions().filter((q) => rwResp(q.id).score != null).length; }
function rwDevDone() { return rwDevelopment().filter((q) => ["complete", "na"].includes(rwDev(q.id).status)).length; }
function rwOption(option, index) {
  const match = String(option ?? "").match(/^\s*(\d)\s*[–—−-]\s*(.*)$/);
  return match ? { score: Number(match[1]), text: match[2] } : { score: index + 1, text: String(option ?? "") };
}
function rwDevBucket(q) {
  if (q.required_before_pilot === "Yes") return "must";
  if (q.can_be_developed_after_pilot === "Yes") return "later";
  return "partly";
}
function rwDevBadge(q) {
  const bucket = rwDevBucket(q);
  if (bucket === "must") return ['must', "Must-have before pilot"];
  if (bucket === "later") return ['later', "Can wait until after pilot"];
  return ['partly', "Partly before / during pilot"];
}
const rwText = (value) => esc(value ?? "").replace(/\n/g, "<br>");
const rwStepMeta = () => ({
  setup: rwStageLabel(),
  readiness: `${rwAnswered()}/${rwQuestions().length}`,
  development: `${rwDevDone()}/${rwDevelopment().length}`,
  summary: `${RW.data?.summary?.counts?.actions ?? 0} actions`,
});

function rwSaveState(label, kind = "saved") {
  const el = $("#rw-save");
  if (!el) return;
  el.className = `rw-save ${kind}`;
  el.innerHTML = `<i></i>${esc(label)}`;
}
function rwStatusClass(status) {
  return status === "complete" ? "ok" : status === "in_progress" ? "warn" : "";
}
function rwApplySummary(summary) {
  if (!summary || !RW.data) return;
  RW.data.summary = summary;
  const a = RW.data.assessment;
  if (summary.assessment_status) {
    a.status = summary.assessment_status;
    a.status_label = RW_STATUS_LABELS[a.status] || a.status_label;
  }
  if (summary.updated_at) a.updated_at = summary.updated_at;
  const statusEl = $("[data-rw-status]");
  if (statusEl) {
    statusEl.textContent = a.status_label || RW_STATUS_LABELS[a.status] || "Draft";
    statusEl.className = `tag ${rwStatusClass(a.status)}`;
  }
  const updated = $("[data-rw-updated]");
  if (updated) updated.textContent = `Updated ${fmtIso(a.updated_at)}`;
  const meta = $('[data-step-meta="summary"]');
  if (meta) meta.textContent = `${summary.counts?.actions ?? 0} actions`;
}
async function rwExport() {
  if (!RW.id) return;
  await rwSettleSaves();
  const link = document.createElement("a");
  link.href = `/api/readiness/${RW.id}/export/xlsx`;
  link.download = "";
  document.body.appendChild(link);
  link.click();
  link.remove();
}
function rwBindExport(root = document) {
  $$("[data-rw-export]", root).forEach((link) => link.addEventListener("click", (e) => {
    e.preventDefault();
    void rwExport();
  }));
}
function rwQueue(key, fn, ms = 450) {
  const prev = RW.timers.get(key);
  if (prev) clearTimeout(prev.timer);
  const entry = { fn, timer: setTimeout(() => { RW.timers.delete(key); void fn(); }, ms) };
  RW.timers.set(key, entry);
}
function rwFlush(key) {
  const entry = RW.timers.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  RW.timers.delete(key);
  void entry.fn();
}
function rwFlushAll() { [...RW.timers.keys()].forEach(rwFlush); }
function rwEnqueue(key, fn) {
  const prev = RW.chains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  RW.chains.set(key, next);
  return next;
}
async function rwSettleSaves() {
  rwFlushAll();
  await Promise.allSettled([...RW.chains.values()]);
}

async function rwDashboard() {
  await rwSettleSaves();
  let list;
  try { list = await api("/api/readiness"); }
  catch (e) { main.innerHTML = `<div class="view"><div class="card empty"><b>Could not load assessments.</b><div class="muted small" style="margin-top:6px">${esc(e.message)}</div></div></div>`; return; }
  RW.assessments = list;
  const inProgress = list.filter((a) => a.status !== "complete").length;
  const complete = list.filter((a) => a.status === "complete").length;
  const answers = list.reduce((n, a) => n + (a.readiness_answered || 0), 0);
  const cards = list.length ? list.map((a) => `
    <article class="card rw-assessment" data-id="${a.id}">
      <div class="row" style="align-items:flex-start">
        <div class="rw-avatar">${esc((a.client_name || "A").trim().charAt(0).toUpperCase())}</div>
        <div style="flex:1;min-width:0">
          <h3>${esc(a.client_name || "Untitled client")}</h3>
          <div class="muted small">${esc(a.project_name || "Untitled assessment")}</div>
        </div>
        <span class="tag ${a.status === "complete" ? "ok" : a.status === "in_progress" ? "warn" : ""}">${esc(a.status_label)}</span>
      </div>
      <div class="row wrap rw-assessment-meta">
        <span class="tag">${esc(a.stage_label)}</span>
        <span class="muted small">Updated ${esc(fmtIso(a.updated_at))}</span>
      </div>
      <div class="rw-meter-group">
        <div class="rw-meter-row"><span>Readiness</span><b>${a.readiness_answered}/${a.readiness_total}</b></div>
        <div class="rw-meter"><i style="width:${a.readiness_percent}%"></i></div>
        <div class="rw-meter-row"><span>Development</span><b>${a.development_done}/${a.development_total}</b></div>
        <div class="rw-meter"><i style="width:${a.development_percent}%"></i></div>
      </div>
      <div class="row wrap rw-assessment-actions">
        <button class="btn sm primary" data-resume>Resume</button>
        <button class="btn sm" data-duplicate>Duplicate</button>
        <span class="spacer"></span>
        <button class="btn sm ghost danger" data-delete>Delete</button>
      </div>
    </article>`).join("") : `<div class="card rw-empty">
      <h2>No assessments yet</h2>
      <p>Start with a client, use case and target stage. The register will guide the conversation and save every answer on this PC.</p>
      <button class="btn primary" data-new-assessment>New Assessment</button>
    </div>`;

  main.innerHTML = `<div class="view rw-view">
    <section class="rw-hero">
      <div>
        <span class="rw-eyebrow">AI Readiness Decision Register</span>
        <h1>Know what must be true before the next AI move.</h1>
        <p>Run a structured client conversation across 19 readiness and 27 development questions. Scores, thresholds, gaps and actions are saved locally and export to the same decision register you already use.</p>
        <div class="row wrap">
          <button class="btn primary" data-new-assessment>New Assessment</button>
          <button class="btn" id="rw-go-documents">Open Documents</button>
        </div>
      </div>
      <div class="rw-hero-mark" aria-hidden="true">${icons.shield}<span>100%<br><small>on-device</small></span></div>
    </section>
    <div class="grid cols-4 rw-stats">
      <div class="card stat"><div class="stat-icon">${icons.doc}</div><div><div class="stat-val">${list.length}</div><div class="stat-lbl">Saved assessments</div></div></div>
      <div class="card stat"><div class="stat-icon">${icons.restore}</div><div><div class="stat-val">${inProgress}</div><div class="stat-lbl">In progress</div></div></div>
      <div class="card stat"><div class="stat-icon">${icons.shield}</div><div><div class="stat-val">${complete}</div><div class="stat-lbl">Complete</div></div></div>
      <div class="card stat"><div class="stat-icon">${icons.spark}</div><div><div class="stat-val">${answers}</div><div class="stat-lbl">Readiness answers logged</div></div></div>
    </div>
    <div class="view-head" style="margin-top:26px"><div><h2>Saved assessments</h2><p>Resume a conversation, duplicate a baseline for another client, or export a completed decision register.</p></div></div>
    <div class="rw-assessments">${cards}</div>
  </div>`;
  $$("[data-new-assessment]").forEach((b) => b.onclick = () => go("readiness/new"));
  $("#rw-go-documents").onclick = () => go("files");
  $$(".rw-assessment").forEach((card) => {
    const id = Number(card.dataset.id);
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-resume], [data-duplicate], [data-delete]")) return;
      go(`readiness/${id}`);
    });
    $("[data-resume]", card).onclick = () => go(`readiness/${id}`);
    $("[data-duplicate]", card).onclick = (e) => rwDuplicate(id, e.currentTarget);
    $("[data-delete]", card).onclick = (e) => rwDelete(id, e.currentTarget);
  });
}

async function rwDuplicate(id, btn) {
  await busy(btn, async () => {
    try {
      const r = await api(`/api/readiness/${id}/duplicate`, { method: "POST" });
      toast(`<b>Assessment duplicated.</b> ${esc(r.assessment.project_name)} is ready to edit.`, "ok");
      await rwDashboard();
    } catch (e) { toast(esc(e.message), "bad"); }
  });
}

async function rwDelete(id, btn) {
  const a = RW.assessments.find((item) => item.id === id);
  if (!(await confirmBox("Delete this assessment?",
    `Delete <b>${esc(a?.client_name || "this assessment")}</b> and every readiness and development response? This cannot be undone.`,
    "Delete assessment"))) return;
  await busy(btn, async () => {
    try {
      await api(`/api/readiness/${id}`, { method: "DELETE" });
      toast("Assessment deleted.", "ok");
      await rwDashboard();
    } catch (e) { toast(esc(e.message), "bad"); }
  });
}

function rwStageCards(selected) {
  return `<div class="rw-stage-options">${(RW.schema?.stages || []).map((stage) => `
    <label class="rw-stage-card ${stage.id === selected ? "on" : ""}">
      <input type="radio" name="target_stage" value="${esc(stage.id)}" ${stage.id === selected ? "checked" : ""}>
      <span class="rw-stage-copy"><b>${esc(stage.label)}</b><small>${esc(stage.description)}</small></span>
    </label>`).join("")}</div>`;
}

function rwSetupFields(assessment = {}) {
  return `<div class="rw-field-grid">
      <div><label class="field" for="rw-client">Client / organisation *</label>
        <input class="input" id="rw-client" name="client_name" required value="${esc(assessment.client_name || "")}" placeholder="e.g. SA Water"></div>
      <div><label class="field" for="rw-project">Use case / project *</label>
        <input class="input" id="rw-project" name="project_name" required value="${esc(assessment.project_name || "")}" placeholder="e.g. Berth scheduling assistant"></div>
      <div><label class="field" for="rw-consultant">Consultant</label>
        <input class="input" id="rw-consultant" name="consultant_name" value="${esc(assessment.consultant_name || "")}" placeholder="Your name"></div>
    </div>
    <div class="rw-field-block"><label class="field">Target stage</label>
      <p class="muted small" style="margin:-2px 0 10px">The stage sets the minimum score for every readiness question. You can change it later.</p>
      ${rwStageCards(assessment.target_stage || "pilot")}
    </div>`;
}

function rwBindStageCards(root) {
  $$(".rw-stage-card input", root).forEach((input) => input.onchange = () => {
    $$(".rw-stage-card", root).forEach((card) => card.classList.toggle("on", $("input", card).checked));
  });
}

function rwSetupData(form) {
  const fd = new FormData(form);
  return {
    client_name: String(fd.get("client_name") || "").trim(),
    project_name: String(fd.get("project_name") || "").trim(),
    consultant_name: String(fd.get("consultant_name") || "").trim(),
    target_stage: String(fd.get("target_stage") || "pilot"),
  };
}

async function rwSetupNew() {
  await rwSettleSaves();
  try { await rwLoadSchema(); }
  catch (e) {
    main.innerHTML = `<div class="view"><div class="card empty"><b>Could not load the readiness schema.</b>
      <div class="muted small" style="margin-top:6px">${esc(e.message)}</div></div></div>`;
    return;
  }
  main.innerHTML = `<div class="view rw-new-view">
    <div class="rw-crumb"><a href="#readiness">← All assessments</a></div>
    <div class="view-head"><div><span class="rw-eyebrow">Step 0 · Setup</span><h1>New AI Readiness assessment</h1>
      <p>Set the context for the conversation. Everything is saved on this PC and stays editable.</p></div></div>
    <form class="card card-pad rw-setup-card" id="rw-setup-form">
      ${rwSetupFields({})}
      <div class="row wrap rw-form-actions">
        <button class="btn" type="button" id="rw-setup-cancel">Cancel</button>
        <span class="spacer"></span>
        <button class="btn primary" type="submit" data-busy="Creating…">Start assessment</button>
      </div>
    </form>
    <p class="subtle-note" style="margin-top:14px">The register is a decision aid, not an audit. Use consultant notes to capture the evidence behind each score.</p>
  </div>`;
  rwBindStageCards(main);
  $("#rw-setup-cancel").onclick = () => go("readiness");
  $("#rw-setup-form").onsubmit = (e) => {
    e.preventDefault();
    const btn = e.submitter || $("#rw-setup-form button[type=submit]");
    busy(btn, async () => {
      try {
        const r = await api("/api/readiness", { method: "POST", body: rwSetupData(e.currentTarget) });
        toast("Assessment created. Start with readiness.", "ok");
        go(`readiness/${r.assessment.id}?step=readiness`);
      } catch (err) { toast(esc(err.message), "bad"); }
    });
  };
}

async function rwAssessment(id, params) {
  await rwSettleSaves();
  params = params || new URLSearchParams();
  const changed = RW.id !== id;
  let data;
  try {
    const [detail] = await Promise.all([api(`/api/readiness/${id}`), rwLoadSchema()]);
    data = detail;
  } catch (e) {
    main.innerHTML = `<div class="view"><div class="card empty"><h2>Assessment not found</h2>
      <p class="muted">${esc(e.message)}</p><a class="btn" href="#readiness">Back to all assessments</a></div></div>`;
    return;
  }
  RW.id = id;
  RW.data = data;
  if (changed) {
    RW.explanations = {};
    RW.plan = null;
    RW.planError = "";
  }
  const requested = params.get("step");
  RW.tab = RW_STEPS.some(([key]) => key === requested) ? requested : "readiness";
  if (RW.tab !== "summary") RW.printAfterSummary = false;
  if (params.has("level")) {
    RW.level = Math.max(0, Math.min((RW.schema.readiness_levels || []).length - 1, Number(params.get("level")) || 0));
  } else if (changed) {
    const levels = RW.schema.readiness_levels || [];
    const first = levels.findIndex((level) => level.questions.some((q) => rwResp(q.id).score == null));
    RW.level = first >= 0 ? first : 0;
  }
  rwRenderShell();
}

function rwRenderShell() {
  const a = RW.data.assessment;
  const labels = rwStepMeta();
  main.innerHTML = `<div class="view rw-view">
    <div class="rw-print-only rw-print-head">
      <div class="rw-print-brand">Elevate MC · AI Readiness Decision Register</div>
      <h1>${esc(a.client_name || "Untitled client")}</h1>
      <p>${esc(a.project_name || "Untitled assessment")} · ${esc(a.stage_label || rwStageLabel())} · ${esc(fmtIso(new Date().toISOString()))}</p>
    </div>
    <div class="rw-crumb no-print"><a href="#readiness">← All assessments</a></div>
    <div class="rw-title-row">
      <div style="min-width:0">
        <div class="rw-eyebrow">AI Readiness assessment</div>
        <h1>${esc(a.client_name || "Untitled client")}</h1>
        <p class="rw-title-meta">${esc(a.project_name || "Untitled assessment")} · <span class="tag">${esc(a.stage_label || rwStageLabel())}</span>
          <span class="tag ${rwStatusClass(a.status)}" data-rw-status>${esc(a.status_label || RW_STATUS_LABELS[a.status] || "Draft")}</span>
          <span class="muted small" data-rw-updated>Updated ${esc(fmtIso(a.updated_at))}</span></p>
      </div>
      <div class="row wrap rw-title-actions no-print">
        <span class="rw-save saved" id="rw-save"><i></i>All changes saved</span>
        <a class="btn sm" data-rw-export href="/api/readiness/${RW.id}/export/xlsx" download>${icons.dl} Export .xlsx</a>
        <button class="btn sm" id="rw-print">Print summary</button>
      </div>
    </div>
    <div class="rw-stepper no-print" id="rw-stepper" role="tablist" aria-label="Assessment steps">
      ${RW_STEPS.map(([key, label], index) => `<button class="rw-step ${RW.tab === key ? "active" : ""}" data-step="${key}" role="tab" aria-selected="${RW.tab === key}">
        <span class="rw-step-num">${index}</span><span class="rw-step-copy"><b>${label}</b><small data-step-meta="${key}">${esc(labels[key])}</small></span>
      </button>`).join("")}
    </div>
    <div id="rw-body"></div>
  </div>`;
  $("#rw-stepper").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-step]");
    if (!btn || btn.dataset.step === RW.tab) return;
    rwFlushAll();
    go(`readiness/${RW.id}?step=${btn.dataset.step}`);
  });
  $("#rw-print").onclick = () => rwPrint();
  rwBindExport(main);
  rwRenderBody();
}

function rwRenderBody() {
  const body = $("#rw-body");
  if (!body) return;
  rwFlushAll();
  if (RW.tab === "setup") return rwRenderSetup(body);
  if (RW.tab === "development") return rwRenderDevelopment(body);
  if (RW.tab === "summary") return void rwRenderSummary(body);
  return rwRenderReadiness(body);
}

function rwPrint() {
  rwFlushAll();
  if (RW.tab === "summary") { window.print(); return; }
  RW.printAfterSummary = true;
  go(`readiness/${RW.id}?step=summary`);
}

/* ------------------------------------------------------------ setup step */
function rwRenderSetup(body) {
  const a = RW.data.assessment;
  body.innerHTML = `<form class="card card-pad rw-setup-card" id="rw-setup-form">
    <div class="rw-panel-intro"><span class="rw-eyebrow">Step 0</span><h2>Assessment context</h2>
      <p class="muted small">Client, use case and target stage drive the thresholds, verdict and action plan.</p></div>
    ${rwSetupFields(a)}
    <div class="row wrap rw-form-actions">
      <button class="btn" type="button" id="rw-setup-back">Back</button>
      <span class="spacer"></span>
      <button class="btn primary" type="submit" data-busy="Saving…">Save &amp; continue</button>
    </div>
  </form>`;
  rwBindStageCards(body);
  $("#rw-setup-back").onclick = () => go(`readiness/${RW.id}?step=readiness`);
  $("#rw-setup-form").onsubmit = (e) => {
    e.preventDefault();
    const btn = e.submitter || $("#rw-setup-form button[type=submit]");
    busy(btn, async () => {
      try {
        const r = await api(`/api/readiness/${RW.id}`, { method: "PATCH", body: rwSetupData(e.currentTarget) });
        RW.data = r;
        RW.explanations = {};
        rwApplySummary(r.summary);
        toast("Assessment context saved.", "ok");
        go(`readiness/${RW.id}?step=readiness`);
      } catch (err) { toast(esc(err.message), "bad"); }
    });
  };
}

/* ------------------------------------------------------------ readiness step */
function rwUpdateReadinessChrome() {
  const total = rwQuestions().length;
  const answered = rwAnswered();
  const percent = total ? Math.round((answered / total) * 100) : 0;
  $$("[data-rw-readiness-count]").forEach((el) => { el.textContent = `${answered} of ${total} answered`; });
  $$("[data-rw-readiness-bar]").forEach((el) => { el.style.width = `${percent}%`; });
  $$("[data-rw-readiness-pct]").forEach((el) => { el.textContent = `${percent}%`; });
  const active = (RW.schema.readiness_levels || [])[RW.level];
  if (active) {
    const scored = $(`[data-rw-level-scored="${active.id}"]`);
    if (scored) scored.textContent = `${active.questions.filter((q) => rwResp(q.id).score != null).length} of ${active.questions.length} scored in this level`;
  }
  $$("[data-rw-level-count]").forEach((el) => {
    const level = (RW.schema.readiness_levels || []).find((item) => item.id === el.dataset.rwLevelCount);
    if (!level) return;
    const count = level.questions.filter((q) => rwResp(q.id).score != null).length;
    el.textContent = `${count}/${level.questions.length}`;
    el.closest(".rw-level-btn")?.classList.toggle("complete", count === level.questions.length);
  });
  const meta = $(`[data-step-meta="readiness"]`);
  if (meta) meta.textContent = `${answered}/${total}`;
}

function rwQuestionCard(q) {
  const min = rwMin(q);
  const rec = rwResp(q.id);
  const score = rec.score;
  const priority = q.pre_pilot_priority || "Low";
  const state = min == null ? "not-required" : score == null ? "unanswered" : Number(score) >= Number(min) ? "pass" : "fail";
  const explanation = RW.explanations[q.id];
  return `<article class="rw-question ${state}" data-q="${esc(q.id)}" id="rwq-${esc(q.id)}">
    <div class="rw-question-head">
      <span class="rw-qnum">${esc(q.id)}</span>
      <div style="flex:1;min-width:0">
        <h3>${esc(q.question)}</h3>
        <div class="row wrap rw-qmeta">
          <span class="rw-badge priority-${esc(priority.toLowerCase())}">Pre-Pilot priority · ${esc(priority)}</span>
          ${min == null
            ? `<span class="rw-badge neutral">No minimum for ${esc(rwStageLabel())}</span>`
            : `<span class="rw-badge ${state}">${esc(rwStageLabel())} minimum ${min}${score == null ? "" : Number(score) >= Number(min) ? " · met" : " · below"}</span>`}
        </div>
      </div>
      <button type="button" class="btn sm ghost rw-ai no-print" data-explain="${esc(q.id)}">${icons.spark} Explain in plain English</button>
    </div>
    <div class="rw-options">
      ${(q.options || []).map((option, index) => {
        const parsed = rwOption(option, index);
        return `<button type="button" class="rw-option ${Number(score) === parsed.score ? "on" : ""}" data-score="${parsed.score}" aria-pressed="${Number(score) === parsed.score}">
          <span class="rw-opt-num">${parsed.score}</span><span class="rw-opt-text">${esc(parsed.text)}</span>
        </button>`;
      }).join("")}
    </div>
    <div class="rw-explain-wrap">${explanation ? rwExplainHtml(q.id) : ""}</div>
    <label class="field rw-notes-label" for="rw-notes-${esc(q.id)}">Consultant notes</label>
    <textarea class="textarea rw-notes" id="rw-notes-${esc(q.id)}" rows="2" data-notes="${esc(q.id)}" placeholder="Evidence, caveats or follow-up actions…">${esc(rec.notes)}</textarea>
  </article>`;
}

function rwExplainHtml(qid) {
  const ex = RW.explanations[qid];
  if (!ex) return "";
  return `<div class="rw-explain">
    <div class="rw-explain-head"><b>${icons.spark} In plain English</b>
      <button type="button" class="btn sm ghost" data-close-explain="${esc(qid)}" aria-label="Hide explanation">✕</button></div>
    <p>${rwText(ex.explanation)}</p>
    <div class="rw-example"><b>Practical example</b><span>${rwText(ex.example)}</span></div>
  </div>`;
}

function rwRefreshQuestion(qid) {
  const el = document.getElementById(`rwq-${qid}`);
  const q = rwQuestion(qid);
  if (!el || !q) return;
  el.outerHTML = rwQuestionCard(q);
  rwUpdateReadinessChrome();
}

function rwRenderReadiness(body) {
  const levels = RW.schema.readiness_levels || [];
  RW.level = Math.max(0, Math.min(levels.length - 1, RW.level));
  const active = levels[RW.level];
  const total = rwQuestions().length;
  const answered = rwAnswered();
  const percent = total ? Math.round((answered / total) * 100) : 0;
  body.innerHTML = `
    <div class="rw-progress-card">
      <div class="row wrap"><div><b>Readiness progress</b><div class="muted small" data-rw-readiness-count>${answered} of ${total} answered</div></div>
        <span class="spacer"></span><span class="rw-progress-pct" data-rw-readiness-pct>${percent}%</span></div>
      <div class="rw-meter lg"><i data-rw-readiness-bar style="width:${percent}%"></i></div>
    </div>
    <div class="rw-levels" role="tablist" aria-label="Readiness levels">
      ${levels.map((level, index) => {
        const count = level.questions.filter((q) => rwResp(q.id).score != null).length;
        return `<button class="rw-level-btn ${index === RW.level ? "active" : ""} ${count === level.questions.length ? "complete" : ""}" data-level="${index}" role="tab" aria-selected="${index === RW.level}">
          <span class="rw-level-num">${esc(level.id)}</span>
          <span class="rw-level-copy"><b>${esc(level.short_name || level.name)}</b><small>${esc(level.name)}</small></span>
          <span class="rw-level-count" data-rw-level-count="${esc(level.id)}">${count}/${level.questions.length}</span>
        </button>`;
      }).join("")}
    </div>
    <section class="card rw-section">
      <header class="rw-section-head">
        <div class="row wrap"><span class="rw-level-kicker">Level ${esc(active.id)}</span><h2>${esc(active.name)}</h2></div>
        <p>${esc(active.description || active.heading || "")}</p>
        <div class="muted small">Score the question against the scale, then record the evidence. Scores save automatically.</div>
      </header>
      <div class="rw-questions" id="rw-questions">${active.questions.map(rwQuestionCard).join("")}</div>
      <footer class="rw-section-foot no-print">
        <button class="btn" id="rw-prev" ${RW.level === 0 ? "disabled" : ""}>← Previous level</button>
        <span class="spacer"></span>
        <span class="muted small" data-rw-level-scored="${esc(active.id)}">${active.questions.filter((q) => rwResp(q.id).score != null).length} of ${active.questions.length} scored in this level</span>
        <button class="btn primary" id="rw-next">${RW.level === levels.length - 1 ? "Continue to development" : "Next level →"}</button>
      </footer>
    </section>`;
  $$(".rw-level-btn", body).forEach((btn) => btn.onclick = () => {
    rwFlushAll();
    RW.level = Number(btn.dataset.level);
    rwRenderReadiness(body);
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  $("#rw-prev").onclick = () => {
    if (RW.level === 0) return;
    rwFlushAll();
    RW.level -= 1;
    rwRenderReadiness(body);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  $("#rw-next").onclick = () => {
    rwFlushAll();
    if (RW.level === levels.length - 1) go(`readiness/${RW.id}?step=development`);
    else { RW.level += 1; rwRenderReadiness(body); window.scrollTo({ top: 0, behavior: "smooth" }); }
  };
  rwBindReadinessEvents();
}

function rwBindReadinessEvents() {
  const root = $("#rw-questions");
  if (!root) return;
  root.addEventListener("click", (e) => {
    const option = e.target.closest("[data-score]");
    if (option) {
      const card = option.closest(".rw-question");
      rwSetScore(card.dataset.q, Number(option.dataset.score));
      return;
    }
    const explain = e.target.closest("[data-explain]");
    if (explain) { void rwExplain(explain.dataset.explain); return; }
    const close = e.target.closest("[data-close-explain]");
    if (close) {
      const wrap = close.closest(".rw-explain-wrap");
      if (wrap) wrap.innerHTML = "";
    }
  });
  root.addEventListener("input", (e) => {
    const ta = e.target.closest("[data-notes]");
    if (!ta) return;
    const qid = ta.dataset.notes, id = RW.id;
    rwResp(qid).notes = ta.value;
    rwSaveState("Saving…", "saving");
    rwQueue(`rnotes:${id}:${qid}`, () => rwSaveReadinessNotes(id, qid), 500);
  });
  root.addEventListener("focusout", (e) => {
    const ta = e.target.closest("[data-notes]");
    if (ta) rwFlush(`rnotes:${RW.id}:${ta.dataset.notes}`);
  });
}

function rwSetScore(qid, score) {
  const rec = rwResp(qid);
  const previous = rec.score;
  const id = RW.id;
  rec.score = score;
  rwRefreshQuestion(qid);
  rwSaveState("Saving…", "saving");
  rwEnqueue(`r:${id}:${qid}`, async () => {
    try {
      const r = await api(`/api/readiness/${id}/responses/${encodeURIComponent(qid)}`, { method: "PUT", body: { score } });
      if (RW.id !== id) return;
      rwApplySummary(r.summary);
      rwSaveState("Saved just now", "saved");
      rwUpdateReadinessChrome();
    } catch (e) {
      if (RW.id !== id) return;
      const current = rwResp(qid);
      if (current.score === score) {
        current.score = previous;
        rwRefreshQuestion(qid);
      }
      rwSaveState("Couldn't save", "bad");
      toast(`<b>Could not save score.</b> ${esc(e.message)}`, "bad");
    }
  });
}

function rwSaveReadinessNotes(id, qid) {
  const notes = rwResp(qid).notes;
  return rwEnqueue(`r:${id}:${qid}`, async () => {
    try {
      const r = await api(`/api/readiness/${id}/responses/${encodeURIComponent(qid)}`, { method: "PUT", body: { notes } });
      if (RW.id !== id) return;
      rwApplySummary(r.summary);
      rwSaveState("Saved just now", "saved");
    } catch (e) {
      if (RW.id !== id) return;
      rwSaveState("Couldn't save", "bad");
      toast(`<b>Could not save notes.</b> ${esc(e.message)}`, "bad");
    }
  });
}

async function rwExplain(qid) {
  const card = document.getElementById(`rwq-${qid}`);
  if (!card) return;
  const box = card.querySelector(".rw-explain-wrap");
  if (!box) return;
  if (RW.explanations[qid]) { box.innerHTML = rwExplainHtml(qid); return; }
  if (box.querySelector(".rw-explain.loading")) return;
  const id = RW.id;
  box.innerHTML = `<div class="rw-explain loading">${spinner}<span>Asking local AI to explain this question…</span></div>`;
  try {
    const r = await api(`/api/readiness/${id}/explain`, { method: "POST", body: { question_id: qid } });
    if (RW.id !== id) return;
    RW.explanations[qid] = r;
    const fresh = document.getElementById(`rwq-${qid}`)?.querySelector(".rw-explain-wrap");
    if (fresh) fresh.innerHTML = rwExplainHtml(qid);
  } catch (e) {
    if (RW.id !== id) return;
    const fresh = document.getElementById(`rwq-${qid}`)?.querySelector(".rw-explain-wrap");
    if (fresh) fresh.innerHTML = `<div class="rw-explain error">
      <div><b>${e.status === 503 ? "Local AI is offline" : "Could not get an explanation"}</b>
        <p>${esc(e.message)}</p><p class="small">You can keep scoring manually. Nothing is blocked.</p></div>
      <button type="button" class="btn sm" data-explain="${esc(qid)}">Try again</button></div>`;
  }
}

/* ------------------------------------------------------------ development step */
function rwDevCounts() {
  const counts = { not_started: 0, in_progress: 0, complete: 0, na: 0 };
  rwDevelopment().forEach((q) => {
    const status = rwDev(q.id).status;
    counts[status in counts ? status : "not_started"] += 1;
  });
  return counts;
}

function rwUpdateDevChrome() {
  const counts = rwDevCounts();
  const total = rwDevelopment().length;
  const done = counts.complete + counts.na;
  const percent = total ? Math.round((done / total) * 100) : 0;
  $$("[data-rw-dev-count]").forEach((el) => { el.textContent = `${done} of ${total} complete or N/A`; });
  $$("[data-rw-dev-bar]").forEach((el) => { el.style.width = `${percent}%`; });
  $$("[data-rw-dev-pct]").forEach((el) => { el.textContent = `${percent}%`; });
  $$("[data-rw-dev-tag]").forEach((el) => { el.textContent = `${counts[el.dataset.rwDevTag] ?? 0} ${el.dataset.rwDevLabel || ""}`.trim(); });
  const meta = $(`[data-step-meta="development"]`);
  if (meta) meta.textContent = `${done}/${total}`;
}

function rwDevStatusButtons(qid) {
  const status = rwDev(qid).status;
  return RW_DEV_STATUSES.map(([value, label]) => `<button type="button" class="rw-status-btn ${status === value ? "on" : ""}" data-dev-status="${value}" aria-pressed="${status === value}">${label}</button>`).join("");
}

function rwDevCard(q) {
  const rec = rwDev(q.id);
  const [bucket, label] = rwDevBadge(q);
  return `<article class="rw-dev-question" data-dq="${esc(q.id)}" id="rwd-${esc(q.id)}">
    <div class="rw-dev-head">
      <span class="rw-qnum">${esc(q.id)}</span>
      <div style="flex:1;min-width:0"><h3>${esc(q.question)}</h3>
        <div class="row wrap rw-qmeta"><span class="rw-badge dev-${bucket}">${esc(label)}</span>
          ${q.can_be_developed_during_pilot ? `<span class="rw-badge neutral">During pilot · ${esc(q.can_be_developed_during_pilot)}</span>` : ""}
          ${q.can_be_developed_after_pilot ? `<span class="rw-badge neutral">After pilot · ${esc(q.can_be_developed_after_pilot)}</span>` : ""}
        </div></div>
      <div class="rw-status" role="group" aria-label="Development status">${rwDevStatusButtons(q.id)}</div>
    </div>
    <div class="rw-dev-fields">
      <div><label class="field" for="rw-owner-${esc(q.id)}">Owner</label>
        <input class="input" id="rw-owner-${esc(q.id)}" data-owner="${esc(q.id)}" value="${esc(rec.owner)}" placeholder="Name or team"></div>
      <div><label class="field" for="rw-devtext-${esc(q.id)}">Response / evidence</label>
        <textarea class="textarea" id="rw-devtext-${esc(q.id)}" rows="2" data-devtext="${esc(q.id)}" placeholder="What exists today, and what still needs to be done?">${esc(rec.response_text)}</textarea></div>
    </div>
  </article>`;
}

function rwRenderDevelopment(body) {
  const all = rwDevelopment();
  const counts = rwDevCounts();
  const total = all.length;
  const done = counts.complete + counts.na;
  const percent = total ? Math.round((done / total) * 100) : 0;
  const filterCounts = { all: total, must: 0, partly: 0, later: 0 };
  all.forEach((q) => { filterCounts[rwDevBucket(q)] += 1; });
  const filter = RW_DEV_FILTERS.some(([key]) => key === RW.devFilter) ? RW.devFilter : "all";
  const visible = filter === "all" ? all : all.filter((q) => rwDevBucket(q) === filter);
  const groups = (RW.schema.development_foundations || []).map((foundation) => ({
    foundation,
    questions: foundation.questions.filter((q) => visible.some((item) => item.id === q.id)),
  })).filter((group) => group.questions.length);

  body.innerHTML = `
    <div class="rw-progress-card">
      <div class="row wrap"><div><b>Development progress</b><div class="muted small" data-rw-dev-count>${done} of ${total} complete or N/A</div></div>
        <span class="spacer"></span><span class="rw-progress-pct" data-rw-dev-pct>${percent}%</span></div>
      <div class="rw-meter lg"><i data-rw-dev-bar style="width:${percent}%"></i></div>
      <div class="row wrap rw-dev-summary">
        <span class="tag ok" data-rw-dev-tag="complete" data-rw-dev-label="complete">${counts.complete} complete</span>
        <span class="tag warn" data-rw-dev-tag="in_progress" data-rw-dev-label="in progress">${counts.in_progress} in progress</span>
        <span class="tag" data-rw-dev-tag="not_started" data-rw-dev-label="not started">${counts.not_started} not started</span>
        <span class="tag" data-rw-dev-tag="na" data-rw-dev-label="N/A">${counts.na} N/A</span>
      </div>
    </div>
    <div class="chips rw-dev-filters" role="group" aria-label="Filter development questions">
      ${RW_DEV_FILTERS.map(([key, label]) => `<button type="button" class="chip ${filter === key ? "on" : ""}" data-dev-filter="${key}" aria-pressed="${filter === key}">${esc(label)} <span class="rw-chip-count">${filterCounts[key]}</span></button>`).join("")}
    </div>
    <div class="rw-dev-list" id="rw-dev-list">
      ${groups.length ? groups.map(({ foundation, questions }) => `<section class="card rw-dev-section">
        <header class="rw-dev-section-head"><div><span class="rw-eyebrow">Foundation ${esc(foundation.id)}</span><h2>${esc(foundation.name)}</h2></div>
          <span class="muted small">${questions.length} question${questions.length === 1 ? "" : "s"}</span></header>
        ${questions.map(rwDevCard).join("")}
      </section>`).join("") : `<div class="card empty">No development questions match this filter.</div>`}
    </div>`;
  $$("[data-dev-filter]", body).forEach((btn) => btn.onclick = () => {
    rwFlushAll();
    RW.devFilter = btn.dataset.devFilter;
    rwRenderDevelopment(body);
  });
  rwBindDevelopmentEvents();
}

function rwBindDevelopmentEvents() {
  const root = $("#rw-dev-list");
  if (!root) return;
  root.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-dev-status]");
    if (!btn) return;
    const card = btn.closest("[data-dq]");
    rwSetDevStatus(card.dataset.dq, btn.dataset.devStatus);
  });
  root.addEventListener("input", (e) => {
    const owner = e.target.closest("[data-owner]");
    const text = e.target.closest("[data-devtext]");
    if (!owner && !text) return;
    const qid = (owner || text).dataset.owner || (owner || text).dataset.devtext;
    const rec = rwDev(qid), id = RW.id;
    if (owner) rec.owner = owner.value;
    if (text) rec.response_text = text.value;
    rwSaveState("Saving…", "saving");
    rwQueue(`dev:${id}:${qid}`, () => rwSaveDevNotes(id, qid), 550);
  });
  root.addEventListener("focusout", (e) => {
    const field = e.target.closest("[data-owner], [data-devtext]");
    if (!field) return;
    const qid = field.dataset.owner || field.dataset.devtext;
    rwFlush(`dev:${RW.id}:${qid}`);
  });
}

function rwPaintDevStatus(qid) {
  const card = document.getElementById(`rwd-${qid}`);
  if (!card) return;
  $$("[data-dev-status]", card).forEach((btn) => {
    const on = btn.dataset.devStatus === rwDev(qid).status;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  });
  rwUpdateDevChrome();
}

function rwSetDevStatus(qid, status) {
  const rec = rwDev(qid);
  const previous = rec.status;
  rec.status = status;
  rwPaintDevStatus(qid);
  rwSaveState("Saving…", "saving");
  const id = RW.id;
  rwEnqueue(`dev:${id}:${qid}`, async () => {
    try {
      const r = await api(`/api/readiness/${id}/development/${encodeURIComponent(qid)}`, { method: "PUT", body: { status } });
      if (RW.id !== id) return;
      rwApplySummary(r.summary);
      rwSaveState("Saved just now", "saved");
      rwUpdateDevChrome();
    } catch (e) {
      if (RW.id !== id) return;
      if (rec.status === status) {
        rec.status = previous;
        rwPaintDevStatus(qid);
      }
      rwSaveState("Couldn't save", "bad");
      toast(`<b>Could not save development status.</b> ${esc(e.message)}`, "bad");
    }
  });
}

function rwSaveDevNotes(id, qid) {
  const rec = rwDev(qid);
  return rwEnqueue(`dev:${id}:${qid}`, async () => {
    try {
      const r = await api(`/api/readiness/${id}/development/${encodeURIComponent(qid)}`, {
        method: "PUT", body: { owner: rec.owner, response_text: rec.response_text },
      });
      if (RW.id !== id) return;
      rwApplySummary(r.summary);
      rwSaveState("Saved just now", "saved");
      rwUpdateDevChrome();
    } catch (e) {
      if (RW.id !== id) return;
      rwSaveState("Couldn't save", "bad");
      toast(`<b>Could not save development notes.</b> ${esc(e.message)}`, "bad");
    }
  });
}

/* ------------------------------------------------------------ summary step */
function rwPriorityClass(priority) {
  const value = String(priority || "").toLowerCase();
  if (value.includes("high") || value.includes("required")) return "high";
  if (value.includes("medium")) return "medium";
  return "low";
}

function rwActionRow(item, index) {
  const owner = item.owner ? `<span class="muted small">Owner: ${esc(item.owner)}</span>` : "";
  return `<div class="rw-action">
    <span class="rw-action-num">${index + 1}</span>
    <div style="flex:1;min-width:0">
      <div class="row wrap"><b>${esc(item.title)}</b><span class="tag">${esc(item.question_id)}</span>
        <span class="rw-badge priority-${rwPriorityClass(item.priority)}">${esc(item.priority || "Low")}</span></div>
      <div class="muted small rw-action-detail">${esc(item.detail)} ${owner}</div>
    </div>
  </div>`;
}

function rwActionGroup(title, subtitle, items) {
  if (!items.length) return "";
  return `<section class="rw-action-group">
    <header><div><h3>${esc(title)}</h3><p class="muted small">${esc(subtitle)}</p></div><span class="tag">${items.length}</span></header>
    ${items.map((item, index) => rwActionRow(item, index)).join("")}
  </section>`;
}

function rwPlanHtml() {
  if (RW.planError) {
    return `<div class="rw-explain error"><div><b>Could not draft the action plan</b><p>${esc(RW.planError)}</p>
      <p class="small">Local AI is optional. The prioritised list above is complete and can be exported or printed now.</p></div>
      <button type="button" class="btn sm" id="rw-plan-retry">Try again</button></div>`;
  }
  const plan = RW.plan;
  if (!plan) return "";
  const bucket = (title, items) => `<div class="rw-plan-col"><h4>${esc(title)}</h4>
    ${items?.length ? `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` : `<p class="muted small">Nothing specific.</p>`}</div>`;
  return `<div class="rw-plan-result">
    <p>${rwText(plan.summary)}</p>
    <div class="rw-plan-grid">${bucket("First 30 days", plan.days_30)}${bucket("Days 31–60", plan.days_60)}${bucket("Days 61–90", plan.days_90)}</div>
  </div>`;
}

async function rwRenderSummary(body) {
  body.innerHTML = `<div class="empty">${spinner} Calculating thresholds and gaps…</div>`;
  try {
    const summary = await api(`/api/readiness/${RW.id}/summary`);
    if (RW.tab !== "summary") return;
    rwApplySummary(summary);
    rwDrawSummary(body, summary);
    if (RW.printAfterSummary) {
      RW.printAfterSummary = false;
      setTimeout(() => window.print(), 80);
    }
  } catch (e) {
    RW.printAfterSummary = false;
    body.innerHTML = `<div class="card empty"><b>Could not calculate the summary.</b><div class="muted small" style="margin-top:6px">${esc(e.message)}</div></div>`;
  }
}

function rwDrawSummary(body, summary) {
  const a = RW.data.assessment;
  const verdictClass = summary.verdict === "ready" ? "ok" : summary.verdict === "gaps_to_close" ? "warn" : "bad";
  const groups = summary.action_groups || {};
  const actions = summary.actions || [];
  const noActions = actions.length === 0;
  body.innerHTML = `
    <div class="rw-print-only rw-print-summary-head">
      <div><b>Overall verdict</b><span>${esc(summary.verdict_label)}</span></div>
      <div><b>Target stage</b><span>${esc(summary.stage_label)}</span></div>
      <div><b>Readiness thresholds</b><span>${summary.readiness.passed}/${summary.readiness.required} met</span></div>
      <div><b>Required before pilot</b><span>${summary.development.required_complete}/${summary.development.required_total} complete</span></div>
    </div>
    <section class="rw-verdict ${verdictClass}">
      <div class="rw-verdict-mark">${summary.verdict === "ready" ? "✓" : summary.verdict === "gaps_to_close" ? "!" : "×"}</div>
      <div style="flex:1;min-width:0">
        <span class="rw-eyebrow">Verdict · ${esc(summary.stage_label)}</span>
        <h2>${esc(summary.verdict_label)}</h2>
        <p>${esc(summary.verdict_reason)}</p>
      </div>
      <div class="rw-verdict-stat"><b>${summary.readiness.passed}<small>/${summary.readiness.required}</small></b><span>thresholds met</span></div>
    </section>
    <div class="grid cols-4 rw-stats rw-summary-stats">
      <div class="card stat"><div class="stat-icon">${icons.shield}</div><div><div class="stat-val">${summary.counts.critical}</div><div class="stat-lbl">High-priority gaps</div></div></div>
      <div class="card stat"><div class="stat-icon">${icons.doc}</div><div><div class="stat-val">${summary.readiness.answered}/${summary.readiness.total}</div><div class="stat-lbl">Readiness answered</div></div></div>
      <div class="card stat"><div class="stat-icon">${icons.restore}</div><div><div class="stat-val">${summary.development.done}/${summary.development.total}</div><div class="stat-lbl">Development done</div></div></div>
      <div class="card stat"><div class="stat-icon">${icons.spark}</div><div><div class="stat-val">${actions.length}</div><div class="stat-lbl">Actions to close</div></div></div>
    </div>
    <div class="rw-summary-grid">
      <section class="card card-pad rw-score-card">
        <div class="row wrap"><div><h2>Readiness by level</h2><p class="muted small">Average score out of 5, with stage thresholds met.</p></div><span class="spacer"></span><span class="tag">${esc(summary.stage_label)}</span></div>
        <div class="rw-score-list">
          ${(summary.levels || []).map((level) => `<div class="rw-score-row">
            <div class="rw-score-label"><b>Level ${esc(level.id)} · ${esc(level.short_name)}</b><span class="muted small">${level.passed}/${level.required} thresholds · ${level.answered}/${level.total} answered</span></div>
            <div class="rw-meter"><i style="width:${level.average_percent}%"></i></div>
            <div class="rw-score-value">${level.average}<small>/5</small></div>
          </div>`).join("")}
        </div>
        <p class="muted small" style="margin:12px 0 0">${summary.stage === "pilot" ? "At Pilot, question 1.5 has no minimum, so 18 questions carry a threshold." : "Every readiness question carries a threshold at this stage."}</p>
      </section>
      <section class="card card-pad rw-dev-score-card">
        <div class="row wrap"><div><h2>Development progress</h2><p class="muted small">Six foundations, ${summary.development.total} questions.</p></div><span class="spacer"></span><span class="rw-progress-pct">${summary.development.progress_percent}%</span></div>
        <div class="rw-meter lg" style="margin-top:14px"><i style="width:${summary.development.progress_percent}%"></i></div>
        <div class="rw-dev-summary" style="margin-top:12px"><span class="tag ok">${summary.development.complete} complete</span><span class="tag warn">${summary.development.in_progress} in progress</span>
          <span class="tag">${summary.development.not_started} not started</span><span class="tag">${summary.development.na} N/A</span></div>
        <div class="rw-dev-required"><b>${summary.development.required_complete}/${summary.development.required_total}</b>
          <span>must-have items complete before pilot${summary.development.required_na ? ` · ${summary.development.required_na} marked N/A` : ""}</span></div>
        ${summary.development.required_incomplete ? `<div class="rw-inline-warn">${summary.development.required_incomplete} required-before-pilot item${summary.development.required_incomplete === 1 ? " is" : "s are"} still open.</div>` : `<div class="rw-inline-ok">All must-have development items are covered.</div>`}
      </section>
    </div>
    <section class="rw-actions-section">
      <div class="view-head" style="margin-bottom:12px"><div><h2>Prioritised action list</h2>
        <p>High-priority pre-pilot gaps come first, then other readiness thresholds, then required-before-pilot development items.</p></div></div>
      ${noActions ? `<div class="card rw-clear"><div class="rw-verdict-mark">✓</div><div><b>No gaps to close.</b><p class="muted small">Every threshold and required development item is covered for this stage.</p></div></div>` : `
        ${rwActionGroup("Do first · high-priority pre-pilot gaps", "These carry the greatest delivery risk. Close them before committing to the pilot.", groups.critical || [])}
        ${rwActionGroup("Other readiness gaps", "Below the minimum for the selected stage, but not flagged high priority.", groups.readiness || [])}
        ${rwActionGroup("Required before pilot · development", "Must-have development items that are not yet complete or marked N/A.", groups.development || [])}`}
    </section>
    <section class="card card-pad rw-plan no-print">
      <div class="row wrap"><div><h2>30–60–90 day action plan</h2>
        <p class="muted small">Optional. Local AI drafts a remediation sequence from the failed and incomplete items only.</p></div>
        <span class="spacer"></span>
        <button class="btn accent" id="rw-plan-btn" data-busy="Drafting locally…" ${noActions ? "disabled" : ""}>${icons.spark} Draft Action Plan</button></div>
      <div id="rw-plan-out" style="margin-top:14px">${rwPlanHtml()}</div>
    </section>
    <div class="row wrap rw-summary-actions no-print">
      <a class="btn" data-rw-export href="/api/readiness/${RW.id}/export/xlsx" download>${icons.dl} Export .xlsx</a>
      <button class="btn" id="rw-print-bottom">Print summary</button>
      <span class="spacer"></span>
      ${summary.assessment_status === "complete"
        ? `<button class="btn" id="rw-reopen">Reopen assessment</button>`
        : `<button class="btn primary" id="rw-complete">Mark assessment complete</button>`}
    </div>`;
  $("#rw-print-bottom").onclick = () => window.print();
  rwBindExport(body);
  const planBtn = $("#rw-plan-btn");
  if (planBtn && !noActions) planBtn.onclick = (e) => rwDraftPlan(e.currentTarget);
  const retry = $("#rw-plan-retry");
  if (retry) retry.onclick = () => rwDraftPlan(retry);
  const complete = $("#rw-complete");
  if (complete) complete.onclick = (e) => rwSetAssessmentStatus("complete", e.currentTarget);
  const reopen = $("#rw-reopen");
  if (reopen) reopen.onclick = (e) => rwSetAssessmentStatus("in_progress", e.currentTarget);
}

async function rwDraftPlan(btn) {
  const id = RW.id;
  const out = $("#rw-plan-out");
  if (!out) return;
  RW.planError = "";
  out.innerHTML = `<div class="rw-explain loading">${spinner}<span>Local AI is reading the failed and incomplete items…</span></div>`;
  await busy(btn, async () => {
    try {
      const r = await api(`/api/readiness/${id}/action-plan`, { method: "POST" });
      if (RW.id !== id) return;
      if (!r.plan) {
        RW.plan = null;
        const target = $("#rw-plan-out");
        if (target) target.innerHTML = `<div class="rw-inline-ok">${esc(r.message || "No gaps to plan.")}</div>`;
        return;
      }
      RW.plan = r.plan;
      const target = $("#rw-plan-out");
      if (target) target.innerHTML = rwPlanHtml();
    } catch (e) {
      if (RW.id !== id) return;
      RW.planError = e.status === 503
        ? "Local AI is offline. Start it in Settings, or use the prioritised list above and try again later."
        : e.message;
      const target = $("#rw-plan-out");
      if (target) {
        target.innerHTML = rwPlanHtml();
        $("#rw-plan-retry")?.addEventListener("click", () => rwDraftPlan($("#rw-plan-retry")));
      }
    }
  });
}

async function rwSetAssessmentStatus(status, btn) {
  const id = RW.id;
  await busy(btn, async () => {
    try {
      const r = await api(`/api/readiness/${id}`, { method: "PATCH", body: { status } });
      if (RW.id !== id) return;
      RW.data = r;
      rwApplySummary(r.summary);
      toast(status === "complete" ? "<b>Assessment marked complete.</b>" : "Assessment reopened.", "ok");
      rwRenderShell();
    } catch (e) { toast(esc(e.message), "bad"); }
  });
}

routes.readiness = async (id, params) => {
  if (!id) return rwDashboard();
  if (id === "new") return rwSetupNew();
  const numeric = Number(String(id).split("/")[0]);
  if (!Number.isInteger(numeric) || numeric <= 0) return rwDashboard();
  return rwAssessment(numeric, params);
};

/* ============================================================ search */
const SEARCH_TYPES = [["all", "All"], ["docx", "Word (.docx)"], ["xlsx", "Excel (.xlsx)"], ["pdf", "PDF (.pdf)"]];
const searchHref = (q, ext = "all") => `search?q=${encodeURIComponent(q)}${ext && ext !== "all" ? `&ext=${encodeURIComponent(ext)}` : ""}`;

routes.search = async (_, params) => {
  const q = params.get("q") || "";
  const requestedExt = (params.get("ext") || "all").toLowerCase();
  const ext = SEARCH_TYPES.some(([value]) => value === requestedExt) ? requestedExt : "all";
  main.innerHTML = `<div class="view"><div class="view-head"><div><h1>Search</h1><p>Fast local search across every Word paragraph, Excel row and PDF page. No AI needed.</p></div></div>
    <form class="row" id="search-form" style="margin-bottom:12px"><input class="input" id="search-q" value="${esc(q)}" placeholder="Search for a client, a clause, a number…" style="height:40px">
      <button class="btn primary" style="height:40px">Search</button>
      <button class="btn" type="button" id="search-ask" style="height:40px">${icons.spark} Ask instead</button></form>
    <div class="chips" id="search-filters" role="group" aria-label="Filter by file type">
      ${SEARCH_TYPES.map(([value, label]) => `<button type="button" class="chip ${ext === value ? "on" : ""}" data-ext="${value}" aria-pressed="${ext === value}">${label}</button>`).join("")}
    </div>
    <div class="card" id="search-results"></div></div>`;
  $("#search-form").onsubmit = (e) => { e.preventDefault(); go(searchHref($("#search-q").value.trim(), ext)); };
  $("#search-ask").onclick = () => go(`ask?q=${encodeURIComponent($("#search-q").value.trim())}`);
  $$("#search-filters .chip").forEach((b) => b.onclick = () => go(searchHref($("#search-q").value.trim(), b.dataset.ext)));
  const box = $("#search-results");
  if (!q) { box.innerHTML = `<div class="empty">Type a search above. Try <a href="#search?q=readiness">readiness</a>, <a href="#search?q=fixed%20fee">fixed fee</a> or <a href="#search?q=Privacy%20Officer">Privacy Officer</a>.</div>`; return; }
  const t0 = performance.now();
  const res = await api(`/api/search?q=${encodeURIComponent(q)}&ext=${encodeURIComponent(ext)}`);
  const ms = Math.round(performance.now() - t0);
  box.innerHTML = `<div class="card-head"><span class="muted small">${res.length} result(s) in ${ms} ms</span></div>` + (res.length ? res.map((r) => `
    <div class="result" data-id="${r.doc_id}" data-loc="${esc(r.locator)}">${fileIcon(r.ext.slice(1))}
      <div style="min-width:0"><div class="row"><b>${esc(r.name)}</b><span class="tag">${esc(r.label || r.locator)}</span></div>
      <div class="snip">${highlight(r.snippet)}</div><div class="muted small" style="margin-top:4px">${esc(r.rel_path)}</div></div></div>`).join("")
    : `<div class="empty">No matches for “${esc(q)}”.</div>`);
  $$(".result", box).forEach((r) => r.onclick = () => go(`doc/${r.dataset.id}?loc=${encodeURIComponent(r.dataset.loc)}`));
};

/* ============================================================ ask */
const chatLog = [];
routes.ask = async (_, params) => {
  const docs = await api("/api/documents");
  main.innerHTML = `<div class="view ask-view"><div class="view-head"><div><h1>Ask</h1>
      <p>Answers come only from your files, with citations. Your question and the matching passages are processed by Local AI on this PC.</p></div>
      <select class="select" id="ask-scope" style="width:300px"><option value="">All accessible files</option>${docs.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select></div>
    <div class="chat" id="chat"></div>
    <div class="ask-bar"><form class="ask-box" id="ask-form"><textarea id="ask-q" rows="1" placeholder="Ask a question about your documents…"></textarea>
      <button class="btn accent" id="ask-send">${icons.spark} Ask</button></form>
      <div class="suggest">${["What is the fixed fee for the SA Water program?", "Which AI use cases are Ready to Scale?", "What does our policy say about PROTECTED data?", "When is D2 due for the City of Adelaide?"].map((s) => `<button type="button">${esc(s)}</button>`).join("")}</div></div></div>`;
  const chat = $("#chat");
  chatLog.forEach((m) => chat.insertAdjacentHTML("beforeend", m));
  chat.scrollTop = chat.scrollHeight;
  $$(".suggest button").forEach((b) => b.onclick = () => { $("#ask-q").value = b.textContent; $("#ask-form").requestSubmit(); });
  const ta = $("#ask-q");
  ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#ask-form").requestSubmit(); } });
  $("#ask-form").onsubmit = (e) => { e.preventDefault(); const q = ta.value.trim(); if (q) { ta.value = ""; askQuestion(q, $("#ask-scope").value, chat); } };
  bindCitations(chat);
  const q = params.get("q");
  if (q) { history.replaceState(null, "", "#ask"); askQuestion(q, "", chat); }
};

async function askQuestion(q, docId, chat) {
  const qHtml = `<div class="bubble q">${esc(q)}</div>`;
  chat.insertAdjacentHTML("beforeend", qHtml); chatLog.push(qHtml);
  const pending = document.createElement("div");
  pending.className = "bubble a"; pending.innerHTML = `<span class="typing"><i></i><i></i><i></i></span> <span class="muted small">Searching locally, then asking ${esc(state.health?.ai?.model || "local AI")}…</span>`;
  chat.appendChild(pending); chat.scrollTop = chat.scrollHeight;
  try {
    const r = await api("/api/ask", { method: "POST", body: { question: q, doc_id: docId ? Number(docId) : null } });
    pending.innerHTML = renderAnswer(r);
  } catch (e) { pending.innerHTML = `<b>Could not answer.</b> ${esc(e.message)}`; }
  chatLog.push(pending.outerHTML);
  chat.scrollTop = chat.scrollHeight;
}

function renderAnswer(r) {
  const cited = new Set(r.citations || []);
  let head;
  if (r.ai && r.answer) {
    const txt = esc(r.answer).replace(/\[(\d+)\]/g, (m, n) => `<span class="cite" data-n="${n}">${n}</span>`);
    head = `<div class="answer">${txt}</div>${cited.size ? `<div class="row" style="margin-top:8px">${[...cited].map((n) => `<span class="cite" data-n="${n}">${n}</span>`).join("")}<span class="muted small">confidence: ${esc(r.confidence || "–")}</span></div>` : ""}`;
  } else if (r.error) {
    head = `<div class="row" style="align-items:flex-start"><span class="tag warn">Local AI offline</span><span class="muted small">${esc(r.error)}</span></div><p style="margin:8px 0 0">Here are the most relevant passages found by local search:</p>`;
  } else head = `<div class="answer">${esc(r.answer)}</div>`;
  const src = (r.sources || []).map((s, i) => `<div class="source ${cited.has(i + 1) ? "cited" : ""}" data-doc="${s.doc_id}" data-loc="${esc(s.locator)}" data-src="${i + 1}">
      <div class="row"><span class="cite">${i + 1}</span><b>${esc(s.name)}</b><span class="tag">${esc(s.label || s.locator)}</span></div>
      <div class="muted small" style="margin-top:4px">${highlight(s.snippet || s.content.slice(0, 200))}</div></div>`).join("");
  return head + (src ? `<div class="sources">${src}</div>` : "");
}

function bindCitations(root) {
  root.addEventListener("click", (e) => {
    const s = e.target.closest(".source");
    if (s) { go(`doc/${s.dataset.doc}?loc=${encodeURIComponent(s.dataset.loc)}`); return; }
    const c = e.target.closest(".cite[data-n]");
    if (c) { const t = c.closest(".bubble")?.querySelector(`.source[data-src="${c.dataset.n}"]`); t?.scrollIntoView({ behavior: "smooth", block: "center" }); t?.animate([{ outline: "2px solid var(--brand)" }, { outline: "2px solid transparent" }], 1400); }
  });
}

/* ============================================================ files */
routes.files = async () => {
  const docs = await api("/api/documents");
  main.innerHTML = `<div class="view"><div class="view-head"><div><h1>Documents</h1><p>Everything in your selected workspace. Changes on disk are re-indexed automatically.</p></div>
    <button class="btn" id="reindex">${icons.restore} Re-index now</button></div>
    <div class="card"><table class="data"><thead><tr><th>Name</th><th>Folder</th><th>Type</th><th>Size</th><th>Modified</th><th></th></tr></thead><tbody>
    ${docs.map((d) => `<tr data-id="${d.id}" style="cursor:pointer"><td><div class="row">${fileIcon(d.ext.slice(1))}<b>${esc(d.name)}</b></div></td>
      <td class="muted">${esc(folderOf(d.rel_path))}</td><td><span class="tag ${d.ext.slice(1)}">${d.ext.slice(1).toUpperCase()}</span></td>
      <td class="muted">${fmtSize(d.size)}</td><td class="muted">${ago(d.mtime)}</td><td><button class="btn sm" data-office>${icons.open} ${esc(openLabel(d.ext))}</button></td></tr>`).join("")}
    </tbody></table></div></div>`;
  $$("tr[data-id]").forEach((tr) => tr.onclick = (e) => { if (e.target.closest("[data-office]")) openInOffice(tr.dataset.id); else go(`doc/${tr.dataset.id}`); });
  $("#reindex").onclick = (e) => busy(e.currentTarget, async () => { await api("/api/reindex", { method: "POST" }); await refreshHealth(); toast("Index rebuilt", "ok"); routes.files(); });
};

/* ============================================================ document workspace */
const ws = { doc: null, sha: null, content: null, sheet: 0, cards: [], tab: "edit" };

function renderContent(content, { interactive = false, sheetIdx = 0 } = {}) {
  if (content.kind === "docx") {
    const paras = content.paragraphs.filter((p) => !p.readonly);
    const cells = content.paragraphs.filter((p) => p.readonly);
    const cls = (s) => s === "Title" ? "Title" : /heading 1/i.test(s) ? "H1" : /heading/i.test(s) ? "H2" : "";
    let html = `<div class="docx-page">` + paras.map((p) => `<div class="para ${cls(p.style)} ${p.text.trim() ? "" : "empty"}" data-loc="${p.locator}" ${interactive && p.text.trim() ? 'title="Click to edit this paragraph manually"' : ""}><span class="loc">${p.locator}</span>${esc(p.text)}</div>`).join("");
    const tables = {};
    cells.forEach((c) => { const [, t, r, col] = c.locator.split(":").map(Number); ((tables[t] ||= {})[r] ||= {})[col] = c.text; });
    Object.values(tables).forEach((t) => {
      html += `<table class="docx-table">${Object.values(t).map((row) => `<tr>${Object.values(row).map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</table>`;
    });
    return html + "</div>";
  }
  if (content.kind === "xlsx") {
    const sh = content.sheets[sheetIdx] || content.sheets[0];
    const tabs = `<div class="sheet-tabs">${content.sheets.map((s, i) => `<button class="sheet-tab ${i === sheetIdx ? "active" : ""}" data-sheet="${i}">${esc(s.name)}</button>`).join("")}</div>`;
    const ncol = Math.max(sh.max_col, ...sh.rows.map((r) => r.cells.length));
    const letters = Array.from({ length: ncol }, (_, i) => colLetter(i + 1));
    const body = sh.rows.map((r) => `<tr class="${r.row === 1 ? "hdr" : ""}"><td class="rh">${r.row}</td>${letters.map((L, i) => {
      const c = r.cells[i];
      if (!c) return `<td data-ref="${sh.name}!${L}${r.row}" data-val=""></td>`;
      const isNum = /^-?\d+(\.\d+)?$/.test(c.display);
      // Always render the evaluated display value, never the raw formula text.
      return `<td class="${isNum ? "num" : ""} ${c.formula ? "f" : ""}" data-ref="${esc(sh.name)}!${c.ref}" data-val="${esc(c.value)}" title="${esc(c.ref)}: ${esc(c.display)}">${esc(isNum ? Number(c.display).toLocaleString("en-AU") : c.display)}</td>`;
    }).join("")}</tr>`).join("");
    return `${tabs}<div class="sheet-wrap"><table class="sheet"><thead><tr><th></th>${letters.map((l) => `<th>${l}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
  }
  return content.pages.map((p) => `<div class="pdf-page" data-loc="${p.locator}"><div class="pg">Page ${p.page} · read-only</div>${esc(p.text) || '<span class="muted">(no extractable text)</span>'}</div>`).join("");
}
function colLetter(n) { let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }

routes.doc = async (id, params) => {
  main.innerHTML = `<div class="view"><div class="empty">${spinner} Loading…</div></div>`;
  let r;
  try { r = await api(`/api/docs/${id}`); } catch (e) { main.innerHTML = `<div class="view card empty">${esc(e.message)}</div>`; return; }
  Object.assign(ws, { doc: r.doc, sha: r.sha, content: r.content, cards: [], tab: params.get("tab") || (ws.doc?.id === r.doc.id ? ws.tab : "edit") });
  const d = r.doc, ext = d.ext.slice(1), editable = ext !== "pdf";
  if (!editable && ws.tab === "edit") ws.tab = "ask";
  main.innerHTML = `<div class="view" style="max-width:1440px">
    <div class="doc-head">${fileIcon(ext)}<div class="meta"><h1>${esc(d.name)}</h1><div class="muted small">${esc(d.rel_path)} · ${fmtSize(d.size)} · modified ${ago(d.mtime)}</div></div>
      <span class="spacer"></span>
      <button class="btn" id="doc-office">${icons.open} ${esc(openLabel(d.ext))}</button>
      ${editable ? `<button class="btn" id="doc-sim" title="Demo: create a PC vs Phone save conflict">${icons.phone} Simulate Phone Edit</button>` : ""}
    </div>
    <div class="doc-layout">
      <div class="card" style="overflow:hidden"><div id="doc-content" class="${ext === "xlsx" ? "" : "doc-body"}"></div></div>
      <aside class="side-panel">
        <div class="card card-pad"><div class="tabs" id="side-tabs">
          ${editable ? `<button data-tab="edit">${icons.spark} AI Edit</button>` : ""}<button data-tab="ask">Ask</button><button data-tab="history">History</button></div>
          <div id="side-body" style="margin-top:14px"></div></div>
      </aside></div></div>`;
  drawDocContent();
  $("#doc-office").onclick = () => openInOffice(d.id);
  if (editable) $("#doc-sim").onclick = (e) => simulatePhone(e.currentTarget, d);
  $$("#side-tabs button").forEach((b) => b.onclick = () => { ws.tab = b.dataset.tab; drawSide(); });
  drawSide();
  const loc = params.get("loc");
  if (loc) focusLocator(loc);
};

function drawDocContent() {
  const box = $("#doc-content");
  box.innerHTML = renderContent(ws.content, { interactive: true, sheetIdx: ws.sheet });
  $$(".sheet-tab", box).forEach((t) => t.onclick = () => { ws.sheet = Number(t.dataset.sheet); drawDocContent(); });
  if (ws.doc.ext === ".docx") $$(".para", box).forEach((p) => p.onclick = () => { if (p.textContent.trim()) addManualCard(p.dataset.loc, ws.content.paragraphs.find((x) => x.locator === p.dataset.loc).text); });
  if (ws.doc.ext === ".xlsx") $$("td[data-ref]", box).forEach((td) => td.onclick = () => addManualCard(td.dataset.ref, td.dataset.val));
  markSelected();
}

function focusLocator(loc) {
  if (ws.content.kind === "xlsx") {
    const sheetName = loc.split("!")[0];
    const idx = ws.content.sheets.findIndex((s) => s.name === sheetName);
    if (idx >= 0 && idx !== ws.sheet) { ws.sheet = idx; drawDocContent(); }
    const row = Number((loc.split("!R")[1] || "").replace(/\D/g, ""));
    const tr = $$("table.sheet tbody tr").find((t) => Number(t.firstElementChild.textContent) === row);
    if (tr) { tr.scrollIntoView({ block: "center" }); tr.animate([{ background: "#fff2b3" }, { background: "transparent" }], 1800); }
    return;
  }
  const el = $(`#doc-content [data-loc="${CSS.escape(loc)}"]`);
  if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("flash"); }
}

function markSelected() {
  const locs = new Set(ws.cards.map((c) => c.locator));
  $$("#doc-content .para").forEach((p) => p.classList.toggle("sel", locs.has(p.dataset.loc)));
  $$("#doc-content td[data-ref]").forEach((td) => td.classList.toggle("sel", locs.has(td.dataset.ref)));
}

function drawSide() {
  $$("#side-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === ws.tab));
  const body = $("#side-body");
  if (ws.tab === "edit") return drawEditTab(body);
  if (ws.tab === "ask") return drawAskTab(body);
  return drawHistoryTab(body);
}

function drawEditTab(body) {
  const xl = ws.doc.ext === ".xlsx";
  const sugg = xl ? ["Change DR-002 Team Readiness to 3", "Update the Grants Portal Review status to On track", "Set Mei Lin Chen's December days to 18"]
    : ["Increase the fixed fee to $198,000 and update the milestone wording", "Rewrite the executive summary to be more concise", "Add Port Pirie to the Phase 1 interview locations"];
  body.innerHTML = `<label class="field" for="edit-instr">Describe the change</label>
    <textarea class="textarea" id="edit-instr" placeholder="${xl ? "e.g. Update SA Water's Organisation Readiness to 4" : "e.g. Change the fee to $198,000"}"></textarea>
    ${xl ? "" : `<p class="muted small" style="margin:6px 0 0">Edited paragraphs keep the paragraph's primary style; untouched paragraphs are left exactly as they are.</p>`}
    <div class="suggest">${sugg.map((s) => `<button type="button">${esc(s)}</button>`).join("")}</div>
    <div class="row" style="margin-top:12px"><button class="btn accent" id="edit-propose" data-busy="Drafting with local AI…">${icons.spark} Propose edit</button>
      <span class="muted small">or click any ${xl ? "cell" : "paragraph"} to edit manually</span></div>
    <div id="edit-cards" style="margin-top:16px"></div>`;
  $$(".suggest button", body).forEach((b) => b.onclick = () => { $("#edit-instr").value = b.textContent; });
  $("#edit-propose").onclick = (e) => busy(e.currentTarget, async () => {
    const instr = $("#edit-instr").value.trim();
    if (!instr) { toast("Describe the change first.", "warn"); return; }
    try {
      const r = await api("/api/edit/propose", { method: "POST", body: { doc_id: ws.doc.id, instruction: instr } });
      ws.sha = r.base_sha; ws.summary = r.summary; ws.instruction = instr;
      ws.cards = r.preview.map((p) => ({ ...p, final: p.after, include: true, source: "ai" }));
      if (!ws.cards.length) toast("The AI didn't find anything to change for that instruction. Try being more specific.", "warn");
      drawCards(); markSelected();
    } catch (err) {
      if (err.status === 503) toast(`<b>Local AI unavailable.</b><br>${esc(err.message)}<br>You can still click a ${xl ? "cell" : "paragraph"} to edit it manually with the same safe preview.`, "warn", 8000);
      else toast(esc(err.message), "bad");
    }
  });
  drawCards();
}

function addManualCard(locator, before) {
  if (ws.tab !== "edit") { ws.tab = "edit"; drawSide(); }
  if (!ws.cards.find((c) => c.locator === locator)) ws.cards.push({ locator, before, after: before, final: before, include: true, source: "manual", rationale: "" });
  drawCards(); markSelected();
  setTimeout(() => $(`#edit-cards textarea[data-loc="${CSS.escape(locator)}"]`)?.focus(), 30);
}

function drawCards() {
  const box = $("#edit-cards");
  if (!box) return;
  if (!ws.cards.length) { box.innerHTML = ""; return; }
  const n = ws.cards.filter((c) => c.include && c.final !== c.before).length;
  box.innerHTML = `${ws.summary && ws.cards.some((c) => c.source === "ai") ? `<div class="muted small" style="margin-bottom:10px"><b>AI summary:</b> ${esc(ws.summary)}</div>` : ""}
    <div class="row" style="margin-bottom:10px"><h3>Before vs. After</h3><span class="spacer"></span><button class="btn sm ghost" id="cards-clear">Discard all</button></div>
    ${ws.cards.map((c, i) => {
      const dh = wordDiff(c.before, c.final);
      return `<div class="diff-card"><header><input type="checkbox" data-i="${i}" ${c.include ? "checked" : ""} aria-label="Include edit">
        <span class="mono">${esc(c.locator)}</span><span class="tag ${c.source === "ai" ? "" : "warn"}">${c.source === "ai" ? "AI proposal" : "Manual"}</span>
        <span class="spacer"></span><button class="btn sm ghost" data-goto="${esc(c.locator)}">Locate</button><button class="btn sm ghost" data-rm="${i}">✕</button></header>
        ${c.rationale ? `<div class="why">${esc(c.rationale)}</div>` : ""}
        <div class="diff-cols"><div class="before"><span class="lbl">Before</span>${onlyDel(dh) || '<span class="muted">(empty)</span>'}</div>
        <div class="after"><span class="lbl">After</span><span data-after="${i}">${onlyIns(dh) || '<span class="muted">(empty)</span>'}</span></div></div>
        <textarea data-i="${i}" data-loc="${esc(c.locator)}" rows="2" aria-label="Final text">${esc(c.final)}</textarea></div>`;
    }).join("")}
    <div class="safety-note" style="margin-top:12px">${icons.shield}<div>An untouched, timestamped snapshot of <b>${esc(ws.doc.name)}</b> is saved to Version Recovery before anything is written. You can restore it at any time.</div></div>
    <div class="row" style="margin-top:12px"><button class="btn primary" id="cards-apply" ${n ? "" : "disabled"} data-busy="Saving safely…">Apply ${n} edit${n === 1 ? "" : "s"}</button></div>`;
  $$('input[type="checkbox"]', box).forEach((cb) => cb.onchange = () => { ws.cards[cb.dataset.i].include = cb.checked; drawCards(); });
  $$("textarea", box).forEach((ta) => ta.oninput = () => {
    const c = ws.cards[ta.dataset.i]; c.final = ta.value;
    const dh = wordDiff(c.before, c.final);
    const card = ta.closest(".diff-card");
    card.querySelector(".before").innerHTML = `<span class="lbl">Before</span>${onlyDel(dh)}`;
    card.querySelector(`[data-after]`).innerHTML = onlyIns(dh);
    const k = ws.cards.filter((x) => x.include && x.final !== x.before).length;
    const btn = $("#cards-apply"); btn.disabled = !k; btn.textContent = `Apply ${k} edit${k === 1 ? "" : "s"}`;
  });
  $$("[data-rm]", box).forEach((b) => b.onclick = () => { ws.cards.splice(Number(b.dataset.rm), 1); drawCards(); markSelected(); });
  $$("[data-goto]", box).forEach((b) => b.onclick = () => focusLocator(b.dataset.goto.includes("!") ? b.dataset.goto.replace(/!([A-Z]+)(\d+)$/, "!R$2") : b.dataset.goto));
  $("#cards-clear").onclick = () => { ws.cards = []; drawCards(); markSelected(); };
  $("#cards-apply").onclick = (e) => busy(e.currentTarget, applyCards);
}

async function applyCards() {
  const edits = ws.cards.filter((c) => c.include && c.final !== c.before).map((c) => ({ locator: c.locator, new_text: c.final, rationale: c.rationale || "" }));
  try {
    const r = await api("/api/edit/apply", { method: "POST", body: { doc_id: ws.doc.id, base_sha: ws.sha, edits, instruction: ws.instruction || "manual edit" } });
    toast(`<b>Saved ${edits.length} edit(s).</b> Pre-edit snapshot #${r.snapshot.id} is in Version Recovery.`, "ok", 6000);
    ws.cards = []; ws.summary = null;
    await refreshHealth();
    routes.doc(ws.doc.id, new URLSearchParams("tab=edit"));
  } catch (e) {
    toast(e.status === 423 ? `<b>File in use.</b> ${esc(e.message)}` : e.status === 409 ? `<b>File changed on disk.</b> ${esc(e.message)}` : esc(e.message), "bad", 7000);
  }
}

function drawAskTab(body) {
  body.innerHTML = `<form id="doc-ask-form"><label class="field" for="doc-ask-q">Ask about this document only</label>
    <textarea class="textarea" id="doc-ask-q" placeholder="e.g. What are the key risks?"></textarea>
    <button class="btn accent" style="margin-top:10px" data-busy="Thinking locally…">${icons.spark} Ask</button></form><div id="doc-ask-out" style="margin-top:14px"></div>`;
  bindCitations($("#doc-ask-out"));
  $("#doc-ask-form").onsubmit = (e) => {
    e.preventDefault();
    const q = $("#doc-ask-q").value.trim(); if (!q) return;
    busy(e.submitter || $("#doc-ask-form button"), async () => {
      const r = await api("/api/ask", { method: "POST", body: { question: q, doc_id: ws.doc.id } });
      $("#doc-ask-out").innerHTML = `<div class="bubble a" style="max-width:none">${renderAnswer(r)}</div>`;
    });
  };
}

async function drawHistoryTab(body) {
  body.innerHTML = `<div class="muted small">${spinner} Loading versions…</div>`;
  const vs = await api(`/api/versions?rel_path=${encodeURIComponent(ws.doc.rel_path)}`);
  body.innerHTML = `<p class="muted small" style="margin-top:0">Every edit, merge and restore saves an untouched copy first. PC and Phone conflict copies are kept permanently in Version Recovery.</p>` +
    (vs.length ? vs.map((v) => versionRow(v, true)).join("") : `<div class="empty small">No snapshots yet. Make an edit and its pre-edit copy will appear here.</div>`);
  bindVersionActions(body, () => drawHistoryTab(body));
}

async function simulatePhone(btn, d) {
  const ok = await confirmBox("Simulate a PC vs Phone conflict",
    `This demo saves a PC edit to <b>${esc(d.name)}</b>, then simulates a phone web-portal save based on the <i>older</i> version. Some edits overlap and some don't.<br><br>The original, the PC copy and the Phone copy are all kept in Version Recovery.`, "Create conflict");
  if (!ok) return;
  await busy(btn, async () => {
    try {
      const r = await api("/api/conflicts/simulate", { method: "POST", body: { doc_id: d.id } });
      await refreshHealth();
      toast("Conflict detected. Both copies preserved.", "warn");
      go(`conflict/${r.conflict_id}`);
    } catch (e) { toast(esc(e.message), "bad"); }
  });
}

/* ============================================================ versions (shared) */
const KIND = {
  pre_edit: ["Pre-edit snapshot", ""], pre_merge: ["Pre-merge snapshot", ""], pre_restore: ["Pre-restore snapshot", ""],
  pc_copy: ["PC Copy", "pc"], phone_copy: ["Phone Copy", "phone"], base: ["Common original", "warn"],
};
function versionRow(v, compact = false) {
  const [label, cls] = KIND[v.kind] || [v.kind, ""];
  const permanent = ["pc_copy", "phone_copy", "base"].includes(v.kind);
  return `<div class="row" style="padding:10px 0;border-bottom:1px solid var(--border);align-items:flex-start">
    <div style="flex:1;min-width:0"><div class="row wrap"><span class="tag ${cls}">${v.kind === "pc_copy" ? icons.pc : v.kind === "phone_copy" ? icons.phone : ""} ${label}</span>
      ${permanent ? '<span class="tag" title="Never deleted">📌 Permanent</span>' : ""}<span class="muted small">#${v.id}</span></div>
      ${compact ? "" : `<div style="margin-top:4px"><b>${esc(v.rel_path.split("/").pop())}</b></div>`}
      <div class="muted small" style="margin-top:3px">${fmtIso(v.created_at)}${v.note ? ` · ${esc(v.note)}` : ""}</div></div>
    <div class="row" style="gap:4px"><button class="btn sm ghost" data-vprev="${v.id}" title="Preview">${icons.eye}</button>
      <a class="btn sm ghost" href="/api/versions/${v.id}/download" title="Download copy">${icons.dl}</a>
      <button class="btn sm" data-vrestore="${v.id}" title="Restore this version to the working file">${icons.restore} Restore</button></div></div>`;
}
function bindVersionActions(root, after) {
  $$("[data-vprev]", root).forEach((b) => b.onclick = () => previewVersion(b.dataset.vprev));
  $$("[data-vrestore]", root).forEach((b) => b.onclick = async () => {
    if (!(await confirmBox("Restore this version?", "The current working file will be snapshotted first, so this restore can itself be undone.", "Restore"))) return;
    try { await api(`/api/versions/${b.dataset.vrestore}/restore`, { method: "POST" }); toast("Version restored. Previous state saved as a pre-restore snapshot.", "ok"); after?.(); }
    catch (e) { toast(esc(e.message), "bad"); }
  });
}
async function previewVersion(vid) {
  const r = await api(`/api/versions/${vid}/preview`);
  const [label] = KIND[r.version.kind] || [r.version.kind];
  let sheet = 0;
  const m = modal(`${esc(label)} · ${esc(r.version.rel_path.split("/").pop())}`, `<div id="vp" class="${r.content.kind === "xlsx" ? "" : "doc-body"}" style="max-height:none;padding:${r.content.kind === "xlsx" ? 0 : "8px 20px"}"></div>`,
    { wide: true, actions: `<a class="btn sm" href="/api/versions/${vid}/download">${icons.dl} Download</a>` });
  const draw = () => { const el = $("#vp", m.el); el.innerHTML = renderContent(r.content, { sheetIdx: sheet }); $$(".sheet-tab", el).forEach((t) => t.onclick = () => { sheet = Number(t.dataset.sheet); draw(); }); };
  draw();
}

/* ============================================================ conflicts */
routes.conflicts = async () => go("settings?tab=conflicts");
routes.vault = async () => go("settings?tab=recovery");
routes.audit = async () => go("settings?tab=activity");

const cf = { id: null, data: null, choices: {}, intent: "" };

routes.conflict = async (id) => {
  main.innerHTML = `<div class="view"><div class="empty">${spinner} Analysing both versions…</div></div>`;
  const data = await api(`/api/conflicts/${id}`);
  if (cf.id !== Number(id)) Object.assign(cf, { id: Number(id), choices: {}, intent: "" });
  cf.data = data;
  drawConflict();
};

function drawConflict() {
  const { conflict: c, changes, counts, versions, ext } = cf.data;
  const name = c.rel_path.split("/").pop();
  const open = c.status === "open";
  const clashes = changes.filter((x) => x.kind === "clash");
  const auto = changes.filter((x) => x.kind !== "clash");
  const res = c.resolution ? JSON.parse(c.resolution) : null;
  const unit = ext === ".xlsx" ? "cell" : "section";
  main.innerHTML = `<div class="view">
    <div class="doc-head">${fileIcon(extOf(name))}<div class="meta"><div class="muted small"><a href="#settings?tab=conflicts">Sync Conflicts</a> / #${c.id}</div><h1>${esc(name)}</h1>
      <div class="muted small">Saved on PC and on Phone from the same original · detected ${fmtIso(c.created_at)}</div></div><span class="spacer"></span>
      ${open ? '<span class="tag clash" style="font-size:13px;padding:5px 10px">Needs your decision</span>' : `<span class="tag ok" style="font-size:13px;padding:5px 10px">Resolved · ${esc(res?.mode || "")}</span>`}</div>

    <div class="copies" style="margin-bottom:16px">
      <div class="copy-card pc"><div class="ic">${icons.pc}</div><div style="flex:1"><b>PC Copy</b> <span class="tag">📌 Permanent</span><div class="muted small">Untouched copy of the PC save · vault #${versions.pc_version}</div></div>
        <button class="btn sm" data-vprev="${versions.pc_version}">${icons.eye} View</button><a class="btn sm ghost" href="/api/versions/${versions.pc_version}/download">${icons.dl}</a></div>
      <div class="copy-card phone"><div class="ic">${icons.phone}</div><div style="flex:1"><b>Phone Copy</b> <span class="tag">📌 Permanent</span><div class="muted small">Untouched copy of the phone save · vault #${versions.phone_version}</div></div>
        <button class="btn sm" data-vprev="${versions.phone_version}">${icons.eye} View</button><a class="btn sm ghost" href="/api/versions/${versions.phone_version}/download">${icons.dl}</a></div>
    </div>

    <div class="counts">
      <div class="count-chip clash"><b>${counts.clash}</b><div>Overlapping clash${counts.clash === 1 ? "" : "es"}<div class="muted small">you decide each one</div></div></div>
      <div class="count-chip"><b>${counts.pc_only}</b><div><span class="tag pc">PC only</span><div class="muted small">merged automatically</div></div></div>
      <div class="count-chip"><b>${counts.phone_only}</b><div><span class="tag phone">Phone only</span><div class="muted small">merged automatically</div></div></div>
      ${counts.same ? `<div class="count-chip"><b>${counts.same}</b><div>Identical<div class="muted small">same change on both</div></div></div>` : ""}
    </div>

    ${open ? `<div class="card card-pad" style="margin-top:16px"><label class="field" for="cf-intent">What did you mean to end up with? (guides the AI stitch)</label>
      <input class="input" id="cf-intent" value="${esc(cf.intent)}" placeholder="e.g. Keep the confirmed Q1 timeline, but note the client wants mid-February."></div>` : ""}

    <div class="section-title"><h2>Overlapping clashes</h2><span class="tag clash">${clashes.length}</span><span class="muted small">PC and Phone both changed the same ${unit}. Pick one per clash.</span></div>
    ${clashes.length ? clashes.map((ch) => clashCard(ch, open)).join("") : `<div class="card empty small">No overlapping edits. Everything can be merged automatically.</div>`}

    <div class="section-title"><h2>Non-overlapping edits</h2><span class="tag ok">${auto.length}</span><span class="muted small">Only one side changed these, so both are kept automatically.</span></div>
    <div class="card">${auto.length ? auto.map((ch) => `<div class="auto-change"><div><span class="tag ${ch.kind === "pc_only" ? "pc" : ch.kind === "phone_only" ? "phone" : "ok"}">${ch.kind === "pc_only" ? icons.pc + " PC only" : ch.kind === "phone_only" ? icons.phone + " Phone only" : "Identical"}</span><div class="mono muted" style="margin-top:6px">${esc(ch.locator)}</div></div>
        <div style="white-space:pre-wrap;line-height:1.55">${wordDiff(ch.base.join("\n"), (ch.kind === "phone_only" ? ch.phone : ch.pc).join("\n"))}</div></div>`).join("") : '<div class="empty small">None</div>'}</div>

    ${open ? `<div class="sticky-actions">${icons.shield}<span class="small muted" style="max-width:420px">Applying saves a pre-merge snapshot first. The PC and Phone copies stay in Version Recovery permanently.</span><span class="spacer"></span>
      <span class="small clash-pending hidden" id="cf-pending" role="status"></span>
      <button class="btn" id="cf-keep-pc">${icons.pc} Keep entire PC</button><button class="btn" id="cf-keep-phone">${icons.phone} Keep entire Phone</button>
      <button class="btn" id="cf-preview" data-busy="Building…">${icons.eye} Preview result</button>
      <button class="btn primary" id="cf-apply" data-busy="Stitching safely…">Apply stitch</button></div>`
    : `<div class="card card-pad" style="margin-top:18px"><div class="row">${icons.shield}<div><b>Resolved.</b> Pre-merge snapshot #${res?.pre_merge_snapshot ?? "–"} was saved. PC Copy (#${versions.pc_version}) and Phone Copy (#${versions.phone_version}) remain available above and in <a href="#settings?tab=recovery">Version Recovery</a>.</div></div></div>`}
  </div>`;
  bindVersionActions(main, () => routes.conflict(cf.id));
  if (!open) return;
  $("#cf-intent").oninput = (e) => { cf.intent = e.target.value; };
  $$(".seg button[data-choice]").forEach((b) => b.onclick = () => chooseClash(b.dataset.ch, b.dataset.choice));
  $$("textarea[data-ch]").forEach((ta) => ta.oninput = () => { cf.choices[ta.dataset.ch].text = ta.value; updateApply(); });
  $$("[data-regen]").forEach((b) => b.onclick = () => runAiStitch(b.dataset.regen, b));
  updateApply();
  $("#cf-preview").onclick = (e) => busy(e.currentTarget, previewMerged);
  $("#cf-apply").onclick = (e) => busy(e.currentTarget, () => resolveConflict("stitch"));
  $("#cf-keep-pc").onclick = () => resolveConflict("keep_pc");
  $("#cf-keep-phone").onclick = () => resolveConflict("keep_phone");
}

function clashCard(ch, open) {
  const sel = cf.choices[ch.id] || {};
  const base = ch.base.join("\n"), pc = ch.pc.join("\n"), ph = ch.phone.join("\n");
  const opt = (k, label, ic = "") => `<button class="${k} ${sel.choice === k ? "on" : ""}" data-ch="${ch.id}" data-choice="${k}">${ic}${label}</button>`;
  return `<div class="change clash" id="clash-${ch.id}"><header><span class="tag clash">Clash</span><span class="mono">${esc(ch.locator)}</span><span class="spacer"></span>
      ${open ? `<div class="seg" role="group">${opt("pc", "Keep PC", icons.pc)}${opt("phone", "Keep Phone", icons.phone)}${opt("ai", "Use AI Stitch", icons.spark)}${opt("manual", "Manual Edit", "✎ ")}</div>` : ""}</header>
    <div class="three"><div><div class="lbl">Original</div>${esc(base) || '<span class="muted">(empty)</span>'}</div>
      <div class="pcside ${sel.choice === "pc" ? "chosen" : ""}"><div class="lbl" style="color:var(--pc)">${icons.pc} PC version</div>${wordDiff(base, pc)}</div>
      <div class="phside ${sel.choice === "phone" ? "chosen" : ""}"><div class="lbl" style="color:var(--phone)">${icons.phone} Phone version</div>${wordDiff(base, ph)}</div></div>
    ${sel.choice === "ai" || sel.choice === "manual" ? `<div class="resolve-area">
      <div class="row" style="margin-bottom:8px"><b class="small">${sel.choice === "ai" ? `${icons.spark} AI-stitched result (editable)` : "✎ Your manual version"}</b><span class="spacer"></span>
        ${sel.choice === "ai" ? `<button class="btn sm" data-regen="${ch.id}" data-busy="Stitching…">${icons.spark} ${sel.text != null ? "Regenerate" : "Generate"}</button>` : ""}</div>
      ${sel.loading ? `<div class="muted small">${spinner} Local AI is combining both edits…</div>` : `<textarea class="textarea" data-ch="${ch.id}">${esc(sel.text ?? "")}</textarea>`}
      ${sel.explanation ? `<div class="muted small" style="margin-top:6px"><i>${esc(sel.explanation)}</i></div>` : ""}
      ${sel.text != null && !sel.loading ? `<div class="small" style="margin-top:8px;line-height:1.55;white-space:pre-wrap"><span class="muted">Change vs. original: </span>${wordDiff(base, sel.text)}</div>` : ""}</div>` : ""}</div>`;
}

function chooseClash(id, choice) {
  const ch = cf.data.changes.find((x) => x.id === id);
  const prev = cf.choices[id] || {};
  cf.choices[id] = { choice, text: choice === "manual" ? (prev.choice === "ai" && prev.text != null ? prev.text : ch.pc.join("\n")) : choice === "ai" ? prev.aiText ?? null : undefined, aiText: prev.aiText, explanation: choice === "ai" ? prev.explanation : null };
  redrawClash(id);
  if (choice === "ai" && cf.choices[id].text == null) runAiStitch(id);
}

function redrawClash(id) {
  const ch = cf.data.changes.find((x) => x.id === id);
  const el = $(`#clash-${id}`);
  el.outerHTML = clashCard(ch, true);
  const fresh = $(`#clash-${id}`);
  $$(".seg button[data-choice]", fresh).forEach((b) => b.onclick = () => chooseClash(b.dataset.ch, b.dataset.choice));
  $$("textarea[data-ch]", fresh).forEach((ta) => ta.oninput = () => { cf.choices[ta.dataset.ch].text = ta.value; if (cf.choices[id].choice === "ai") cf.choices[id].aiText = ta.value; updateApply(); });
  $$("[data-regen]", fresh).forEach((b) => b.onclick = () => runAiStitch(b.dataset.regen));
  updateApply();
}

async function runAiStitch(id) {
  const sel = cf.choices[id]; sel.loading = true; redrawClash(id);
  try {
    const r = await api(`/api/conflicts/${cf.id}/ai_stitch`, { method: "POST", body: { change_id: id, intent: cf.intent } });
    Object.assign(sel, { text: r.merged_text, aiText: r.merged_text, explanation: r.explanation });
  } catch (e) {
    toast(e.status === 503 ? `<b>Local AI unavailable.</b> ${esc(e.message)}<br>Choose Keep PC, Keep Phone or Manual Edit instead.` : esc(e.message), "warn", 8000);
    if (sel.text == null) { sel.choice = "manual"; sel.text = cf.data.changes.find((x) => x.id === id).pc.join("\n"); }
  }
  sel.loading = false; redrawClash(id);
}

function pendingClashes() {
  return cf.data.changes.filter((x) => x.kind === "clash").filter((x) => { const s = cf.choices[x.id]; return !s || !s.choice || ((s.choice === "ai" || s.choice === "manual") && (s.text == null || s.loading)); });
}
function updateApply() {
  const btn = $("#cf-apply"); if (!btn) return;
  const p = pendingClashes().length;
  const preview = $("#cf-preview");
  const note = $("#cf-pending");
  btn.disabled = p > 0;
  btn.title = p ? `${p} clash(es) still need a decision` : "";
  btn.innerHTML = p ? `Decide ${p} clash${p === 1 ? "" : "es"} to apply` : "Apply stitch";
  if (preview) {
    preview.disabled = p > 0;
    preview.title = p ? `${p} clash(es) still need a decision` : "";
  }
  if (note) {
    note.textContent = p ? `${p} clash${p === 1 ? " still needs" : "es still need"} a choice before preview or apply.` : "";
    note.classList.toggle("hidden", !p);
  }
}
const payloadChoices = () => Object.fromEntries(Object.entries(cf.choices).filter(([, v]) => v.choice).map(([k, v]) => [k, { choice: v.choice, text: v.text ?? null }]));

async function previewMerged() {
  try {
    const r = await api(`/api/conflicts/${cf.id}/preview`, { method: "POST", body: { choices: payloadChoices() } });
    let html;
    if (r.kind === "docx") html = `<div class="docx-page">${r.paragraphs.map((t, i) => `<div class="para"><span class="loc">p:${i}</span>${esc(t)}</div>`).join("")}</div>`;
    else html = `<table class="data"><thead><tr><th>Cell</th><th>Original</th><th>Stitched result</th></tr></thead><tbody>${r.cells.map((c) => `<tr><td class="mono">${esc(c.locator)}</td><td><del>${esc(c.before)}</del></td><td><ins>${esc(c.after)}</ins></td></tr>`).join("")}</tbody></table>`;
    modal("Preview of stitched result", `<div class="safety-note" style="margin-bottom:14px">${icons.shield}<div>Nothing has been written yet. This is what the working file will contain.</div></div>${html}`, { wide: true });
  } catch (e) { toast(esc(e.message), "warn"); }
}

async function resolveConflict(mode) {
  const msg = mode === "stitch" ? "Write the stitched version to the working file?" : `Replace the working file with the entire ${mode === "keep_pc" ? "PC" : "Phone"} copy?`;
  if (!(await confirmBox("Apply resolution", `${msg}<br><br>A pre-merge snapshot is saved first, and both the PC Copy and Phone Copy stay in Version Recovery permanently.`, "Apply"))) return;
  try {
    await api(`/api/conflicts/${cf.id}/resolve`, { method: "POST", body: { mode, choices: payloadChoices() } });
    toast("<b>Conflict resolved.</b> Both original copies are still in Version Recovery.", "ok", 6000);
    await refreshHealth();
    routes.conflict(cf.id);
  } catch (e) { toast(esc(e.message), "bad", 7000); }
}

/* ============================================================ settings */
const SETTINGS_TABS = [
  ["workspace", "Workspace & Drive"],
  ["local-ai", "Local AI"],
  ["conflicts", "Sync Conflicts"],
  ["recovery", "Version Recovery"],
  ["activity", "Activity Log"],
];

async function pickFolder() {
  try {
    const bridge = window.pywebview && window.pywebview.api;
    if (bridge && bridge.pick_folder) return await bridge.pick_folder();
  } catch { /* native picker unavailable */ }
  const typed = window.prompt("Folder path");
  return typed ? typed.trim() : null;
}

function providerGlyph(id) {
  if (id === "onedrive") return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 18h11a4 4 0 0 0 .5-8A6 6 0 0 0 6.2 8.5 4.7 4.7 0 0 0 6 18Z"/></svg>';
  if (id === "google_drive") return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m8 3 8 0 5 9-4 7H7l-4-7z"/><path d="M8 3 4 12h16"/></svg>';
  return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7a2 2 0 0 1 2-2h4l2 2h8v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z"/></svg>';
}

routes.settings = async (_, params) => {
  const requested = params.get("tab") || "workspace";
  const tab = SETTINGS_TABS.some(([id]) => id === requested) ? requested : "workspace";
  const { settings: s, models } = await api("/api/settings");
  state.settings = s;
  main.innerHTML = `<div class="view settings-view">
    <div class="view-head"><div><h1>Settings</h1><p>Your workspace, Local AI, sync decisions and activity history — all in one place.</p></div></div>
    <div class="settings-tabs" role="tablist">
      ${SETTINGS_TABS.map(([id, label]) => `<button role="tab" class="settings-tab ${id === tab ? "active" : ""}" data-tab="${id}" aria-selected="${id === tab}">${label}</button>`).join("")}
    </div>
    <div class="settings-panel" id="settings-panel"></div></div>`;
  $$(".settings-tab").forEach((b) => b.onclick = () => go(`settings?tab=${b.dataset.tab}`));
  const panel = $("#settings-panel");
  if (tab === "workspace") await renderWorkspacePanel(panel, s);
  else if (tab === "local-ai") await renderLocalAiPanel(panel, s, models);
  else if (tab === "conflicts") await renderConflictsPanel(panel);
  else if (tab === "recovery") await renderRecoveryPanel(panel, params.get("kind") || "");
  else await renderActivityPanel(panel);
};

async function switchWorkspace(provider, path) {
  try {
    const r = await api("/api/storage/switch", { method: "POST", body: { provider, path } });
    await refreshHealth();
    toast(`Workspace changed to ${esc(r.label)}. ${r.documents} file${r.documents === 1 ? "" : "s"} ready.`, "ok", 6000);
    go("settings?tab=workspace");
  } catch (e) {
    toast(esc(e.message), "bad", 7000);
  }
}

async function renderWorkspacePanel(box, s) {
  const d = await api("/api/storage/detect");
  const current = d.current || {};
  box.innerHTML = `<div class="settings-grid">
    <div class="card settings-card">
      <h2>Workspace & Drive</h2>
      <p class="muted small">Choose where your documents live. Elevate MC never writes its database or recovery copies into OneDrive or Google Drive.</p>
      <div style="margin-top:14px">
        ${(d.providers || []).map((p) => `
          <div class="provider-option ${current.provider === p.id ? "current" : ""}" style="align-items:flex-start;flex-direction:column">
            <div class="row" style="width:100%">
              <div class="provider-icon">${providerGlyph(p.id)}</div>
              <div style="flex:1;min-width:0"><div class="provider-name">${esc(p.label)}</div>
                <div class="provider-path">${p.id === "demo" ? "Local sample workspace" : (p.paths[0] || "No folder detected")}</div></div>
              ${p.id === "demo" ? `<button class="btn sm ${current.provider === "demo" ? "" : "primary"}" data-use-demo>Use demo</button>`
                : `<button class="btn sm" data-browse="${p.id}">Choose folder…</button>`}
            </div>
            ${p.id !== "demo" && p.paths.length ? `<div style="width:100%;margin-top:10px">${p.paths.map((path) => `<div class="detected-path"><span class="path-text" title="${esc(path)}">${esc(path)}</span><button class="btn sm ghost" data-use-provider="${p.id}" data-path="${esc(path)}">Use this folder</button></div>`).join("")}</div>` : ""}
          </div>`).join("")}
      </div>
      <p class="muted small" style="margin:12px 0 0">Only the Demo Workspace is pre-filled with sample files. Files larger than ${d.max_file_mb} MB and system folders are skipped.</p>
    </div>
    <div class="card settings-card">
      <h2>Appearance</h2>
      <p class="muted small">Matte charcoal is the Elevate MC default. Light theme is available for bright offices.</p>
      <div class="switch-row"><label class="switch"><input type="checkbox" id="set-light" ${s.theme === "light" ? "checked" : ""}><span></span></label>
        <div><b>Elevate Light</b><div class="muted small">Charcoal theme is recommended.</div></div></div>
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--border)">
        <h3>Current workspace</h3>
        <div class="muted small" style="word-break:break-all">${esc(current.path || "")}</div>
        <div class="row" style="margin-top:12px"><button class="btn" id="workspace-open-settings-files">${icons.doc} Open Files</button>
        <button class="btn" id="workspace-reindex">${icons.restore} Re-index</button></div>
      </div>
    </div>
  </div>`;
  $("#set-light").onchange = async (e) => {
    const theme = e.target.checked ? "light" : "charcoal";
    applyTheme(theme);
    try { await api("/api/settings", { method: "POST", body: { theme } }); state.settings.theme = theme; toast("Appearance saved", "ok"); }
    catch (err) { toast(esc(err.message), "bad"); }
  };
  $$("[data-use-demo]").forEach((b) => b.onclick = () => switchWorkspace("demo", ""));
  $$("[data-use-provider]").forEach((b) => b.onclick = () => switchWorkspace(b.dataset.useProvider, b.dataset.path));
  $$("[data-browse]").forEach((b) => b.onclick = async () => {
    const path = await pickFolder();
    if (path) switchWorkspace(b.dataset.browse, path);
  });
  $("#workspace-open-settings-files").onclick = () => go("files");
  $("#workspace-reindex").onclick = (e) => busy(e.currentTarget, async () => {
    await api("/api/reindex", { method: "POST" });
    await refreshHealth();
    toast("Files re-indexed", "ok");
  });
}

async function renderLocalAiPanel(box, s, models) {
  await refreshHealth();
  const h = state.health?.ai || {};
  const pull = state.pull || { state: "idle" };
  const install = state.install || { state: "idle" };
  const installBusy = ["downloading", "extracting", "starting"].includes(install.state);
  const statusMessage = h.online
    ? (h.message || "Local AI is running.")
    : h.engine_installed
      ? "Local AI is not running yet. Choose Start Local AI below."
      : "The Local AI engine is not installed yet. Choose Install Local AI Engine below.";
  box.innerHTML = `<div class="settings-grid">
    <div class="card settings-card">
      <h2>Local AI</h2>
      <div class="ai-hero ${h.online ? "online" : "offline"}">
        <span class="dot"></span>
        <div style="flex:1;min-width:0"><b>${h.online ? (h.model_installed ? "Ready" : "Running — model needed") : "Not running"}</b>
          <div class="muted small">${esc(statusMessage)}</div></div>
      </div>
      <div class="row wrap" style="margin-top:12px">
        <button class="btn primary" id="ai-start">${icons.spark} Start Local AI</button>
        ${h.engine_installed ? "" : `<button class="btn" id="ai-install">${icons.dl} Install Local AI Engine</button>`}
        <button class="btn" id="ai-check">${icons.restore} Check Again</button>
      </div>
      <div id="ai-install-progress" class="${installBusy ? "" : "hidden"}" style="margin-top:12px">
        <div class="progress"><i id="ai-install-bar" style="width:${install.percent || 0}%"></i></div>
        <div class="progress-label" id="ai-install-text">${esc(install.message || "")}</div>
      </div>
      <p class="muted small" style="margin:12px 0 0">Local AI runs only on this PC. The private engine and models are downloaded only when you choose Install or Download.</p>
    </div>
    <div class="card settings-card">
      <h2>Memory & performance</h2>
      <div class="grid cols-2">
        <div><label class="field" for="set-ctx">Context window</label><select class="select" id="set-ctx">${[2048, 3072, 4096].map((n) => `<option ${n === s.num_ctx ? "selected" : ""}>${n}</option>`).join("")}</select><div class="muted small" style="margin-top:4px">3072 is recommended for 8 GB laptops.</div></div>
        <div><label class="field" for="set-keep">Free memory after idle</label><select class="select" id="set-keep">${["30s", "1m", "2m", "5m"].map((n) => `<option ${n === s.keep_alive ? "selected" : ""}>${n}</option>`).join("")}</select></div>
        <div><label class="field" for="set-temp">Creativity</label><input class="input" id="set-temp" type="number" step="0.1" min="0" max="1" value="${s.temperature}"></div>
      </div>
      <div class="settings-actions"><button class="btn primary" id="ai-save">Save AI settings</button></div>
    </div>
  </div>
  <div class="card settings-card" style="margin-top:16px">
    <h2>Models</h2>
    <p class="muted small">Choose a model, then download it once. Download progress appears below.</p>
    <div style="margin-top:12px">
      ${models.map((m) => {
        const inst = (h.models || []).some((x) => x === m.id || x === `${m.id}:latest`);
        const pulling = pull.model === m.id && ["connecting", "downloading"].includes(pull.state);
        const pct = pulling ? (pull.percent || 0) : 0;
        return `<div class="model-card ${s.model === m.id ? "active" : ""}" data-model-card="${esc(m.id)}">
          <input type="radio" name="model" value="${esc(m.id)}" ${s.model === m.id ? "checked" : ""} aria-label="${esc(m.label)}">
          <div class="model-main"><div class="row"><b>${esc(m.label)}</b><span class="spacer"></span><span class="tag ${inst ? "ok" : "warn"}">${inst ? "Installed" : "Not downloaded"}</span></div>
            <div class="model-id">${esc(m.id)} · ${esc(m.note)}</div>
            <div class="progress ${pulling ? "" : "hidden"}" data-pull-bar="${esc(m.id)}"><i style="width:${pct}%"></i></div>
            <div class="progress-label ${pulling ? "" : "hidden"}" data-pull-text="${esc(m.id)}">${esc(pull.message || "")}</div>
          </div>
          ${inst ? "" : `<button class="btn sm" data-pull="${esc(m.id)}">${icons.dl} Download</button>`}
        </div>`;
      }).join("")}
    </div>
  </div>`;
  $$('input[name="model"]').forEach((r) => r.onchange = () => {
    $$("[data-model-card]").forEach((c) => c.classList.toggle("active", c.querySelector("input").checked));
  });
  $("#ai-start").onclick = (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api("/api/ai/start", { method: "POST" });
      toast(esc(r.message || "Local AI checked."), r.ok ? "ok" : "warn", 7000);
    } catch (err) { toast(esc(err.message), "warn", 7000); }
    await renderLocalAiPanel(box, s, models);
  });
  $("#ai-check").onclick = async () => { await renderLocalAiPanel(box, s, models); toast("Local AI status refreshed", "ok"); };
  const installBtn = $("#ai-install");
  if (installBtn) installBtn.onclick = async () => {
    try { state.install = await api("/api/ai/install", { method: "POST" }); pollInstall(box, s, models); }
    catch (err) { toast(esc(err.message), "bad"); }
  };
  $$("[data-pull]").forEach((b) => b.onclick = async () => {
    const model = b.dataset.pull;
    try { state.pull = await api("/api/ai/pull", { method: "POST", body: { model } }); pollPull(box, s, models); }
    catch (err) { toast(esc(err.message), "bad"); }
  });
  $("#ai-save").onclick = async () => {
    const body = { model: $('input[name="model"]:checked').value, num_ctx: Number($("#set-ctx").value),
      keep_alive: $("#set-keep").value, temperature: Number($("#set-temp").value) };
    await api("/api/settings", { method: "POST", body });
    toast("AI settings saved", "ok");
    await refreshHealth();
  };
  if (["connecting", "downloading"].includes(pull.state)) pollPull(box, s, models);
  if (installBusy) pollInstall(box, s, models);
}

function pollPull(box, s, models) {
  clearTimeout(pollPull._timer);
  pollPull._timer = setTimeout(async () => {
    try {
      state.pull = await api("/api/ai/pull/status");
      const p = state.pull;
      if (p.state === "ready") {
        toast(`${esc(p.model)} is ready to use.`, "ok", 6000);
        await renderLocalAiPanel(box, s, models);
        return;
      }
      if (p.state === "error") { toast(esc(p.message || "The model download could not finish."), "bad", 7000); return; }
      const bar = $(`[data-pull-bar="${CSS.escape(p.model || "")}"]`);
      const text = $(`[data-pull-text="${CSS.escape(p.model || "")}"]`);
      if (bar) { bar.classList.remove("hidden"); bar.querySelector("i").style.width = `${p.percent || 0}%`; }
      if (text) { text.classList.remove("hidden"); text.textContent = p.message || "Downloading…"; }
      pollPull(box, s, models);
    } catch { pollPull(box, s, models); }
  }, 900);
}

function pollInstall(box, s, models) {
  clearTimeout(pollInstall._timer);
  pollInstall._timer = setTimeout(async () => {
    try {
      state.install = await api("/api/ai/install/status");
      const p = state.install;
      if (p.state === "done") {
        toast(esc(p.message || "Local AI engine installed."), "ok", 9000);
        try { state.pull = await api("/api/ai/pull/status"); } catch { /* status refresh is best-effort */ }
        await renderLocalAiPanel(box, s, models);
        return;
      }
      if (p.state === "error") {
        toast(esc(p.message || "The engine could not be installed."), "bad", 7000);
        await renderLocalAiPanel(box, s, models);
        return;
      }
      const wrap = $("#ai-install-progress"), bar = $("#ai-install-bar"), text = $("#ai-install-text");
      if (wrap) wrap.classList.remove("hidden");
      if (bar) bar.style.width = `${p.percent || 0}%`;
      if (text) text.textContent = p.message || "Installing Local AI…";
      pollInstall(box, s, models);
    } catch { pollInstall(box, s, models); }
  }, 1000);
}

async function renderConflictsPanel(box) {
  const [list, docs] = await Promise.all([api("/api/conflicts"), api("/api/documents")]);
  box.innerHTML = `<div class="settings-grid">
    <div class="card settings-card">
      <h2>Sync Conflicts</h2>
      <p class="muted small">When the same file is saved on your PC and on the phone portal, Elevate MC keeps both copies and helps you stitch them together.</p>
      <div class="row wrap" style="margin-top:14px">
        <select class="select" id="sim-doc" style="max-width:360px">${docs.filter((d) => d.ext !== ".pdf").map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select>
        <button class="btn primary" id="sim-btn">${icons.phone} Simulate Phone Edit</button>
      </div>
    </div>
    <div class="card settings-card">
      <h2>How it works</h2>
      <p class="muted small">Non-overlapping edits merge automatically. For each overlapping clash you choose Keep PC, Keep Phone, Use AI Stitch or Manual Edit. A pre-merge copy is always saved first.</p>
    </div>
  </div>
  <div class="card" style="margin-top:16px">${list.length ? list.map((c) => {
    const name = c.rel_path.split("/").pop();
    return `<div class="conflict-row" data-id="${c.id}">${fileIcon(extOf(name))}<div style="flex:1;min-width:0"><b>${esc(name)}</b><div class="muted small">${esc(folderOf(c.rel_path))} · detected ${fmtIso(c.created_at)}</div></div>
      ${c.status === "open" ? '<span class="tag clash">Needs decision</span>' : `<span class="tag ok">Resolved ${fmtIso(c.resolved_at)}</span>`}<span class="tag pc">${icons.pc} PC Copy</span><span class="tag phone">${icons.phone} Phone Copy</span></div>`;
  }).join("") : `<div class="empty">No sync conflicts. Use <b>Simulate Phone Edit</b> to try the workflow.</div>`}</div>`;
  $$(".conflict-row").forEach((r) => r.onclick = () => go(`conflict/${r.dataset.id}`));
  const btn = $("#sim-btn");
  if (btn) btn.onclick = (e) => { const id = Number($("#sim-doc").value); simulatePhone(e.currentTarget, docs.find((d) => d.id === id)); };
}

async function renderRecoveryPanel(box, kind) {
  const vs = await api("/api/versions");
  const shown = vs.filter((v) => !kind || v.kind === kind);
  box.innerHTML = `<div class="settings-grid">
    <div class="card settings-card">
      <h2>Version Recovery</h2>
      <p class="muted small">Untouched copies are taken before every edit, merge and restore. PC and Phone conflict copies stay available permanently, on this PC.</p>
    </div>
    <div class="card settings-card">
      <h2>Filter</h2>
      <select class="select" id="vault-kind"><option value="">All snapshots (${vs.length})</option>${Object.entries(KIND).map(([k, [l]]) => `<option value="${k}" ${k === kind ? "selected" : ""}>${l} (${vs.filter((v) => v.kind === k).length})</option>`).join("")}</select>
    </div>
  </div>
  <div class="card card-pad" style="margin-top:16px">${shown.length ? shown.map((v) => versionRow(v)).join("") : '<div class="empty">No versions yet. Copies appear automatically as you edit.</div>'}</div>`;
  $("#vault-kind").onchange = (e) => go(`settings?tab=recovery${e.target.value ? `&kind=${encodeURIComponent(e.target.value)}` : ""}`);
  bindVersionActions(box, () => renderRecoveryPanel(box, kind));
}

const ACTIVITY_LABELS = {
  app_start: "Startup", search: "Search", ask: "Question", settings_changed: "Settings",
  workspace_switched: "Workspace", edit_proposed: "Draft edit", edit_applied: "Edit saved",
  write: "File saved", restore: "Version restored", conflict_created: "Sync conflict",
  conflict_resolved: "Conflict resolved", phone_save: "Phone save",
  readiness_created: "Assessment created", readiness_deleted: "Assessment deleted",
  readiness_duplicated: "Assessment duplicated", readiness_exported: "Assessment exported",
  readiness_explained: "AI explanation", readiness_action_plan: "AI action plan",
};

function activityDetail(row) {
  try { const d = JSON.parse(row.detail || "{}"); return d && typeof d === "object" ? d : {}; }
  catch { return {}; }
}

function activityText(row) {
  const d = activityDetail(row);
  const file = row.rel_path ? row.rel_path.split("/").pop() : "";
  if (row.action === "app_start") return `Workspace started. ${d.indexed ?? 0} file${d.indexed === 1 ? "" : "s"} ready to search.`;
  if (row.action === "search") return `Searched: “${d.query || ""}”${d.ext && d.ext !== "all" ? ` in ${d.ext} files` : ""} (${d.results ?? 0} result${d.results === 1 ? "" : "s"}).`;
  if (row.action === "ask") return `Asked: “${d.question || ""}” (${d.sources ?? 0} passages checked).`;
  if (row.action === "workspace_switched") return `Switched workspace to ${d.provider || "a new folder"}. ${d.indexed ?? 0} files indexed.`;
  if (row.action === "settings_changed") return "Updated workspace or Local AI settings.";
  if (row.action === "edit_proposed") return `Drafted ${d.edits ?? 0} edit${d.edits === 1 ? "" : "s"}${file ? ` for ${file}` : ""}.`;
  if (row.action === "edit_applied") return `Saved ${(d.edits || []).length || "the"} edit${(d.edits || []).length === 1 ? "" : "s"}${file ? ` to ${file}` : ""}.`;
  if (row.action === "write") return `Saved ${file || "a document"} safely.`;
  if (row.action === "restore") return `Restored an earlier version of ${file || "a document"}.`;
  if (row.action === "conflict_created") return `Created a sync conflict for ${file || "a document"} and kept both copies.`;
  if (row.action === "conflict_resolved") return `Resolved a sync conflict for ${file || "a document"}.`;
  if (row.action === "phone_save") return `Received a phone save for ${file || "a document"}.`;
  if (row.action === "readiness_created") return `Started an AI Readiness assessment for ${d.client || "a client"}${d.project ? ` · ${d.project}` : ""}.`;
  if (row.action === "readiness_deleted") return "Deleted an AI Readiness assessment and its responses.";
  if (row.action === "readiness_duplicated") return `Duplicated an AI Readiness assessment${d.assessment_id ? ` as #${d.assessment_id}` : ""}.`;
  if (row.action === "readiness_exported") return "Exported a filled-in AI Readiness decision register.";
  if (row.action === "readiness_explained") return `Asked Local AI to explain readiness question ${d.question_id || ""}.`;
  if (row.action === "readiness_action_plan") return `Drafted a 30-60-90 day action plan from ${d.actions ?? 0} open items.`;
  const label = String(row.action || "activity").replace(/_/g, " ");
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}${file ? ` · ${file}` : ""}.`;
}

async function renderActivityPanel(box) {
  const rows = await api("/api/audit?limit=300");
  box.innerHTML = `<div class="settings-grid">
    <div class="card settings-card">
      <h2>Activity Log</h2>
      <p class="muted small">A plain-English record of searches, questions, edits, conflicts and restores. Export the full structured record whenever you need it.</p>
    </div>
    <div class="card settings-card">
      <h2>Export</h2>
      <p class="muted small">Downloads include every structured field for audit and compliance use.</p>
      <div class="row wrap" style="margin-top:10px"><a class="btn" id="audit-csv" href="/api/audit/export?format=csv" download>${icons.dl} Export CSV</a>
        <a class="btn" id="audit-json" href="/api/audit/export?format=json" download>${icons.dl} Export JSON</a></div>
    </div>
  </div>
  <div class="card" style="margin-top:16px;max-height:calc(100vh - 330px);overflow:auto">
    ${rows.length ? rows.map((r) => `<div class="activity-row"><div class="activity-icon">${icons.doc}</div>
      <div class="activity-main"><div class="activity-text">${esc(activityText(r))}</div>
      <div class="activity-meta">${esc(ACTIVITY_LABELS[r.action] || "Activity")} · ${fmtIso(r.ts)}</div></div></div>`).join("") : '<div class="empty">No activity yet. Searches, questions and edits will appear here.</div>'}
  </div>`;
}

/* ============================================================ boot */
$$(".nav-item").forEach((n) => n.onclick = () => go(n.dataset.route));
$("#global-search-form").onsubmit = (e) => { e.preventDefault(); const q = $("#global-search").value.trim(); if (q) go(`search?q=${encodeURIComponent(q)}`); };
document.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#global-search").focus(); } });
window.addEventListener("hashchange", route);

(async () => {
  try { const { settings } = await api("/api/settings"); applyTheme(settings.theme); } catch { /* Elevate Charcoal default */ }
  await refreshHealth();
  route();
  setInterval(refreshHealth, 15000);
})();
