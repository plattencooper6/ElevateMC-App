// Standalone client review page. Vanilla JS, no build step, no CDN.
(() => {
  "use strict";

  const TOKEN = decodeURIComponent(
    (location.pathname.split("/").filter(Boolean).pop() || "")
  );
  const main = document.getElementById("cp-main");
  const footer = document.getElementById("cp-footer");
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
  const brandName = () => document.querySelector('meta[name="brand-name"]')?.content || "";

  const OFFLINE_QUESTION_MESSAGE = "Local AI is taking a short break right now, but your report is still available. You can keep reading and leaving comments, or try this question again in a moment.";

  const state = {
    data: null,
    submitted: false,
    submittedAt: "",
    name: "",
    comments: new Map(),
    commentOpen: new Map(),
    itemByKey: new Map(),
    toastTimer: null,
  };

  function itemKey(item) {
    return `${item.item_type}:${item.item_id}`;
  }

  function commentHasText(key) {
    const comment = state.comments.get(key);
    return Boolean(comment && String(comment.comment_text || "").trim());
  }

  // Explicit true/false wins; missing entries auto-open saved comments only.
  function commentVisible(key) {
    const explicit = state.commentOpen.get(key);
    if (explicit === true || explicit === false) return explicit;
    return commentHasText(key);
  }

  function safeId(key) {
    return String(key).replace(/[^a-zA-Z0-9_-]/g, "_");
  }

  function nameStorageKey() {
    return `workspace-client-name:${TOKEN}`;
  }

  function fmtDateTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    return date.toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" });
  }

  function plural(count, word) {
    return `${count} ${word}${count === 1 ? "" : "s"}`;
  }

  async function api(path, opts = {}) {
    const init = { headers: {}, ...opts };
    if (opts.body && typeof opts.body !== "string") {
      init.body = JSON.stringify(opts.body);
      init.headers["Content-Type"] = "application/json";
    }
    const res = await fetch(path, init);
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const err = new Error((data && (data.detail || data.message)) ||
        (res.status === 404 ? "This review link is not available." : `${res.status} ${res.statusText}`));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /* ------------------------------------------------------------ AI generate + reveal
     Answers are fetched complete from the JSON endpoint, shown with a calm
     shimmer while Local AI works, then revealed word by word. */
  const aiInFlightControllers = new Set();
  const aiRevealControllers = new Map();
  let aiRevealSeq = 0;
  let activeAskController = null;
  let activeAskRevealContainer = null;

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

  function aiShimmerHtml(label = "Searching indexed documents...") {
    return `<div class="ai-shimmer" role="status" aria-label="${esc(label)}"><span class="cp-spinner"></span><span class="ai-shimmer-label">${esc(label)}</span></div>`;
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
  // Resolves true on completion/click-through, false when cancelled.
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

  function formatClientAnswerHtml(text) {
    const paragraphs = String(text ?? "").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    if (!paragraphs.length) return "";
    return paragraphs.map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
  }

  function showToast(message, bad = false) {
    const el = $("#cp-toast");
    if (!el) return;
    el.textContent = message;
    el.classList.toggle("bad", Boolean(bad));
    el.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove("show"), 4800);
  }

  function setSaveState(indicator, kind, text) {
    if (!indicator) return;
    indicator.className = `cp-save ${kind}`.trim();
    indicator.textContent = text;
  }

  /* ------------------------------------------------------------ load / error */
  async function load() {
    if (!TOKEN) { showError({ status: 404 }); return; }
    try {
      state.data = await api(`/api/client/${encodeURIComponent(TOKEN)}`);
    } catch (error) {
      showError(error);
      return;
    }
    const assessment = state.data.assessment || {};
    state.submitted = assessment.client_review_status === "completed";
    state.submittedAt = assessment.client_submitted_at || "";
    try { state.name = localStorage.getItem(nameStorageKey()) || ""; } catch { /* private mode */ }
    if (!state.name && assessment.client_reviewer_name) {
      state.name = assessment.client_reviewer_name;
    }
    state.commentOpen = new Map();
    render();
  }

  function showError(error) {
    cancelAllAiReveals();
    footer.hidden = true;
    const message = error && error.status === 404
      ? "This link may have been replaced, or the review is no longer shared. Your report has not been changed."
      : (error && error.message) || "The review could not be loaded. Check that the app is still running.";
    main.innerHTML = `<section class="cp-error" role="alert">
      <span class="cp-eyebrow">${esc(brandName())} · Client review</span>
      <h1>We couldn’t open this review</h1>
      <p>${esc(message)}</p>
      <p class="cp-error-hint">Please ask your consultant for a fresh client review link.</p>
    </section>`;
  }

  /* ------------------------------------------------------------ render */
  function render() {
    cancelAllAiReveals();
    const data = state.data;
    if (!data) return;

    state.comments = new Map((data.comments || []).map((comment) => [
      `${comment.item_type}:${comment.item_id}`, comment,
    ]));
    state.itemByKey = new Map(
      [...(data.readiness.items || []), ...(data.development.items || [])]
        .map((item) => [itemKey(item), item])
    );

    const readinessPriority = (data.readiness.items || [])
      .filter((item) => item.status === "gap")
      .sort((a, b) => {
        const order = { High: 0, Medium: 1, Low: 2 };
        return (order[a.priority] ?? 9) - (order[b.priority] ?? 9) ||
          String(a.item_id).localeCompare(String(b.item_id), undefined, { numeric: true });
      });
    const developmentPriority = (data.development.items || []).filter((item) =>
      item.required_before_pilot && !["complete", "na"].includes(item.status));
    const priorityItems = [...readinessPriority, ...developmentPriority];

    const readinessOnTrack = (data.readiness.items || []).filter((item) => item.status !== "gap");
    const developmentOnTrack = (data.development.items || []).filter(
      (item) => !developmentPriority.includes(item));

    main.innerHTML = [
      heroHtml(data),
      confirmationHtml(data),
      levelsHtml(data),
      globalAskHtml(),
      priorityHtml(priorityItems),
      onTrackHtml(readinessOnTrack, developmentOnTrack),
      generalCommentHtml(),
    ].join("");

    footer.hidden = false;
    renderFooter();
    bindEvents();
  }

  function heroHtml(data) {
    const assessment = data.assessment;
    const verdict = data.verdict;
    const pill = verdict.code === "ready"
      ? `<span class="cp-pill ready">Ready</span>`
      : verdict.code === "gaps_to_close"
        ? `<span class="cp-pill attention">Needs Attention</span>`
        : `<span class="cp-pill action">Action Required</span>`;
    return `<section class="cp-hero">
      <span class="cp-eyebrow">AI readiness review</span>
      <h1>${esc(assessment.client_name || "Your organisation")}</h1>
      <p class="cp-hero-sub">${esc(assessment.project_name || "AI readiness assessment")}</p>
      <div class="cp-verdict ${esc(verdict.code)}">
        <div class="cp-verdict-top">
          <span class="cp-eyebrow">Our view · Target stage ${esc(assessment.target_stage_label)}</span>
          ${pill}
        </div>
        <h2>${esc(verdict.headline)}</h2>
        <p>${esc(verdict.reason)}</p>
      </div>
    </section>`;
  }

  function confirmationHtml(data) {
    if (!state.submitted) return "";
    const reviewer = data.assessment.client_reviewer_name || state.name;
    const submittedAt = data.assessment.client_submitted_at || state.submittedAt;
    const thanks = reviewer ? `Thanks, ${esc(reviewer)}` : "Thanks";
    return `<section class="cp-confirmation" role="status">
      <div class="cp-confirmation-mark" aria-hidden="true">✓</div>
      <div>
        <span class="cp-eyebrow">Review submitted</span>
        <h2>${thanks} — your review is with your consultant.</h2>
        <p>Submitted ${esc(fmtDateTime(submittedAt) || "just now")} ·
          ${plural(data.comment_count || 0, "comment")} shared.
          Your comments are now read-only, but you can keep reading the report and asking questions.</p>
      </div>
    </section>`;
  }

  function levelsHtml(data) {
    return `<section class="cp-card cp-levels" aria-label="Readiness by level">
      <div class="cp-section-head compact">
        <h2>Readiness by level</h2>
        <p>Your average score out of 5. The orange marker shows the target for ${esc(data.assessment.target_stage_label || "this stage")}.</p>
      </div>
      ${(data.levels || []).map((level) => {
        const percent = Math.max(0, Math.min(100, Math.round(level.average_percent || 0)));
        const target = Math.max(0, Math.min(99, Math.round(level.target_percent || 0)));
        return `<div class="cp-level ${level.status === "gap" ? "gap" : ""}">
          <div class="cp-level-head">
            <b>${esc(level.short_name || level.name)} Readiness</b>
            <span><strong>${Number(level.average || 0).toFixed(1)}</strong> / 5 · ${level.answered}/${level.total} answered</span>
          </div>
          <div class="cp-meter" role="progressbar" aria-valuemin="0" aria-valuemax="5" aria-valuenow="${Number(level.average || 0)}" aria-label="${esc(level.short_name || level.name)} readiness" title="Your score ${esc(level.average)} out of 5; stage target ${esc(level.target_average)}">
            <div class="cp-meter-fill" style="width:${percent}%"></div>
            <span class="cp-meter-target" style="left:${target}%" aria-hidden="true"></span>
          </div>
          <div class="cp-meter-key">
            <span>Your score <b>${Number(level.average || 0).toFixed(1)}</b></span>
            <span>Stage target <b>${Number(level.target_average || 0).toFixed(1)}</b></span>
          </div>
        </div>`;
      }).join("")}
    </section>`;
  }

  function globalAskHtml() {
    return `<section class="cp-card cp-ask-card">
      <span class="cp-eyebrow">Ask about this report</span>
      <h2>Questions? Ask away.</h2>
      <p>This answer comes from your own review only. Nothing leaves this laptop.</p>
      <form class="cp-ask-row" id="cp-global-ask">
        <input class="cp-input" id="cp-global-input" type="text" autocomplete="off"
          placeholder="e.g. What should we focus on first?" aria-label="Ask a question about this report">
        <button class="cp-btn" type="submit">Ask</button>
      </form>
      <div class="cp-starters">
        <button type="button" class="cp-starter" data-global-prompt="What does my result mean?">What does my result mean?</button>
        <button type="button" class="cp-starter" data-global-prompt="What should we focus on first?">What should we focus on first?</button>
        <button type="button" class="cp-starter" data-global-prompt="What happens after the pilot?">What happens after the pilot?</button>
      </div>
      <div class="cp-answer" id="cp-global-answer" aria-live="polite"></div>
    </section>`;
  }

  function priorityHtml(items) {
    const body = items.length
      ? items.map((item) => itemCardHtml(item, true)).join("")
      : `<div class="cp-clear">
          <span class="cp-clear-mark" aria-hidden="true">✓</span>
          <div><b>Nothing is blocking you at this stage.</b>
          <p>Every must-have item and the minimum standards for ${esc(state.data.assessment.target_stage_label)}
            are covered. Keep the good work going.</p></div>
        </div>`;
    return `<section class="cp-section" id="cp-priority">
      <div class="cp-section-head">
        <span class="cp-eyebrow">${items.length ? "Priority items" : "You’re in good shape"}</span>
        <h2>${items.length ? "Needs attention first" : "Nothing needs attention"}${items.length ? `<span class="cp-count">${items.length}</span>` : ""}</h2>
        <p>${items.length
          ? "These are the items that need attention before the pilot. Add a comment or ask a question about any of them."
          : "There are no readiness gaps or required-before-pilot items open for this stage."}</p>
      </div>
      ${body}
    </section>`;
  }

  function onTrackHtml(readinessItems, developmentItems) {
    const total = readinessItems.length + developmentItems.length;
    const groups = [];
    if (readinessItems.length) {
      groups.push(`<div class="cp-group-title">Readiness — on track</div>
        ${readinessItems.map((item) => itemCardHtml(item, false)).join("")}`);
    }
    if (developmentItems.length) {
      groups.push(`<div class="cp-group-title">Development — on track or lower priority</div>
        ${developmentItems.map((item) => itemCardHtml(item, false)).join("")}`);
    }
    if (!total) return "";
    return `<details class="cp-collapse" id="cp-ontrack">
      <summary>
        <span class="cp-summary-copy">
          <span><b>Everything on track</b> <span class="cp-count">${total} item${total === 1 ? "" : "s"}</span></span>
          <small>Ready items and things that can wait until after the pilot.</small>
        </span>
        <span class="cp-chevron" aria-hidden="true"></span>
      </summary>
      <div class="cp-collapse-body">${groups.join("")}</div>
    </details>`;
  }

  function itemMetaHtml(item) {
    if (item.item_type === "readiness") {
      const score = item.score == null ? "Not yet assessed" : `${item.score}/5 · ${item.score_label}`;
      const minimum = item.minimum == null ? "No stage minimum" : `${item.minimum}/5`;
      return `<span>${esc(item.level_name || "Readiness")}</span>
        <span>Your score <b>${esc(score)}</b></span>
        <span>Stage minimum <b>${esc(minimum)}</b></span>`;
    }
    const timing = item.required_before_pilot
      ? "Required before pilot"
      : item.group === "later" ? "Can wait until after pilot" : "Can progress around the pilot";
    return `<span>${esc(item.foundation_name || "Development")}</span>
      <span>Status <b>${esc(item.status_label)}</b></span>
      <span>${esc(timing)}</span>`;
  }

  function itemCardHtml(item, priority) {
    const key = itemKey(item);
    const comment = state.comments.get(key);
    const cleanId = safeId(key);
    const pillClass = item.badge === "Ready"
      ? "ready" : item.badge === "Required Before Pilot" ? "action" : "attention";
    const pillLabel = item.badge === "Ready"
      ? "Ready" : item.badge === "Required Before Pilot" ? "Action Required" : "Needs Attention";
    const locked = state.submitted ? " readonly" : "";
    const prompted = priority ? " priority" : " ready";
    const hasComment = Boolean(comment && String(comment.comment_text || "").trim());
    const commentOpen = commentVisible(key);
    return `<article class="cp-item${prompted}" id="cp-item-${cleanId}">
      <div class="cp-item-head">
        <div class="cp-item-title">
          <span class="cp-item-id">${esc(item.item_id)}</span>
          <h3>${esc(item.title)}</h3>
        </div>
        <span class="cp-pill ${pillClass}">${pillLabel}</span>
      </div>
      <div class="cp-item-meta">${itemMetaHtml(item)}</div>
      ${item.why ? `<p class="cp-item-why">${esc(item.why)}</p>` : ""}
      <div class="cp-item-actions">
        <button class="cp-btn sm ghost" type="button" data-comment-toggle="${esc(key)}"
          aria-expanded="${commentOpen}" aria-controls="comment-panel-${cleanId}">${commentOpen ? "Hide comment" : hasComment ? "Show comment" : "Add comment"}</button>
        <button class="cp-btn sm ghost" type="button" data-ask-toggle="${esc(key)}"
          aria-expanded="false" aria-controls="ask-panel-${cleanId}">Ask</button>
        <span class="cp-save${comment ? " saved" : ""}" data-save-for="${esc(key)}"
          role="status" aria-live="polite">${comment ? "Saved" : ""}</span>
      </div>
      <div class="cp-comment-panel" id="comment-panel-${cleanId}" data-comment-panel="${esc(key)}" ${commentOpen ? "" : "hidden"}>
        <label class="cp-comment-label" for="comment-${cleanId}">Your comment <span class="cp-item-hint">Only your consultant sees this.</span></label>
        <textarea class="cp-textarea cp-comment" id="comment-${cleanId}"
          data-comment-key="${esc(key)}" data-item-type="${esc(item.item_type)}"
          data-item-id="${esc(item.item_id)}" placeholder="Add a comment for your consultant…"${locked}
          aria-label="Comment on ${esc(item.item_id)} ${esc(item.title)}">${esc(comment ? comment.comment_text : "")}</textarea>
      </div>
      <div class="cp-ask-panel" id="ask-panel-${cleanId}" data-ask-panel="${esc(key)}" hidden>
        <div class="cp-starters">
          <button type="button" class="cp-starter" data-prompt="What does this mean for us?">What does this mean for us?</button>
          <button type="button" class="cp-starter" data-prompt="Why does this matter before the pilot?">Why does this matter?</button>
          <button type="button" class="cp-starter" data-prompt="What could we do next?">What could we do next?</button>
        </div>
        <textarea class="cp-textarea" data-ask-input
          placeholder="Ask a question about this item…" aria-label="Ask a question about ${esc(item.item_id)}"></textarea>
        <button class="cp-btn sm" type="button" data-ask-send>Ask</button>
        <div class="cp-answer" data-ask-answer aria-live="polite"></div>
      </div>
    </article>`;
  }

  function generalCommentHtml() {
    const key = "general:general";
    const comment = state.comments.get(key);
    const locked = state.submitted ? " readonly" : "";
    return `<section class="cp-card cp-general">
      <h2>Anything else?</h2>
      <p>Share any overall thoughts, questions or context for your consultant.</p>
      <div class="cp-comment-label">
        <span>Overall comment</span>
        <span class="cp-save${comment ? " saved" : ""}" data-save-for="${key}"
          role="status" aria-live="polite">${comment ? "Saved" : ""}</span>
      </div>
      <textarea class="cp-textarea cp-comment" id="comment-general_general"
        data-comment-key="${key}" data-item-type="general" data-item-id="general"
        placeholder="Anything else you’d like your consultant to know…"${locked}
        aria-label="Overall comment for your consultant">${esc(comment ? comment.comment_text : "")}</textarea>
    </section>`;
  }

  /* ------------------------------------------------------------ footer */
  function renderFooter() {
    if (!state.data) { footer.hidden = true; return; }
    footer.hidden = false;
    if (state.submitted) {
      const reviewer = state.data.assessment.client_reviewer_name || state.name;
      footer.innerHTML = `<div class="cp-footer-inner cp-submitted">
        <div class="cp-submitted-mark" aria-hidden="true">✓</div>
        <div class="cp-submitted-copy">
          <b>Review submitted${reviewer ? ` by ${esc(reviewer)}` : ""}</b>
          <p>Submitted ${esc(fmtDateTime(state.data.assessment.client_submitted_at || state.submittedAt) || "just now")}
            · ${plural(state.data.comment_count || 0, "comment")} shared. Your comments are now read-only.</p>
        </div>
      </div>`;
      return;
    }
    footer.innerHTML = `<div class="cp-footer-inner">
      <div class="cp-footer-fields">
        <div class="cp-footer-row">
          <div class="cp-footer-name">
            <label for="cp-name">Your name (optional)</label>
            <input class="cp-input" id="cp-name" type="text" autocomplete="name"
              placeholder="e.g. Jane Smith" value="${esc(state.name)}">
          </div>
          <div class="cp-footer-note">
            Comments save automatically as you type.
          </div>
        </div>
      </div>
      <button class="cp-btn primary cp-submit" id="cp-submit" type="button">Submit Review &amp; Comments</button>
    </div>`;
    const nameInput = $("#cp-name");
    nameInput.addEventListener("input", () => {
      state.name = nameInput.value;
      try { localStorage.setItem(nameStorageKey(), state.name); } catch { /* private mode */ }
    });
    $("#cp-submit").addEventListener("click", submitReview);
  }

  /* ------------------------------------------------------------ comments */
  function applyComment(key, comment) {
    const data = state.data;
    if (comment) {
      state.comments.set(key, comment);
      data.comments = (data.comments || []).filter(
        (entry) => `${entry.item_type}:${entry.item_id}` !== key);
      data.comments.push(comment);
    } else {
      state.comments.delete(key);
      data.comments = (data.comments || []).filter(
        (entry) => `${entry.item_type}:${entry.item_id}` !== key);
    }
    data.comment_count = (data.comments || []).length;
  }

  function bindComment(textarea) {
    const key = textarea.dataset.commentKey;
    const indicator = $(`[data-save-for="${key}"]`);
    const locked = textarea.hasAttribute("readonly");
    let savedText = textarea.value.trim();
    let requestedText = savedText;
    let pending = 0;
    let timer = null;
    let chain = Promise.resolve(true);

    const showSaved = () => setSaveState(
      indicator, savedText ? "saved" : "", savedText ? "Saved" : "");

    const persist = () => {
      if (locked) return Promise.resolve(true);
      const trimmed = textarea.value.trim();
      if (!pending && trimmed === savedText && requestedText === savedText) {
        showSaved();
        return Promise.resolve(true);
      }
      if (pending && trimmed === requestedText) {
        setSaveState(indicator, "saving", "Saving…");
        return chain;
      }
      requestedText = trimmed;
      setSaveState(indicator, "saving", "Saving…");
      const snapshot = textarea.value;
      pending += 1;
      const task = chain.then(async () => {
        try {
          const result = await api(`/api/client/${encodeURIComponent(TOKEN)}/comments`, {
            method: "PUT",
            body: {
              item_type: textarea.dataset.itemType,
              item_id: textarea.dataset.itemId,
              comment_text: snapshot,
              author_name: state.name,
            },
          });
          applyComment(key, result.comment);
          savedText = snapshot.trim();
          if (textarea.value.trim() === savedText && requestedText === savedText) {
            showSaved();
          }
          return true;
        } catch {
          if (textarea.value.trim() === snapshot.trim() && requestedText === snapshot.trim()) {
            setSaveState(indicator, "error", "Not saved");
          }
          return false;
        } finally {
          pending -= 1;
        }
      });
      chain = task;
      return task;
    };

    textarea._flush = async () => {
      if (timer) { clearTimeout(timer); timer = null; }
      return persist();
    };
    if (locked) return;

    textarea.addEventListener("input", () => {
      if (timer) clearTimeout(timer);
      const trimmed = textarea.value.trim();
      if (!pending && trimmed === savedText && requestedText === savedText) {
        showSaved();
        timer = null;
        return;
      }
      setSaveState(indicator, "saving", "Saving…");
      timer = setTimeout(() => { timer = null; persist(); }, 700);
    });
    textarea.addEventListener("blur", () => {
      if (timer) { clearTimeout(timer); timer = null; }
      persist();
    });
  }

  async function submitReview() {
    if (state.submitted || !state.data) return;
    const button = $("#cp-submit");
    if (!button) return;
    const oldHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<span class="cp-spinner"></span> Submitting…';
    const boxes = $$("[data-comment-key]").filter((box) => box._flush && !box.hasAttribute("readonly"));
    const results = await Promise.all(boxes.map((box) => box._flush()));
    if (results.some((ok) => ok === false)) {
      button.disabled = false;
      button.innerHTML = oldHtml;
      showToast("Some comments could not be saved. Please check the app is still running and try again.", true);
      return;
    }
    try {
      const result = await api(`/api/client/${encodeURIComponent(TOKEN)}/complete`, {
        method: "POST",
        body: { reviewer_name: state.name || "" },
      });
      state.submitted = true;
      state.submittedAt = result.submitted_at || new Date().toISOString();
      try { state.data = await api(`/api/client/${encodeURIComponent(TOKEN)}`); } catch { /* keep local view */ }
      showToast("Thank you — your review has been submitted to your consultant.");
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (error) {
      button.disabled = false;
      button.innerHTML = oldHtml;
      showToast(error.message || "Could not submit your review. Please try again.", true);
    }
  }

  /* ------------------------------------------------------------ ask AI */
  async function requestAnswer(question, item, answerEl, button) {
    const text = String(question || "").trim();
    if (!text) {
      answerEl.textContent = "Type a question first.";
      return;
    }
    if (button.disabled) return;
    const body = { question: text };
    if (item) { body.item_type = item.item_type; body.item_id = item.item_id; }
    // A new question supersedes any generation/reveal still in flight
    // (in another panel or this one) so answers never collide.
    try { activeAskController?.abort(); } catch { /* already settled */ }
    if (activeAskRevealContainer) cancelAiReveal(activeAskRevealContainer);
    const controller = trackAiController(makeAiAbortController());
    activeAskController = controller;
    const oldHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<span class="cp-spinner"></span> Searching...';
    answerEl.classList.remove("offline");
    answerEl.innerHTML = aiShimmerHtml();
    try {
      const result = await api(`/api/client/${encodeURIComponent(TOKEN)}/ask`, {
        method: "POST", body, signal: controller.signal,
      });
      const answerHtml = formatClientAnswerHtml(
        result.answer || "I could not find that in your report.");
      answerEl.innerHTML = answerHtml || esc(result.answer || "I could not find that in your report.");
      activeAskRevealContainer = answerEl;
      await revealWordsSmoothly(answerEl);
      if (activeAskRevealContainer === answerEl) activeAskRevealContainer = null;
      if (result.offline) {
        answerEl.classList.add("offline");
        const note = document.createElement("span");
        note.className = "cp-note";
        note.textContent = "You can keep reading and leaving comments while Local AI restarts.";
        answerEl.appendChild(note);
      }
    } catch (error) {
      if (error && error.name === "AbortError") {
        if (answerEl.querySelector(".ai-shimmer")) answerEl.innerHTML = "";
        return;
      }
      answerEl.classList.add("offline");
      answerEl.textContent = error.status === 503
        ? OFFLINE_QUESTION_MESSAGE
        : (error.message || "Could not answer that just now. Please try again.");
    } finally {
      if (activeAskController === controller) activeAskController = null;
      untrackAiController(controller);
      button.disabled = false;
      button.innerHTML = oldHtml;
    }
  }

  function bindAskPanel(panel) {
    const key = panel.dataset.askPanel;
    const item = state.itemByKey.get(key);
    if (!item) return;
    const input = $("[data-ask-input]", panel);
    const answerEl = $("[data-ask-answer]", panel);
    const button = $("[data-ask-send]", panel);
    const ask = () => requestAnswer(input.value, item, answerEl, button);
    button.addEventListener("click", ask);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        ask();
      }
    });
    $$("[data-prompt]", panel).forEach((starter) => {
      starter.addEventListener("click", () => {
        input.value = starter.dataset.prompt;
        requestAnswer(input.value, item, answerEl, button);
      });
    });
  }

  function bindEvents() {
    $$("[data-comment-key]").forEach(bindComment);
    $$("[data-ask-panel]").forEach(bindAskPanel);
    $$("[data-comment-toggle]").forEach((button) => {
      button.addEventListener("click", () => {
        const key = button.dataset.commentToggle;
        const panel = $(`[data-comment-panel="${key}"]`);
        if (!panel) return;
        const field = $(".cp-comment", panel);
        const nextOpen = !commentVisible(key);
        state.commentOpen.set(key, nextOpen);
        panel.hidden = !nextOpen;
        button.setAttribute("aria-expanded", String(nextOpen));
        const hasText = field ? Boolean(field.value.trim()) : commentHasText(key);
        button.textContent = nextOpen ? "Hide comment" : hasText ? "Show comment" : "Add comment";
        if (nextOpen && field && !field.hasAttribute("readonly")) field.focus();
      });
    });
    $$("[data-ask-toggle]").forEach((button) => {
      button.addEventListener("click", () => {
        const panel = $(`[data-ask-panel="${button.dataset.askToggle}"]`);
        if (!panel) return;
        panel.hidden = !panel.hidden;
        button.setAttribute("aria-expanded", String(!panel.hidden));
        if (!panel.hidden) $("[data-ask-input]", panel)?.focus();
      });
    });
    const form = $("#cp-global-ask");
    const answerEl = $("#cp-global-answer");
    const askGlobal = (question, button) => requestAnswer(
      question, null, answerEl, button || $("button[type=submit]", form));
    if (form) {
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        askGlobal($("#cp-global-input").value, $("button[type=submit]", form));
      });
    }
    $$("[data-global-prompt]").forEach((starter) => {
      starter.addEventListener("click", () => {
        const input = $("#cp-global-input");
        input.value = starter.dataset.globalPrompt;
        askGlobal(input.value, $("button[type=submit]", form));
      });
    });
  }

  load();
})();
