// Workspace SPA. Vanilla ES module (no build step, no CDN assets).
// Sections: core utils · shell/status · router · views (home, search, ask, files, doc, settings panels)

/* ============================================================ core utils */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const main = $("#main");

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const brandName = () => document.querySelector('meta[name="brand-name"]')?.content || "";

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

/* ============================================================ AI generate + reveal
   AI answers are fetched complete from the non-streaming JSON endpoints,
   shown with a calm shimmer while Ollama works, then revealed word by word.
   The server-side streaming endpoints remain available but are not used here. */
const aiInFlightControllers = new Set();
const aiRevealControllers = new Map();
let aiRevealSeq = 0;

function makeAiAbortController() {
  if (typeof AbortController !== "undefined") return new AbortController();
  return { signal: undefined, abort() {} };
}

function trackAiController(controller) {
  if (controller && controller.signal) aiInFlightControllers.add(controller);
  return controller;
}

function untrackAiController(controller) {
  aiInFlightControllers.delete(controller);
}

function abortAllAiRequests() {
  aiInFlightControllers.forEach((controller) => { try { controller.abort(); } catch { /* already done */ } });
  aiInFlightControllers.clear();
}

function prefersReducedMotion() {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
  catch { return false; }
}

function aiShimmerHtml(label = "Working…") {
  return `<div class="ai-shimmer" role="status" aria-label="${esc(label)}">${spinner}<span class="ai-shimmer-label ask-progress">${esc(label)}</span></div>`;
}

function unwrapAiRevealWords(container) {
  if (!container) return;
  container.querySelectorAll(".ai-reveal-word").forEach((span) => {
    const parent = span.parentNode;
    if (!parent) return;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
  });
  if (container.normalize) container.normalize();
}

function cancelAiReveal(container) {
  const controller = container ? aiRevealControllers.get(container) : null;
  if (controller) controller.cancel();
}

function cancelAllAiReveals() {
  [...aiRevealControllers.values()].forEach((controller) => controller.cancel());
}

// Reveal already-rendered, fully formatted content word by word. Layout is
// fixed from the first frame (words wrap in place at opacity 0), each word
// fades in via .is-visible, and the temporary spans are unwrapped at the end
// so the DOM is plain text again. Clicking the answer finishes immediately.
// Resolves true when the reveal completed (or was clicked through), false
// when it was cancelled by a newer reveal / navigation.
async function revealWordsSmoothly(container, options = {}) {
  if (!container) return false;
  const previous = aiRevealControllers.get(container);
  if (previous) previous.cancel();
  const animationId = ++aiRevealSeq;
  container._aiRevealId = animationId;
  if (options.html != null) container.innerHTML = options.html;
  else if (options.text != null) container.textContent = options.text;
  if (prefersReducedMotion()) {
    unwrapAiRevealWords(container);
    delete container._aiRevealId;
    return true;
  }
  const words = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !/\S/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("[data-no-reveal]")) return NodeFilter.FILTER_REJECT;
      if (parent.closest("script, style, textarea, noscript")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  textNodes.forEach((node) => {
    const parent = node.parentNode;
    if (!parent) return;
    const fragment = document.createDocumentFragment();
    String(node.nodeValue).split(/(\s+)/).forEach((part) => {
      if (!part) return;
      if (/^\s+$/.test(part)) {
        fragment.appendChild(document.createTextNode(part));
      } else {
        const span = document.createElement("span");
        span.className = "ai-reveal-word";
        span.textContent = part;
        words.push(span);
        fragment.appendChild(span);
      }
    });
    parent.replaceChild(fragment, node);
  });
  if (!words.length) {
    delete container._aiRevealId;
    return true;
  }
  const fadeMs = 180;
  const maxDurationMs = options.maxDurationMs != null
    ? options.maxDurationMs
    : (options.cached ? 400 : 2500);
  const budgetMs = Math.max(1, maxDurationMs - fadeMs);
  let msPerWord = options.msPerWord != null ? options.msPerWord : 26;
  if (options.cached) msPerWord = Math.min(msPerWord, 26);
  msPerWord = Math.min(msPerWord, budgetMs / Math.max(1, words.length));
  msPerWord = Math.max(msPerWord, 0.5);
  return new Promise((resolve) => {
    let settled = false;
    let rafId = 0;
    let startTs = performance.now();
    let revealed = 0;
    const controller = {
      id: animationId,
      cancel: () => finish(false),
      finish: () => finish(true),
    };
    function finish(completed) {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(rafId);
      container.removeEventListener("pointerdown", onTap);
      container.removeEventListener("click", onTap);
      if (aiRevealControllers.get(container) === controller) aiRevealControllers.delete(container);
      if (container._aiRevealId === animationId) delete container._aiRevealId;
      unwrapAiRevealWords(container);
      resolve(completed);
    }
    function onTap() { finish(true); }
    aiRevealControllers.set(container, controller);
    container.addEventListener("pointerdown", onTap);
    container.addEventListener("click", onTap);
    const step = (ts) => {
      if (settled) return;
      const elapsed = (typeof ts === "number" ? ts : performance.now()) - startTs;
      const target = Math.min(words.length, 1 + Math.floor(elapsed / msPerWord));
      while (revealed < target) {
        words[revealed].classList.add("is-visible");
        revealed += 1;
      }
      if (revealed >= words.length && elapsed >= (words.length - 1) * msPerWord + fadeMs) {
        finish(true);
        return;
      }
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  });
}

if (typeof window !== "undefined") {
  window.revealWordsSmoothly = revealWordsSmoothly;
  window.cancelAiReveal = cancelAiReveal;
}
window.addEventListener("pagehide", () => { abortAllAiRequests(); cancelAllAiReveals(); });

function toast(msg, kind = "info", ms = 4200) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = `<div>${msg}</div>`;
  $("#toasts").appendChild(el);
  setTimeout(() => { el.style.transition = "opacity .3s"; el.style.opacity = "0"; setTimeout(() => el.remove(), 300); }, ms);
}

function modal(title, bodyHtml, { wide = false, actions = "", footer = "" } = {}) {
  const back = document.createElement("div");
  back.className = "modal-back";
  back.innerHTML = `<div class="modal" role="dialog" aria-modal="true" style="${wide ? "width:min(1160px,100%)" : ""}">
      <div class="card-head"><h2>${title}</h2><div class="row">${actions}<button class="btn ghost sm" data-close id="modal-close">✕</button></div></div>
      <div class="modal-body">${bodyHtml}</div>${footer ? `<div class="modal-foot">${footer}</div>` : ""}</div>`;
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

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* fall through */ }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } finally { area.remove(); }
  if (!ok) throw new Error("Could not copy to the clipboard. Select the link and copy it manually.");
}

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
    const status = $("#ai-status");
    const text = $("#ai-status-text");
    if (status) {
      const ready = h.ai.online && h.ai.model_installed;
      const online = h.ai.online;
      status.classList.toggle("ready", ready);
      status.classList.toggle("attention", !ready && online);
      status.classList.toggle("offline", !online);
      if (text) text.textContent = ready ? "On-device AI ready" : online ? "Local AI · model needed" : "Local AI offline · check";
      status.title = h.ai.message || "Check Local AI.";
    }
    const provider = `${h.provider_label || "Workspace"} · ${h.documents} file${h.documents === 1 ? "" : "s"}`;
    const providerEl = $("#provider-text");
    if (providerEl) providerEl.textContent = provider;
    const providerBtn = $("#provider-pill");
    if (providerBtn) {
      providerBtn.title = h.workspace || h.root || provider;
      providerBtn.dataset.path = h.workspace || h.root || "";
    }
    const badge = $("#conflict-badge");
    if (badge) {
      badge.classList.toggle("hidden", !h.open_conflicts);
      badge.title = h.open_conflicts ? `${h.open_conflicts} unresolved sync conflict${h.open_conflicts === 1 ? "" : "s"}` : "";
    }
  } catch { /* server restarting */ }
}

function applyTheme(t, { persist = false } = {}) {
  const theme = t === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  if (persist) {
    try { localStorage.setItem("workspace-theme", theme); } catch { /* private mode */ }
  }
}

function storedTheme() {
  try { return localStorage.getItem("workspace-theme") || ""; } catch { return ""; }
}

/* Sidebar: 220px expanded on desktop, compact labelled rail on narrow screens. */
const appShell = $("#app");
let sidebarExpanded = (() => {
  try {
    const saved = localStorage.getItem("workspace-sidebar-expanded");
    if (saved !== null) return saved === "1";
  } catch { /* private mode */ }
  return window.innerWidth > 900;
})();
function applySidebar() {
  appShell.classList.toggle("sidebar-collapsed", !sidebarExpanded);
  appShell.classList.toggle("sidebar-open", sidebarExpanded);
  const btn = $("#nav-collapse");
  if (btn) {
    btn.title = sidebarExpanded ? "Collapse sidebar" : "Expand sidebar";
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("aria-expanded", String(sidebarExpanded));
    const label = $(".nav-text", btn);
    if (label) label.textContent = sidebarExpanded ? "Collapse" : "Expand";
  }
}
$("#nav-collapse")?.addEventListener("click", () => {
  sidebarExpanded = !sidebarExpanded;
  try { localStorage.setItem("workspace-sidebar-expanded", sidebarExpanded ? "1" : "0"); } catch { /* private mode */ }
  applySidebar();
});
$("#provider-pill")?.addEventListener("click", () => go("settings?tab=conflicts"));
$("#ai-status")?.addEventListener("click", async () => {
  await refreshHealth();
  const ai = state.health?.ai;
  if (!ai) return;
  if (ai.online && ai.model_installed) toast("On-device AI is ready.", "ok");
  else if (ai.online) { toast("Local AI is running. Choose a model in Local AI.", "warn"); go("settings?tab=local-ai"); }
  else { toast("Local AI is not running. You can start it in Local AI.", "warn"); go("settings?tab=local-ai"); }
});
applySidebar();
window.addEventListener("resize", () => {
  if (window.innerWidth > 900 && !appShell.classList.contains("sidebar-collapsed")) appShell.classList.add("sidebar-open");
});

/* ============================================================ router */
const routes = {};
function route() {
  // Navigating away cancels any in-flight AI generation and reveal so a
  // stale answer can never land in the new view.
  abortAllAiRequests();
  cancelAllAiReveals();
  const hash = location.hash.slice(1) || "readiness";
  const [path, qs] = hash.split("?");
  const parts = path.split("/");
  const name = parts[0] || "readiness";
  const id = parts.slice(1).join("/");
  const params = new URLSearchParams(qs || "");
  const navName = { doc: "files", search: "files", ask: "ask", home: "readiness", conflict: "sync", conflicts: "sync", vault: "sync", audit: "sync", review: "readiness" }[name]
    || (name === "settings" ? (params.get("tab") === "local-ai" ? "local-ai" : "sync") : name);
  $$(".nav-item").forEach((n) => n.classList.toggle("active", (n.dataset.nav || n.dataset.route) === navName));
  const fn = routes[name] || routes.readiness;
  main.scrollTop = 0;
  fn(id, params);
}
const go = (h) => { if (location.hash === `#${h}`) route(); else location.hash = h; };

/* ============================================================ home → Readiness */
routes.home = async () => { go("readiness"); };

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
  ["not_started", "Not started"],
  ["in_progress", "In progress"],
  ["complete", "Complete"],
  ["na", "N/A"],
];
const RW_DEV_FILTERS = [
  ["must", "Must-have before pilot"],
  ["partly", "Partly before pilot"],
  ["later", "After pilot"],
  ["all", "All"],
];
const RW_STATUS_LABELS = { draft: "Draft", in_progress: "In progress", complete: "Complete" };
const RW_REVIEW_LABELS = { none: "Not shared", shared: "Shared with client", completed: "Review submitted" };
const RW = {
  schema: null, assessments: [], id: null, data: null, tab: "readiness", level: 0,
  devFilter: "must", explanations: {}, plan: null, planError: "", printAfterSummary: false,
  explainController: null, explainPending: new Set(), planController: null, planSeq: 0,
  timers: new Map(), chains: new Map(), jobsTab: "active",
  readinessIndex: 0, readinessJump: false, noteOpen: new Map(), explainOpen: new Set(),
  devOpen: new Set(),
};

function cancelReadinessAiWork() {
  try { RW.explainController?.abort(); } catch { /* already settled */ }
  try { RW.planController?.abort(); } catch { /* already settled */ }
  cancelAllAiReveals();
}

function rwReviewLabel(status) {
  return RW_REVIEW_LABELS[status] || RW_REVIEW_LABELS.none;
}

function rwReviewChip(status) {
  const value = RW_REVIEW_LABELS[status] ? status : "none";
  return `<span class="rw-review-chip ${value}" data-review-chip>${esc(rwReviewLabel(value))}</span>`;
}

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
function rwNoteHasText(qid) { return Boolean(String(rwResp(qid).notes || "").trim()); }
// Map values are explicit user choices: true = open, false = hidden.
// A missing entry falls back to auto-expanding saved notes only.
function rwNoteVisible(qid) {
  const explicit = RW.noteOpen.get(qid);
  if (explicit === true || explicit === false) return explicit;
  return rwNoteHasText(qid);
}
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
    const kind = rwStatusClass(a.status);
    statusEl.textContent = a.status_label || RW_STATUS_LABELS[a.status] || "Draft";
    statusEl.className = `status-pill ${kind === "ok" ? "ready" : kind === "warn" ? "attention" : "neutral"}`;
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

function rwJobsStatusPill(a, completed) {
  if (completed) return `<span class="status-pill ready" data-review-chip>Review submitted</span>`;
  if (a.client_review_status === "shared") return `<span class="status-pill attention" data-review-chip>Awaiting client</span>`;
  if (a.client_review_status === "completed") return `<span class="status-pill ready" data-review-chip>Review submitted</span>`;
  return `<span class="status-pill neutral" data-review-chip>Not shared</span>`;
}

function rwJobsRow(a, completed) {
  const progress = Math.max(0, Math.min(100, Number(completed ? a.readiness_percent : a.readiness_percent) || 0));
  const updated = completed
    ? `Submitted ${esc(a.client_submitted_at ? fmtIso(a.client_submitted_at) : "—")}`
    : `Updated ${esc(a.updated_at ? fmtIso(a.updated_at) : "—")}`;
  const reviewerLine = completed
    ? `<span class="job-detail">Reviewed by <b>${esc(a.client_reviewer_name || "Name not provided")}</b></span>
       <span class="job-detail">${a.comment_count || 0} comment${a.comment_count === 1 ? "" : "s"}</span>`
    : `<span class="job-detail">${esc(a.readiness_answered)}/${esc(a.readiness_total)} readiness questions</span>`;
  return `<article class="job-row" data-id="${a.id}" data-kind="${completed ? "completed" : "active"}">
    <div class="job-body">
      <div class="job-title-line">
        <h3>${esc(a.client_name || "Untitled client")}</h3>
        ${rwJobsStatusPill(a, completed)}
      </div>
      <div class="job-project">${esc(a.project_name || "Untitled project")}</div>
      <div class="job-meta">
        <span>${esc(a.stage_label)}</span>
        <span class="job-sep" aria-hidden="true">·</span>
        <span>${updated}</span>
        ${reviewerLine ? `<span class="job-sep" aria-hidden="true">·</span>${reviewerLine}` : ""}
      </div>
      <div class="job-progress">
        <div class="job-progress-label"><span>Readiness</span><span>${esc(a.readiness_answered)}/${esc(a.readiness_total)}</span></div>
        <div class="progress-track" role="progressbar" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100" aria-label="Readiness progress">
          <i style="width:${progress}%"></i>
        </div>
      </div>
    </div>
    <div class="job-actions">
      ${completed
        ? `<button class="btn sm" data-view-review>View Review</button>`
        : `<button class="btn sm" data-resume>Resume</button>`}
      <details class="overflow">
        <summary class="icon-btn" aria-label="More actions for ${esc(a.client_name || "this assessment")}" title="More actions">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>
        </summary>
        <div class="overflow-menu" role="menu">
          <button type="button" role="menuitem" data-client-page>${icons.open} Open Client Page</button>
          <button type="button" role="menuitem" data-copy-link>${icons.doc} Copy Link</button>
          <button type="button" role="menuitem" data-duplicate>Duplicate</button>
          <div class="menu-sep" role="separator"></div>
          <button type="button" role="menuitem" class="danger" data-delete>Delete</button>
        </div>
      </details>
    </div>
  </article>`;
}

