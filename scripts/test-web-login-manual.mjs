import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
const read = path => fs.readFile(path, 'utf8');
const base = 'src-tauri/crates/hpp/src/';
const prelude = await read(base + 'prelude.js');
let count = 0;
async function test(name, fn) { await fn(); console.log('PASS', name); count++; }
async function fixture(webLogin, webLoginManual) {
  const context = vm.createContext({ __hppSync: op => { assert.equal(op, 'env'); return JSON.stringify({ ok: true, value: { t: 'object', v: { platform: { t: 'string', v: 'ios' } } } }); } });
  const api = vm.runInContext(prelude, context);
  const factory = vm.runInContext('(hg) => { globalThis.hg = hg; return {media:{getDetail(){},resolvePlayback(){}}}; }', context);
  await api.install(factory, JSON.stringify({ meta: { id: 'test', version: '1' }, settings: {}, endpoint: null, media: {}, webLogin, webLoginManual }));
  return { api, hg: context.hg, context };
}
await test('无 provider 不宣告 webview 或手动完成，即使配置位为真', async () => {
  const { hg } = await fixture(false, true); assert.equal(hg.webview, undefined); assert.ok(!hg.env.features.includes('webview.manual-completion'));
});
await test('旧 provider 仅宣告原 webview 特性', async () => {
  const { hg } = await fixture(true, false); assert.ok(hg.env.features.includes('webview')); assert.ok(!hg.env.features.includes('webview.manual-completion'));
});
await test('支持 provider 才宣告固定 feature 且冻结环境', async () => {
  const { hg } = await fixture(true, true); assert.ok(hg.env.features.includes('webview.manual-completion')); assert.ok(Object.isFrozen(hg.env.features)); assert.equal(typeof hg.webview.open, 'function');
});
await test('真实 JS 传输封包保留 manual/URL/Cookie 三字段', async () => {
  const { api, context } = await fixture(true, true);
  const value = vm.runInContext('({doneWhen:{urlPrefix:"https://example.test/index.php",cookieNames:["session"],manual:true}})', context);
  const wire = JSON.parse(JSON.stringify(api.pack(value))); const decoded = JSON.parse(JSON.stringify(api.unpack(wire)));
  assert.deepEqual(decoded.doneWhen, { urlPrefix: 'https://example.test/index.php', cookieNames: ['session'], manual: true });
});
const ios = await read('src-tauri/src/ios_login.rs');
const rust = await read(base + 'web_login.rs');
const runtime = await read(base + 'runtime.rs');
const manager = await read(base + 'manager.rs');
const ipc = await read(base + 'ipc.rs');
await test('TS/Rust 请求默认兼容，未支持平台默认不宣告且拒绝手动请求', async () => {
  assert.match(await read('src/plugins/protocol.ts'), /manual\?: boolean/);
  assert.match(rust, /#\[serde\(default\)\]\s+pub manual: bool/);
  assert.match(rust, /fn supports_manual_completion\(&self\) -> bool \{ false \}/);
  assert.match(runtime, /request.done_when.manual && !provider.supports_manual_completion\(\)/);
  assert.match(runtime, /webLoginManual.*web_login_manual/);
  assert.match(manager, /"webview.manual-completion".*supports_manual_completion/);
});
await test('只有真实 form.submit 的 ui.submit 获得手动入口，普通 call 权限仍 false', () => {
  assert.match(ipc, /matches!\(method, "auth.submit" \| "ui.submit"\)/);
  assert.match(manager, /params, request_id, false/);
  assert.match(manager, /user_auth && \(method == "auth.submit" \|\| method == "ui.submit"[\s\S]*?supports_manual_completion/);
  assert.match(runtime, /c.method == "ui.submit"\) && !request.done_when.manual/);
  assert.match(runtime, /c.user_auth && !c.cancel.is_cancelled\(\)/);
});
await test('原生确认仅点击后刷新 index；轮询及 Cookie 回调双重要求本 epoch 授权', () => {
  const finish = ios.slice(ios.indexOf('fn finish(this:'), ios.indexOf('fn action_policy'));
  assert.match(finish, /if request.done_when.manual/); assert.match(finish, /confirm_next_navigation = true/); assert.match(finish, /load\(&view, url\)/);
  assert.match(ios, /std::mem::take\(&mut s.confirm_next_navigation\)/);
  assert.match(ios, /request.done_when.manual && confirmed != Some\(epoch\)/);
  assert.match(ios, /s.reading == Some\(epoch\)[\s\S]*?s.confirmed_epoch == Some\(epoch\)/);
  assert.match(ios, /s.request.done_when.manual \{ s.confirmed_epoch = None/);
  assert.match(ios, /独立临时窗口，请重新登录/);
});
await test('原 origin、Cookie 作用域/有效期与完成双条件不放宽', () => {
  for (const guard of ['start.scheme() == "https" && start.origin() == page.origin()',
    'host == domain || !host_only && host.ends_with(&format!(".{domain}"))',
    'path.ends_with(\'/\') || page.path().as_bytes().get(path.len()) == Some(&b\'/\')',
    '(!secure || page.scheme() == "https")', 'expiry > now', 'finishes > 1 && same_origin(&request.url, page)',
    'request.matches_page(&page)', 'request.matches_cookies(cookies)']) assert.ok(ios.includes(guard), guard);
  for (const guard of ['nonPersistentDataStore', 'setUserContentController:', 's.id == id && s.epoch == epoch', 'cancel.is_cancelled()', 'page_url(&view).ok().as_deref() != Some(page)', 'cookie_matches(page, &cookie, now)', 'setNavigationDelegate: std::ptr::null_mut']) assert.ok(ios.includes(guard), guard);
  assert.ok(!ios.includes('setCookie:'));
});
await test('文档包含固定字段、feature、临时会话与未确认语义', async () => {
  const docs = await read('docs/plugin-protocol/04-host-api.md');
  for (const text of ['manual?: boolean', 'webview.manual-completion', 'ui.submit', 'nonPersistentDataStore', '不证明邮箱已验证']) assert.ok(docs.includes(text), text);
});
await test('账号通用提示不把会话建立表述为邮箱或内容验证成功', async () => {
  const forms = await read('src/plugins/PluginForms.tsx');
  assert.match(forms, /登录会话已建立；内容权限以站点实际返回为准。/);
  assert.ok(!forms.includes('"登录成功"'));
});
console.log(`${count} manual completion JS/static contract cases passed (not Rust execution or device acceptance)`);
