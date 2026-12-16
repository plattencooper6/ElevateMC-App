// Loads the single brand config (app/static/brand.json) and applies it to the
// static pages, marks, favicon and CSS custom properties. No build step, no CDN.
(() => {
  "use strict";

  const BRAND_URL = "/static/brand.json";

  function cssVars(palette) {
    return Object.entries(palette || {}).map(([key, value]) => {
      if (!/^[a-z0-9-]+$/i.test(key) || typeof value !== "string") return "";
      if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return "";
      return `--${key}:${value};`;
    }).join("");
  }

  function themeCss(brand) {
    const light = cssVars(brand.palette);
    const dark = cssVars(brand.dark_palette);
    return `:root{${light}}${dark ? `html[data-theme="dark"]{${dark}}` : ""}`;
  }

  function faviconUri(svg) {
    const safe = String(svg || "").replace(/^<\?xml[^>]*>\s*/i, "");
    return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(safe)))}`;
  }

  function applyBrand(brand) {
    if (!brand || typeof brand !== "object") return;
    window.__BRAND = brand;
    window.__BRAND_NAME = String(brand.name || "");

    const name = String(brand.name || "");
    const subtitle = String(brand.subtitle || "");
    const reviewLabel = String(brand.client_review_label || "");
    const description = String(brand.description || "");
    const mark = (brand.mark && (brand.mark.svg || brand.mark.icon_svg)) || "";

    document.querySelectorAll("[data-brand='name']").forEach((el) => { el.textContent = name; });
    document.querySelectorAll("[data-brand='subtitle']").forEach((el) => { el.textContent = subtitle; });
    document.querySelectorAll("[data-brand='client-review-label']").forEach((el) => { el.textContent = reviewLabel; });
    document.querySelectorAll("[data-brand='mark']").forEach((el) => { el.innerHTML = mark; });
    document.querySelectorAll("[data-brand='description']").forEach((el) => {
      if (el.tagName === "META") el.setAttribute("content", description);
      else el.textContent = description;
    });

    const titleTemplate = document.documentElement.dataset.brandTitle || "";
    if (titleTemplate) {
      const resolved = name && subtitle && reviewLabel
        ? titleTemplate
          .replaceAll("{name}", name)
          .replaceAll("{subtitle}", subtitle)
          .replaceAll("{client_review_label}", reviewLabel)
        : titleTemplate;
      document.title = resolved;
    }

    const favSvg = brand.mark && brand.mark.favicon_svg;
    if (favSvg) {
      document.querySelectorAll("link[rel='icon']").forEach((link) => {
        link.setAttribute("href", faviconUri(favSvg));
      });
    }

    let style = document.getElementById("brand-theme");
    if (!style) {
      style = document.createElement("style");
      style.id = "brand-theme";
      document.head.appendChild(style);
    }
    style.textContent = themeCss(brand);
  }

  async function loadBrand() {
    try {
      const res = await fetch(BRAND_URL, { cache: "no-store" });
      if (!res.ok) return;
      applyBrand(await res.json());
    } catch {
      /* Static pages retain their server-rendered defaults. */
    }
  }

  window.BrandConfig = { load: loadBrand, apply: applyBrand };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", loadBrand, { once: true });
  } else {
    loadBrand();
  }
})();
