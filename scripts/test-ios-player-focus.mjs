import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const css = readFileSync(new URL('../src/styles/plat-ios.css', import.meta.url), 'utf8');
const patch = css.slice(css.indexOf('/* iOS range focus rings'));
assert(patch.startsWith('/* iOS range focus rings'), 'range focus rule exists');
assert.match(patch, /\.plat-ios \.hg-player-ui input\[type="range"\]:focus\s*\{\s*outline: none;/);
assert.match(patch, /-webkit-tap-highlight-color: transparent/);
assert.match(patch, /:focus-visible::-webkit-slider-thumb\s*\{\s*opacity: 1;/);
assert.match(patch, /\.desktop-seek:has\(> input:focus-visible\) \.desktop-seek-track/);
assert(!patch.includes('pointer-events:'), 'do not disable interactions');
assert(!patch.includes('display: none'), 'do not hide range or focus target');
for (const path of ['src/useSeekInput.ts', 'src/components/PlayerControls.tsx']) {
  const baseline = execFileSync('git', ['show', 'origin/main:' + path], {encoding:'utf8'});
  assert.equal(readFileSync(new URL('../' + path, import.meta.url), 'utf8'), baseline, path + ' interaction code unchanged');
}
console.log('PASS: iOS-only playback range focus rules, keyboard thumb/track cues, seek interaction code unchanged');
