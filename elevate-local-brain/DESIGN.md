# DESIGN.md — Local Consulting Workspace Design Bible

> **Mandatory Rule for AI Coding Agents:** Read this entire file before writing or editing any UI code, CSS, or layout. Every screen, component, colour, spacing value, and interaction must strictly conform to this specification. Never invent one-off styles, new colours, or unapproved UI patterns.

---

## 1. What You Are Building
A native-feeling, offline-first desktop workspace (Windows & Linux) for a consulting practice. It keeps client data strictly on-device while syncing documents with OneDrive or Google Drive and running local on-device AI (Ollama) for private document Q&A.

**Primary Views (Flat Sitemap — Max 2 Levels Deep):**
1. **Documents** — Browse, filter (`.docx`, `.xlsx`, `.pdf`), search, and preview synced client files.
2. **Ask** — Offline local-AI Q&A over indexed client documents with explicit file citations and honest "nothing relevant found" states.
3. **Sync & Conflicts** — OneDrive / Google Drive connection switcher, sync status, and side-by-side PC vs. Phone conflict resolution with AI-assisted wording merge and `Apply & Save`.
4. **Readiness** — Step-by-step Client AI Readiness assessment wizard and clean results/export view.
5. **Local AI** — On-device model selector (installed vs. available), context window, keep-warm timer, temperature/creativity control, and quiet runtime status.

---

## 2. Soul, Mental Image & Ruthless Elimination
- **Emotional Anchors:** Calm, Assured.
- **Mental Image:** Thick matte cotton paper on a sunlit drafting desk beside a heavy brass ruler—quiet, private, tactile, and uncluttered.
- **Design Language:** Swiss Editorial Flatness meets Native Desktop Utility. Hierarchy comes from typography, `8px` spacing rhythm, and `1px` hairline dividers—not boxes or shadows.
- **Primary Visual Motif:** Clean editorial redlines for document comparisons/conflicts, crisp typographic headers, and a quiet 8px hardware-style status dot for local AI & sync readiness.

### Hard "Never Do" Rules (Anti-Slop Guardrails)
- **NO** purple, cyan, or multi-stop gradients anywhere.
- **NO** sparkle (`✨`), magic wand, or robot icons next to AI features.
- **NO** nested cards (never put bordered boxes inside bordered boxes).
- **NO** heavy drop shadows (max shadow allowed: `0 1px 2px rgba(23, 27, 33, 0.06)` on floating popovers/modals only).
- **NO** filler dashboard KPI tiles ("14 files indexed!"), oversized welcome banners, or generic chat-bubble layouts where a clean cited answer column belongs.
- **NO** external CDN calls for fonts, icons, or stylesheets—everything must run 100% offline.
- **NO** buzzword labels in UI copy (avoid "Governance", "Brain", "Hub", or "Compass"; use plain English: *Documents*, *Ask*, *Sync*, *Readiness*, *Local AI*).
- **MAX ONE** solid primary-filled button per visible view. All other actions use Secondary (outline) or Ghost styling.

---

## 3. Core One-Way User Flows & Post-Action States
Design every screen around clean task completion with explicit feedback:
1. **Search & Inspect:** Type in search bar (live filter after 150ms debounce) → Filter by file type pill → Click row → Opens document preview pane (never navigates away from list context unless full-screen requested).
2. **Ask a Document:** Enter question → Show calm inline progress text (*"Searching indexed documents..."*) → Render structured answer with clickable source filename + page/section citations. If no match exists, show a calm, plain-language empty state with a shortcut to check indexed folders.
3. **Resolve Sync Conflict:** Select conflicted file → View clean 2-column diff (PC vs. Phone) → Optionally generate combined wording in an editorial diff block → Click `Apply & Save` → Show subtle inline `"Saved and synced"` confirmation banner and clear the conflict badge.
4. **Switch Storage / Model:** Change setting → Validate silently → Show quiet `"Active"` status pill without jarring modal popups.

---

## 4. Design Tokens (Exact Values Only)

### Colour Palette (60–30–10 Budget — All Text >= 4.5:1 WCAG AA Contrast)
*Note: Swap `--accent-primary` to match exact brand hex if updated; keep contrast >= 7:1 with white text.*

```css
:root {
  /* 60% — Calm Canvas & Surfaces */
  --bg-shell: #F6F5F0;        /* Window frame, sidebar rail, subtle panels */
  --bg-surface: #FFFFFF;      /* Active workspace, reading sheet, inputs */
  --bg-subtle: #EFEDE6;       /* Hover rows, recessed controls, table headers */

  /* 30% — Structural Neutrals & Ink */
  --border-hairline: #E2E0D8; /* Primary section & row dividers (1px solid) */
  --border-strong: #C8C4B8;   /* Focused borders, button outlines */
  --text-primary: #171B21;    /* Headings, primary body, active nav */
  --text-secondary: #4A535E;  /* Subtitles, table descriptions */
  --text-muted: #5A6470;      /* Metadata, timestamps, helper copy (5.5:1+) */

  /* 10% — Brand & Semantic Status (Always pair with icon or text label) */
  --accent-primary: #1B3B5A;       /* Primary CTA, active indicator, focus ring */
  --accent-primary-hover: #142D45;
  --accent-tint: #EDF2F7;          /* Active nav highlight, selected row tint */

  --status-ready: #1D6B49;         /* Synced, local model warm/ready */
  --status-ready-bg: #EAF5EF;
  --status-conflict: #9A4712;      /* PC vs Phone conflict, attention needed */
  --status-conflict-bg: #FDF1E8;
  --status-error: #B42318;         /* Failed sync, validation error */
  --status-error-bg: #FCECEB;
}
```
