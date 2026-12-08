// The published web page: search what's on the shelf. Read-only, fed by
// movies.json (written and pushed by the desktop's "publish"). Built for a
// phone in a store aisle — one box, instant results, a plain yes/no answer
// at the top, and a sheet with the details when you tap one. It is
// deliberately *not* a copy of the desktop app: no views, sorting, editing
// or setup lives here.
import { listMovies, coverSources, isWatched, lastWatched } from "./store.js";
import { matcher } from "./match.js";
import { attachSuggest } from "./suggest.js";
import { imdbUrl, wikipediaUrl, webUrl } from "./links.js";

const $ = (sel) => document.querySelector(sel);
const MAX_ROWS = 80; // past this, keep typing
const RECENT = 24;

let movies = [];
let format = "all";
let searchUi = null;
let lastQuery = "";
// a phone: picking a suggestion drops the keyboard so the results show
const touch = matchMedia("(pointer: coarse)").matches;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** Thumbnail with a fallback chain (published thumb → remote poster →
 * text tile), same as the desktop's posterEl. */
function art(movie) {
  const sources = coverSources(movie);
  if (!sources.length) return el("div", "poster-fallback", movie.title);
  const img = document.createElement("img");
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = "";
  if (movie.rounded) img.classList.add("rounded-top");
  let i = 0;
  img.src = sources[0];
  img.addEventListener("error", () => {
    if (++i < sources.length) img.src = sources[i];
    else img.replaceWith(el("div", "poster-fallback", movie.title));
  });
  return img;
}

const meta = (m) => [m.year, m.runtime && `${m.runtime} min`, m.director].filter(Boolean).join(" · ");

function row(movie) {
  const li = el("li", "result");
  li.tabIndex = 0;
  const thumb = el("div", "thumb");
  thumb.append(art(movie));
  const text = el("div", "text");
  text.append(el("div", "title", movie.title), el("div", "meta", meta(movie)));
  const side = el("div", "side");
  side.append(el("span", `badge f${movie.format}`, movie.format));
  if (isWatched(movie)) side.append(el("span", "seen", "seen"));
  li.append(thumb, text, side);
  const open = () => {
    searchUi?.remember($("#q").value); // a search that found something is worth keeping
    showSheet(movie);
  };
  li.addEventListener("click", open);
  li.addEventListener("keydown", (e) => e.key === "Enter" && open());
  return li;
}

function render() {
  const q = $("#q").value.trim();
  const pool = format === "all" ? movies : movies.filter((m) => m.format === format);
  const answer = $("#answer");
  const results = $("#results");
  const more = $("#more");
  answer.className = "answer";

  let list;
  if (!q) {
    // nothing typed: the newest arrivals, as a "what did I get lately"
    list = pool
      .slice()
      .sort((a, b) => (b.added_at ?? "").localeCompare(a.added_at ?? ""))
      .slice(0, RECENT);
    answer.textContent = movies.length ? "recently added" : "nothing published yet.";
    answer.classList.add("label");
  } else {
    const score = matcher(q);
    list = pool
      .map((m) => [score(m), m])
      .filter(([s]) => s > 0)
      .sort((a, b) => b[0] - a[0] || a[1].title.localeCompare(b[1].title))
      .map(([, m]) => m);
    if (!list.length) {
      answer.textContent = `not on the shelf${format === "all" ? "" : ` as ${format.toLowerCase()}`}.`;
      answer.classList.add("no");
    } else {
      const exact = list.filter((m) => score(m) >= 4).length;
      answer.textContent =
        exact === 1
          ? `yes — you have it.`
          : `${list.length} match${list.length === 1 ? "" : "es"} on the shelf.`;
      answer.classList.add("yes");
    }
  }

  // a new search starts at the top of its results
  if (q !== lastQuery) window.scrollTo(0, 0);
  lastQuery = q;

  const frag = document.createDocumentFragment();
  for (const m of list.slice(0, MAX_ROWS)) frag.append(row(m));
  results.replaceChildren(frag);
  more.hidden = list.length <= MAX_ROWS;
  more.textContent = `${list.length - MAX_ROWS} more — keep typing to narrow it down.`;
}

