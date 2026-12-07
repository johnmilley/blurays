// Search matching shared by the desktop filter and the web search page.
//
// Forgiving on purpose — this answers "do I have this?" from a phone in a
// store aisle as often as it filters the desktop grid: case, accents and
// punctuation don't matter ("spiderman" finds "Spider-Man", "amelie" finds
// "Amélie", "fast furious" finds "Fast & Furious"), every word has to
// appear somewhere in the record, and a run of digits also matches the
// barcode with leading zeros ignored (UPC-A vs EAN-13, see CLAUDE.md).

/** Lowercase, strip accents, "&" → "and", punctuation → spaces. */
export function fold(text) {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const stripZeros = (s) => String(s ?? "").replace(/\D/g, "").replace(/^0+/, "");

// folded search text per movie object; movies are replaced wholesale on
// reload, so a WeakMap keyed on the object never serves a stale entry
const hayCache = new WeakMap();

function hay(movie) {
  let h = hayCache.get(movie);
  if (!h) {
    const title = fold(movie.title);
    const all = fold(
      [movie.title, movie.director, movie.genres, movie.notes, movie.year, movie.format].join(" "),
    );
    h = {
      title,
      titleTight: title.replace(/ /g, ""),
      all,
      allTight: all.replace(/ /g, ""),
      barcode: stripZeros(movie.barcode),
    };
    hayCache.set(movie, h);
  }
  return h;
}

/** Build a scorer for `query`: movie → 0 (no match) or a positive rank,
 * higher is better. An empty query matches everything with rank 1. */
export function matcher(query) {
  const q = fold(query);
  if (!q) return () => 1;
  const words = q.split(" ");
  const tight = q.replace(/ /g, "");
  const digits = /^[\d\s-]{6,}$/.test(String(query).trim()) ? stripZeros(query) : "";

  return (movie) => {
    const h = hay(movie);
    if (digits && h.barcode && h.barcode.includes(digits)) return 5;
    if (h.title === q || h.titleTight === tight) return 4;
    if (h.title.startsWith(q) || h.titleTight.startsWith(tight)) return 3;
    const inTitle = words.every((w) => h.title.includes(w) || h.titleTight.includes(w));
    if (inTitle) return 2;
    const inAll = words.every((w) => h.all.includes(w) || h.allTight.includes(w));
    return inAll ? 1 : 0;
  };
}
