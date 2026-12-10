import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

// Execute production hooks with deterministic effects and time; no DOM/media/network required.
function harness() {
  const slots = [], effects = [], timers = new Map();
  let cursor = 0, dirty = false, now = 0, timerId = 0, renderFn, value;
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, next => {
        next = typeof next === 'function' ? next(slots[i].value) : next;
        if (!Object.is(next, slots[i].value)) { slots[i].value = next; dirty = true; }
      }];
    },
    useRef(initial) { const i = cursor++; return (slots[i] ??= { current: initial }); },
    useCallback(fn, deps) { const i = cursor++; if (!same(slots[i]?.deps, deps)) slots[i] = { fn, deps }; return slots[i].fn; },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) {
        const previous = slots[i]; slots[i] = { deps, cleanup: previous?.cleanup };
        effects.push(() => { previous?.cleanup?.(); slots[i].cleanup = fn(); });
      }
    },
  };
  const window = {
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener() {}, removeEventListener() {}, innerWidth: 390, innerHeight: 844,
  };
  return {
    react, window,
    render(fn = renderFn) { renderFn = fn; let iterations = 0; do {
      assert.ok(iterations++ < 30, 'render loop'); dirty = false; cursor = 0; value = fn();
      while (effects.length) effects.shift()();
    } while (dirty); return value; },
    advance(ms) { const end = now + ms; while (true) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a,b) => a[1].at-b[1].at)[0];
      if (!next) break; now = next[1].at; timers.delete(next[0]); next[1].fn(); this.render();
    } now = end; return value; },
    unmount() { slots.forEach(s => s?.cleanup?.()); },
    get now() { return now; },
    get timerCount() { return timers.size; },
  };
}
async function hook(file, name, h) {
  const source = stripTypeScriptTypes(await fs.readFile(file, 'utf8'))
    .replace(/^import .*;\s*$/gm, '').replaceAll('export function ', 'function ');
  return vm.runInNewContext(source + `\n${name}`, { ...h.react, window: h.window });
}
const seekModule = await import('../src/playerSeek.ts');
for (const duration of [0, NaN, Infinity, -1]) assert.equal(seekModule.canSeekMedia(duration, {length:1}), false);
assert.equal(seekModule.canSeekMedia(100, {length:0}), false);
assert.equal(seekModule.canSeekMedia(100, {length:1}), true);
assert.equal(seekModule.clampSeek(-8,100), 0);
assert.equal(seekModule.clampSeek(110,100), 99.85);
assert.equal(seekModule.clampSeek(10,.1), 0);

const h = harness(), useSeek = await hook('src/useSeekInput.ts', 'useSeekInput', h), commits = [], phases = [];
let seekProps = {time:20, duration:100, enabled:true, resetKey:'one', onSeek:(...x)=>commits.push(x), onInteraction:p=>phases.push(p)};
let range = h.render(()=>useSeek(seekProps));
const captured = new Set();
const el = { getBoundingClientRect:()=>({left:10,width:100}), focus(){}, setPointerCapture:id=>captured.add(id), hasPointerCapture:id=>captured.has(id), releasePointerCapture:id=>captured.delete(id) };
const event = x=>({currentTarget:el,clientX:x,pointerId:1,button:0,preventDefault(){}});
range.inputProps.onPointerDown(event(30)); range.inputProps.onPointerMove(event(85));
range = h.render(); assert.equal(range.time,75); assert.equal(commits.length,0);
range.inputProps.onPointerCancel(); range = h.render(); assert.equal(range.time,20); assert.equal(commits.length,0); assert.equal(captured.size,0);
range.inputProps.onPointerDown(event(20)); range.inputProps.onPointerMove(event(95)); range.inputProps.onPointerUp(event(130));
assert.deepEqual(commits,[[100,'drag']]); assert.ok(phases.includes('cancel'));
range = h.render(); range.inputProps.onPointerDown(event(60)); range.inputProps.onLostPointerCapture(); h.render(); assert.equal(commits.length,1);
range = h.render(); range.inputProps.onPointerDown(event(60)); seekProps={...seekProps,resetKey:'two'}; range=h.render(); assert.equal(range.time,20); assert.equal(captured.size,0);
range.inputProps.onChange({target:{value:'35'}}); assert.deepEqual(commits.at(-1),[35,'keyboard']);
seekProps={...seekProps,enabled:false}; range=h.render(); assert.equal(range.inputProps.disabled,true);
range.inputProps.onPointerDown(event(60)); assert.equal(captured.size,0); h.unmount();

