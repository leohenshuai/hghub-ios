import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

// Execute the real routing function with platform APIs supplied by the test.
const source = stripTypeScriptTypes(await fs.readFile('src/orientation.ts', 'utf8'))
  .replace(/^import .*;\s*$/gm, '').replace('export async function', 'async function');
function fixture(platform, native, orientation) {
  const calls = [];
  const context = vm.createContext({
    platform, isTauri: () => native, screen: { orientation },
    invoke: async (...args) => { calls.push(args); },
  });
  vm.runInContext(source, context);
  return { calls, rotate: context.setMobileOrientation, context };
}
for (const platform of ['ios', 'android']) {
  const { calls, rotate } = fixture(platform, true, undefined);
  await rotate(true);
  await rotate(false);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['set_orientation', { landscape: true }], ['set_orientation', { landscape: false }],
  ]);
}
const browserCalls = [];
const browser = fixture('ios', false, {
  lock: async value => browserCalls.push(value), unlock: () => browserCalls.push('unlock'),
});
await browser.rotate(true);
await browser.rotate(false);
assert.deepEqual(browserCalls, ['landscape', 'unlock']);
assert.equal(browser.calls.length, 0);
await assert.rejects(fixture('ios', false, undefined).rotate(true), /不支持切换屏幕方向/);
const rejected = fixture('ios', true, undefined);
rejected.context.invoke = async () => { throw new Error('系统拒绝旋转'); };
await assert.rejects(rejected.rotate(true), /系统拒绝旋转/);
console.log('PASS native iOS/Android routing, browser fallback, unsupported API and native rejection');
