// Search matching shared by the desktop filter and the web search page.
//
// Forgiving on purpose — this answers "do I have this?" from a phone in a
// store aisle as often as it filters the desktop grid: case, accents and
// punctuation don't matter ("spiderman" finds "Spider-Man", "amelie" finds
// "Amélie", "fast furious" finds "Fast & Furious"), and every word has to
// appear somewhere in the record: title, year, people (director, cast,
// writer, composer, cinematographer), studio, genres, notes, format. Barcodes are
// deliberately not searched — a year or a number in a title kept matching
// random UPC digits.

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

// folded search text per movie object; movies are replaced wholesale on
// reload, so a WeakMap keyed on the object never serves a stale entry
const hayCache = new WeakMap();

function hay(movie) {
  let h = hayCache.get(movie);
  if (!h) {
    const title = fold(movie.title);
    const all = fold(
      [
        movie.title,
        movie.year,
        movie.director,
        movie.cast,
        movie.writer,
        movie.composer,
        movie.cinematographer,
        movie.studio,
        movie.genres,
        movie.notes,
        movie.format,
      ].join(" "),
    );
    h = {
      title,
      titleTight: title.replace(/ /g, ""),
      all,
      allTight: all.replace(/ /g, ""),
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

  return (movie) => {
    const h = hay(movie);
    if (h.title === q || h.titleTight === tight) return 4;
    if (h.title.startsWith(q) || h.titleTight.startsWith(tight)) return 3;
    const inTitle = words.every((w) => h.title.includes(w) || h.titleTight.includes(w));
    if (inTitle) return 2;
    const inAll = words.every((w) => h.all.includes(w) || h.allTight.includes(w));
    return inAll ? 1 : 0;
  };
}
