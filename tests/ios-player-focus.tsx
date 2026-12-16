import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/index.css';
import '../src/plugins/refined-pages.css';
import '../src/plugins/watch-experience.css';
import '../src/styles/plat-ios.css';
import PlayerControls from '../src/components/PlayerControls';

function Preview() {
  const [time, setTime] = useState(60), [volume, setVolume] = useState(.6);
  const [mobile, setMobile] = useState(true), [paused, setPaused] = useState(true);
  const [rate, setRate] = useState(1), [muted, setMuted] = useState(false);
  const [visible, setVisible] = useState(true), [event, setEvent] = useState('ready');
  return <>
    <h1 style={{fontSize:16,padding:12}}>Merged production controls / iOS focus</h1>
    <div style={{padding:12,display:'flex',gap:16}}>
      <button id="mode" onClick={()=>setMobile(v=>!v)}>Mode: {mobile?'mobile':'desktop'}</button>
      <button id="visibility" onClick={()=>setVisible(v=>!v)}>Toggle visibility</button>
    </div>
    <div className="hg-player-ui mode-full hg-mobile-full" style={{position:'relative',height:'65dvh',minHeight:320,background:'#18232b'}}>
      <PlayerControls mobile={mobile} paused={paused} time={time} duration={240} buffered={.7} rate={rate} muted={muted} volume={volume}
        visible={visible} seekKey="focus-fixture" showEpisodeNavigation onToggle={()=>setPaused(v=>!v)}
        onSeek={(t,source)=>{setTime(t);setEvent(`${source}:${t.toFixed(2)}`);}}
        onRate={setRate} onMute={()=>setMuted(v=>!v)} onVolume={v=>{setVolume(v);setEvent(`volume:${v}`);}}
        onPip={()=>setEvent('pip')} onLock={()=>setEvent('lock')} onFullscreen={()=>setEvent('fullscreen')}
        onNext={()=>setEvent('next')} onPrevious={()=>setEvent('previous')} onEpisodes={()=>setEvent('episodes')} onMore={()=>setEvent('more')}/>
    </div>
    <output id="result" style={{display:'block',padding:12}}>{event} | time={time.toFixed(2)} | volume={volume.toFixed(2)}</output>
  </>;
}
createRoot(document.getElementById('root')!).render(<Preview/>);