async function rwDashboard(params) {
  await rwSettleSaves();
  if (params && params.has("tab")) {
    RW.jobsTab = params.get("tab") === "completed" ? "completed" : "active";
  }
  const tab = RW.jobsTab;
  let list;
  try { list = await api("/api/readiness"); }
  catch (e) {
    main.innerHTML = `<div class="view"><div class="card empty">
      <h2>Could not load assessments</h2><p>${esc(e.message)}</p>
      <button class="btn" onclick="location.reload()">Try again</button></div></div>`;
    return;
  }
  RW.assessments = list;
  const activeJobs = list.filter((a) => a.client_review_status !== "completed");
  const completedJobs = list.filter((a) => a.client_review_status === "completed");
  const visible = tab === "completed" ? completedJobs : activeJobs;
  const rows = visible.map((a) => rwJobsRow(a, tab === "completed")).join("");
  const headerCta = list.length ? `<button class="btn primary" data-new-assessment>+ New Assessment</button>` : "";
  const empty = tab === "completed"
    ? `<div class="empty-state">
        <span class="empty-icon" aria-hidden="true">${icons.open}</span>
        <h2>No completed reviews yet</h2>
        <p>When a client submits their review, the assessment moves here with their name, timestamp and comments.</p>
        <button class="btn" data-open-active>See active assessments</button>
      </div>`
    : `<div class="empty-state">
        <span class="empty-icon" aria-hidden="true">${icons.doc}</span>
        <h2>No active assessments</h2>
        <p>Start with a client, use case and target stage. Then share a calm, plain-English review page.</p>
        ${list.length ? `<button class="btn" data-new-assessment>New Assessment</button>` : `<button class="btn primary" data-new-assessment>+ New Assessment</button>`}
      </div>`;

  main.innerHTML = `<div class="view jobs-view">
    <header class="page-head">
      <div>
        <div class="breadcrumb">Workspace <span aria-hidden="true">/</span> Readiness</div>
        <h1>Readiness</h1>
        <p>Run the Client AI Readiness assessment, share a client review link, and keep every comment attached to its item.</p>
      </div>
      ${headerCta}
    </header>
    <div class="jobs-toolbar">
      <div class="segmented" role="tablist" aria-label="Assessment status">
        <button class="seg-btn ${tab === "active" ? "active" : ""}" data-jobs-tab="active" role="tab" aria-selected="${tab === "active"}">
          Active <span class="seg-count">${activeJobs.length}</span>
        </button>
        <button class="seg-btn ${tab === "completed" ? "active" : ""}" data-jobs-tab="completed" role="tab" aria-selected="${tab === "completed"}">
          Completed <span class="seg-count">${completedJobs.length}</span>
        </button>
      </div>
      <span class="jobs-note">${list.length} saved assessment${list.length === 1 ? "" : "s"} on this PC</span>
    </div>
    <section class="job-list" aria-label="${tab === "completed" ? "Completed assessments" : "Active assessments"}">
      ${rows || empty}
    </section>
  </div>`;

  $$("[data-new-assessment]").forEach((b) => b.onclick = () => go("readiness/new"));
  $$("[data-jobs-tab]").forEach((b) => b.onclick = () => go(`readiness?tab=${b.dataset.jobsTab}`));
  const activeBtn = $("[data-open-active]");
  if (activeBtn) activeBtn.onclick = () => go("readiness?tab=active");
  $$(".job-row").forEach((card) => {
    const id = Number(card.dataset.id);
    const completed = card.dataset.kind === "completed";
    card.addEventListener("click", (e) => {
      if (e.target.closest("button, summary, .overflow-menu")) return;
      go(completed ? `review/${id}` : `readiness/${id}`);
    });
    const resume = $("[data-resume]", card);
    if (resume) resume.onclick = () => go(`readiness/${id}`);
    const viewReview = $("[data-view-review]", card);
    if (viewReview) viewReview.onclick = () => go(`review/${id}`);
    const menu = $(".overflow", card);
    const closeMenu = () => { if (menu) menu.open = false; };
    const clientPage = $("[data-client-page]", card);
    if (clientPage) clientPage.onclick = (e) => { closeMenu(); rwOpenClientPage(id, e.currentTarget); };
    const copyLink = $("[data-copy-link]", card);
    if (copyLink) copyLink.onclick = (e) => { closeMenu(); rwCopyClientLink(id, e.currentTarget); };
    const duplicate = $("[data-duplicate]", card);
    if (duplicate) duplicate.onclick = (e) => { closeMenu(); rwDuplicate(id, e.currentTarget); };
    const del = $("[data-delete]", card);
    if (del) del.onclick = (e) => { closeMenu(); rwDelete(id, e.currentTarget); };
  });
}

document.addEventListener("click", (event) => {
  if (event.target.closest(".overflow")) return;
  $$(".overflow[open]").forEach((menu) => { menu.open = false; });
});

async function rwOpenClientPage(id, btn) {
  await busy(btn, async () => {
    try {
      await api(`/api/readiness/${id}/open-client-page`, { method: "POST" });
      rwMarkShared(id);
      toast("<b>Client page opened.</b> Hand the laptop over, or use Copy Link to send it.", "ok");
    } catch (e) { toast(esc(e.message), "bad"); }
  });
}

async function rwCopyClientLink(id, btn) {
  await busy(btn, async () => {
    try {
      const shared = await api(`/api/readiness/${id}/share`, { method: "POST" });
      await copyText(shared.url);
      rwMarkShared(id);
      toast("<b>Client review link copied.</b> Open it on this laptop when your client is ready to comment.", "ok");
    } catch (e) { toast(esc(e.message), "bad"); }
  });
}

function rwMarkShared(id) {
  if (RW.data && RW.id === id && RW.data.assessment &&
      (!RW.data.assessment.client_review_status || RW.data.assessment.client_review_status === "none")) {
    RW.data.assessment.client_review_status = "shared";
    const status = $("#rw-client-status");
    if (status) status.innerHTML = rwClientStatusHtml(RW.data.assessment);
  }
  const card = $(`.job-row[data-id="${id}"]`);
  const chip = card ? $("[data-review-chip]", card) : null;
  if (chip) {
    chip.className = "status-pill attention";
    chip.textContent = "Awaiting client";
  }
}

function rwClientStatusHtml(a) {
  const reviewer = a.client_reviewer_name ? esc(a.client_reviewer_name) : "your client";
  if (a.client_review_status === "completed") {
    return `<b>Review submitted.</b> ${reviewer} submitted ${a.client_submitted_at ? esc(fmtIso(a.client_submitted_at)) : "their review"}.
      Comments are saved against each item.`;
  }
  if (a.client_review_status === "shared") {
    return `<b>Shared with your client.</b> Waiting for them to submit their review and comments.`;
  }
  return `Not shared yet. The client page shows a plain-English summary and the client's own comments — never your private notes.`;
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
        <input class="input" id="rw-client" name="client_name" required value="${esc(assessment.client_name || "")}" placeholder="e.g. Example Water"></div>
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
    RW.noteOpen = new Map();
    RW.explainOpen = new Set();
    RW.devOpen = new Set();
    RW.readinessJump = false;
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
  if (changed || params.has("q")) {
    const questions = rwQuestions();
    let index = questions.findIndex((q) => rwResp(q.id).score == null);
    if (params.has("q")) {
      const requestedQ = params.get("q");
      const byId = questions.findIndex((q) => q.id === requestedQ);
      const byIndex = Number(requestedQ);
      if (byId >= 0) index = byId;
      else if (Number.isInteger(byIndex) && byIndex >= 0 && byIndex < questions.length) index = byIndex;
    }
    RW.readinessIndex = index >= 0 ? index : 0;
  }
  rwRenderShell();
}

function rwRenderShell() {
  const a = RW.data.assessment;
  const labels = rwStepMeta();
  main.innerHTML = `<div class="view rw-view">
    <div class="rw-print-only rw-print-head">
      <div class="rw-print-brand">${esc(brandName())} · AI Readiness Decision Register</div>
      <h1>${esc(a.client_name || "Untitled client")}</h1>
      <p>${esc(a.project_name || "Untitled assessment")} · ${esc(a.stage_label || rwStageLabel())} · ${esc(fmtIso(new Date().toISOString()))}</p>
    </div>
    <div class="wizard-top no-print">
      <div class="breadcrumb"><a href="#readiness">Readiness</a> <span aria-hidden="true">/</span> <span>Assessment</span></div>
      <div class="wizard-heading-row">
        <div class="wizard-title">
          <h1>${esc(a.client_name || "Untitled client")}</h1>
          <div class="wizard-meta">
            <span>${esc(a.project_name || "Untitled assessment")}</span>
            <span class="status-pill neutral">${esc(a.stage_label || rwStageLabel())}</span>
            <span class="status-pill neutral" data-rw-status>${esc(a.status_label || RW_STATUS_LABELS[a.status] || "Draft")}</span>
            <span class="muted small" data-rw-updated>Updated ${esc(fmtIso(a.updated_at))}</span>
          </div>
        </div>
        <span class="save-state saved" id="rw-save"><i></i>All changes saved</span>
      </div>
      <nav class="wizard-steps" id="rw-stepper" role="tablist" aria-label="Assessment steps">
        ${RW_STEPS.map(([key, label], index) => `<button class="wizard-step ${RW.tab === key ? "active" : ""}" data-step="${key}" role="tab" aria-selected="${RW.tab === key}">
          <span class="wizard-step-num">${index}</span><span class="wizard-step-copy"><b>${label}</b><small data-step-meta="${key}">${esc(labels[key])}</small></span>
        </button>`).join("")}
      </nav>
    </div>
    <div id="rw-body"></div>
  </div>`;
  $("#rw-stepper").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-step]");
    if (!btn || btn.dataset.step === RW.tab) return;
    rwFlushAll();
    go(`readiness/${RW.id}?step=${btn.dataset.step}`);
  });
  const printBtn = $("#rw-print");
  if (printBtn) printBtn.onclick = () => rwPrint();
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
function rwCurrentQuestion() {
  const questions = rwQuestions();
  if (!questions.length) return null;
  RW.readinessIndex = Math.max(0, Math.min(questions.length - 1, RW.readinessIndex));
  return questions[RW.readinessIndex];
}

function rwLevelForQuestion(q) {
  return (RW.schema.readiness_levels || []).findIndex(
    (level) => level.questions.some((item) => item.id === q.id));
}

function rwUpdateReadinessChrome() {
  const questions = rwQuestions();
  const total = questions.length;
  const answered = rwAnswered();
  const percent = total ? Math.round((answered / total) * 100) : 0;
  $$("[data-rw-readiness-count]").forEach((el) => { el.textContent = `${answered} of ${total} answered`; });
  $$("[data-rw-readiness-bar]").forEach((el) => { el.style.width = `${percent}%`; });
  $$("[data-rw-readiness-pct]").forEach((el) => { el.textContent = `${percent}%`; });
  const q = rwCurrentQuestion();
  if (q) {
    const index = questions.findIndex((item) => item.id === q.id);
    const level = (RW.schema.readiness_levels || [])[rwLevelForQuestion(q)];
    $$("[data-focus-position]").forEach((el) => { el.textContent = `Question ${index + 1} of ${total}`; });
    if (level) $$("[data-focus-level]").forEach((el) => { el.textContent = `Level ${level.id}: ${level.name}`; });
  }
  const meta = $(`[data-step-meta="readiness"]`);
  if (meta) meta.textContent = `${answered}/${total}`;
}

function rwExplainHtml(qid) {
  const ex = RW.explanations[qid];
  if (!ex) return "";
  return `<div class="rw-explain">
    <div class="rw-explain-head" data-no-reveal><b>In plain English</b>
      <button type="button" class="btn sm ghost" data-close-explain="${esc(qid)}" aria-label="Hide explanation">✕</button></div>
    <p>${rwText(ex.explanation)}</p>
    <div class="rw-example"><b data-no-reveal>Practical example</b><span>${rwText(ex.example)}</span></div>
  </div>`;
}

function rwRefreshQuestion(qid) {
  const body = $("#rw-body");
  if (!body) return;
  const q = rwQuestion(qid);
  if (!q || q.id !== rwCurrentQuestion()?.id) return;
  rwRenderReadiness(body);
  rwUpdateReadinessChrome();
}

function rwFocusJumpHtml(questions, answered) {
  const levels = RW.schema.readiness_levels || [];
  return `<details class="focus-jump" ${RW.readinessJump ? "open" : ""}>
    <summary><span>All questions</span><span class="jump-progress">${answered}/${questions.length}</span></summary>
    <div class="jump-panel">
      ${levels.map((level) => `<div class="jump-group">
        <div class="jump-title">Level ${esc(level.id)} · ${esc(level.short_name || level.name)}</div>
        ${level.questions.map((question) => {
          const index = questions.findIndex((item) => item.id === question.id);
          const done = rwResp(question.id).score != null;
          const current = index === RW.readinessIndex;
          return `<button type="button" class="jump-row ${current ? "current" : ""} ${done ? "done" : ""}" data-jump-index="${index}">
            <span class="jump-id">${esc(question.id)}</span>
            <span class="jump-text">${esc(question.question)}</span>
            <span class="jump-state" aria-hidden="true">${current ? "•" : done ? "✓" : ""}</span>
          </button>`;
        }).join("")}
      </div>`).join("")}
    </div>
  </details>`;
}

function rwRenderReadiness(body) {
  // Any reveal aimed at the previous render is cancelled (and unwrapped)
  // before the fresh, static markup replaces it.
  cancelAllAiReveals();
  const questions = rwQuestions();
  if (!questions.length) {
    body.innerHTML = `<div class="card empty">No readiness questions were found.</div>`;
    return;
  }
  const q = rwCurrentQuestion();
  const index = questions.findIndex((item) => item.id === q.id);
  const levelIndex = rwLevelForQuestion(q);
  if (levelIndex >= 0) RW.level = levelIndex;
  const level = (RW.schema.readiness_levels || [])[levelIndex] || {};
  const total = questions.length;
  const answered = rwAnswered();
  const percent = total ? Math.round((answered / total) * 100) : 0;
  const rec = rwResp(q.id);
  const score = rec.score;
  const minimum = rwMin(q);
  const priority = q.pre_pilot_priority || "Low";
  const noteOpen = rwNoteVisible(q.id);
  const hasNote = Boolean(String(rec.notes || "").trim());
  const noteLabel = noteOpen ? "Hide note" : hasNote ? "Show note" : "+ Add note";
  const isLast = index === total - 1;
  const targetHint = minimum == null
    ? `No ${esc(rwStageLabel())} minimum`
    : `Target for ${esc(rwStageLabel())}: ${minimum}+`;

  body.innerHTML = `<div class="focus-shell">
    <header class="focus-head">
      <div class="focus-head-row">
        <span class="focus-kicker">AI Readiness</span>
        ${rwFocusJumpHtml(questions, answered)}
      </div>
      <div class="focus-progress-copy">
        <span data-focus-position>Question ${index + 1} of ${total}</span>
        <span class="focus-sep" aria-hidden="true">·</span>
        <span data-focus-level>Level ${esc(level.id || "")}: ${esc(level.name || "")}</span>
        <span class="spacer"></span>
        <span class="focus-answered" data-rw-readiness-count>${answered} of ${total} answered</span>
      </div>
      <div class="focus-bar" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100" aria-label="Readiness progress">
        <i data-rw-readiness-bar style="width:${percent}%"></i>
      </div>
    </header>

    <section class="focus-card" id="rwq-${esc(q.id)}" data-q="${esc(q.id)}">
      <div class="focus-question-head">
        <span class="focus-qid">${esc(q.id)}</span>
        <h2>${esc(q.question)}</h2>
        <div class="focus-qmeta">
          ${priority === "High" ? `<span class="priority-flag">High priority</span>` : ""}
          <span class="target-hint ${minimum == null ? "quiet" : ""}">${targetHint}</span>
        </div>
      </div>
      <div class="focus-options" id="focus-options" role="radiogroup" aria-label="Score for question ${esc(q.id)}">
        ${(q.options || []).map((option, optionIndex) => {
          const parsed = rwOption(option, optionIndex);
          const on = Number(score) === parsed.score;
          return `<button type="button" class="focus-option ${on ? "selected" : ""}" data-score="${parsed.score}" role="radio" aria-checked="${on}">
            <span class="keycap" aria-hidden="true">${parsed.score}</span>
            <span class="focus-option-text">${esc(parsed.text)}</span>
            <span class="focus-tick" aria-hidden="true">${on ? "✓" : ""}</span>
          </button>`;
        }).join("")}
      </div>
      <div class="focus-utility no-print">
        <button type="button" class="quiet-action" data-explain="${esc(q.id)}">Explain with AI</button>
        <button type="button" class="quiet-action" data-note-toggle="${esc(q.id)}" aria-expanded="${noteOpen}" aria-controls="rw-note-${esc(q.id)}">${noteLabel}</button>
      </div>
      <div class="rw-explain-wrap">${RW.explanations[q.id] ? rwExplainHtml(q.id) : ""}</div>
      <div class="focus-note" id="rw-note-${esc(q.id)}" data-note-panel="${esc(q.id)}"${noteOpen ? "" : " hidden"}>
        <label class="field" for="rw-notes-${esc(q.id)}">Consultant note</label>
        <textarea class="textarea" id="rw-notes-${esc(q.id)}" rows="3" data-notes="${esc(q.id)}" placeholder="Evidence, caveats or follow-up actions…">${esc(rec.notes)}</textarea>
        <span class="focus-note-hint">Saved automatically. Only you can see this note.</span>
      </div>
    </section>

    <div class="focus-nav no-print">
      <button type="button" class="btn" id="rw-focus-prev">← Back</button>
      <span class="focus-nav-hint">Press 1–5 to choose an answer</span>
      <span class="spacer"></span>
      <button type="button" class="btn primary" id="rw-focus-next">${isLast ? "Continue to development" : "Next →"}</button>
    </div>
  </div>`;

  rwBindReadinessEvents();
}

