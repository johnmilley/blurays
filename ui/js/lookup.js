// Metadata & art sources:
//   upcitemdb  — barcode → product title. Keyless trial (~100/day). CORS-
//                locked, so it goes through Rust on desktop; in the PWA the
//                fetch fails and we degrade to typing a title.
//   UPCMDB     — barcode → title/year/format, built for physical movie
//                media. Fallback when upcitemdb fails (rate limit or no
//                match) — needs the user's API key (500 lookups/month
//                free). Desktop-only, same CORS story as upcitemdb.
//   blu-ray.com — physical box art, searched across both the blu-ray/4K
//                and the DVD catalog. Their quicksearch endpoint and cover
//                images are both CORS-open, so this works identically on
//                desktop and phone.
//   TMDB       — theatrical posters + movie details (year, director,
//                runtime, genres, overview, cast, writer, composer,
//                cinematographer, studio). Needs the user's API key.
//                /search gives one poster per title; /images gives *every*
//                poster on file for one title (often 100+, all languages
//                and editions) — that's the deep well when the handful of
//                obvious covers aren't the one you're holding.

import { isTauri, getSetting } from "./store.js";

const UPC_URL = "https://api.upcitemdb.com/prod/trial/lookup?upc=";
const TMDB_URL = "https://api.themoviedb.org/3";
const BLURAY_SEARCH = "https://www.blu-ray.com/search/quicksearch.php";
const BLURAY_COVERS = "https://images.static-bluray.com/movies/";
const TMDB_IMG_BASE = "https://image.tmdb.org/t/p/";
/** Thumbnail size for candidate strips; full size is what gets stored. */
export const TMDB_THUMB = `${TMDB_IMG_BASE}w185`;
export const TMDB_IMG = `${TMDB_IMG_BASE}w500`;

/** Barcodes compare equal across UPC-A (12) and EAN-13 (13, leading 0). */
export function normalizeBarcode(code) {
  return String(code ?? "").trim().replace(/^0+/, "");
}

/** Guess disc format from a product / edition title. Checked most-specific
 * first: combo packs read "4K Ultra HD + Blu-ray + DVD + Digital", and the
 * best disc in the box is the one worth cataloging. Returns null when the
 * text says nothing about format. */
export function guessFormat(text) {
  if (/4k|uhd|ultra\s*hd/i.test(text)) return "4K";
  if (/blu-?ray|\bbd\b/i.test(text)) return "Blu-ray";
  if (/\bdvd\b/i.test(text)) return "DVD";
  return null;
}

// Phrases that only ever show up as retail-feed noise, never as part of an
// actual movie title: packaging/format, studios/distributors (as they
// appear in UPC product-title text, not their official names), retailer
// exclusives, and condition/shipping filler.
// Order matters: regex alternation takes the first alternative that matches
// at a position, not the longest, so multi-word phrases must come before
// any shorter/generic word they contain (e.g. "new line cinema" before
// bare "new", or it'd match just "new" and strand "line cinema").
const NOISE_PHRASES = [
  "4k", "uhd", "ultra\\s*hd", "blu-?ray", "dvd", "digital(?:\\s+copy|\\s+hd|\\s+code)?",
  "steelbook", "widescreen", "full\\s*screen", "special edition",
  "collector'?s edition", "anniversary edition", "combo pack",
  "\\d+[- ]disc(s)?", "region \\w+",

  "warner\\s*bros\\.?(?:\\s+home\\s+video|\\s+pictures)?",
  "warner\\s+home\\s+video",
  "universal(?:\\s+pictures|\\s+studios)?(?:\\s+home\\s+entertainment)?",
  "sony\\s+pictures(?:\\s+home\\s+entertainment)?",
  "paramount(?:\\s+pictures|\\s+home\\s+entertainment)?",
  "20th\\s+century\\s+(?:fox|studios)",
  "twentieth\\s+century\\s+fox",
  "walt\\s+disney(?:\\s+studios|\\s+pictures|\\s+home\\s+entertainment)?",
  "buena\\s+vista(?:\\s+home\\s+entertainment|\\s+pictures)?",
  "metro[- ]goldwyn[- ]mayer", "mgm",
  "lions?\\s*gate",
  "new\\s+line(?:\\s+cinema)?",
  "focus\\s+features",
  "miramax",
  "dreamworks|dream\\s+works",
  "columbia(?:\\s+pictures)?",
  "tristar",
  "orion(?:\\s+pictures)?",
  "a24",
  "criterion(?:\\s+collection)?",
  "magnolia(?:\\s+pictures|\\s+home\\s+entertainment)?",
  "ifc\\s+films",
  "well\\s+go\\s+usa",
  "shout\\s+factory|scream\\s+factory",
  "kino\\s+lorber",
  "arrow\\s+(?:video|films)",
  "vinegar\\s+syndrome",
  "rlje?(?:\\s+films)?",
  "entertainment\\s+one|e-?one",
  "studiocanal",
  "bbc(?:\\s+home\\s+entertainment)?",
  "hbo",
  "weinstein(?:\\s+company)?",

  "(?:target|walmart|best\\s*buy|amazon)\\s+exclusive",
  "exclusive\\s+edition",
  "exclusive",

  "brand\\s+new", "factory\\s+sealed", "free\\s+shipping", "fast\\s+shipping",
  "ships?\\s+(?:fast|free|same\\s+day)", "authentic", "genuine", "official",
  "licensed", "ex[- ]rental",
];
const NOISE_RE = new RegExp(`\\b(?:${NOISE_PHRASES.join("|")})\\b`, "gi");

