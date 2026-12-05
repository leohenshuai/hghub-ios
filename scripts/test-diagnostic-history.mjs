import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import ts from 'typescript';
const source = await fs.readFile('src/plugins/diagnosticReport.ts', 'utf8');
// In-memory transpilation only: no app build, typecheck or emitted project files.
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { currentDiagnosticHealth: health, historicalCheckLabel: label, formatDiagnosticReport: format } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
let count = 0;
function test(name, fn) { fn(); console.log('PASS', name); count++; }
const state = { plugin: 'a', name: 'A', version: '2', enabled: true, running: true };
const summary = { plugin: 'a', name: 'A', calls: 2, errors: 0, faults: 0, avgMs: 10, maxMs: 10, lastAt: 1, codes: {}, methods: [] };
const old = { id: 'a', name: 'A', version: '1', state: 'bad', ms: 10, steps: [{ name: '播放', ok: false, detail: 'historical failure' }] };
test('旧版本失败保留为历史，不影响当前正常缓冲', () => { assert.equal(health(summary, state).tone, 'ok'); assert.match(label(old, '2'), /历史体检.*旧插件版本 1，需重新体检/); });
test('无当前调用不把历史失败当成当前播不了', () => assert.deepEqual(health(undefined, state), { tone: 'idle', text: '暂无调用' }));
test('同版本体检也不是当前播放结论', () => assert.match(label({ ...old, version: '2' }, '2'), /历史体检.*非当前播放结论/));
test('当前媒体失败仍保持异常', () => assert.equal(health({ ...summary, playFailures: 2, plays: 2 }, state).tone, 'bad'));
test('加载及运行时故障优先', () => assert.equal(health(summary, { ...state, fault: 'stopped' }).tone, 'bad'));
test('站点耗时不包含冷启动假象', () => assert.equal(health({ ...summary, maxMs: 30000, maxSiteMs: 20 }, state).tone, 'ok'));
test('报告同时保留历史步骤与当前调用，旧版本不冒充当前结论', () => { const text = format({ report: { at: 1, plugins: [state], summary: [summary], events: [] }, checks: [old], checkedAt: 1, logs: {}, appVersion: 'test' }); assert.match(text, /历史体检：播不了.*旧插件版本/); assert.match(text, /historical failure/); assert.match(text, /调用 2 次，失败 0/); });
const page = await fs.readFile('src/plugins/DiagnosticsPage.tsx', 'utf8');
test('页面排序、计数不再混合历史体检，清空只针对缓冲', () => { assert.ok(!page.includes('mergedHealth')); assert.ok(!page.includes('setChecks(null)')); assert.match(page, /清空当前缓冲/); assert.match(page, /historicalCheckLabel\(chk, st.version\)/); assert.match(page, /if \(!ac.signal.aborted && r.length\) \{ setChecks\(r\); saveChecks\(r\)/); });
console.log(`${count} diagnostic history cases passed`);
