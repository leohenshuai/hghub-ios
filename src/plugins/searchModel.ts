import type { MediaItem } from "./protocol";
export interface SearchHit { pluginId: string; item: MediaItem }
export function normalizedTitle(title: string) { return title.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "").toLowerCase(); }
export function mergeSearch(hits: SearchHit[]) {
  const groups: SearchHit[][] = [];
  const titles = new Map<string, SearchHit[][]>();
  for (const hit of hits) {
    const title = normalizedTitle(hit.item.title);
    const candidates = titles.get(title) || [];
    const group = candidates.find(g => g.every(({item}) =>
      (item.year === undefined || hit.item.year === undefined || item.year === hit.item.year) &&
      (item.type === undefined || hit.item.type === undefined || item.type === hit.item.type)));
    if (group) {
      if (!group.some(h => h.pluginId === hit.pluginId && h.item.id === hit.item.id)) group.push(hit);
    } else {
      const next = [hit];
      groups.push(next);
      candidates.push(next);
      titles.set(title, candidates);
    }
  }
  return groups;
}

// Preserve arrival order within each tier. A translated title may only match at the source.
export function rankSearch(hits: SearchHit[], query: string) {
  const needle = normalizedTitle(query);
  const matches: SearchHit[][] = [], other: SearchHit[][] = [];
  for (const group of mergeSearch(hits)) {
    const direct = needle && group.some(({item}) =>
      [item.title, item.author?.name, ...item.tags || []].some(text => text && normalizedTitle(text).includes(needle)));
    (direct ? matches : other).push(group);
  }
  return { matches, other };
}
