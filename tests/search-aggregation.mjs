// Open tests/search-aggregation.html via Vite. Only IPC replies are fixtures.
import { createElement as h, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/index.css';
import '../src/styles/plat-ios.css';
import { HostProvider } from '../src/plugins/HostContext';
import { PluginSearch } from '../src/plugins/BrowsePages';
import '../src/plugins/plugins.css';
import '../src/plugins/shell.css';
import '../src/plugins/legacy-adapter.css';
import '../src/plugins/refined-pages.css';

const calls = [], cancelled = [];
const sources = Array.from({length:16}, (_,i) => ({
  meta:{id:`test.s${i}`, name:`来源${i}`, version:'1.0.0'},
  enabled:true, status:'ready', revision:'1', methods:['search.search'],
}));
window.__TAURI_INTERNALS__ = { invoke(_, {action, params}) {
  if (action === 'call') return new Promise((ok, reject) => calls.push({ ...params,
    reply: (items, next = null) => ok({items, next}),
    fail: message => reject({code:'UPSTREAM_ERROR', message}),
  }));
  if (action === 'cancel') cancelled.push(params.requestId);
  return Promise.resolve(action === 'list' ? sources : action === 'updates.startup' ? {policy:{},items:[]} : []);
}};
const root = createRoot(document.body.appendChild(document.createElement('div')));
const report = document.body.appendChild(document.createElement('pre'));
function check(value, label) {
  report.textContent += `${value ? 'PASS' : 'FAIL'} ${label}\n`;
  if (!value) throw Error(label);
}
const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const $ = selector => document.querySelector(selector);
const button = name => [...document.querySelectorAll('button')].find(b => b.innerText.trim() === name);
const current = (i, query = 'AB12') => calls.filter(c => c.id === sources[i].meta.id && c.args.query === query).at(-1);
const titles = () => [...document.querySelectorAll('.legacy-search-poster')].sort((a,b) => +a.style.order - +b.style.order)
  .map(el => el.querySelector('.clamp-2').textContent).join(',');
async function submit(query) {
  const input = $('.hpp-search input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input, query);
  input.dispatchEvent(new Event('input', {bubbles:true}));
  await tick();
  input.form.requestSubmit();
  await tick();
}

async function run() {
  root.render(h(StrictMode, null, h(HostProvider, null, h(PluginSearch))));
  for (let i=0; i<50 && !$('.refined-source-row'); i++) await tick();
  await submit('旧查询');
  await submit('AB12');
  check(cancelled.includes(current(1,'旧查询').requestId), 'cancellation issued');
  current(1,'旧查询').reply([{id:'old',title:'失效内容'}]);
  current(14).reply([{id:'1',title:'翻译作品'}, {id:'2',title:'ＡＢ-12 甲'}]);
  await tick();
  current(12).reply([{id:'3',title:'AB12 乙'}, {id:'4',title:'作者作品',author:{name:'AB12',id:'a'}}]);
  for (let i=0; i<12; i++) current(i).fail(i%2 ? '需要验证' : '暂不支持');
  await tick();
  check(titles() === 'ＡＢ-12 甲,AB12 乙,作者作品,翻译作品', 'stable direct matches before indirect results, stale response ignored');
  check($('summary').textContent.includes('12') && !$('.search-issues').offsetHeight && $('.legacy-search-poster').getBoundingClientRect().top < innerHeight, 'failures collapsed, results in viewport');
  check($('.refined-results-toolbar').innerText.includes('2 个来源搜索中') && !$('.legacy-search-tabs').innerText.includes('加载中'), 'one pending summary');
  $('.search-refinements button').click(); await tick();
  check(titles() === 'ＡＢ-12 甲,AB12 乙,作者作品', 'filter retains authors');
  $('.search-refinements button').click(); await tick();
  check(titles().includes('翻译作品'), 'indirect results restored');
  $('summary').click(); await tick();
  check($('.search-issues').offsetHeight > 0 && $('.search-issues').offsetHeight <= innerHeight/3, 'bounded error details');
  button('重试 来源0').click(); await tick();
  current(0).reply([{id:'echo',title:'AB12 甲'}]); await tick();
  $('.legacy-search-poster').click(); await tick();
  check($('.hpp-source-choice').innerText.includes('来源14') && $('.hpp-source-choice').innerText.includes('来源0'), 'retry merged into selectable sources');
  button('返回搜索').click(); await tick();
  current(13).reply([{id:'p',title:'AB12 第1页'}], 'opaque'); current(15).reply([]); await tick();
  if (current(13).args.cursor !== 'opaque') $('.hpp-more').click();
  await tick(); current(13).fail('下一页失败'); await tick();
  check(titles().includes('第1页'), 'append failure retains first page');
  button('重试 来源13').click(); await tick();
  check(current(13).args.cursor === 'opaque', 'retry uses original cursor');
  current(13).reply([{id:'p',title:'重复'}, {id:'p2',title:'AB12 第二页'}], 'opaque'); await tick();
  button('来源13 · 2').click(); await tick();
  check(titles() === 'AB12 第1页,AB12 第二页' && $('.search-issues').innerText.includes('重复分页游标') && !$('.hpp-more'), 'single-source deduplication and cursor stop');
  await submit('新查询');
  current(0,'新查询').reply([{id:'0',title:'別の言語'}]); await tick();
  check(titles() === '別の言語' && !$('summary'), 'new search resets selected source and errors; translated results visible');
  $('[aria-label="清除搜索"]').click(); await tick();
  current(1,'新查询').fail('late failure'); await tick();
  check(!titles() && !$('.search-issues') && $('.refined-search-idle'), 'clear ignores late errors');
  root.unmount();
}
run().catch(e => { report.textContent += e.stack || e.message; throw e; });
