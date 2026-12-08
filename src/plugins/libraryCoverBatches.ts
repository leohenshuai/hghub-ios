import type { ImageRef } from "./protocol";

export interface LibraryCoverBatch {
  id: string;
  pluginId: string;
  assets: ImageRef[];
}

const COVERS_PER_BATCH = 12;

export function planLibraryCoverBatches(covers: { key: string; pluginId: string; revision: string; asset: ImageRef }[]) {
  const sources = new Map<string, typeof covers>();
  for (const cover of covers) {
    const source = sources.get(cover.pluginId);
    if (source) source.push(cover);
    else sources.set(cover.pluginId, [cover]);
  }
  const byCard = new Map<string, { batchId: string; index: number }>();
  const batches: LibraryCoverBatch[] = [];
  for (const [pluginId, source] of sources) {
    for (let offset = 0; offset < source.length; offset += COVERS_PER_BATCH) {
      const slice = source.slice(offset, offset + COVERS_PER_BATCH);
      const keys = slice.map(cover => cover.key);
      const id = JSON.stringify([pluginId, slice[0].revision, keys]);
      batches.push({ id, pluginId, assets: slice.map(cover => cover.asset) });
      keys.forEach((key, index) => byCard.set(key, { batchId: id, index }));
    }
  }
  return { batches, byCard };
}
