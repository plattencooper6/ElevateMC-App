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
  const hash = location.hash.slice(1) || "home";
  const [path, qs] = hash.split("?");
  const [name, id] = path.split("/");
  const params = new URLSearchParams(qs || "");
  const navName = { doc: "files", conflict: "settings" }[name] || (["conflicts", "vault", "audit"].includes(name) ? "settings" : name);
  $$(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.route === navName));
  const fn = routes[name] || routes.home;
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
  main.innerHTML = `<div class="view"><div class="view-head"><div><h1>Files</h1><p>Everything in your selected workspace. Changes on disk are re-indexed automatically.</p></div>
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
