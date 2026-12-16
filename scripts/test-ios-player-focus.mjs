import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
// New mobile controls focus the wrapper as well as the native input. Neither may
// recreate the rectangular hit-area ring; keyboard focus still lights the track.
assert.match(patch, /\.plat-ios \.mode-full \.hg-full-mobile-controls \.desktop-seek:focus-within\s*\{\s*outline: none;/);
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const controls = read('src/components/PlayerControls.tsx');
assert.match(controls, /className=\{`desktop-seek /, 'new UI keeps the focus-cued seek wrapper');
assert.match(controls, /className="desktop-seek-track"/, 'keyboard cue targets the visible track');
assert.match(controls, /<input aria-label="播放进度" type="range" \{\.\.\.seek.inputProps\} \/>/, 'native range keeps all seek handlers');
assert.match(controls, /enabled: seekEnabled && \(!mobile \|\| visible\), resetKey: seekKey/, 'hidden mobile controls cannot seek and media changes reset scrubbing');
assert.match(controls, /onSeek: \(target, input\) => onSeek\(target, `\$\{mobile \? "mobile" : "desktop"\}_\$\{input\}`\)/, 'commit forwards target and interaction source');
assert.match(controls, /inert=\{mobile && !visible\}/, 'hidden controls remain inert');
assert.match(controls, /<input aria-label="音量" type="range" min=\{0\} max=\{1\} step=\{0\.01\} value=\{muted \? 0 : volume\}[\s\S]*?onChange=\{\(e\) => onVolume\(Number\(e.target.value\)\)\}/, 'native volume range keeps bounds, state and change handler');
// Retain the original unchanged-hook guard without relying on origin/main in
// shallow CI checkouts. Behavioral coverage also lives in test-player-controls.
const seekHash = createHash('sha256').update(read('src/useSeekInput.ts')).digest('hex');
assert.equal(seekHash, 'f33f1e57772d642e664e6480e552c2498d43685cd01becce0d2ed165da49f080',
  'seek pointer capture, release/cancel and keyboard implementation unchanged');
console.log('PASS: iOS input and mobile wrapper rings removed; keyboard track/thumb cues, native seek/volume contracts and unchanged seek hook retained');
