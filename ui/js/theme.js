// Themes, the pdf-tools way: <html data-theme="…"> picks a set of tokens
// (see css/base.css), "system" follows the OS between plain light and dark.
// This is a classic script loaded in <head> — not a module — so the theme
// is on the page before first paint instead of flashing in after it.
"use strict";

window.Theme = (() => {
  const KEY = "shelf.theme";
  const THEMES = [
    ["system", "system (light/dark)"],
    ["light", "light"],
    ["dark", "dark"],
    ["shelf", "shelf (original)"],
    ["solarized-light", "solarized light"],
    ["solarized-dark", "solarized dark"],
    ["nord", "nord"],
    ["dracula", "dracula"],
    ["gruvbox", "gruvbox"],
    ["catppuccin-latte", "catppuccin latte"],
    ["catppuccin-mocha", "catppuccin mocha"],
    ["tokyo-night", "tokyo night"],
  ];
  const darkQuery = matchMedia("(prefers-color-scheme: dark)");
  let choice = "system";
  try {
    choice = localStorage.getItem(KEY) || "system";
  } catch {
    // storage blocked — system it is
  }
  if (!THEMES.some(([id]) => id === choice)) choice = "system";

  function apply() {
    const root = document.documentElement;
    root.dataset.theme = choice === "system" ? (darkQuery.matches ? "dark" : "light") : choice;
    // browser/OS chrome (mobile address bar, PWA title bar) follows along
    const bg = getComputedStyle(root).getPropertyValue("--bg").trim();
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
      m.removeAttribute("media");
      if (bg) m.content = bg;
    }
  }

  darkQuery.addEventListener("change", () => choice === "system" && apply());
  apply();
  // the stylesheet may not have parsed when this first ran
  document.addEventListener("DOMContentLoaded", apply);

  return {
    THEMES,
    get: () => choice,
    set(id) {
      choice = id;
      try {
        localStorage.setItem(KEY, id);
      } catch {
        // ignore
      }
      apply();
    },
  };
})();
