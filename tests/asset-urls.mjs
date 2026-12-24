// Offline browser regression. Load this module in an empty HTML page through Vite.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import SearchPosters from '../src/plugins/SearchPosters.tsx';
import { useAssetUrls } from '../src/plugins/MediaCards.tsx';

const calls = [], released = [];
const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="green"/></svg>');
window.__TAURI_INTERNALS__ = { invoke(_, {action, params}) {
  if (action === 'host.media.configure') return Promise.resolve();
  if (action === 'media.release') return Promise.resolve(released.push(params.sessionId));
  if (action !== 'assets.prepare') throw Error(action);
  return new Promise((resolve, reject) => {
    const sessionId = 's' + calls.length;
    const urls = params.assets.map((_, i) => `${image}#${sessionId}/${i}`);
    calls.push({...params, fail: () => reject(Error('fixture')), done: () => resolve({sessionId, urls})});
  });
}};
const app = document.body.appendChild(document.createElement('div'));
const root = createRoot(app);
const report = document.body.appendChild(document.createElement('pre'));
function check(pass, label) {
  report.textContent += `${pass ? 'PASS' : 'FAIL'} ${label}\n`;
  if (!pass) throw Error(label);
}
async function settle() {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}
function Probe({id, assets}) {
  return h('output', {}, JSON.stringify(useAssetUrls(id, assets).map(url => url?.split('#')[1] || null)));
}
const probe = (id, assets) => flushSync(() => root.render(h(Probe, {id, assets})));
async function run() {
  let first, original;
  const retained = [];
  for (let i = 0; i < 3; i++) {
    const groups = ['a','b','c'].slice(0, i + 1).map(id =>
      [{pluginId: 'fixture', item: {id, title: id, cover: 'https://example.invalid/' + id}}]);
    flushSync(() => root.render(h(SearchPosters, {names:{}, groups})));
    await settle();
    if (i) retained.push(first.isConnected && first.src === original && !released.includes('s0'));
    calls[i].done();
    await settle();
    await Promise.all([...app.querySelectorAll('img')].map(img => img.decode()));
    check(app.querySelectorAll('img').length === i + 1, `decoded page ${i + 1}`);
    if (!i) { first = app.querySelector('img'); original = first.src; }
  }
  const sizes = calls.map(c => c.assets.length);
  check(retained.every(Boolean) && sizes.join() === '1,1,1', `retained=${retained} sizes=${sizes} released=${released}`);
  first.dispatchEvent(new Event('error'));
  const groups = [[{pluginId: 'fixture', item: {id: 'a', title: 'a', cover: 'https://example.invalid/b'}}]];
  flushSync(() => root.render(h(SearchPosters, {names:{}, groups})));
  await settle();
  const replacement = app.querySelector('img');
  await replacement.decode();
  check(replacement.src.endsWith('#s1/0') && getComputedStyle(replacement).visibility === 'visible', 'replacement recovers from image error');
  const a = {url:'https://example.invalid/a', headers:{'X-Image':'a'}};
  probe('one', [a,a]); await settle();
  probe('one', [{...a, headers:{'X-Image':'b'}}, a]); await settle();
  check(calls.length === 5 && calls[3].assets.length === 1 && calls[4].assets.length === 1, 'deduplicate pending, isolate headers');
  calls[4].done(); calls[3].done(); await settle();
  check(app.textContent === '["s4/0","s3/0"]', 'out-of-order resolution');
  probe('one', [a, a, 'https://example.invalid/c']); await settle();
  calls[5].fail(); await settle();
  check(app.textContent === '["s3/0","s3/0",null]', 'failed delta leaves duplicates intact');
  probe('two', [a]); await settle();
  check(!app.textContent.includes('s3'), 'provider isolation');
  probe('two', Array.from({length:201}, (_,i) => 'https://example.invalid/new/' + i)); await settle();
  calls[6].done(); calls[7].done(); await settle();
  check(calls.slice(7).map(c => c.assets.length).join() === '200,1' && app.textContent.includes('s7') && !app.textContent.includes('s6'), 'batch limits and stale results');
  root.unmount(); calls[8].done(); await settle();
  check(released.sort().join() === 's0,s1,s2,s3,s4,s6,s7,s8', `release once including late sessions: ${released}`);
}
run().catch(error => { report.textContent += String(error); throw error; });