function showSheet(movie) {
  const body = $("#sheet-body");
  const frag = document.createDocumentFragment();

  const head = el("div", "s-head");
  const cover = el("div", "s-art");
  cover.append(art(movie));
  const info = el("div", "s-info");
  info.append(el("div", "s-title", movie.title), el("div", "meta", meta(movie)));
  const tags = el("div", "s-tags");
  tags.append(el("span", `badge f${movie.format}`, movie.format));
  info.append(tags);
  const watches = movie.watches ?? [];
  const last = lastWatched(movie);
  info.append(
    el(
      "div",
      `s-seen${watches.length ? "" : " muted"}`,
      watches.length
        ? `seen${watches.length > 1 ? ` ${watches.length}×` : ""}${last ? ` — last ${last}` : ""}`
        : "not seen yet",
    ),
  );
  head.append(cover, info);
  frag.append(head);

  if (movie.overview) frag.append(el("p", "s-text", movie.overview));
  if (movie.notes) {
    const notes = el("p", "s-text s-notes");
    notes.append(el("strong", null, "notes "), movie.notes);
    frag.append(notes);
  }
  const facts = el("dl", "s-facts");
  const fact = (k, v) => v && facts.append(el("dt", null, k), el("dd", null, String(v)));
  fact("cast", movie.cast);
  fact("writer", movie.writer);
  fact("studio", movie.studio);
  fact("genres", movie.genres);
  fact("barcode", movie.barcode);
  fact("added", movie.added_at?.slice(0, 10));
  if (facts.childElementCount) frag.append(facts);

  // look it up elsewhere — big tappable pills, wikipedia first
  const links = el("div", "s-links");
  for (const [label, url] of [
    ["wikipedia ↗", wikipediaUrl(movie)],
    ["imdb ↗", imdbUrl(movie)],
    ["web ↗", webUrl(movie)],
  ]) {
    const a = el("a", "s-link", label);
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    links.append(a);
  }
  frag.append(links);

  body.replaceChildren(frag);
  const sheet = $("#sheet");
  sheet.showModal();
  sheet.scrollTop = 0;
}

function init() {
  const q = $("#q");
  // before the keydown handler below — the suggestion list gets first go
  // at arrows/Enter/Escape while it's open
  searchUi = attachSuggest(q, {
    getMovies: () => movies,
    recentKey: "shelf.web.recentSearches",
    onChange: () => {
      render();
      if (touch && q.value) q.blur();
    },
    onPickMovie: (m) => {
      q.blur();
      showSheet(m);
    },
  });
  // touching the results while typing drops the keyboard, so the whole
  // screen is list again
  $("#main").addEventListener("touchstart", () => document.activeElement === q && q.blur(), {
    passive: true,
  });

  let timer = 0;
  $("#q").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(render, 60);
  });
  $("#q").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("#q").blur(); // drop the phone keyboard to see results
  });
  for (const b of document.querySelectorAll("[data-format]")) {
    b.addEventListener("click", () => {
      format = b.dataset.format;
      for (const o of document.querySelectorAll("[data-format]")) {
        o.setAttribute("aria-pressed", String(o === b));
      }
      render();
    });
  }
  const sheet = $("#sheet");
  $("#sheet-close").addEventListener("click", () => sheet.close());
  // tap the dimmed area above the sheet to dismiss it
  sheet.addEventListener("click", (e) => e.target === sheet && sheet.close());
  // "/" focuses search on a keyboard
  window.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== $("#q") && !sheet.open) {
      e.preventDefault();
      $("#q").focus();
    }
  });
}

window.addEventListener("DOMContentLoaded", async () => {
  init();
  movies = await listMovies();
  $("#count").textContent = movies.length ? ` · ${movies.length} titles` : "";
  render();
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
});