/** Strip format/packaging/studio/retailer noise from a UPC product title so
 * it can be used as a search query: retail feeds tend to read "The Matrix
 * (4K Ultra HD + Blu-ray + Digital) - Warner Bros. Pictures NEW SEALED". */
export function cleanTitle(text) {
  return text
    .replace(/[([{][^)\]}]*[)\]}]/g, " ") // bracketed junk
    .replace(/\s[-–—]\s.*$/, " ") // retail feeds append format/edition/studio after a spaced dash
    .replace(/[|•].*$/, " ") // …or after a pipe / bullet separator
    .replace(NOISE_RE, " ")
    // bare "new"/"sealed" are condition words in retail feeds, but also
    // real title words ("New Jack City") — only strip them when they're
    // not the first word, so a leading one is left alone. \s+ (not \s) in
    // the lookbehind because earlier replacements above can leave runs of
    // multiple spaces where brackets/phrases used to be.
    .replace(/(?<=\S\s+)\b(?:new|sealed)\b/gi, " ")
    .replace(/^[+/|·,:;-]+\s*/, "")
    .replace(/[+/|·,:;-]+\s*$/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export async function upcmdbKey() {
  return (await getSetting("upcmdb_key")) || null;
}

/** Look a barcode up. Returns { found, title, year, format, images } or
 * throws with a human-readable message. */
export async function lookupBarcode(code) {
  if (isTauri) {
    const result = await window.__TAURI__.core.invoke("lookup_barcode", {
      code,
      upcmdbKey: await upcmdbKey(),
    });
    return {
      found: true,
      title: result.title,
      year: result.year ?? null,
      format: result.format ?? guessFormat(result.title),
      images: result.images ?? [],
    };
  }

  let res;
  try {
    res = await fetch(UPC_URL + encodeURIComponent(code));
  } catch {
    throw new Error("barcode lookup is desktop-only (CORS) — type a couple words of the title and hit search");
  }
  if (res.status === 429) throw new Error("barcode service rate limit hit — try again later");
  if (!res.ok) throw new Error(`barcode lookup failed (${res.status})`);
  const data = await res.json();

  const item = data && Array.isArray(data.items) && data.items[0];
  if (!item || !item.title) return { found: false };
  return {
    found: true,
    title: item.title,
    year: null,
    format: guessFormat(item.title),
    images: Array.isArray(item.images) ? item.images.slice(0, 4) : [],
  };
}

// ---------------------------------------------------------- blu-ray.com

// Their catalog is split by disc type, and each section is its own search
// with its own release-URL shape and its own image directory (ids are NOT
// shared between them — dvdcovers/1667 and covers/1667 are different
// films). The section a release is filed under is also the only reliable
// format signal: quicksearch titles read "The Matrix (1999)", format
// nowhere in sight.
const BLURAY_SECTIONS = [
  { section: "bluraymovies", format: "Blu-ray", path: "/movies/", covers: "covers" },
  { section: "dvdmovies", format: "DVD", path: "/dvd/", covers: "dvdcovers" },
];

/** Cover art for a blu-ray.com release id. `_front` is the full-size scan
 * (500px+ wide); `_medium`/`_large` are 156px/195px thumbnails — fine for
 * the candidate strip, far too small to live on a grid card. */
export function blurayCover(id, size = "front", dir = "covers") {
  return `${BLURAY_COVERS}${dir}/${id}_${size}.jpg`;
}

/** Search blu-ray.com for physical releases across every disc section.
 * Returns [{ id, title, released, country, url, cover, coverFull, format }],
 * deduped by release id, blu-ray/4K hits before DVD ones. Rejects only when
 * every section fails — one dead section still yields the others. */
export async function searchBluray(query) {
  if (!query) return [];
  const settled = await Promise.allSettled(
    BLURAY_SECTIONS.map((s) => blurayQuery(query, s)),
  );
  const failure = settled.find((r) => r.status === "rejected");
  if (failure && settled.every((r) => r.status === "rejected")) throw failure.reason;

  const seen = new Set();
  const out = [];
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    for (const hit of result.value) {
      if (seen.has(hit.id)) continue;
      seen.add(hit.id);
      out.push(hit);
    }
  }
  return out;
}

