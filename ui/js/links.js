// Outbound "look it up" links, shared by the desktop details pane / context
// menu and the web page's sheet. We don't store IMDb or Wikipedia ids, so
// each is a search prefilled with the title and year — the right page is
// the top hit nearly every time.

const titleYear = (m) => `${m.title}${m.year ? ` ${m.year}` : ""}`;

export function imdbUrl(m) {
  return `https://www.imdb.com/find/?q=${encodeURIComponent(titleYear(m))}&s=tt`;
}

/** Wikipedia's own search: "<title> <year> film" puts the film's article
 * ("Alien (film)") first instead of the disambiguation page. */
export function wikipediaUrl(m) {
  return `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(`${titleYear(m)} film`)}`;
}

/** Plain web search, for everything else (reviews, release details…). */
export function webUrl(m) {
  return `https://www.google.com/search?q=${encodeURIComponent(`${titleYear(m)} film`)}`;
}
