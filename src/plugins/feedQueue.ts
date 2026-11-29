/** Random inside each source, round-robin between sources. Never move viewed/current items. */
export function mixSources<T>(items: readonly T[], source: (item: T) => string, previous?: string, random: () => number = Math.random): T[] {
  const buckets = new Map<string, { items: T[]; at: number }>();
  for (const item of items) {
    const id = source(item);
    if (!buckets.has(id)) buckets.set(id, { items: [], at: 0 });
    buckets.get(id)!.items.push(item);
  }
  const shuffle = <V,>(a: V[]) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  for (const bucket of buckets.values()) shuffle(bucket.items);
  const out: T[] = [];
  let round: string[] = [];
  while (buckets.size) {
    if (!round.length) round = shuffle([...buckets.keys()]);
    // A round boundary must not create A,A when another source remains available.
    let choice = round.findIndex(id => id !== previous);
    if (choice < 0) {
      const alternative = [...buckets.keys()].find(id => id !== previous);
      if (alternative !== undefined) {
        const b = buckets.get(alternative)!;
        out.push(b.items[b.at++]); previous = alternative;
        if (b.at === b.items.length) buckets.delete(alternative);
        continue;
      }
      choice = 0;
    }
    const [id] = round.splice(choice, 1), bucket = buckets.get(id);
    if (!bucket) continue;
    out.push(bucket.items[bucket.at++]); previous = id;
    if (bucket.at === bucket.items.length) buckets.delete(id);
  }
  return out;
}

export function appendMixed<T>(queue: readonly T[], additions: readonly T[], currentIndex: number, source: (item: T) => string, random: () => number = Math.random): T[] {
  // Freeze history and the playing item. Late source responses only remix unseen items.
  const cut = Math.min(queue.length, Math.max(0, currentIndex + 1));
  const prefix = queue.slice(0, cut);
  return [...prefix, ...mixSources([...queue.slice(cut), ...additions], source, prefix.length ? source(prefix[prefix.length - 1]) : undefined, random)];
}
