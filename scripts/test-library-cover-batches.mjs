import assert from 'node:assert/strict';
import { planLibraryCoverBatches } from '../src/plugins/libraryCoverBatches.ts';

const history = Array.from({ length: 328 }, (_, index) => {
  const pluginId = `source-${index % 22}`;
  return { key: JSON.stringify([pluginId, `media-${index}`]), pluginId, revision: 'r1', asset: `https://example.com/${pluginId}/${index}.png` };
});
const { batches, byCard } = planLibraryCoverBatches(history);
const byId = new Map(batches.map(batch => [batch.id, batch]));
assert.equal(byCard.size, 328);
assert.equal(batches.length, 44);
for (const batch of batches) {
  assert.ok(batch.assets.length <= 12);
  assert.ok(batch.assets.every(asset => new URL(asset).pathname.startsWith(`/${batch.pluginId}/`)));
}
for (const cover of history) {
  const { batchId, index } = byCard.get(cover.key);
  assert.equal(byId.get(batchId).assets[index], cover.asset);
}
const top = new Set(history.slice(0, 9).map(cover => byCard.get(cover.key).batchId));
const bottom = new Set(history.slice(264, 273).map(cover => byCard.get(cover.key).batchId));
assert.equal(top.size, 9);
assert.ok([...top].every(id => !bottom.has(id)), 'distant rows must not keep the top batches alive');
const refreshed = planLibraryCoverBatches(history.map(cover => cover.pluginId === 'source-0' ? { ...cover, revision: 'r2' } : cover));
for (const cover of history) {
  assert.equal(refreshed.byCard.get(cover.key).batchId === byCard.get(cover.key).batchId, cover.pluginId !== 'source-0');
}
console.log('Library covers: 328 entries, per-source batching, viewport batch turnover, URL mapping and revision isolation passed.');