const v = harness(), useVisibility = await hook('src/usePlayerControlsVisibility.ts','usePlayerControlsVisibility',v);
let playing=true, blocked=false, enabled=true, key='one';
let chrome=v.render(()=>useVisibility(enabled,playing,blocked,key));
assert.equal(v.advance(2999).visible,true); assert.equal(v.advance(1).visible,false);
chrome=v.render(); chrome.toggle(); chrome=v.render(); assert.equal(chrome.visible,true);
v.advance(2000); chrome.wake(); v.render(); assert.equal(v.advance(2999).visible,true); assert.equal(v.advance(1).visible,false);
playing=false; chrome=v.render(); assert.equal(chrome.visible,true); assert.equal(v.advance(10000).visible,true);
chrome.toggle(); assert.equal(v.render().visible,true);
playing=true; blocked=true; v.render(); assert.equal(v.advance(10000).visible,true);
blocked=false; v.render(); assert.equal(v.advance(3000).visible,false);
key='two'; assert.equal(v.render().visible,true); v.unmount(); assert.equal(v.timerCount,0);
console.log('PASS seek bounds, preview/commit/cancel/capture loss, keyboard, media reset, 3s visibility, pause and interaction holds');

if (!process.argv.includes('--logic-only')) {
  const ts = await import('typescript');
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const nodes = root => !root || typeof root !== 'object' ? [] : Array.isArray(root) ? root.flatMap(nodes) : [root,...nodes(root.props?.children)];
  const c=harness();
  const useSeekInput=await hook('src/useSeekInput.ts','useSeekInput',c);
  const result=ts.transpileModule(await fs.readFile('src/components/PlayerControls.tsx','utf8'), {
    compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},reportDiagnostics:true,
  });
  assert.equal(result.diagnostics.length,0);
  const exports={};
  vm.runInNewContext(result.outputText, { exports, document:{addEventListener(){},removeEventListener(){}}, require(name) {
    if (name==='react') return c.react;
    if (name==='react/jsx-runtime') return {jsx,jsxs:jsx};
    if (name.endsWith('useSeekInput')) return {useSeekInput};
    if (name.endsWith('playerSeek')) return seekModule;
    if (name.endsWith('format')) return {fmtTime:s=>String(s)};
    if (name.endsWith('.css')) return {};
    return new Proxy({}, {get:(_,key)=>key});
  }});
  const calls=[],busy=[];
  let props={mobile:true,paused:false,time:4,duration:100,buffered:.5,rate:1,muted:false,volume:1,visible:true,
    onToggle:()=>calls.push('toggle'),onSeek:t=>calls.push(t),onRate:r=>{calls.push(r);props={...props,rate:r};},
    onMute:()=>calls.push('mute'),onFullscreen:()=>calls.push('fullscreen'),onMore:()=>calls.push('more'),onBusyChange:b=>busy.push(b)};
  let tree=c.render(()=>exports.default(props));
  const find = label => nodes(tree).find(n=>n.props['aria-label']===label);
  find('快退 10 秒').props.onClick(); assert.equal(calls.at(-1),0);
  props={...props,time:97}; tree=c.render(); find('快进 10 秒').props.onClick(); assert.equal(calls.at(-1),99.85);
  find('暂停').props.onClick(); assert.equal(calls.at(-1),'toggle');
  props={...props,paused:true};tree=c.render();
  assert.equal(nodes(tree).filter(n=>n.props['aria-label']==='播放').length,1);
  props={...props,paused:false};tree=c.render();
  assert.equal(find('上一集'),undefined); assert.equal(find('下一集'),undefined);
  props={...props,showEpisodeNavigation:true};tree=c.render();
  assert.equal(find('上一集').props.disabled,true); assert.equal(find('下一集').props.disabled,true);
  props={...props,onPrevious:()=>calls.push('previous'),onNext:()=>calls.push('next'),onEpisodes:()=>calls.push('episodes')};tree=c.render();
  for (const [label,expected] of [['上一集','previous'],['下一集','next'],['选集','episodes'],['静音','mute'],['全屏','fullscreen'],['更多','more']]) {
    find(label).props.onClick();assert.equal(calls.at(-1),expected);
  }
  for (const rate of [.5,.75,1,1.25,1.5,2]) {
    find('倍速').props.onClick();tree=c.render();assert.equal(busy.at(-1),true);
    const options=nodes(tree).filter(n=>n.props.role==='menuitemradio');assert.equal(options.length,6);
    options[[.5,.75,1,1.25,1.5,2].indexOf(rate)].props.onClick();tree=c.render();assert.equal(calls.at(-1),rate);assert.equal(busy.at(-1),false);
  }
  tree.props.onPointerDownCapture();tree.props.onFocusCapture({target:{matches:()=>true}});tree=c.render();assert.equal(busy.at(-1),false);
  tree.props.onKeyDownCapture();tree=c.render();assert.equal(busy.at(-1),true);
  tree.props.onBlurCapture({currentTarget:{contains:()=>false},relatedTarget:null});tree=c.render();assert.equal(busy.at(-1),false);
  props={...props,seekEnabled:false};tree=c.render();assert.equal(find('快进 10 秒').props.disabled,true);assert.equal(find('播放进度').props.disabled,true);
  props={...props,onRotate:()=>calls.push('rotate'),landscape:false};tree=c.render();
  assert.ok(find('横屏'));assert.equal(find('竖屏'),undefined);
  props={...props,landscape:true};tree=c.render();
  assert.equal(find('横屏'),undefined);find('竖屏').props.onClick();assert.equal(calls.at(-1),'rotate');
  props={...props,failed:true};tree=c.render();assert.equal(find('播放进度'),undefined);assert.equal(find('快进 10 秒'),undefined);
  props={...props,failed:false,visible:false};tree=c.render();assert.equal(tree.props.inert,true);assert.equal(tree.props['aria-hidden'],true);
  let stopped=0;for(const name of ['onPointerDown','onPointerMove','onPointerUp','onTouchStart','onTouchMove','onTouchEnd','onClick']) tree.props[name]({stopPropagation(){stopped++;}});assert.equal(stopped,7);
  props={...props,mobile:false,visible:true};tree=c.render();assert.equal(find('快进 10 秒'),undefined);assert.ok(find('暂停'));assert.ok(find('画中画'));assert.ok(find('锁定播放控制'));
  c.unmount();
  const feed=ts.transpileModule(await fs.readFile('src/components/Feed.tsx','utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX},reportDiagnostics:true});assert.equal(feed.diagnostics.length,0);
  const f=harness(), feedExports={}, mediaCalls=[], rotationCalls=[];
  let rejectRotation=false;
  const viewportListeners=new Map();
  f.window.addEventListener=(name, listener)=>viewportListeners.set(name, listener);
  f.window.removeEventListener=(name, listener)=>{if(viewportListeners.get(name)===listener)viewportListeners.delete(name);};
  const usePlayerControlsVisibility=await hook('src/usePlayerControlsVisibility.ts','usePlayerControlsVisibility',f);
  const appStore={muted:false,volume:1,theater:false,fs:false,clean:false,
    setMuted(v){this.muted=typeof v==='function'?v(this.muted):v;}, setVolume(v){this.volume=v;},
    setClean(v){appStore.clean=typeof v==='function'?v(appStore.clean):v;},setFs(v){appStore.fs=v;}};
  const doc={addEventListener(){},removeEventListener(){},querySelector(){return null;},pictureInPictureEnabled:false};
  const environment={isMobile:true,platform:"ios"};
  const feedOutput=ts.transpileModule(await fs.readFile('src/components/Feed.tsx','utf8'),{
    compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},reportDiagnostics:true,
  });
  assert.equal(feedOutput.diagnostics.length,0);
  vm.runInNewContext(feedOutput.outputText,{exports:feedExports,window:f.window,document:doc,navigator:{},Date:{now:()=>10000+f.now},require(name){
    if(name==='react')return {...f.react,default:{}};
    if(name==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'Fragment'};
    if(name.endsWith('environment'))return environment;
    if(name.endsWith('store'))return {useStore:()=>appStore};
    if(name.endsWith('usePlayerControlsVisibility'))return {usePlayerControlsVisibility};
    if(name.endsWith('playerSeek'))return seekModule;
    if(name==='@tauri-apps/api/core')return {isTauri:()=>true};
    if(name.endsWith('orientation'))return {setMobileOrientation:async value=>{rotationCalls.push(value);if(rejectRotation)throw new Error('系统拒绝旋转');}};
    if(name.endsWith('back'))return {registerBackHandler:()=>()=>{}};
    if(name.endsWith('useVerticalSwipe'))return {useVerticalSwipe:()=>({offset:0,locked:{current:false},cancel(){},move(){},finish(){}})};
    if(name.endsWith('format'))return {fmtTime:String};
    if(name.endsWith('VideoSurface'))return {default:'VideoSurface'};
    if(name.endsWith('PlayerControls'))return {default:'PlayerControls'};
    if(name.endsWith('PlaybackLock'))return {default:'PlaybackLock'};
    return new Proxy({},{get:(_,key)=>key});
  }});
  let feedProps={media:{sessionId:'one',version:1,url:'fixture',playback:{}},position:0,panels:{playback:'可用播放线路'},onPosition(){},onFailure(){}};
  let feedTree=f.render(()=>feedExports.default(feedProps));
  const ofType=type=>nodes(feedTree).find(n=>n.type===type);
  const surface=()=>nodes(feedTree).find(n=>n.props.className?.includes('hg-player-ui'));
  assert.equal(ofType("VideoSurface").props.nativeAutoplay,false);
  assert.equal(ofType("VideoSurface").props.autoPlay,true);
  assert.equal(nodes(feedTree).filter(n=>n.props["aria-label"]==="播放").length,0);
  const nativeVideo={paused:false,ended:false,duration:100,seekable:{length:1}};
  ofType('VideoSurface').props.ref.current={el:()=>nativeVideo,rate:r=>mediaCalls.push(['rate',r]),toggle:()=>mediaCalls.push(['toggle']),seek:t=>mediaCalls.push(['seek',t]),play:()=>mediaCalls.push(['play'])};
  ofType('VideoSurface').props.onDuration(100);ofType('VideoSurface').props.onPlaying();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.seekEnabled,true);
  f.advance(3000);feedTree=f.render();assert.equal(ofType('PlayerControls').props.visible,false);
  const pointer=(x=100,y=200)=>({clientX:x,clientY:y,pointerId:1,isPrimary:true,button:0,target:{closest:()=>null},currentTarget:{clientWidth:390,setPointerCapture(){}}});
  surface().props.onPointerDown(pointer());surface().props.onPointerUp(pointer());f.advance(260);feedTree=f.render();assert.equal(ofType('PlayerControls').props.visible,true);
  f.advance(300);feedTree=f.render();surface().props.onPointerDown(pointer());surface().props.onPointerUp(pointer());f.advance(260);feedTree=f.render();assert.equal(ofType('PlayerControls').props.visible,false);
  // Double-tap toggles once and cancels the pending single-tap visibility change.
  f.advance(300);feedTree=f.render();surface().props.onPointerDown(pointer());surface().props.onPointerUp(pointer());f.advance(100);feedTree=f.render();surface().props.onPointerDown(pointer());surface().props.onPointerUp(pointer());f.advance(260);feedTree=f.render();assert.equal(mediaCalls.filter(c=>c[0]==='toggle').length,1);
  // Long-press and upward release lock at 2x; a manual speed choice clears the lock.
  surface().props.onPointerDown(pointer());f.advance(400);feedTree=f.render();surface().props.onPointerMove(pointer(100,100));feedTree=f.render();surface().props.onPointerUp(pointer(100,100));feedTree=f.render();assert.equal(ofType('PlayerControls').props.rate,2);
  ofType('PlayerControls').props.onRate(.75);feedTree=f.render();assert.equal(ofType('PlayerControls').props.rate,.75);assert.deepEqual(mediaCalls.at(-1),['rate',.75]);
  ofType('PlayerControls').props.onLock();feedTree=f.render();assert.equal(ofType('PlayerControls').props.visible,false);assert.ok(ofType('PlaybackLock'));
  ofType('PlaybackLock').props.onUnlock();feedTree=f.render();assert.equal(ofType('PlayerControls').props.visible,true);
  ofType('PlayerControls').props.onMore();feedTree=f.render();f.advance(4000);feedTree=f.render();assert.equal(ofType('PlayerControls').props.visible,true);
  assert.equal(nodes(feedTree).filter(n=>n.props.children?.includes?.('画中画')).length,0);
  nodes(feedTree).find(n=>n.props['aria-label']==='关闭面板').props.onClick();feedTree=f.render();
  const fullViewport=()=>nodes(feedTree).find(n=>n.props.className?.includes('fs-immersive'));
  const exitButton=()=>nodes(feedTree).find(n=>n.props.className==='hg-mobile-exit-fullscreen');
  const videoRef=ofType('VideoSurface').props.ref;

  ofType('PlayerControls').props.onFullscreen();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.fullscreen,true);
  assert.equal(nodes(fullViewport()).filter(n=>n.type==='PlayerControls').length,1);
  assert.ok(nodes(fullViewport()).includes(ofType('VideoSurface')));
  assert.equal(ofType('VideoSurface').props.ref,videoRef);
  assert.deepEqual(rotationCalls,[]);
  f.advance(3000);feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.visible,false);
  assert.ok(exitButton(),'exit remains available after playback controls hide');
  exitButton().props.onClick();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.fullscreen,false);
  assert.equal(ofType('PlayerControls').props.visible,true);
  assert.equal(fullViewport(),undefined);

  const rotate=ofType('PlayerControls').props.onRotate;
  const pending=rotate();void rotate();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.rotating,true);
  await pending;feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.landscape,true,'confirmed iOS rotation updates before resize');
  viewportListeners.get('resize')();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.landscape,true,'old viewport size must not reset the label');
  f.window.innerWidth=844;f.window.innerHeight=390;viewportListeners.get('resize')();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.fullscreen,false);
  await ofType('PlayerControls').props.onRotate();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.landscape,false);
  assert.deepEqual(rotationCalls,[true,false]);

  f.window.innerWidth=390;f.window.innerHeight=844;viewportListeners.get('orientationchange')();feedTree=f.render();
  rejectRotation=true;
  await ofType('PlayerControls').props.onRotate();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.landscape,false,'failed rotation keeps the label');
  f.window.innerWidth=844;f.window.innerHeight=390;viewportListeners.get('resize')();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.landscape,true,'manual rotation also updates the label');

  feedProps={...feedProps,error:'此片源提供的是 H.264 High 10 视频'};
  ofType('VideoSurface').props.onError();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.failed,true);
  const errorActions=nodes(feedTree).find(n=>n.props.className==='hg-playback-error-actions');
  nodes(errorActions).find(n=>n.props.children==='切换画质或片源').props.onClick();feedTree=f.render();
  assert.ok(nodes(feedTree).some(n=>n.props.children==='画质与线路'));
  ofType('VideoSurface').props.onPlaying();feedTree=f.render();
  assert.equal(ofType('PlayerControls').props.failed,false);
  feedProps={...feedProps,mode:'preview'};feedTree=f.render();assert.equal(ofType('PlayerControls'),undefined);assert.equal(ofType('VideoSurface').props.nativeAutoplay,true);assert.ok(nodes(feedTree).some(n=>n.props.className==='hg-preview-actions'));
  f.unmount();
  console.log('PASS Feed single/double taps, long-press speed lock/manual override, lock/unlock, menu visibility, orientation reuse and preview isolation');
  console.log('PASS rendered mobile and desktop controls, skip/episode bounds, six speeds, menu hold, event isolation and hidden inert state');
}