function rwGoToQuestion(index) {
  cancelReadinessAiWork();
  rwFlushAll();
  const questions = rwQuestions();
  RW.readinessIndex = Math.max(0, Math.min(questions.length - 1, index));
  const body = $("#rw-body");
  if (body) rwRenderReadiness(body);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function rwBindReadinessEvents() {
  const root = $("#rw-body");
  if (!root) return;
  root.querySelector(".focus-jump")?.addEventListener("toggle", (event) => {
    RW.readinessJump = event.currentTarget.open;
  });
  // Delegated root listeners persist across innerHTML refreshes; bind once.
  if (root.dataset.rwBound === "1") return;
  root.dataset.rwBound = "1";
  root.addEventListener("click", (e) => {
    const option = e.target.closest("[data-score]");
    if (option) {
      const card = option.closest(".focus-card");
      rwSetScore(card.dataset.q, Number(option.dataset.score));
      return;
    }
    const jump = e.target.closest("[data-jump-index]");
    if (jump) {
      RW.readinessJump = false;
      rwGoToQuestion(Number(jump.dataset.jumpIndex));
      return;
    }
    const noteToggle = e.target.closest("[data-note-toggle]");
    if (noteToggle) {
      const qid = noteToggle.dataset.noteToggle;
      const nextOpen = !rwNoteVisible(qid);
      RW.noteOpen.set(qid, nextOpen);
      const card = noteToggle.closest(".focus-card") || document.getElementById(`rwq-${qid}`);
      const panel = card ? $(".focus-note", card) : null;
      const textarea = panel ? $("textarea[data-notes]", panel) : null;
      if (panel) panel.hidden = !nextOpen;
      noteToggle.setAttribute("aria-expanded", String(nextOpen));
      noteToggle.textContent = nextOpen ? "Hide note" : rwNoteHasText(qid) ? "Show note" : "+ Add note";
      if (nextOpen) {
        textarea?.focus();
      } else {
        // Flush pending edits without re-rendering, so the click that hid
        // the panel is never lost to a blur/change redraw.
        rwFlush(`rnotes:${RW.id}:${qid}`);
        if (textarea && document.activeElement === textarea) textarea.blur();
      }
      return;
    }
    const explain = e.target.closest("[data-explain]");
    if (explain) { void rwExplain(explain.dataset.explain); return; }
    const close = e.target.closest("[data-close-explain]");
    if (close) {
      const wrap = close.closest(".rw-explain-wrap");
      if (wrap) { cancelAiReveal(wrap); wrap.innerHTML = ""; }
      return;
    }
    if (e.target.closest("#rw-focus-prev")) {
      if (RW.readinessIndex === 0) {
        rwFlushAll();
        go(`readiness/${RW.id}?step=setup`);
      } else {
        rwGoToQuestion(RW.readinessIndex - 1);
      }
      return;
    }
    if (e.target.closest("#rw-focus-next")) {
      rwFlushAll();
      if (RW.readinessIndex >= rwQuestions().length - 1) go(`readiness/${RW.id}?step=development`);
      else rwGoToQuestion(RW.readinessIndex + 1);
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
  if (RW.explainPending.has(qid)) return;
  if (RW.explanations[qid]) {
    box.innerHTML = rwExplainHtml(qid);
    await revealWordsSmoothly(box, { cached: true });
    return;
  }
  const id = RW.id;
  try { RW.explainController?.abort(); } catch { /* already settled */ }
  const controller = trackAiController(makeAiAbortController());
  RW.explainController = controller;
  RW.explainPending.add(qid);
  // A SQLite-cached explanation answers almost instantly, so only show the
  // shimmer after a short beat: cached replies never flash a skeleton.
  const shimmerTimer = setTimeout(() => {
    const fresh = document.getElementById(`rwq-${qid}`)?.querySelector(".rw-explain-wrap");
    if (fresh && RW.id === id) fresh.innerHTML = `<div class="rw-explain">${aiShimmerHtml()}</div>`;
  }, 220);
  const showError = (e) => {
    const fresh = document.getElementById(`rwq-${qid}`)?.querySelector(".rw-explain-wrap");
    if (fresh) fresh.innerHTML = `<div class="rw-explain error">
      <div><b>${e.status === 503 ? "Local AI is offline" : "Could not get an explanation"}</b>
        <p>${esc(e.message)}</p><p class="small">You can keep scoring manually. Nothing is blocked.</p></div>
      <button type="button" class="btn sm" data-explain="${esc(qid)}">Try again</button></div>`;
  };
  try {
    const r = await api(`/api/readiness/${id}/explain`, {
      method: "POST", body: { question_id: qid }, signal: controller.signal,
    });
    clearTimeout(shimmerTimer);
    if (RW.id !== id) return;
    RW.explanations[qid] = {
      question_id: qid, explanation: r.explanation || "", example: r.example || "",
      cached: Boolean(r.cached),
    };
    const fresh = document.getElementById(`rwq-${qid}`)?.querySelector(".rw-explain-wrap");
    if (!fresh) return;
    fresh.innerHTML = rwExplainHtml(qid);
    await revealWordsSmoothly(fresh, { cached: Boolean(r.cached) });
  } catch (e) {
    clearTimeout(shimmerTimer);
    if (e && e.name === "AbortError") return;
    if (RW.id !== id) return;
    showError(e);
  } finally {
    clearTimeout(shimmerTimer);
    RW.explainPending.delete(qid);
    if (RW.explainController === controller) RW.explainController = null;
    untrackAiController(controller);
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
  const [bucket] = rwDevBadge(q);
  const open = RW.devOpen.has(q.id);
  const detailId = `rwd-detail-${String(q.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const filled = Boolean(String(rec.owner || "").trim() || String(rec.response_text || "").trim());
  const tag = bucket === "must"
    ? `<span class="dev-tag must">Must-have before pilot</span>`
    : bucket === "later"
      ? `<span class="dev-tag">After pilot</span>`
      : `<span class="dev-tag">Around the pilot</span>`;
  return `<article class="dev-row ${open ? "open" : ""}" data-dq="${esc(q.id)}" id="rwd-${esc(q.id)}">
    <div class="dev-row-main">
      <button type="button" class="dev-open" data-dev-expand aria-expanded="${open}" aria-controls="${detailId}">
        <span class="dev-id">${esc(q.id)}</span>
        <span class="dev-copy">
          <span class="dev-question">${esc(q.question)}</span>
          <span class="dev-tags">${tag}<span class="dev-dot ${filled ? "" : "hidden"}" aria-label="Owner or evidence added" title="Owner or evidence added"></span></span>
        </span>
      </button>
      <div class="dev-status" role="group" aria-label="Status for ${esc(q.id)}">${rwDevStatusButtons(q.id)}</div>
      <button type="button" class="dev-chevron" data-dev-expand aria-expanded="${open}" aria-controls="${detailId}" aria-label="${open ? "Hide" : "Show"} owner and evidence for ${esc(q.id)}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </button>
    </div>
    <div class="dev-detail" id="${detailId}" ${open ? "" : "hidden"}>
      <div class="dev-field">
        <label class="field" for="rw-owner-${esc(q.id)}">Owner</label>
        <input class="input" id="rw-owner-${esc(q.id)}" data-owner="${esc(q.id)}" value="${esc(rec.owner)}" placeholder="Name or team">
      </div>
      <div class="dev-field">
        <label class="field" for="rw-devtext-${esc(q.id)}">Evidence / response</label>
        <textarea class="textarea" id="rw-devtext-${esc(q.id)}" rows="3" data-devtext="${esc(q.id)}" placeholder="What exists today, and what still needs to be done?">${esc(rec.response_text)}</textarea>
      </div>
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
  const filter = RW_DEV_FILTERS.some(([key]) => key === RW.devFilter) ? RW.devFilter : "must";
  const visible = filter === "all" ? all : all.filter((q) => rwDevBucket(q) === filter);
  const groups = (RW.schema.development_foundations || []).map((foundation) => ({
    foundation,
    questions: foundation.questions.filter((q) => visible.some((item) => item.id === q.id)),
  })).filter((group) => group.questions.length);

  body.innerHTML = `<div class="dev-shell">
    <header class="dev-head">
      <div class="dev-head-copy">
        <span class="focus-kicker">Development</span>
        <h1>What needs to be in place</h1>
        <p>Work through the checklist foundation by foundation. Statuses save as you go.</p>
      </div>
      <div class="dev-progress">
        <span class="dev-progress-value" data-rw-dev-pct>${percent}%</span>
        <span class="dev-progress-label" data-rw-dev-count>${done} of ${total} complete or N/A</span>
        <div class="focus-bar"><i data-rw-dev-bar style="width:${percent}%"></i></div>
      </div>
    </header>
    <div class="dev-toolbar">
      <div class="segmented" role="group" aria-label="Filter development questions">
        ${RW_DEV_FILTERS.map(([key, label]) => `<button type="button" class="seg-btn ${filter === key ? "active" : ""}" data-dev-filter="${key}" aria-pressed="${filter === key}">${esc(label)} <span class="seg-count">${filterCounts[key]}</span></button>`).join("")}
      </div>
      <div class="dev-counts" aria-label="Status totals">
        <span class="dev-count" data-rw-dev-tag="complete" data-rw-dev-label="complete">${counts.complete} complete</span>
        <span class="dev-count" data-rw-dev-tag="in_progress" data-rw-dev-label="in progress">${counts.in_progress} in progress</span>
        <span class="dev-count" data-rw-dev-tag="not_started" data-rw-dev-label="not started">${counts.not_started} not started</span>
        <span class="dev-count" data-rw-dev-tag="na" data-rw-dev-label="N/A">${counts.na} N/A</span>
      </div>
    </div>
    <div class="dev-list" id="rw-dev-list">
      ${groups.length ? groups.map(({ foundation, questions }) => {
        const groupDone = questions.filter((q) => ["complete", "na"].includes(rwDev(q.id).status)).length;
        return `<section class="dev-group">
          <header class="dev-group-head">
            <div><span class="dev-group-id">${esc(foundation.id)}</span><h2>${esc(foundation.name)}</h2></div>
            <span class="dev-group-count">${groupDone}/${questions.length} done</span>
          </header>
          <div class="dev-rows">${questions.map(rwDevCard).join("")}</div>
        </section>`;
      }).join("") : `<div class="card empty">No development questions match this filter.</div>`}
    </div>
  </div>`;
  $$("[data-dev-filter]", body).forEach((btn) => btn.onclick = () => {
    rwFlushAll();
    RW.devFilter = btn.dataset.devFilter;
    rwRenderDevelopment(body);
  });
  rwBindDevelopmentEvents();
}

function rwPaintDevIndicator(qid) {
  const row = document.getElementById(`rwd-${qid}`);
  if (!row) return;
  const rec = rwDev(qid);
  const filled = Boolean(String(rec.owner || "").trim() || String(rec.response_text || "").trim());
  row.querySelector(".dev-dot")?.classList.toggle("hidden", !filled);
}

function rwToggleDevDetail(row) {
  const qid = row.dataset.dq;
  const detail = $(".dev-detail", row);
  const open = !detail.hidden;
  detail.hidden = open;
  row.classList.toggle("open", !open);
  if (open) RW.devOpen.delete(qid);
  else RW.devOpen.add(qid);
  $$("[data-dev-expand]", row).forEach((btn) => btn.setAttribute("aria-expanded", String(!open)));
}

function rwBindDevelopmentEvents() {
  const root = $("#rw-dev-list");
  if (!root) return;
  root.addEventListener("click", (e) => {
    const statusBtn = e.target.closest("[data-dev-status]");
    if (statusBtn) {
      const card = statusBtn.closest("[data-dq]");
      rwSetDevStatus(card.dataset.dq, statusBtn.dataset.devStatus);
      return;
    }
    const expand = e.target.closest("[data-dev-expand]");
    if (expand) {
      const row = expand.closest("[data-dq]");
      if (row) rwToggleDevDetail(row);
    }
  });
  root.addEventListener("input", (e) => {
    const owner = e.target.closest("[data-owner]");
    const text = e.target.closest("[data-devtext]");
    if (!owner && !text) return;
    const qid = (owner || text).dataset.owner || (owner || text).dataset.devtext;
    const rec = rwDev(qid), id = RW.id;
    if (owner) rec.owner = owner.value;
    if (text) rec.response_text = text.value;
    rwPaintDevIndicator(qid);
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

function rwLevelTarget(level) {
  const source = (RW.schema.readiness_levels || []).find((item) => item.id === level.id);
  const minimums = (source?.questions || []).map((q) => rwMin(q)).filter((value) => value != null);
  const average = minimums.length
    ? minimums.reduce((sum, value) => sum + Number(value), 0) / minimums.length
    : 0;
  return { average, percent: Math.round(average / 5 * 100) };
}

function rwOnTrackGroups() {
  const readiness = rwQuestions().map((q) => {
    const score = rwResp(q.id).score;
    if (score == null) return null;
    const minimum = rwMin(q);
    if (minimum != null && Number(score) < Number(minimum)) return null;
    return {
      id: q.id,
      title: q.question,
      detail: minimum == null ? `${score}/5 · no stage minimum` : `${score}/5 · meets ${minimum}+`,
      group: q.level_name || "Readiness",
    };
  }).filter(Boolean);
  const development = rwDevelopment().map((q) => {
    const status = rwDev(q.id).status;
    if (!["complete", "na"].includes(status)) return null;
    return {
      id: q.id,
      title: q.question,
      detail: status === "na" ? "Not applicable" : "Complete",
      group: q.foundation_name || "Development",
    };
  }).filter(Boolean);
  return { readiness, development, total: readiness.length + development.length };
}

function rwSummaryVerdict(summary) {
  const stage = summary.stage_label;
  if (summary.verdict === "ready") {
    return {
      status: "ready",
      statusLabel: "Ready",
      headline: `Ready for ${stage} — nothing is blocking you.`,
      line: "Every minimum standard and must-have item for this stage is covered. This assessment is ready to share.",
    };
  }
  if (summary.verdict === "gaps_to_close") {
    const count = summary.readiness.failed;
    return {
      status: "attention",
      statusLabel: "Needs Attention",
      headline: `Almost ready for ${stage} — ${count} readiness item${count === 1 ? "" : "s"} below target.`,
      line: "The must-have items are covered. Close the remaining standards below, then re-check the summary.",
    };
  }
  const count = (summary.counts?.critical || 0) + (summary.counts?.development || 0);
  return {
    status: "action",
    statusLabel: "Action Required",
    headline: `Not ready for ${stage} yet — ${count} priority item${count === 1 ? "" : "s"} to close.`,
    line: "These are the items most likely to slow a pilot down. Resolve them first, then return to this summary.",
  };
}

function rwOnTrackRow(item) {
  return `<div class="ontrack-row">
    <span class="ontrack-id">${esc(item.id)}</span>
    <span class="ontrack-copy"><b>${esc(item.title)}</b><small>${esc(item.group)} · ${esc(item.detail)}</small></span>
    <span class="status-pill ready">Ready</span>
  </div>`;
}

function rwExceptionRow(item, group) {
  const isBlocking = group === "critical" || group === "development";
  return `<article class="exception-row">
    <span class="exception-id">${esc(item.question_id)}</span>
    <div class="exception-copy">
      <h3>${esc(item.title)}</h3>
      <p>${esc(item.detail)}${item.owner ? ` · Owner: ${esc(item.owner)}` : ""}</p>
    </div>
    <span class="status-pill ${isBlocking ? "action" : "attention"}">${isBlocking ? "Action Required" : "Needs Attention"}</span>
    <button type="button" class="quiet-action" data-open-exception="${esc(item.type)}" data-exception-id="${esc(item.question_id)}">Review</button>
  </article>`;
}

function rwDrawSummary(body, summary) {
  cancelAllAiReveals();
  const a = RW.data.assessment;
  const groups = summary.action_groups || {};
  const actions = summary.actions || [];
  const noActions = actions.length === 0;
  const verdict = rwSummaryVerdict(summary);
  const onTrack = rwOnTrackGroups();
  const exceptionGroups = [
    ["critical", "High-priority gaps", groups.critical || []],
    ["readiness", "Other readiness gaps", groups.readiness || []],
    ["development", "Required before pilot", groups.development || []],
  ].filter(([, , items]) => items.length);

  body.innerHTML = `
    <div class="rw-print-only rw-print-summary-head">
      <div><b>Overall verdict</b><span>${esc(summary.verdict_label)}</span></div>
      <div><b>Target stage</b><span>${esc(summary.stage_label)}</span></div>
      <div><b>Readiness thresholds</b><span>${summary.readiness.passed}/${summary.readiness.required} met</span></div>
      <div><b>Required before pilot</b><span>${summary.development.required_complete}/${summary.development.required_total} complete</span></div>
    </div>

    <div class="summary-shell">
      <section class="verdict-hero ${verdict.status}">
        <div class="verdict-main">
          <span class="verdict-eyebrow">Verdict · ${esc(summary.stage_label)}</span>
          <h1>${esc(verdict.headline)}</h1>
          <p>${esc(verdict.line)}</p>
          <div class="verdict-meta">
            <span class="status-pill ${verdict.status}">${verdict.statusLabel}</span>
            <span>${summary.readiness.passed}/${summary.readiness.required} thresholds met</span>
            <span>${summary.development.required_complete}/${summary.development.required_total} must-haves complete</span>
          </div>
        </div>
        <div class="verdict-stat" aria-label="Thresholds met">
          <b>${summary.readiness.passed}<small>/${summary.readiness.required}</small></b>
          <span>thresholds met</span>
        </div>
      </section>

      <div class="summary-actions no-print">
        <button class="btn primary" id="rw-open-client">${icons.open} Open Client Page</button>
        <a class="btn" data-rw-export href="/api/readiness/${RW.id}/export/xlsx" download>${icons.dl} Export Excel</a>
        <button class="btn" id="rw-print-bottom" type="button">Print PDF</button>
        <button class="btn" id="rw-plan-btn" type="button" data-busy="Drafting locally…" ${noActions ? "disabled" : ""}>Draft Action Plan</button>
        <span class="spacer"></span>
        ${a.client_review_status === "completed" ? `<button class="btn" id="rw-view-client-review" type="button">View client comments</button>` : ""}
      </div>
      <div class="summary-client-line no-print">
        <span id="rw-client-status">${rwClientStatusHtml(a)}</span>
        <button type="button" class="quiet-action" id="rw-copy-client">Copy client link</button>
      </div>

      <section class="summary-section">
        <div class="summary-section-head">
          <div><h2>Readiness by level</h2><p>Average score out of 5. The marker shows the ${esc(summary.stage_label)} target.</p></div>
          <span class="status-pill neutral">${esc(summary.stage_label)}</span>
        </div>
        <div class="readiness-bars">
          ${(summary.levels || []).map((level) => {
            const target = rwLevelTarget(level);
            const percent = Math.max(0, Math.min(100, Number(level.average_percent) || 0));
            return `<div class="readiness-bar-row">
              <div class="readiness-bar-label"><b>${esc(level.short_name)}</b><span>${Number(level.average || 0).toFixed(1)}<small>/5</small></span></div>
              <div class="readiness-bar-track" title="${esc(level.short_name)}: ${Number(level.average || 0).toFixed(1)} out of 5; target ${target.average.toFixed(1)}">
                <i style="width:${percent}%"></i>
                <span class="target-marker" style="left:${Math.max(0, Math.min(99, target.percent))}%" aria-hidden="true"></span>
              </div>
              <div class="readiness-bar-target">Target ${target.average.toFixed(1)}</div>
            </div>`;
          }).join("")}
        </div>
      </section>

      <section class="summary-section exceptions-section" id="rw-exceptions">
        <div class="summary-section-head">
          <div><h2>Needs attention first</h2><p>Failed thresholds and must-have blockers, in the order we would tackle them.</p></div>
          ${actions.length ? `<span class="status-pill attention">${actions.length} open</span>` : ""}
        </div>
        ${noActions ? `<div class="summary-clear">
          <span class="summary-clear-mark" aria-hidden="true">✓</span>
          <div><h3>No gaps to close.</h3><p>Every threshold and required development item is covered for this stage.</p></div>
        </div>` : exceptionGroups.map(([key, label, items]) => `<div class="exception-group">
          <div class="exception-group-head"><h3>${esc(label)}</h3><span>${items.length}</span></div>
          ${items.map((item) => rwExceptionRow(item, key)).join("")}
        </div>`).join("")}
      </section>

      <details class="ontrack" ${onTrack.total ? "" : "open"}>
        <summary>
          <span><b>On track</b> <span class="ontrack-count">(${onTrack.total} item${onTrack.total === 1 ? "" : "s"})</span></span>
          <small>Passing thresholds and completed development items</small>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </summary>
        <div class="ontrack-body">
          ${onTrack.readiness.length ? `<div class="ontrack-group"><h3>Readiness</h3>${onTrack.readiness.map(rwOnTrackRow).join("")}</div>` : ""}
          ${onTrack.development.length ? `<div class="ontrack-group"><h3>Development</h3>${onTrack.development.map(rwOnTrackRow).join("")}</div>` : ""}
          ${onTrack.total ? "" : `<p class="muted">Nothing is on track yet. Answer the readiness questions and update the development checklist.</p>`}
        </div>
      </details>

      <section class="summary-plan no-print" id="rw-plan-panel">
        <div class="summary-section-head">
          <div><h2>30–60–90 day action plan</h2><p>Optional. Local AI drafts a calm remediation sequence from the open items only.</p></div>
          <span class="status-pill neutral">Optional</span>
        </div>
        <div id="rw-plan-out">${rwPlanHtml() || `<p class="muted">Use <b>Draft Action Plan</b> above to sequence the open items into a 30–60–90 day plan.</p>`}</div>
      </section>

      <footer class="summary-foot no-print">
        <a class="quiet-action" href="#readiness">← Back to Readiness</a>
        <span class="save-state" id="rw-save"><i></i>All changes saved</span>
        <span class="spacer"></span>
        ${summary.assessment_status === "complete"
          ? `<span class="status-pill ready">Assessment complete</span><button class="quiet-action" id="rw-reopen" type="button">Reopen assessment</button>`
          : `<button class="quiet-action" id="rw-complete" type="button">Mark assessment complete</button>`}
      </footer>
    </div>`;

  $("#rw-print-bottom").onclick = () => window.print();
  rwBindExport(body);
  $("#rw-open-client").onclick = (e) => rwOpenClientPage(RW.id, e.currentTarget);
  $("#rw-copy-client").onclick = (e) => rwCopyClientLink(RW.id, e.currentTarget);
  const viewClientReview = $("#rw-view-client-review");
  if (viewClientReview) viewClientReview.onclick = () => go(`review/${RW.id}`);
  const planBtn = $("#rw-plan-btn");
  if (planBtn && !noActions) planBtn.onclick = (e) => {
    $("#rw-plan-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
    rwDraftPlan(e.currentTarget);
  };
  const retry = $("#rw-plan-retry");
  if (retry) retry.onclick = () => rwDraftPlan(retry);
  $$("[data-open-exception]", body).forEach((button) => {
    button.onclick = () => {
      const type = button.dataset.openException;
      const qid = button.dataset.exceptionId;
      rwFlushAll();
      if (type === "development") {
        RW.devOpen.add(qid);
        go(`readiness/${RW.id}?step=development`);
        setTimeout(() => {
          document.getElementById(`rwd-${qid}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
        }, 350);
      } else {
        go(`readiness/${RW.id}?step=readiness&q=${encodeURIComponent(qid)}`);
      }
    };
  });
  const complete = $("#rw-complete");
  if (complete) complete.onclick = (e) => rwSetAssessmentStatus("complete", e.currentTarget);
  const reopen = $("#rw-reopen");
  if (reopen) reopen.onclick = (e) => rwSetAssessmentStatus("in_progress", e.currentTarget);
}

async function rwDraftPlan(btn) {
  const id = RW.id;
  const out = $("#rw-plan-out");
  if (!out) return;
  try { RW.planController?.abort(); } catch { /* already settled */ }
  const controller = trackAiController(makeAiAbortController());
  RW.planController = controller;
  const planSeq = ++RW.planSeq;
  RW.planError = "";
  RW.plan = null;
  cancelAiReveal(out);
  out.innerHTML = aiShimmerHtml();
  await busy(btn, async () => {
    try {
      const r = await api(`/api/readiness/${id}/action-plan`, {
        method: "POST", signal: controller.signal,
      });
      if (RW.id !== id || RW.planSeq !== planSeq) return;
      const target = $("#rw-plan-out");
      if (!target) return;
      if (!r.plan) {
        RW.plan = null;
        target.innerHTML = `<div class="rw-inline-ok">${esc(r.message || "No gaps to plan.")}</div>`;
        return;
      }
      RW.plan = r.plan;
      target.innerHTML = rwPlanHtml();
      await revealWordsSmoothly(target);
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (RW.id !== id || RW.planSeq !== planSeq) return;
      RW.planError = e.status === 503
        ? "Local AI is offline. Start it in Local AI, or use the prioritised list above and try again later."
        : e.message;
      RW.plan = null;
      const target = $("#rw-plan-out");
      if (target) {
        target.innerHTML = rwPlanHtml();
        $("#rw-plan-retry")?.addEventListener("click", () => rwDraftPlan($("#rw-plan-retry")));
      }
    } finally {
      if (RW.planController === controller) RW.planController = null;
      untrackAiController(controller);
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

async function rwClientReviewView(id) {
  await rwSettleSaves();
  let data;
  try {
    data = await api(`/api/readiness/${id}/client-review`);
  } catch (e) {
    main.innerHTML = `<div class="view"><div class="card empty"><h2>Client review not found</h2>
      <p class="muted">${esc(e.message)}</p><a class="btn" href="#readiness?tab=completed">Back to Readiness</a></div></div>`;
    return;
  }
  const a = data.assessment;
  const summary = data.summary || {};
  const comments = data.comments || [];
  const commentMap = new Map(comments.map(
    (comment) => [`${comment.item_type}:${comment.item_id}`, comment]));
  const items = (data.items || []).map((item) => ({
    ...item,
    comment: commentMap.get(`${item.item_type}:${item.item_id}`) || null,
  }));
  const commentedItems = items.filter((item) => item.comment && String(item.comment.comment_text || "").trim());
  const general = comments.find((comment) => comment.item_type === "general");
  let showAll = false;

  main.innerHTML = `<div class="view rw-view rw-review-view">
    <div class="rw-crumb no-print"><a href="#readiness?tab=completed">← Back to Readiness</a></div>
    <div class="rw-review-head">
      <div style="min-width:0">
        <span class="rw-eyebrow">Client review &amp; comments</span>
        <h1>${esc(a.client_name || "Untitled client")}</h1>
        <p class="rw-title-meta">${esc(a.project_name || "Untitled project")} · <span class="tag">${esc(a.stage_label)}</span>
          <span class="tag ${a.client_review_status === "completed" ? "ok" : "warn"}">${esc(rwReviewLabel(a.client_review_status))}</span></p>
      </div>
      <div class="row wrap rw-review-head-actions no-print">
        <button class="btn" id="rw-review-back">Back to Readiness</button>
        <button class="btn primary" id="rw-review-reopen">Reopen / Edit assessment</button>
      </div>
    </div>
    <div class="rw-review-overview">
      <div><b>${esc(a.client_reviewer_name || "Name not provided")}</b><span>Client reviewer</span></div>
      <div><b>${esc(a.client_submitted_at ? fmtIso(a.client_submitted_at) : "Not submitted yet")}</b><span>Submitted</span></div>
      <div><b>${comments.length}</b><span>Comments saved</span></div>
      <div><b>${esc(summary.verdict_label || "—")}</b><span>Verdict</span></div>
      <div><b>${summary.readiness ? `${summary.readiness.passed}/${summary.readiness.required}` : "—"}</b><span>Thresholds met</span></div>
    </div>
    ${general ? `<section class="card rw-review-general">
      <div class="rw-eyebrow">Overall comment</div>
      <p class="rw-review-general-text">${esc(general.comment_text)}</p>
      <div class="rw-review-comment-author">${general.author_name ? `${esc(general.author_name)} · ` : ""}Updated ${esc(fmtIso(general.updated_at))}</div>
    </section>` : ""}
    <div class="rw-review-toolbar">
      <div class="seg" role="group" aria-label="Which items to show">
        <button type="button" class="on" data-review-filter="commented">Commented items <span class="rw-chip-count">${commentedItems.length}</span></button>
        <button type="button" data-review-filter="all">All items <span class="rw-chip-count">${items.length}</span></button>
      </div>
      <span class="muted small">${commentedItems.length ? "Every comment stays attached to its readiness or development item." : "No item comments were left. Use All items to review the assessment."}</span>
    </div>
    <div class="rw-review-list" id="rw-review-list"></div>
  </div>`;

  const draw = () => {
    const list = $("#rw-review-list");
    const visible = showAll ? items : commentedItems;
    if (!visible.length) {
      list.innerHTML = `<div class="card rw-review-empty"><b>No commented items to show.</b>
        <p class="muted small">${general ? "The client left an overall comment above, but no item-level comments." : "The client has not left item-level comments."}</p></div>`;
      return;
    }
    list.innerHTML = visible.map((item) => {
      const badgeClass = item.badge === "Ready" ? "pass"
        : item.badge === "Required Before Pilot" ? "dev-must" : "fail";
      const bucket = item.item_type === "readiness"
        ? esc(item.level_name || "Readiness")
        : esc(item.foundation_name || "Development");
      const score = item.item_type === "readiness"
        ? (item.score == null ? "Not yet assessed" : `${item.score}/5 · ${item.score_label}`)
        : item.status_label;
      const detail = item.item_type === "readiness"
        ? `Stage minimum ${item.minimum == null ? "none" : `${item.minimum}/5`}`
        : (item.required_before_pilot ? "Required before pilot" : "Lower priority");
      const comment = item.comment;
      return `<article class="rw-review-item">
        <div class="rw-review-item-head">
          <div class="rw-review-item-title">
            <span class="rw-qnum">${esc(item.item_id)}</span>
            <div>
              <h3>${esc(item.title)}</h3>
              <div class="rw-review-item-meta"><span>${bucket}</span><span>${esc(score)}</span><span>${esc(detail)}</span></div>
            </div>
          </div>
          <span class="rw-badge ${badgeClass}">${esc(item.badge)}</span>
        </div>
        ${comment ? `<div class="rw-review-comment">${esc(comment.comment_text)}</div>
          <div class="rw-review-comment-author">${comment.author_name ? `${esc(comment.author_name)} · ` : ""}Updated ${esc(fmtIso(comment.updated_at))}</div>`
          : `<div class="rw-review-comment empty">No comment on this item.</div>`}
      </article>`;
    }).join("");
  };

  $$("[data-review-filter]").forEach((button) => {
    button.onclick = () => {
      showAll = button.dataset.reviewFilter === "all";
      $$("[data-review-filter]").forEach((b) => b.classList.toggle("on", b === button));
      draw();
    };
  });
  $("#rw-review-back").onclick = () => go("readiness?tab=completed");
  $("#rw-review-reopen").onclick = (e) => busy(e.currentTarget, async () => {
    try {
      await api(`/api/readiness/${id}`, { method: "PATCH", body: { status: "in_progress" } });
      toast("Job reopened for editing. The client review stays saved.", "ok");
      go(`readiness/${id}?step=readiness`);
    } catch (err) { toast(esc(err.message), "bad"); }
  });
  draw();
}

routes.readiness = async (id, params) => {
  if (!id) return rwDashboard(params);
  if (id === "new") return rwSetupNew();
  const numeric = Number(String(id).split("/")[0]);
  if (!Number.isInteger(numeric) || numeric <= 0) return rwDashboard(params);
  return rwAssessment(numeric, params);
};

routes.review = async (id) => {
  const numeric = Number(String(id).split("/")[0]);
  if (!Number.isInteger(numeric) || numeric <= 0) return rwDashboard();
  return rwClientReviewView(numeric);
};

/* ============================================================ search */
const SEARCH_TYPES = [["all", "All types"], ["docx", "Word"], ["xlsx", "Excel"], ["pdf", "PDF"]];
const searchHref = (q, ext = "all") => `files?q=${encodeURIComponent(q)}${ext && ext !== "all" ? `&ext=${encodeURIComponent(ext)}` : ""}`;

routes.search = async (_, params) => routes.files(null, params);

/* ============================================================ ask */
const chatLog = [];
let askSeq = 0;
let activeAskController = null;
let activeAskRevealContainer = null;
routes.ask = async (_, params) => {
  const docs = await api("/api/documents");
  main.innerHTML = `<div class="view ask-view">
    <header class="page-head">
      <div>
        <div class="breadcrumb"><a href="#files">Documents</a> <span aria-hidden="true">/</span> Ask</div>
        <h1>Ask</h1>
        <p>Answers come only from your indexed documents, with citations. Everything runs on this PC.</p>
      </div>
      <label class="ask-scope"><span>Search scope</span>
        <select class="select" id="ask-scope"><option value="">All documents</option>${docs.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select>
      </label>
    </header>
    <div class="ask-shell">
      <div class="ask-thread" id="chat" aria-live="polite"></div>
      <div class="ask-composer">
        <form class="ask-box" id="ask-form">
          <textarea id="ask-q" rows="2" placeholder="Ask a question about your documents…" aria-label="Ask a question about your documents"></textarea>
          <button class="btn primary" id="ask-send">Ask</button>
        </form>
        <div class="suggest">${["What is the fixed fee for the Example Water program?", "Which AI use cases are Ready to Scale?", "What does our policy say about PROTECTED data?", "When is D2 due for the Example City Council?"].map((s) => `<button type="button">${esc(s)}</button>`).join("")}</div>
      </div>
    </div>
  </div>`;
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
  // A new question supersedes any generation/reveal still in flight so two
  // answers can never collide in the chat.
  try { activeAskController?.abort(); } catch { /* already settled */ }
  if (activeAskRevealContainer) cancelAiReveal(activeAskRevealContainer);
  const controller = trackAiController(makeAiAbortController());
  activeAskController = controller;
  const mySeq = ++askSeq;
  const qHtml = `<div class="ask-entry"><span class="ask-q-label">Question</span><p class="ask-q-text">${esc(q)}</p></div>`;
  chat.insertAdjacentHTML("beforeend", qHtml); chatLog.push(qHtml);
  const pending = document.createElement("div");
  pending.className = "ask-entry ask-answer"; pending.innerHTML = aiShimmerHtml("Searching indexed documents...");
  chat.appendChild(pending); chat.scrollTop = chat.scrollHeight;
  const body = { question: q, doc_id: docId ? Number(docId) : null };
  let logPushed = false;
  const pushLog = () => {
    if (!logPushed) { logPushed = true; chatLog.push(pending.outerHTML); }
  };
  const fadeCitations = () => {
    pending.querySelectorAll(".ai-citations").forEach((el) => el.classList.add("ai-fade-in"));
  };
  try {
    const r = await api("/api/ask", { method: "POST", body, signal: controller.signal });
    if (mySeq !== askSeq) {
      // Superseded while generating: keep the finished answer on its own
      // entry (unrevealed) and leave the newer question untouched.
      pending.innerHTML = renderAnswer(r);
      fadeCitations();
      pushLog();
      return;
    }
    pending.innerHTML = renderAnswer(r);
    const answerEl = pending.querySelector(".answer");
    if (r.ai && r.answer && answerEl) {
      activeAskRevealContainer = answerEl;
      await revealWordsSmoothly(answerEl);
      if (activeAskRevealContainer === answerEl) activeAskRevealContainer = null;
    }
    fadeCitations();
  } catch (e) {
    if (e && e.name === "AbortError") {
      if (pending.isConnected) {
        pending.innerHTML = `<span class="muted small">This question was replaced by a newer one.</span>`;
        pushLog();
      }
      return;
    }
    pending.innerHTML = `<b>Could not answer.</b> ${esc(e.message)}`;
  } finally {
    if (activeAskController === controller) activeAskController = null;
    untrackAiController(controller);
  }
  pushLog();
  if (pending.isConnected) chat.scrollTop = chat.scrollHeight;
}

function renderAnswer(r) {
  const cited = new Set(r.citations || []);
  let head;
  if (r.ai && r.answer) {
    const txt = esc(r.answer).replace(/\[(\d+)\]/g, (m, n) => `<span class="cite" data-n="${n}">${n}</span>`);
    head = `<div class="answer">${txt}</div>${cited.size ? `<div class="row ai-citations" style="margin-top:8px">${[...cited].map((n) => `<span class="cite" data-n="${n}">${n}</span>`).join("")}<span class="muted small">confidence: ${esc(r.confidence || "–")}</span></div>` : ""}`;
  } else if (r.error) {
    head = `<div class="row" style="align-items:flex-start"><span class="tag warn">Local AI offline</span><span class="muted small">${esc(r.error)}</span></div><p style="margin:8px 0 0">Here are the most relevant passages found by local search:</p>`;
  } else if (!r.ai && !(r.sources || []).length) {
    head = `<div class="ask-empty"><h2>Nothing relevant found.</h2><p>No passages in the indexed documents match that question. Try different words, or check the indexed folders.</p><a class="btn" href="#files">Check indexed documents</a></div>`;
  } else head = `<div class="answer">${esc(r.answer)}</div>`;
  const src = (r.sources || []).map((s, i) => `<div class="source ${cited.has(i + 1) ? "cited" : ""}" data-doc="${s.doc_id}" data-loc="${esc(s.locator)}" data-src="${i + 1}" tabindex="0" role="button" aria-label="Open source ${esc(s.name)}">
      <div class="row"><span class="cite">${i + 1}</span><b class="source-name">${esc(s.name)}</b><span class="muted small">${esc(s.label || s.locator)}</span></div>
      <div class="muted small" style="margin-top:4px">${highlight(s.snippet || s.content.slice(0, 200))}</div></div>`).join("");
  return head + (src ? `<div class="sources ai-citations"><div class="sources-label">Sources</div>${src}</div>` : "");
}

function bindCitations(root) {
  root.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const s = e.target.closest?.(".source");
    if (s) { e.preventDefault(); go(`doc/${s.dataset.doc}?loc=${encodeURIComponent(s.dataset.loc)}`); }
  });
  root.addEventListener("click", (e) => {
    const s = e.target.closest(".source");
    if (s) { go(`doc/${s.dataset.doc}?loc=${encodeURIComponent(s.dataset.loc)}`); return; }
    const c = e.target.closest(".cite[data-n]");
    if (c) { const t = c.closest(".ask-entry")?.querySelector(`.source[data-src="${c.dataset.n}"]`); t?.scrollIntoView({ behavior: "smooth", block: "center" }); t?.animate([{ outline: "2px solid var(--accent-primary)" }, { outline: "2px solid transparent" }], 1400); }
  });
}

/* ============================================================ files */
/* Documents: browsable list with in-place preview pane (DESIGN.md §3.1).
   Typing filters live after a 150ms debounce without re-rendering the search
   box; clicking a row sets ?doc= in the hash and opens the preview beside the
   list — the full document view is only reached via "Open full document". */
function filesResultRow(r, selectedId) {
  return `<button type="button" class="search-result ${Number(selectedId) === r.doc_id ? "selected" : ""}" data-id="${r.doc_id}" data-loc="${esc(r.locator)}">
      ${fileIcon(r.ext.slice(1))}
      <span class="search-result-copy">
        <span class="search-result-title"><b>${esc(r.name)}</b><span class="result-locator">${esc(r.label || r.locator)}</span></span>
        <span class="snip">${highlight(r.snippet)}</span>
        <span class="result-path">${esc(r.rel_path)}</span>
      </span>
      <span class="row-arrow" aria-hidden="true">→</span>
    </button>`;
}
function filesDocRow(d, selectedId) {
  return `<div class="doc-row ${Number(selectedId) === d.id ? "selected" : ""}" data-id="${d.id}" tabindex="0" role="button" aria-label="Preview ${esc(d.name)}">
      ${fileIcon(d.ext.slice(1))}
      <div class="doc-row-copy"><b>${esc(d.name)}</b><span>${esc(folderOf(d.rel_path))} · ${fmtSize(d.size)} · modified ${ago(d.mtime)}</span></div>
      <span class="doc-type">${esc(d.ext.slice(1).toUpperCase())}</span>
      <button type="button" class="quiet-action" data-office>${icons.open} ${esc(openLabel(d.ext))}</button>
      <span class="row-arrow" aria-hidden="true">→</span>
    </div>`;
}
function filesEmptyHtml(kind, q) {
  if (kind === "no-match") return `<div class="empty-state compact">
      <span class="empty-icon" aria-hidden="true">${icons.doc}</span>
      <h2>No matches for “${esc(q)}”</h2>
      <p>Try a shorter phrase, or ask a question instead.</p>
      <button class="btn" type="button" id="empty-ask">Ask</button>
    </div>`;
  return `<div class="empty-state compact">
      <span class="empty-icon" aria-hidden="true">${icons.doc}</span>
      <h2>No documents yet</h2>
      <p>Add Word, Excel or PDF files to your workspace folder, then re-index.</p>
      <button class="btn" type="button" id="empty-reindex">Re-index now</button>
    </div>`;
}
function filesHash(q, extValue, docId, loc) {
  const p = new URLSearchParams();
  if (q) p.set("q", q);
  if (extValue && extValue !== "all") p.set("ext", extValue);
  if (docId) p.set("doc", docId);
  if (loc) p.set("loc", loc);
  const qs = p.toString();
  return `files${qs ? `?${qs}` : ""}`;
}
function bindFilesRows(root, q, extValue, previewId, loc) {
  $$(".search-result", root).forEach((row) => row.onclick = () => go(filesHash(q, extValue, row.dataset.id, row.dataset.loc)));
  $$(".doc-row", root).forEach((row) => {
    row.onclick = (e) => {
      if (e.target.closest("[data-office]")) return;
      go(filesHash(q, extValue, row.dataset.id));
    };
    row.onkeydown = (e) => {
      if (e.target !== row) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(filesHash(q, extValue, row.dataset.id)); }
    };
    const office = $("[data-office]", row);
    if (office) office.onclick = (e) => { e.stopPropagation(); openInOffice(row.dataset.id); };
  });
  const emptyAsk = $("#empty-ask", root);
  if (emptyAsk) emptyAsk.onclick = () => go(`ask?q=${encodeURIComponent(q)}`);
  const emptyReindex = $("#empty-reindex", root);
  if (emptyReindex) emptyReindex.onclick = (e) => reindexFiles(e.currentTarget, q, extValue, previewId, loc);
}
async function reindexFiles(btn, q, extValue, previewId, loc) {
  await busy(btn, async () => {
    await api("/api/reindex", { method: "POST" });
    await refreshHealth();
    toast("Index rebuilt", "ok");
    const box = $("#files-results");
    if (box) await renderFilesResults(box, $("#files-meta"), q || "", extValue || "all", previewId || null, loc || "");
  });
}
async function renderFilesResults(box, meta, q, extValue, previewId, loc) {
  let html = "", metaText = "";
  if (q) {
    const results = await api(`/api/search?q=${encodeURIComponent(q)}&ext=${encodeURIComponent(extValue)}`);
    metaText = `${results.length} result${results.length === 1 ? "" : "s"}`;
    html = results.length ? results.map((r) => filesResultRow(r, previewId)).join("") : filesEmptyHtml("no-match", q);
  } else {
    const docs = await api("/api/documents");
    const filtered = extValue === "all" ? docs : docs.filter((d) => d.ext.slice(1) === extValue);
    metaText = `${filtered.length} file${filtered.length === 1 ? "" : "s"} in this workspace`;
    html = filtered.length ? filtered.map((d) => filesDocRow(d, previewId)).join("") : filesEmptyHtml("no-docs", q);
  }
  box.innerHTML = html;
  if (meta) meta.textContent = metaText;
  bindFilesRows(box, q, extValue, previewId, loc);
}
let filesEscBound = false;
function bindFilesPreviewEsc() {
  if (filesEscBound) return;
  filesEscBound = true;
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    // Modals and the quick-search dialog handle Esc themselves.
    if (document.querySelector(".modal-back") || document.querySelector("dialog.quick-search[open]")) return;
    const raw = location.hash.slice(1);
    if (!raw.startsWith("files")) return;
    const params = new URLSearchParams(raw.split("?")[1] || "");
    if (!params.has("doc")) return;
    params.delete("doc");
    params.delete("loc");
    const qs = params.toString();
    go(qs ? `files?${qs}` : "files");
    setTimeout(() => $("#doc-search-input")?.focus(), 0);
  });
}
routes.files = async (_, params) => {
  bindFilesPreviewEsc();
  params = params || new URLSearchParams();
  const q = (params.get("q") || "").trim();
  const requestedExt = (params.get("ext") || "all").toLowerCase();
  let ext = SEARCH_TYPES.some(([value]) => value === requestedExt) ? requestedExt : "all";
  const previewId = params.get("doc") ? Number(params.get("doc")) : null;
  const loc = params.get("loc") || "";
  main.innerHTML = `<div class="view docs-view">
    <header class="page-head">
      <div>
        <div class="breadcrumb">Workspace <span aria-hidden="true">/</span> Documents</div>
        <h1>Documents</h1>
        <p>Search every Word paragraph, Excel row and PDF page, or ask a question across your files.</p>
      </div>
      <button class="btn" id="reindex" type="button">${icons.restore} Re-index</button>
    </header>
    <div class="docs-layout ${previewId ? "has-preview" : ""}">
      <div style="min-width:0">
        <form class="doc-search" id="doc-search-form" role="search">
          <span class="doc-search-icon" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          </span>
          <input class="input" id="doc-search-input" value="${esc(q)}" placeholder="Search for a client, a clause, a number…" autocomplete="off" aria-label="Search documents">
          <button type="button" class="quiet-action ${q ? "" : "hidden"}" id="doc-clear">Clear</button>
          <button class="btn primary" type="submit">Search</button>
          <button class="btn" type="button" id="doc-ask">Ask</button>
        </form>
        <div class="docs-toolbar">
          <div class="segmented" role="group" aria-label="Filter by file type">
            ${SEARCH_TYPES.map(([value, label]) => `<button type="button" class="seg-btn ${ext === value ? "active" : ""}" data-ext="${value}" aria-pressed="${ext === value}">${esc(label)}</button>`).join("")}
          </div>
          <span class="docs-meta" id="files-meta"></span>
        </div>
        <section class="docs-panel" id="files-results" aria-label="${q ? "Search results" : "Documents"}"></section>
      </div>
      <div id="files-preview" style="min-width:0">${previewId ? `<div class="doc-preview-pane"><div class="doc-preview-empty" style="padding:16px">${spinner} Loading preview…</div></div>` : ""}</div>
    </div>
  </div>`;
  const input = $("#doc-search-input");
  const box = $("#files-results");
  const meta = $("#files-meta");
  await renderFilesResults(box, meta, q, ext, previewId, loc);
  let debounce = null;
  const applyLive = () => {
    const value = input.value.trim();
    history.replaceState(null, "", `#${filesHash(value, ext, previewId, loc)}`);
    return renderFilesResults(box, meta, value, ext, previewId, loc);
  };
  input.addEventListener("input", () => {
    const clearBtn = $("#doc-clear");
    if (clearBtn) clearBtn.classList.toggle("hidden", !input.value);
    clearTimeout(debounce);
    debounce = setTimeout(applyLive, 150);
  });
  $("#doc-search-form").onsubmit = (e) => { e.preventDefault(); clearTimeout(debounce); applyLive(); };
  $("#doc-ask").onclick = () => {
    const question = input.value.trim();
    go(question ? `ask?q=${encodeURIComponent(question)}` : "ask");
  };
  const clearBtn = $("#doc-clear");
  if (clearBtn) clearBtn.onclick = () => { input.value = ""; clearBtn.classList.add("hidden"); clearTimeout(debounce); applyLive(); input.focus(); };
  $$(".seg-btn[data-ext]", main).forEach((button) => button.onclick = () => {
    ext = button.dataset.ext;
    $$(".seg-btn[data-ext]", main).forEach((b) => {
      const on = b === button;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    clearTimeout(debounce);
    applyLive();
  });
  $("#reindex").onclick = (e) => reindexFiles(e.currentTarget, input.value.trim(), ext, previewId, loc);
  if (previewId) {
    try {
      const r = await api(`/api/docs/${previewId}`);
      const d = r.doc, pext = d.ext.slice(1);
      $("#files-preview").innerHTML = `<aside class="doc-preview-pane" aria-label="Document preview">
        <div class="doc-preview-head"><div class="row">${fileIcon(pext)}<div style="min-width:0"><b>${esc(d.name)}</b><div class="muted small">${esc(folderOf(d.rel_path))} · ${fmtSize(d.size)} · modified ${ago(d.mtime)}</div></div></div></div>
        <div class="doc-preview-body" id="doc-preview-body"></div>
        <div class="row" style="padding:12px 16px;border-top:1px solid var(--border-hairline)"><button class="btn" id="preview-office" type="button">${icons.open} ${esc(openLabel(d.ext))}</button><span class="spacer"></span><a class="btn" href="#doc/${d.id}${loc ? `?loc=${encodeURIComponent(loc)}` : ""}">Open full document</a></div>
      </aside>`;
      const drawPreview = (sheetIdx = 0) => {
        const pb = $("#doc-preview-body");
        pb.innerHTML = renderContent(r.content, { interactive: false, sheetIdx });
        $$(".sheet-tab", pb).forEach((t) => t.onclick = () => drawPreview(Number(t.dataset.sheet)));
      };
      drawPreview(0);
      $("#preview-office").onclick = () => openInOffice(d.id);
      if (loc) {
        const el = $(`#doc-preview-body [data-loc="${CSS.escape(loc)}"]`);
        if (el) el.scrollIntoView({ block: "center" });
      }
    } catch (e) {
      $("#files-preview").innerHTML = `<div class="doc-preview-pane"><div class="doc-preview-empty" style="padding:16px">Could not load preview. ${esc(e.message)}</div></div>`;
    }
  }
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
  main.innerHTML = `<div class="view" style="max-width:1160px">
    <div class="doc-head">${fileIcon(ext)}<div class="meta"><h1>${esc(d.name)}</h1><div class="muted small">${esc(d.rel_path)} · ${fmtSize(d.size)} · modified ${ago(d.mtime)}</div></div>
      <span class="spacer"></span>
      <button class="btn" id="doc-office">${icons.open} ${esc(openLabel(d.ext))}</button>
      ${editable ? `<button class="btn" id="doc-sim" title="Demo: create a PC vs Phone save conflict">${icons.phone} Simulate Phone Edit</button>` : ""}
    </div>
    <div class="doc-layout">
      <div class="card" style="overflow:hidden"><div id="doc-content" class="${ext === "xlsx" ? "" : "doc-body"}"></div></div>
      <aside class="side-panel">
        <div class="card card-pad"><div class="tabs" id="side-tabs">
          ${editable ? `<button data-tab="edit">Edit</button>` : ""}<button data-tab="ask">Ask</button><button data-tab="history">History</button></div>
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
    if (tr) { tr.scrollIntoView({ block: "center" }); tr.animate([{ background: "#EDF2F7" }, { background: "transparent" }], 1800); }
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
  const sugg = xl ? ["Change DR-002 Team Readiness to 3", "Update the Grants Portal Review status to On track", "Set Sam Rivera's December days to 18"]
    : ["Increase the fixed fee to $198,000 and update the milestone wording", "Rewrite the executive summary to be more concise", "Add Northport to the Phase 1 interview locations"];
  body.innerHTML = `<label class="field" for="edit-instr">Describe the change</label>
    <textarea class="textarea" id="edit-instr" placeholder="${xl ? "e.g. Update Example Water's Organisation Readiness to 4" : "e.g. Change the fee to $198,000"}"></textarea>
    ${xl ? "" : `<p class="muted small" style="margin:6px 0 0">Edited paragraphs keep the paragraph's primary style; untouched paragraphs are left exactly as they are.</p>`}
    <div class="suggest">${sugg.map((s) => `<button type="button">${esc(s)}</button>`).join("")}</div>
    <div class="row" style="margin-top:12px"><button class="btn accent" id="edit-propose" data-busy="Drafting with local AI…">Propose edit</button>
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
  box.innerHTML = `${ws.summary && ws.cards.some((c) => c.source === "ai") ? `<div class="muted small" style="margin-bottom:10px"><b>Suggested changes:</b> ${esc(ws.summary)}</div>` : ""}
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
    <button class="btn accent" style="margin-top:10px" data-busy="Searching indexed documents...">Ask</button></form><div id="doc-ask-out" style="margin-top:14px"></div>`;
  bindCitations($("#doc-ask-out"));
  $("#doc-ask-form").onsubmit = (e) => {
    e.preventDefault();
    const q = $("#doc-ask-q").value.trim(); if (!q) return;
    const out = $("#doc-ask-out");
    try { drawAskTab._controller?.abort(); } catch { /* already settled */ }
    const controller = trackAiController(makeAiAbortController());
    drawAskTab._controller = controller;
    const mySeq = (drawAskTab._seq = (drawAskTab._seq || 0) + 1);
    const previousAnswer = out.querySelector(".answer");
    if (previousAnswer) cancelAiReveal(previousAnswer);
    out.innerHTML = `<div class="ask-entry ask-answer">${aiShimmerHtml("Searching indexed documents...")}</div>`;
    busy(e.submitter || $("#doc-ask-form button"), async () => {
      try {
        const r = await api("/api/ask", { method: "POST", body: { question: q, doc_id: ws.doc.id }, signal: controller.signal });
        if (drawAskTab._seq !== mySeq) return;
        out.innerHTML = `<div class="ask-entry ask-answer">${renderAnswer(r)}</div>`;
        const answerEl = out.querySelector(".answer");
        if (r.ai && r.answer && answerEl) await revealWordsSmoothly(answerEl);
        out.querySelectorAll(".ai-citations").forEach((el) => el.classList.add("ai-fade-in"));
      } catch (err) {
        if (err && err.name === "AbortError") return;
        if (drawAskTab._seq !== mySeq) return;
        out.innerHTML = `<div class="ask-entry ask-answer"><b>Could not answer.</b> ${esc(err.message)}</div>`;
      } finally {
        if (drawAskTab._controller === controller) drawAskTab._controller = null;
        untrackAiController(controller);
      }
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
      ${permanent ? '<span class="tag" title="Never deleted">Permanent</span>' : ""}<span class="muted small">#${v.id}</span></div>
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

const cf = { id: null, data: null, choices: {}, intent: "", showOriginal: {} };

routes.conflict = async (id) => {
  main.innerHTML = `<div class="view"><div class="empty">${spinner} Analysing both versions…</div></div>`;
  const data = await api(`/api/conflicts/${id}`);
  if (cf.id !== Number(id)) Object.assign(cf, { id: Number(id), choices: {}, intent: "", showOriginal: {} });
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
  const subtitle = !open
    ? "This conflict has been resolved. Both original files stay backed up."
    : clashes.length
      ? `Edited on both PC and Phone — choose which wording to keep for ${clashes.length} ${unit}${clashes.length === 1 ? "" : "s"} below.`
      : "Edited on both PC and Phone — no overlapping sections need a decision, so everything can be merged automatically.";
  const initialPending = open ? clashes.filter((x) => { const s = cf.choices[x.id]; return !s || !s.choice || ((s.choice === "ai" || s.choice === "manual") && s.text == null); }).length : 0;
  main.innerHTML = `<div class="view conflict-view">
    <div class="doc-head">${fileIcon(extOf(name))}<div class="meta"><div class="muted small"><a href="#settings?tab=conflicts">Sync Conflicts</a> / #${c.id}</div><h1>${esc(name)}</h1>
      <div class="muted small conflict-subtitle">${esc(subtitle)}</div></div><span class="spacer"></span>
      ${open ? `<span class="status-pill ${initialPending ? "warn" : "ready"}" id="cf-status-pill" role="status">${initialPending ? `${initialPending} choice${initialPending === 1 ? "" : "s"} left` : "Ready to save"}</span>` : `<span class="status-pill ok">Resolved</span>`}</div>

    <details class="conflict-backup-drawer">
      <summary>Backup copies &amp; details</summary>
      <div class="conflict-backup-body">
        <div class="copies" style="margin-bottom:12px">
          <div class="copy-card pc"><div class="ic">${icons.pc}</div><div style="flex:1"><b>PC Copy (vault #${versions.pc_version})</b> <span class="tag">Permanent</span><div class="muted small">Untouched copy of the PC save</div></div>
            <button class="btn sm" data-vprev="${versions.pc_version}">${icons.eye} View</button><a class="btn sm ghost" href="/api/versions/${versions.pc_version}/download">${icons.dl}</a></div>
          <div class="copy-card phone"><div class="ic">${icons.phone}</div><div style="flex:1"><b>Phone Copy (vault #${versions.phone_version})</b> <span class="tag">Permanent</span><div class="muted small">Untouched copy of the phone save</div></div>
            <button class="btn sm" data-vprev="${versions.phone_version}">${icons.eye} View</button><a class="btn sm ghost" href="/api/versions/${versions.phone_version}/download">${icons.dl}</a></div>
        </div>
        <div class="counts-line"><span><b>${counts.clash}</b> overlapping clash${counts.clash === 1 ? "" : "es"} — you decide each one</span><span><b>${counts.pc_only}</b> PC only — merged automatically</span><span><b>${counts.phone_only}</b> Phone only — merged automatically</span>${counts.same ? `<span><b>${counts.same}</b> identical on both</span>` : ""}</div>
        <div class="muted small" style="margin-top:8px">Saved on PC and on Phone from the same original · detected ${fmtIso(c.created_at)}</div>
      </div>
    </details>

    ${clashes.length ? clashes.map((ch, i) => clashCard(ch, open, i)).join("") : `<div class="card empty small">No overlapping edits. Everything can be merged automatically.</div>`}

    ${auto.length ? `<details class="auto-merged">
      <summary>${auto.length} other edit${auto.length === 1 ? "" : "s"} were merged automatically (view)</summary>
      <div class="card auto-merged-body">${auto.map((ch) => `<div class="auto-change"><div><span class="tag ${ch.kind === "pc_only" ? "pc" : ch.kind === "phone_only" ? "phone" : "ok"}">${ch.kind === "pc_only" ? icons.pc + " PC only" : ch.kind === "phone_only" ? icons.phone + " Phone only" : "Identical"}</span><div class="mono muted" style="margin-top:6px">${esc(ch.locator)}</div></div>
        <div style="white-space:pre-wrap;line-height:1.55">${wordDiff(ch.base.join("\n"), (ch.kind === "phone_only" ? ch.phone : ch.pc).join("\n"))}</div></div>`).join("")}</div>
    </details>` : ""}

    ${open ? `<div class="sticky-actions conflict-actions">
      <span class="small muted conflict-safety">${icons.shield} Original PC and Phone files stay backed up in Version Recovery.</span>
      <details class="cf-menu">
        <summary class="icon-btn cf-menu-btn" aria-label="More options" title="More options">···</summary>
        <div class="cf-menu-list" role="menu">
          <button type="button" id="cf-keep-pc">${icons.pc} Use entire PC file</button>
          <button type="button" id="cf-keep-phone">${icons.phone} Use entire Phone file</button>
        </div>
      </details>
      <span class="spacer"></span>
      <button class="btn ghost" id="cf-preview" data-busy="Building…">${icons.eye} Preview final document</button>
      <button class="btn primary" id="cf-apply" data-busy="Saving safely…">${clashes.length ? `Pick ${clashes.length} version${clashes.length === 1 ? "" : "s"} above to continue` : "Apply &amp; Save"}</button></div>`
    : `<div class="inline-banner">${icons.shield}<span><b>Saved and synced.</b> Pre-merge snapshot #${res?.pre_merge_snapshot ?? "–"} was saved. PC Copy (#${versions.pc_version}) and Phone Copy (#${versions.phone_version}) remain available in Backup copies &amp; details above and in <a href="#settings?tab=recovery">Version Recovery</a>.</span></div>`}
  </div>`;
  bindVersionActions(main, () => routes.conflict(cf.id));
  $$(".conflict-choice").forEach((card) => bindClashCard(card));
  if (!open) return;
  updateApply();
  $("#cf-preview").onclick = (e) => busy(e.currentTarget, previewMerged);
  $("#cf-apply").onclick = (e) => busy(e.currentTarget, () => resolveConflict("stitch"));
  const closeMenu = () => { const m = $(".cf-menu"); if (m) m.removeAttribute("open"); };
  $("#cf-keep-pc").onclick = () => { closeMenu(); resolveConflict("keep_pc"); };
  $("#cf-keep-phone").onclick = () => { closeMenu(); resolveConflict("keep_phone"); };
}

function clashCard(ch, open, idx = 0) {
  const sel = cf.choices[ch.id] || {};
  const base = ch.base.join("\n"), pc = ch.pc.join("\n"), ph = ch.phone.join("\n");
  const showOriginal = !!cf.showOriginal[ch.id];
  const diffOrEmpty = (text) => text ? wordDiff(base, text) : '<span class="muted">(empty)</span>';
  const choiceCard = (kind, label, ic, text) => {
    const selected = sel.choice === kind;
    const inner = `<span class="choice-head">${ic} ${label}${selected ? '<span class="selected-badge">✓ Selected</span>' : ""}</span><span class="choice-body">${diffOrEmpty(text)}</span>`;
    return open
      ? `<button type="button" class="choice-card ${kind}side ${selected ? "selected" : ""}" data-choice-card="${kind}" data-ch="${ch.id}" data-choice="${kind}" aria-pressed="${selected}" aria-label="${label}">${inner}</button>`
      : `<div class="choice-card ${kind}side ${selected ? "selected" : ""}">${inner}</div>`;
  };
  const mergeStatus = sel.choice === "ai" ? "AI combined selected" : sel.choice === "manual" ? "Your wording selected" : "";
  return `<div class="change clash conflict-choice" id="clash-${ch.id}"><header><span class="tag clash">Section ${idx + 1}</span><span class="mono muted">${esc(ch.locator)}</span><span class="spacer"></span>
      ${mergeStatus ? `<span class="status-pill warn">${mergeStatus}</span>` : ""}</header>
    <div class="choice-grid">
      ${choiceCard("pc", "PC Version", icons.pc, pc)}
      ${choiceCard("phone", "Phone Version", icons.phone, ph)}
    </div>
    ${open ? `<div class="merge-links">
      <button type="button" class="quiet-link ${sel.choice === "ai" ? "on" : ""}" data-merge-choice="ai" data-ch="${ch.id}" aria-pressed="${sel.choice === "ai"}">Combine both with AI</button>
      <button type="button" class="quiet-link ${sel.choice === "manual" ? "on" : ""}" data-merge-choice="manual" data-ch="${ch.id}" aria-pressed="${sel.choice === "manual"}">✎ Write my own wording</button>
    </div>` : ""}
    <div class="compare-row"><button type="button" class="quiet-link" data-compare-original="${ch.id}" aria-expanded="${showOriginal}">Compare with original</button></div>
    <div class="original-compare ${showOriginal ? "" : "hidden"}" id="original-${ch.id}"><div class="lbl">Original</div>${esc(base) || '<span class="muted">(empty)</span>'}</div>
    ${sel.choice === "ai" ? `<div class="resolve-area">
      <label class="field" for="cf-ai-intent-${ch.id}">Instruction for the AI (optional)</label>
      <input class="input" id="cf-ai-intent-${ch.id}" data-intent-for="${ch.id}" value="${esc(sel.intent ?? cf.intent ?? "")}" placeholder="e.g. Keep both changes, but mention the mid-February kickoff.">
      <div class="row" style="margin:10px 0 8px"><b class="small">AI combined wording</b><span class="spacer"></span>
        <button class="btn sm" data-regen="${ch.id}" data-busy="Combining…">${sel.text != null ? "Combine again" : "Combine both with AI"}</button></div>
      ${sel.loading ? `<div class="muted small">${spinner} Local AI is combining both edits…</div>` : sel.text != null ? `<textarea class="textarea" data-ch="${ch.id}" aria-label="AI combined wording">${esc(sel.text)}</textarea>` : `<p class="muted small" style="margin:0">No AI wording yet — add an optional instruction if you like, then choose Combine both with AI.</p>`}
      ${sel.explanation ? `<div class="muted small" style="margin-top:6px"><i>${esc(sel.explanation)}</i></div>` : ""}
      ${sel.text != null && !sel.loading ? `<div class="small" style="margin-top:8px;line-height:1.55;white-space:pre-wrap"><span class="muted">Change vs. original: </span>${wordDiff(base, sel.text)}</div>` : ""}</div>` : ""}
    ${sel.choice === "manual" ? `<div class="resolve-area">
      <div class="row" style="margin-bottom:8px"><b class="small">✎ Write my own wording</b></div>
      <textarea class="textarea" data-ch="${ch.id}" aria-label="Your wording">${esc(sel.text ?? "")}</textarea></div>` : ""}</div>`;
}

function bindClashCard(card) {
  $$("[data-choice-card]", card).forEach((b) => b.onclick = () => chooseClash(b.dataset.ch, b.dataset.choice));
  $$("[data-merge-choice]", card).forEach((b) => b.onclick = () => chooseClash(b.dataset.ch, b.dataset.mergeChoice));
  $$("[data-compare-original]", card).forEach((b) => b.onclick = () => {
    const id = b.dataset.compareOriginal;
    cf.showOriginal[id] = !cf.showOriginal[id];
    const panel = $(`#original-${CSS.escape(id)}`, card);
    if (panel) panel.classList.toggle("hidden", !cf.showOriginal[id]);
    b.setAttribute("aria-expanded", String(!!cf.showOriginal[id]));
    b.textContent = cf.showOriginal[id] ? "Hide original" : "Compare with original";
  });
  $$("textarea[data-ch]", card).forEach((ta) => ta.oninput = () => {
    const sel = cf.choices[ta.dataset.ch];
    if (!sel) return;
    sel.text = ta.value;
    if (sel.choice === "ai") sel.aiText = ta.value;
    updateApply();
  });
  $$("[data-intent-for]", card).forEach((inp) => inp.oninput = () => {
    const sel = cf.choices[inp.dataset.intentFor];
    if (sel) sel.intent = inp.value;
    cf.intent = inp.value;
  });
  $$("[data-regen]", card).forEach((b) => b.onclick = () => runAiStitch(b.dataset.regen));
}

function chooseClash(id, choice) {
  const ch = cf.data.changes.find((x) => x.id === id);
  const prev = cf.choices[id] || {};
  const manualText = prev.choice === "manual" && prev.text != null ? prev.text
    : prev.choice === "ai" && prev.text != null ? prev.text
    : prev.aiText ?? ch.pc.join("\n");
  cf.choices[id] = {
    choice,
    text: choice === "manual" ? manualText : choice === "ai" ? (prev.aiText ?? (prev.choice === "ai" ? prev.text ?? null : null)) : undefined,
    aiText: prev.aiText,
    intent: prev.intent ?? cf.intent ?? "",
    explanation: choice === "ai" ? prev.explanation : null,
    loading: false,
  };
  redrawClash(id);
}

function redrawClash(id) {
  const ch = cf.data.changes.find((x) => x.id === id);
  const el = $(`#clash-${id}`);
  if (!ch || !el) return;
  const idx = cf.data.changes.filter((x) => x.kind === "clash").findIndex((x) => x.id === id);
  el.outerHTML = clashCard(ch, true, Math.max(0, idx));
  const fresh = $(`#clash-${id}`);
  if (fresh) bindClashCard(fresh);
  updateApply();
}

async function runAiStitch(id) {
  const sel = cf.choices[id];
  if (!sel) return;
  sel.loading = true; redrawClash(id);
  try {
    const r = await api(`/api/conflicts/${cf.id}/ai_stitch`, { method: "POST", body: { change_id: id, intent: sel.intent ?? cf.intent ?? "" } });
    Object.assign(sel, { text: r.merged_text, aiText: r.merged_text, explanation: r.explanation });
  } catch (e) {
    toast(e.status === 503 ? `<b>Local AI unavailable.</b> ${esc(e.message)}<br>Choose PC Version, Phone Version or Write my own wording instead.` : esc(e.message), "warn", 8000);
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
  btn.disabled = p > 0;
  btn.title = p ? `Pick ${p} version${p === 1 ? "" : "s"} above to continue` : "";
  btn.innerHTML = p ? `Pick ${p} version${p === 1 ? "" : "s"} above to continue` : "Apply &amp; Save";
  if (preview) {
    preview.disabled = p > 0;
    preview.title = p ? `${p} choice${p === 1 ? " left" : "s left"} before preview` : "";
  }
  const pill = $("#cf-status-pill");
  if (pill) {
    pill.textContent = p ? `${p} choice${p === 1 ? "" : "s"} left` : "Ready to save";
    pill.classList.toggle("warn", p > 0);
    pill.classList.toggle("ready", p === 0);
  }
}
const payloadChoices = () => Object.fromEntries(Object.entries(cf.choices).filter(([, v]) => v.choice).map(([k, v]) => [k, { choice: v.choice, text: v.text ?? null }]));

async function previewMerged() {
  try {
    const r = await api(`/api/conflicts/${cf.id}/preview`, { method: "POST", body: { choices: payloadChoices() } });
    const isDocx = r.kind === "docx";
    const sourceLabel = { pc: "From PC", phone: "From Phone", ai_combined: "AI combined", manual: "Manual edit" };
    const normEntry = (e, i) => {
      const finalText = String(e.final_text ?? e.after ?? e.text ?? "");
      const originalText = String(e.original_text ?? e.before ?? finalText);
      return {
        index: e.index ?? i, locator: e.locator || "",
        original_text: originalText, final_text: finalText,
        changed: e.changed ?? originalText !== finalText,
        source: e.source || "unchanged",
      };
    };
    const structured = isDocx
      ? (r.preview_paragraphs || (r.paragraphs || []).map((t, i) => (
          typeof t === "string" ? { index: i, original_text: t, final_text: t, changed: false, source: "unchanged" } : t
        ))).map(normEntry)
      : (r.preview_cells || r.preview_paragraphs || (r.cells || []).map((c) => ({
          index: 0, locator: c.locator, original_text: c.before, final_text: c.after,
          changed: c.before !== c.after, source: "unchanged",
        }))).map(normEntry);
    const changedCount = typeof r.changed_count === "number"
      ? r.changed_count : structured.filter((e) => e.changed).length;
    const renderPreview = (mode) => {
      const clean = mode === "clean";
      if (isDocx) {
        return `<div class="docx-page preview-doc ${clean ? "clean" : "highlight"}">${structured.map((p) => {
          const loc = `<span class="loc">p:${p.index}</span>`;
          if (clean || !p.changed) {
            return `<div class="para preview-para ${clean ? "" : "unchanged"}">${loc}${esc(p.final_text)}</div>`;
          }
          const tag = sourceLabel[p.source] ? `<span class="tag preview-source">${sourceLabel[p.source]}</span>` : "";
          return `<div class="para preview-para changed"><div class="preview-para-head"><span class="preview-loc">p:${p.index}</span>${tag}</div><div class="preview-diff">${wordDiff(p.original_text, p.final_text)}</div></div>`;
        }).join("")}</div>`;
      }
      if (clean) {
        return `<table class="data preview-cells clean"><thead><tr><th>Cell</th><th>Final value</th></tr></thead><tbody>${structured.map((c) => `<tr><td class="mono">${esc(c.locator)}</td><td>${esc(c.final_text)}</td></tr>`).join("")}</tbody></table>`;
      }
      return `<table class="data preview-cells highlight"><thead><tr><th>Cell</th><th>Change</th><th>Source</th></tr></thead><tbody>${structured.map((c) => {
        if (!c.changed) return `<tr class="preview-cell unchanged"><td class="mono">${esc(c.locator)}</td><td>${esc(c.final_text)}</td><td class="muted">—</td></tr>`;
        const tag = sourceLabel[c.source];
        return `<tr class="preview-cell changed"><td class="mono">${esc(c.locator)}</td><td class="preview-diff">${wordDiff(c.original_text, c.final_text)}</td><td>${tag ? `<span class="tag preview-source">${tag}</span>` : "—"}</td></tr>`;
      }).join("")}</tbody></table>`;
    };
    const bodyHtml = `<div class="preview-toolbar">
        <div class="safety-note">${icons.shield}<div>Nothing has been written yet. This is what the working file will contain.</div></div>
        <div class="row wrap preview-toolbar-row">
          <span class="status-pill ${changedCount ? "warn" : "neutral"}" id="cf-preview-count">${changedCount} change${changedCount === 1 ? "" : "s"} highlighted</span>
          <div class="segmented" role="group" aria-label="Preview mode">
            <button type="button" class="seg-btn active" data-preview-mode="highlight" aria-pressed="true">Highlight changes</button>
            <button type="button" class="seg-btn" data-preview-mode="clean" aria-pressed="false">Clean view</button>
          </div>
        </div>
      </div>
      <div id="cf-preview-body">${renderPreview("highlight")}</div>`;
    const m = modal("Preview final document", bodyHtml, {
      wide: true,
      footer: `<button class="btn" data-close>Close</button><button class="btn primary" id="cf-preview-apply">Apply &amp; Save</button>`,
    });
    $$("[data-preview-mode]", m.el).forEach((b) => b.onclick = () => {
      $$("[data-preview-mode]", m.el).forEach((other) => {
        const on = other === b;
        other.classList.toggle("active", on);
        other.setAttribute("aria-pressed", String(on));
      });
      const target = $("#cf-preview-body", m.el);
      if (target) target.innerHTML = renderPreview(b.dataset.previewMode);
    });
    const applyBtn = $("#cf-preview-apply", m.el);
    if (applyBtn) applyBtn.onclick = () => { m.close(); resolveConflict("stitch"); };
  } catch (e) { toast(esc(e.message), "warn"); }
}

async function resolveConflict(mode) {
  const msg = mode === "stitch" ? "Save the wording you picked to the working file?" : `Replace the working file with the entire ${mode === "keep_pc" ? "PC" : "Phone"} file?`;
  if (!(await confirmBox("Apply & Save", `${msg}<br><br>A pre-merge snapshot is saved first, and both the PC Copy and Phone Copy stay in Version Recovery permanently.`, "Apply & Save"))) return;
  try {
    await api(`/api/conflicts/${cf.id}/resolve`, { method: "POST", body: { mode, choices: payloadChoices() } });
    toast("<b>Saved and synced.</b> Both original copies are still in Version Recovery.", "ok", 6000);
    await refreshHealth();
    routes.conflict(cf.id);
  } catch (e) { toast(esc(e.message), "bad", 7000); }
}

/* ============================================================ settings */
const SETTINGS_TABS = [
  ["conflicts", "Sync & Conflicts"],
  ["workspace", "Drive & Workspace"],
  ["recovery", "Version Recovery"],
  ["activity", "Activity Log"],
  ["local-ai", "Local AI"],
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
  const requested = params.get("tab") || "conflicts";
  const tab = SETTINGS_TABS.some(([id]) => id === requested) ? requested : "conflicts";
  const settingsData = await api("/api/settings");
  const { settings: s, models } = settingsData;
  const aiOptions = {
    num_ctx_options: settingsData.num_ctx_options,
    keep_alive_options: settingsData.keep_alive_options,
    temperature_options: settingsData.temperature_options,
  };
  state.settings = s;
  const pageHead = tab === "local-ai"
    ? ["Local AI", "On-device model, context window, keep-warm timer and temperature. Quiet runtime status below."]
    : ["Sync & Conflicts", "Drive connection, sync status and PC vs. Phone conflicts, all on this PC."];
  main.innerHTML = `<div class="view settings-view">
    <div class="view-head"><div><h1>${pageHead[0]}</h1><p>${pageHead[1]}</p></div></div>
    <div class="settings-tabs" role="tablist">
      ${SETTINGS_TABS.map(([id, label]) => `<button role="tab" class="settings-tab ${id === tab ? "active" : ""}" data-tab="${id}" aria-selected="${id === tab}">${label}</button>`).join("")}
    </div>
    <div class="settings-panel" id="settings-panel"></div></div>`;
  $$(".settings-tab").forEach((b) => b.onclick = () => go(`settings?tab=${b.dataset.tab}`));
  const panel = $("#settings-panel");
  if (tab === "workspace") await renderWorkspacePanel(panel, s);
  else if (tab === "local-ai") await renderLocalAiPanel(panel, s, models, aiOptions);
  else if (tab === "conflicts") await renderConflictsPanel(panel);
  else if (tab === "recovery") await renderRecoveryPanel(panel, params.get("kind") || "");
  else await renderActivityPanel(panel);
};

async function switchWorkspace(provider, path) {
  try {
    const r = await api("/api/storage/switch", { method: "POST", body: { provider, path } });
    await refreshHealth();
    toast(`Workspace changed to ${esc(r.label)}. ${r.documents} file${r.documents === 1 ? "" : "s"} ready.`, "ok", 6000);
    route();
  } catch (e) {
    toast(esc(e.message), "bad", 7000);
  }
}

async function renderWorkspacePanel(box, s) {
  const d = await api("/api/storage/detect");
  const current = d.current || {};
  const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  box.innerHTML = `<div class="settings-grid">
    <div class="card settings-card">
      <h2>Workspace & Drive</h2>
      <p class="muted small">Choose where your documents live. The workspace never writes its database or recovery copies into OneDrive or Google Drive.</p>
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
      <p class="muted small">Light is the default. Choose Dark for lower-light rooms. Your choice is remembered on this device.</p>
      <div class="theme-choice" role="group" aria-label="Appearance theme">
        <button type="button" class="theme-option ${theme === "light" ? "active" : ""}" data-theme-choice="light" aria-pressed="${theme === "light"}">
          <span class="theme-swatch light" aria-hidden="true"></span>
          <span><b>Light</b><small>Canvas and white surfaces</small></span>
        </button>
        <button type="button" class="theme-option ${theme === "dark" ? "active" : ""}" data-theme-choice="dark" aria-pressed="${theme === "dark"}">
          <span class="theme-swatch dark" aria-hidden="true"></span>
          <span><b>Dark</b><small>Dark surfaces</small></span>
        </button>
      </div>
      <div class="settings-divider">
        <h3>Current workspace</h3>
        <div class="muted small" style="word-break:break-all">${esc(current.path || "")}</div>
        <div class="row wrap" style="margin-top:12px"><button class="btn" id="workspace-open-settings-files">${icons.doc} Open Documents</button>
        <button class="btn" id="workspace-reindex">${icons.restore} Re-index</button></div>
      </div>
    </div>
  </div>`;
  $$("[data-theme-choice]", main).forEach((button) => button.onclick = async () => {
    const choice = button.dataset.themeChoice === "light" ? "light" : "dark";
    applyTheme(choice, { persist: true });
    $$("[data-theme-choice]", main).forEach((item) => {
      const active = item.dataset.themeChoice === choice;
      item.classList.toggle("active", active);
      item.setAttribute("aria-pressed", String(active));
    });
    try {
      const theme = choice === "light" ? "light" : "dark";
      await api("/api/settings", { method: "POST", body: { theme } });
      state.settings.theme = theme;
      s.theme = theme;
      toast(`Appearance set to ${choice === "light" ? "Light" : "Dark"}`, "ok");
    } catch (err) { toast(esc(err.message), "bad"); }
  });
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

async function renderLocalAiPanel(box, s, models, aiOptions = {}) {
  await refreshHealth();
  const h = state.health?.ai || {};
  const pull = state.pull || { state: "idle" };
  const install = state.install || { state: "idle" };
  const installBusy = ["downloading", "extracting", "starting"].includes(install.state);
  const numCtxOptions = (aiOptions.num_ctx_options && aiOptions.num_ctx_options.length ? aiOptions.num_ctx_options : [
    { value: 4096, label: "4096 — Fast default" },
    { value: 8192, label: "8192 — Long documents" },
  ]);
  const keepAliveOptions = (aiOptions.keep_alive_options && aiOptions.keep_alive_options.length ? aiOptions.keep_alive_options : [
    { value: "5m", label: "5 minutes" },
    { value: "15m", label: "15 minutes" },
    { value: "30m", label: "30 minutes (Recommended)" },
    { value: "1h", label: "1 hour" },
    { value: "-1", label: "Always while app is open" },
  ]);
  const temperatureOptions = Array.from({ length: 11 }, (_, i) => {
    const v = i / 10;
    const label = i === 0 ? "0.0 — Strictly factual" : i === 2 ? "0.2 — Recommended" : v.toFixed(1);
    return { value: v.toFixed(1), label };
  });
  const rawTemp = Number(s.temperature ?? 0.2);
  const savedTemp = Number.isFinite(rawTemp) ? Math.round(Math.max(0, Math.min(1, rawTemp)) * 10) / 10 : 0.2;
  const statusMessage = h.online
    ? (h.message || "Local AI is running.")
    : h.engine_installed
      ? "Local AI is not running yet. Choose Start Local AI below."
      : "The Local AI engine is not installed yet. Choose Install Local AI Engine below.";
  const isInstalled = (m) => (h.models || []).some((x) => x === m.id || x === `${m.id}:latest`);
  const modelCardHtml = (m) => {
    const inst = isInstalled(m);
    const pulling = pull.model === m.id && ["connecting", "downloading"].includes(pull.state);
    const pct = pulling ? (pull.percent || 0) : 0;
    return `<div class="model-card ${s.model === m.id ? "active" : ""}" data-model-card="${esc(m.id)}">
      <input type="radio" name="model" value="${esc(m.id)}" ${s.model === m.id ? "checked" : ""} aria-label="${esc(m.label)}">
      <div class="model-main"><div class="row"><b>${esc(m.label)}</b><span class="spacer"></span>${s.model === m.id ? '<span class="status-pill ready">Active</span>' : ""}<span class="tag ${inst ? "ok" : "warn"}">${inst ? "Installed" : "Not downloaded"}</span></div>
        <div class="model-id">${esc(m.id)} · ${esc(m.note)}</div>
        <div class="progress ${pulling ? "" : "hidden"}" data-pull-bar="${esc(m.id)}"><i style="width:${pct}%"></i></div>
        <div class="progress-label ${pulling ? "" : "hidden"}" data-pull-text="${esc(m.id)}">${esc(pull.message || "")}</div>
      </div>
      ${inst ? "" : `<button class="btn sm" data-pull="${esc(m.id)}">${icons.dl} Download</button>`}
    </div>`;
  };
  const installedModels = models.filter(isInstalled);
  const availableModels = models.filter((m) => !isInstalled(m));
  box.innerHTML = `<div class="settings-grid">
    <div class="card settings-card">
      <h2>Local AI</h2>
      <div class="ai-hero ${h.online ? "online" : "offline"}">
        <span class="dot"></span>
        <div style="flex:1;min-width:0"><b>${h.online ? (h.model_installed ? "Ready" : "Running — model needed") : "Not running"}</b>
          <div class="muted small">${esc(statusMessage)}</div></div>
      </div>
      <div class="row wrap" style="margin-top:12px">
        ${h.online ? `<button class="btn ghost" id="ai-check">${icons.restore} Check Again</button>` : `
        <button class="btn primary" id="ai-start">Start Local AI</button>
        ${h.engine_installed ? "" : `<button class="btn" id="ai-install">${icons.dl} Install Local AI Engine</button>`}
        <button class="btn ghost" id="ai-check">${icons.restore} Check Again</button>`}
      </div>
      <div id="ai-install-progress" class="${installBusy ? "" : "hidden"}" style="margin-top:12px">
        <div class="progress"><i id="ai-install-bar" style="width:${install.percent || 0}%"></i></div>
        <div class="progress-label" id="ai-install-text">${esc(install.message || "")}</div>
      </div>
      <p class="muted small" style="margin:12px 0 0">Local AI runs only on this PC. The private engine and models are downloaded only when you choose Install or Download.</p>
    </div>
    <div class="card settings-card">
      <h2>Memory &amp; performance</h2>
      <p class="muted small">The defaults are tuned for 8 GB laptops. Pick your model below — everything here is optional.</p>
      <details class="advanced-settings">
        <summary>Advanced performance settings</summary>
        <div class="advanced-body">
          <div><label class="field" for="set-ctx">Context window</label><select class="select" id="set-ctx" aria-label="Context window">${numCtxOptions.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(s.num_ctx || 4096) ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select><div class="muted small" style="margin-top:4px">4096 keeps answers fast. Choose 8192 for long documents; a single large document can still use 8192 automatically.</div></div>
          <div><label class="field" for="set-keep">Keep model warm for</label><select class="select" id="set-keep" aria-label="Keep model warm for">${keepAliveOptions.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(s.keep_alive || "30m") ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select><div class="muted small" style="margin-top:4px">How long the model stays ready in memory between questions.</div></div>
          <div><label class="field" for="set-temp">Creativity</label><select class="select" id="set-temp" aria-label="Creativity">${temperatureOptions.map((o) => `<option value="${o.value}" ${Number(o.value) === savedTemp ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select><div class="muted small" style="margin-top:4px">0.0 = strictly factual, 0.2 = recommended. Higher values are more creative.</div></div>
          <p class="muted small">Changes save automatically.</p>
        </div>
      </details>
    </div>
  </div>
  <div class="card settings-card" style="margin-top:16px">
    <h2>Models</h2>
    <p class="muted small">Choose a model here, then download it once. Gemma 3 1B (Fast — recommended for 8 GB laptops) or Gemma 3 4B (Balanced). Changes save automatically; download progress appears below.</p>
    <div style="margin-top:4px">
      ${installedModels.length ? `<div class="model-group-title">Installed</div>${installedModels.map(modelCardHtml).join("")}` : ""}
      ${availableModels.length ? `<div class="model-group-title">Available</div>${availableModels.map(modelCardHtml).join("")}` : ""}
    </div>
  </div>`;
  const saveAiSettings = async () => {
    const speedFor = { "gemma3:1b": "fast", "gemma3:4b": "balanced" };
    const modelForSpeed = { fast: "gemma3:1b", balanced: "gemma3:4b" };
    const checkedModel = $('input[name="model"]:checked')?.value || "";
    const aiSpeed = speedFor[checkedModel] || s.ai_speed || s.speed || "fast";
    const model = checkedModel || modelForSpeed[aiSpeed] || s.model || "gemma3:1b";
    const body = {
      model,
      ai_speed: aiSpeed, speed: aiSpeed,
      num_ctx: Number($("#set-ctx")?.value) || 4096,
      keep_alive: $("#set-keep")?.value || "30m",
      temperature: Number($("#set-temp")?.value ?? 0.2),
    };
    try {
      const saved = await api("/api/settings", { method: "POST", body });
      if (saved.settings) Object.assign(s, saved.settings);
      state.settings = s;
      toast("Saved", "ok");
      await refreshHealth();
    } catch (err) { toast(esc(err.message), "bad"); }
  };
  $$('input[name="model"]').forEach((r) => r.onchange = () => {
    $$("[data-model-card]").forEach((c) => c.classList.toggle("active", c.querySelector("input").checked));
    saveAiSettings();
  });
  ["#set-ctx", "#set-keep", "#set-temp"].forEach((sel) => {
    const el = $(sel);
    if (el) el.onchange = () => saveAiSettings();
  });
  const startBtn = $("#ai-start");
  if (startBtn) startBtn.onclick = (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api("/api/ai/start", { method: "POST" });
      toast(esc(r.message || "Local AI checked."), r.ok ? "ok" : "warn", 7000);
    } catch (err) { toast(esc(err.message), "warn", 7000); }
    await renderLocalAiPanel(box, s, models, aiOptions);
  });
  const checkBtn = $("#ai-check");
  if (checkBtn) checkBtn.onclick = async () => { await renderLocalAiPanel(box, s, models, aiOptions); toast("Local AI status refreshed", "ok"); };
  const installBtn = $("#ai-install");
  if (installBtn) installBtn.onclick = async () => {
    try { state.install = await api("/api/ai/install", { method: "POST" }); pollInstall(box, s, models, aiOptions); }
    catch (err) { toast(esc(err.message), "bad"); }
  };
  $$("[data-pull]").forEach((b) => b.onclick = async () => {
    const model = b.dataset.pull;
    try { state.pull = await api("/api/ai/pull", { method: "POST", body: { model } }); pollPull(box, s, models, aiOptions); }
    catch (err) { toast(esc(err.message), "bad"); }
  });
  if (["connecting", "downloading"].includes(pull.state)) pollPull(box, s, models, aiOptions);
  if (installBusy) pollInstall(box, s, models, aiOptions);
}

function pollPull(box, s, models, aiOptions) {
  clearTimeout(pollPull._timer);
  pollPull._timer = setTimeout(async () => {
    try {
      state.pull = await api("/api/ai/pull/status");
      const p = state.pull;
      if (p.state === "ready") {
        toast(`${esc(p.model)} is ready to use.`, "ok", 6000);
        await renderLocalAiPanel(box, s, models, aiOptions);
        return;
      }
      if (p.state === "error") { toast(esc(p.message || "The model download could not finish."), "bad", 7000); return; }
      const bar = $(`[data-pull-bar="${CSS.escape(p.model || "")}"]`);
      const text = $(`[data-pull-text="${CSS.escape(p.model || "")}"]`);
      if (bar) { bar.classList.remove("hidden"); bar.querySelector("i").style.width = `${p.percent || 0}%`; }
      if (text) { text.classList.remove("hidden"); text.textContent = p.message || "Downloading…"; }
      pollPull(box, s, models, aiOptions);
    } catch { pollPull(box, s, models, aiOptions); }
  }, 900);
}

function pollInstall(box, s, models, aiOptions) {
  clearTimeout(pollInstall._timer);
  pollInstall._timer = setTimeout(async () => {
    try {
      state.install = await api("/api/ai/install/status");
      const p = state.install;
      if (p.state === "done") {
        toast(esc(p.message || "Local AI engine installed."), "ok", 9000);
        try { state.pull = await api("/api/ai/pull/status"); } catch { /* status refresh is best-effort */ }
        await renderLocalAiPanel(box, s, models, aiOptions);
        return;
      }
      if (p.state === "error") {
        toast(esc(p.message || "The engine could not be installed."), "bad", 7000);
        await renderLocalAiPanel(box, s, models, aiOptions);
        return;
      }
      const wrap = $("#ai-install-progress"), bar = $("#ai-install-bar"), text = $("#ai-install-text");
      if (wrap) wrap.classList.remove("hidden");
      if (bar) bar.style.width = `${p.percent || 0}%`;
      if (text) text.textContent = p.message || "Installing Local AI…";
      pollInstall(box, s, models, aiOptions);
    } catch { pollInstall(box, s, models, aiOptions); }
  }, 1000);
}

async function renderConflictsPanel(box) {
  const [list, docs] = await Promise.all([api("/api/conflicts"), api("/api/documents")]);
  const drive = await api("/api/storage/detect");
  const currentDrive = drive.current || {};
  box.innerHTML = `<div class="card settings-card" style="margin-bottom:16px">
      <h2>Drive</h2>
      <p class="muted small">Choose where your documents live — OneDrive, Google Drive or the Demo Workspace. The workspace never writes its database or recovery copies into OneDrive or Google Drive.</p>
      <div style="margin-top:8px">
        ${(drive.providers || []).map((p) => `
          <div class="provider-option ${currentDrive.provider === p.id ? "current" : ""}">
            <div class="provider-icon">${providerGlyph(p.id)}</div>
            <div style="flex:1;min-width:0"><div class="provider-name">${esc(p.label)}${currentDrive.provider === p.id ? ' <span class="status-pill ready">Active</span>' : ""}</div>
              <div class="provider-path">${p.id === "demo" ? "Local sample workspace" : (p.paths[0] || "No folder detected")}</div></div>
            ${p.id === "demo" ? `<button class="btn sm" data-sync-demo>Use demo</button>` : `<button class="btn sm" data-sync-browse="${p.id}">Choose folder…</button>`}
          </div>
          ${p.id !== "demo" && p.paths.length ? p.paths.map((path) => `<div class="detected-path"><span class="path-text" title="${esc(path)}">${esc(path)}</span><button class="btn sm ghost" data-sync-use="${p.id}" data-path="${esc(path)}">Use this folder</button></div>`).join("") : ""}`).join("")}
      </div>
    </div>
  <div class="settings-grid">
    <div class="card settings-card">
      <h2>Sync Conflicts</h2>
      <p class="muted small">When the same file is saved on your PC and on the phone portal, the workspace keeps both copies and helps you stitch them together.</p>
      <div class="row wrap" style="margin-top:14px">
        <select class="select" id="sim-doc" style="max-width:360px">${docs.filter((d) => d.ext !== ".pdf").map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select>
        <button class="btn" id="sim-btn">${icons.phone} Simulate Phone Edit</button>
      </div>
    </div>
    <div class="card settings-card">
      <h2>How it works</h2>
      <p class="muted small">Non-overlapping edits merge automatically. For each overlapping section you pick the PC Version, the Phone Version, Combine both with AI, or Write my own wording. A pre-merge copy is always saved first.</p>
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
  $$("[data-sync-demo]", box).forEach((b) => b.onclick = () => switchWorkspace("demo", ""));
  $$("[data-sync-use]", box).forEach((b) => b.onclick = () => switchWorkspace(b.dataset.syncUse, b.dataset.path));
  $$("[data-sync-browse]", box).forEach((b) => b.onclick = async () => {
    const path = await pickFolder();
    if (path) switchWorkspace(b.dataset.syncBrowse, path);
  });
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
  if (row.action === "client_review_shared") return `Shared a client review link for ${d.client || "a client"}.`;
  if (row.action === "client_page_opened") return `Opened the client review page for assessment #${d.assessment_id ?? ""}.`;
  if (row.action === "client_review_completed") return `Client review submitted by ${d.reviewer || "the client"} with ${d.comments ?? 0} comment${d.comments === 1 ? "" : "s"}.`;
  if (row.action === "client_review_asked") return `Client asked about ${d.item_id || "their review"}${d.ai ? " with Local AI" : " (Local AI was offline)"}.`;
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
const quickSearch = $("#quick-search");
function openQuickSearch() {
  if (!quickSearch) return;
  if (!quickSearch.open) quickSearch.showModal();
  const input = $("#global-search");
  if (input) { input.value = ""; input.focus(); }
}
$("#global-search-form")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#global-search")?.value.trim() || "";
  if (!q) return;
  quickSearch?.close();
  go(`files?q=${encodeURIComponent(q)}`);
});
$("#quick-search-ask")?.addEventListener("click", () => {
  const q = $("#global-search")?.value.trim() || "";
  quickSearch?.close();
  go(q ? `ask?q=${encodeURIComponent(q)}` : "ask");
});
quickSearch?.addEventListener("click", (e) => { if (e.target === quickSearch) quickSearch.close(); });
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openQuickSearch();
    return;
  }
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  const target = e.target;
  if (target && target.closest && target.closest("input, textarea, select, [contenteditable='true']")) return;
  const card = document.querySelector(".focus-card");
  if (card && document.getElementById("focus-options") && /^[1-5]$/.test(e.key)) {
    e.preventDefault();
    rwSetScore(card.dataset.q, Number(e.key));
  }
});
window.addEventListener("hashchange", route);

(async () => {
  applyTheme(storedTheme() || "light");
  await refreshHealth();
  route();
  setInterval(refreshHealth, 15000);
})();