async function blurayQuery(query, { section, format: sectionFormat, path, covers }) {
  const body = new URLSearchParams({
    section,
    userid: "-1",
    country: "all",
    keyword: query,
  });
  let res;
  try {
    res = await fetch(BLURAY_SEARCH, { method: "POST", body });
  } catch {
    throw new Error("blu-ray.com unreachable");
  }
  if (!res.ok) throw new Error(`blu-ray.com search failed (${res.status})`);
  const html = await res.text();

  // Response is an autocomplete list: <li id="matchN"> items holding
  // "<span>release date</span><img flags/XX.png>&nbsp;Title", plus a
  // parallel `var urls = new Array('…/movies/Slug/12345/', …)` — `/dvd/`
  // instead of `/movies/` in the DVD section. Anything else in that array
  // (people, studios, news) isn't a release and gets dropped.
  const urlsBlock = html.match(/var urls = new Array\(([\s\S]*?)\);/);
  const urls = urlsBlock ? [...urlsBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
  const items = [...html.matchAll(/<li[^>]*id="match\d+"[^>]*>([\s\S]*?)<\/li>/g)];

  const out = [];
  for (let i = 0; i < items.length && i < urls.length; i++) {
    const url = urls[i];
    const id = url.match(/\/(\d+)\/?$/)?.[1];
    if (!id || !url.includes(path)) continue;
    const li = items[i][1];
    const released = li.match(/<span[^>]*>([^<]*)<\/span>/)?.[1]?.trim() ?? "";
    const country = li.match(/flags\/([A-Z]+)\.png/)?.[1] ?? "";
    const title = li
      .replace(/<span[^>]*>[^<]*<\/span>/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&hellip;/g, "…")
      .replace(/&amp;/g, "&")
      .replace(/&#0?39;/g, "'")
      .trim();
    out.push({
      id: `${covers}/${id}`, // ids repeat across sections — qualify them
      title,
      released,
      country,
      url,
      cover: blurayCover(id, "medium", covers),
      coverFull: blurayCover(id, "front", covers),
      // an edition title that spells out its format wins over the section
      // it's filed under ("… (4K Ultra HD)" sits in the blu-ray catalog)
      format: guessFormat(title) ?? sectionFormat,
    });
  }
  return out;
}

// ---------------------------------------------------------------- TMDB

export async function tmdbKey() {
  return (await getSetting("tmdb_key")) || null;
}

/** Quick key sanity check against /configuration. */
export async function testTmdbKey(key) {
  const res = await fetch(`${TMDB_URL}/configuration?api_key=${encodeURIComponent(key)}`);
  return res.ok;
}

/** Search TMDB across movies and TV (box sets/series are on the shelf too).
 * Returns [] when no API key is configured or the page is past the end.
 * Candidates: { tmdbId, mediaType, title, year, poster, overview }. */
export async function searchTmdb(query, year, page = 1) {
  const key = await tmdbKey();
  if (!key || !query) return [];
  // /search/multi covers both movie and tv in one call (and doesn't take a
  // year filter), so we sort year-matches first afterward instead.
  const url = new URL(`${TMDB_URL}/search/multi`);
  url.searchParams.set("api_key", key);
  url.searchParams.set("query", query);
  if (page > 1) url.searchParams.set("page", String(page));
  const res = await fetch(url);
  if (!res.ok) throw new Error(`tmdb search failed (${res.status}) — check your api key in the ⋯ menu`);
  const data = await res.json();
  const results = (data.results || [])
    .filter((r) => r.media_type === "movie" || r.media_type === "tv")
    .map((r) => {
      const date = r.release_date || r.first_air_date;
      return {
        tmdbId: r.id,
        mediaType: r.media_type,
        title: r.title || r.name,
        year: date ? Number(date.slice(0, 4)) : null,
        poster: r.poster_path ? TMDB_IMG + r.poster_path : null,
        overview: r.overview || null,
      };
    });
  if (year) results.sort((a, b) => (b.year === Number(year)) - (a.year === Number(year)));
  return results;
}

/** Every poster TMDB has on file for one title — all languages, all
 * editions, often north of a hundred. English first, then textless
 * (`iso_639_1: null` — usually the cleanest art), then everything else;
 * best-voted first within each. This is the "keep looking" pile behind the
 * one poster /search hands back. */
export async function tmdbPosters(tmdbId, mediaType = "movie") {
  const key = await tmdbKey();
  if (!key || !tmdbId) return [];
  const res = await fetch(`${TMDB_URL}/${mediaType}/${tmdbId}/images?api_key=${key}`);
  if (!res.ok) throw new Error(`tmdb posters failed (${res.status})`);
  const data = await res.json();
  const rank = (p) => (p.iso_639_1 === "en" ? 0 : p.iso_639_1 ? 2 : 1);
  return (data.posters || [])
    .slice()
    .sort((a, b) => rank(a) - rank(b) || (b.vote_average ?? 0) - (a.vote_average ?? 0))
    .map((p) => ({
      thumb: TMDB_THUMB + p.file_path,
      full: TMDB_IMG + p.file_path,
      lang: p.iso_639_1 || "no text",
      width: p.width,
    }));
}

/** Names from a TMDB crew list whose job is one of `jobs`, deduped, in
 * credit order, capped — a comma-separated string or null. */
function crewNames(crew, jobs, cap = 4) {
  const names = [];
  for (const c of crew || []) {
    if (jobs.includes(c.job) && !names.includes(c.name)) names.push(c.name);
  }
  return names.slice(0, cap).join(", ") || null;
}

/** Top-billed cast, in billing order. Eight is enough to search on
 * ("that one with …") without dragging in every extra. */
const CAST_CAP = 8;
const castNames = (cast) =>
  (cast || [])
    .slice()
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .slice(0, CAST_CAP)
    .map((c) => c.name)
    .join(", ") || null;

/** Studios / production companies (TMDB's billing order — the lead studio
 * first). Three covers the Disney/Paramount/Warner names people search
 * for without listing every co-financier. Not the disc label (Criterion,
 * Arrow…) — TMDB doesn't know that; it gets typed in by hand. */
const companies = (list) => {
  const names = [];
  for (const c of list || []) if (c.name && !names.includes(c.name)) names.push(c.name);
  return names.slice(0, 3).join(", ") || null;
};

const WRITER_JOBS = ["Screenplay", "Writer", "Story", "Novel", "Author", "Characters", "Teleplay"];
const COMPOSER_JOBS = ["Original Music Composer", "Music", "Composer"];
const DP_JOBS = ["Director of Photography", "Cinematography"];

/** Full details for one TMDB movie or TV show: director (or, for TV,
 * creator), runtime, genres, overview, plus cast and the key crew —
 * writer, composer, cinematographer. Best effort — returns {} on any
 * failure. */
export async function tmdbDetails(tmdbId, mediaType = "movie") {
  const key = await tmdbKey();
  if (!key || !tmdbId) return {};
  try {
    if (mediaType === "tv") {
      const res = await fetch(`${TMDB_URL}/tv/${tmdbId}?api_key=${key}&append_to_response=aggregate_credits`);
      if (!res.ok) return {};
      const d = await res.json();
      const credits = d.aggregate_credits ?? {};
      // aggregate credits list jobs per person: flatten to { name, job }
      const crew = (credits.crew || []).flatMap((c) => (c.jobs || []).map((j) => ({ name: c.name, job: j.job })));
      return {
        director: (d.created_by || []).map((c) => c.name).join(", ") || null,
        runtime: d.episode_run_time?.[0] || null,
        genres: (d.genres || []).map((g) => g.name).join(", ") || null,
        overview: d.overview || null,
        year: d.first_air_date ? Number(d.first_air_date.slice(0, 4)) : null,
        cast: castNames(credits.cast),
        writer: null, // a series has dozens — the creator is already in director
        composer: crewNames(crew, COMPOSER_JOBS, 2),
        cinematographer: null,
        studio: companies([...(d.networks || []), ...(d.production_companies || [])]),
      };
    }
    const res = await fetch(`${TMDB_URL}/movie/${tmdbId}?api_key=${key}&append_to_response=credits`);
    if (!res.ok) return {};
    const d = await res.json();
    const crew = d.credits?.crew || [];
    return {
      // co-directors (the Coens, the Wachowskis…) all get credit
      director: crewNames(crew, ["Director"], 3),
      runtime: d.runtime || null,
      genres: (d.genres || []).map((g) => g.name).join(", ") || null,
      overview: d.overview || null,
      year: d.release_date ? Number(d.release_date.slice(0, 4)) : null,
      cast: castNames(d.credits?.cast),
      writer: crewNames(crew, WRITER_JOBS),
      composer: crewNames(crew, COMPOSER_JOBS, 2),
      cinematographer: crewNames(crew, DP_JOBS, 2),
      studio: companies(d.production_companies),
    };
  } catch {
    return {};
  }
}
