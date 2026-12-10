import { useEffect, useRef, useState } from "react";
import { clampSeek } from "../playerSeek";
import "./PlayerControls.css";
import { fmtTime } from "../format";
import { useSeekInput } from "../useSeekInput";
import { IPip, IHeart, IHeartF, IList, IMore, ICheck, ICompress, IExpand, ILockF, INext, IPauseF, IPlayF, IReplay, IRotate, IVol, IVolMute } from "../icons";

type Props = {
  favorite?: boolean; onFavorite?: () => void;
  mobile?: boolean; onEpisodes?: () => void; onMore?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onActivity?: () => void;
  paused: boolean;
  waiting?: boolean;
  failed?: boolean;
  landscape?: boolean;
  rotating?: boolean;
  onRotate?: () => void;
  time: number;
  duration: number;
  buffered?: number;
  rate: number;
  muted: boolean;
  volume: number;
  theater?: boolean;
  fullscreen?: boolean;
  visible?: boolean;
  seekEnabled?: boolean;
  seekKey?: string;
  nextDisabled?: boolean;
  showEpisodeNavigation?: boolean;
  nextTitle?: string;
  onToggle: () => void;
  onSeek: (t: number, source?: string) => void;
  onSeekInteraction?: (phase: string, input: string, target: number, pointerTarget?: number) => void;
  onRate: (r: number) => void;
  onMute: () => void;
  onVolume: (v: number) => void;
  onPip: () => void;
  onLock: () => void;
  onTheater?: () => void;
  onFullscreen: () => void;
  onNext?: () => void; onPrevious?: () => void;
};

const clock = (s: number) => fmtTime(Math.max(0, s || 0)).padStart(5, "0");

export default function PlayerControls({
  favorite=false, onFavorite, onBusyChange, onActivity, mobile=false, onEpisodes, onMore, paused, waiting = false, failed = false, landscape = false, rotating = false, onRotate, time, duration, buffered = 0, rate, muted, volume, theater = false, fullscreen = false,
  visible = true, seekEnabled = true, seekKey, nextDisabled = false, showEpisodeNavigation, nextTitle = "下一个", onToggle, onSeek, onSeekInteraction, onRate, onMute, onVolume, onPip, onLock, onTheater, onFullscreen, onNext, onPrevious,
}: Props) {
  const [speedOpen, setSpeedOpen] = useState(false);
  const [seeking, setSeeking] = useState(false);
  const [focused, setFocused] = useState(false);
  const pointerFocus = useRef(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const seek = useSeekInput({ time, duration, enabled: seekEnabled && (!mobile || visible), resetKey: seekKey, onInteraction: (phase, input, target, pointerTarget) => {
      if (phase === "down") setSeeking(true);
      if (phase === "up" || phase === "cancel") setSeeking(false);
      onSeekInteraction?.(phase, input, target, pointerTarget);
    },
    onSeek: (target, input) => onSeek(target, `${mobile ? "mobile" : "desktop"}_${input}`) });
  const seekable = seekEnabled && Number.isFinite(duration) && duration > 0;
  const pct = seekable ? Math.max(0, Math.min(100, (seek.time / duration) * 100)) : 0;
  useEffect(() => { onBusyChange?.(speedOpen || seeking || focused); }, [speedOpen, seeking, focused, onBusyChange]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);
  useEffect(() => { if (mobile) { setSpeedOpen(false); setSeeking(false); setFocused(false); } }, [seekKey, visible, mobile]);

  useEffect(() => {
    if (!speedOpen) return;
    const outside = (e: PointerEvent) => { if (!boxRef.current?.contains(e.target as Node)) setSpeedOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [speedOpen]);

  const speedControl = <div className="player-speed-slot">
    <button className={`player-control player-speed ${rate !== 1 ? "is-on" : ""}`} aria-label="倍速" aria-expanded={speedOpen}
      onClick={() => setSpeedOpen(value => !value)}>{Number.isInteger(rate) ? rate.toFixed(1) : rate}x</button>
    {speedOpen && <div className="player-speed-menu" role="menu" aria-label="播放速度">
      {[0.5, 0.75, 1, 1.25, 1.5, 2].map(value => <button key={value} role="menuitemradio" aria-checked={rate === value}
        onClick={() => { onRate(value); setSpeedOpen(false); }}><span>{value === 1 ? "正常" : `${value}x`}</span>{rate === value && <ICheck size={14}/>}</button>)}
    </div>}
  </div>;

  const rotateLabel = landscape ? "竖屏" : "横屏";
  const showEpisodeSteps = showEpisodeNavigation ?? !!(onPrevious || onNext);
  const episodesButton = onEpisodes && <button aria-label="选集" onClick={onEpisodes}><IList size={19}/><span>选集</span></button>;

  return (
    <div ref={boxRef} data-player-chrome className={`${mobile ? "hg-full-mobile-controls" : "desktop-controls"} ${fullscreen ? "is-fullscreen" : ""} ${visible ? "" : "is-hidden"}`}
      inert={mobile && !visible} aria-hidden={mobile && !visible ? true : undefined}
      onPointerDownCapture={() => { pointerFocus.current = true; setFocused(false); }}
      onKeyDownCapture={() => { pointerFocus.current = false; setFocused(true); }}
      onPointerDown={e => { e.stopPropagation(); onActivity?.(); }}
      onPointerMove={e => { if (mobile) e.stopPropagation(); }} onPointerUp={e => e.stopPropagation()}
      onTouchStart={e => e.stopPropagation()} onTouchMove={e => e.stopPropagation()} onTouchEnd={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); onActivity?.(); }}
      onFocusCapture={e => { if (!pointerFocus.current && e.target.matches(":focus-visible")) setFocused(true); }}
      onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setFocused(false); }}
      onKeyDown={e => { if (e.key === "Escape" && speedOpen) { e.preventDefault(); e.stopPropagation(); setSpeedOpen(false); } }}>
      {mobile && !failed && <div className="hg-mobile-transport">
        <button aria-label="快退 10 秒" disabled={!seekable} onClick={() => onSeek(clampSeek(time - 10, duration), "mobile_skip")}><IReplay size={27}/><small aria-hidden="true">10</small></button>
        <button aria-label={paused ? "播放" : "暂停"} className="hg-mobile-play" aria-busy={waiting} onClick={onToggle}>{waiting ? <span className="hg-mobile-loading spinner" aria-hidden="true"/> : paused ? <IPlayF size={28}/> : <IPauseF size={28}/>}</button>
        <button aria-label="快进 10 秒" disabled={!seekable} onClick={() => onSeek(clampSeek(time + 10, duration), "mobile_skip")}><IReplay size={27} className="hg-forward-icon"/><small aria-hidden="true">10</small></button>
      </div>}
      <div className={mobile ? "hg-mobile-control-bottom" : undefined}>
      {(!mobile || !failed) && <div className={mobile ? "hg-mobile-timeline" : undefined}>
      {!mobile && <div className="hg-player-times"><span>{clock(seek.time)}</span><span>{clock(duration)}</span></div>}
      {mobile && <span className="hg-time-current">{clock(seek.time)}</span>}
      <div className={`desktop-seek ${seekable ? "is-seekable" : ""}`}>
        <div className="desktop-seek-track">
          <span className="desktop-seek-buffer" style={{ width: `${Math.max(0, Math.min(1, buffered)) * 100}%` }} />
          <span className="desktop-seek-played" style={{ width: `${pct}%` }} />
        </div>
        {mobile && seekable && <span className="hg-mobile-seek-thumb" style={{ left: `${pct}%` }} />}
        <input aria-label="播放进度" type="range" {...seek.inputProps} />
      </div>
      {mobile && <span className="hg-time-total">{duration ? clock(duration) : "–:––"}</span>}
      </div>}

      {mobile ? <div className="hg-mobile-action-row">
        {showEpisodeSteps && <div className="hg-mobile-episodes">
        <button aria-label="上一集" disabled={!onPrevious} onClick={onPrevious}><INext size={19} className="rotate-180"/><span>上一集</span></button>
        <button aria-label="下一集" disabled={!onNext || nextDisabled} onClick={onNext}><INext size={19}/><span>下一集</span></button>
        {episodesButton}
        </div>}
        <div className="hg-mobile-tools">
        {!failed && speedControl}
        {!showEpisodeSteps && episodesButton}
        {!failed && <button aria-label={muted ? "取消静音" : "静音"} aria-pressed={muted} onClick={onMute}>{muted ? <IVolMute size={20}/> : <IVol size={20}/>}<span>{muted ? "已静音" : "有声"}</span></button>}
        {onRotate && <button type="button" aria-label={rotateLabel} disabled={rotating} aria-busy={rotating} onClick={onRotate}><IRotate size={20} className={landscape ? undefined : "rotate-90"}/><span>{rotateLabel}</span></button>}
        {!fullscreen && <button aria-label="全屏" onClick={onFullscreen}><IExpand size={20}/><span>全屏</span></button>}
        <button aria-label="更多" onClick={onMore}><IMore size={22}/><span>更多</span></button>
        </div>
      </div> : <div className="desktop-control-row">
        {(onEpisodes || onPrevious) && <button className="player-control" aria-label="上一集" data-tooltip="上一集 PageUp" disabled={!onPrevious} onClick={onPrevious}><INext size={18} className="rotate-180"/></button>}
        <button className="player-control primary-play" aria-label={paused ? "播放" : "暂停"} data-tooltip={paused ? "播放 Space" : "暂停 Space"} onClick={onToggle}>
          {paused ? <IPlayF size={19} /> : <IPauseF size={18} />}
        </button>
        {onNext && (
          <button className="player-control" aria-label={nextTitle} data-tooltip={nextTitle} disabled={nextDisabled} onClick={onNext}>
            <INext size={18} strokeWidth={1.7} />
          </button>
        )}

        <div className="player-control-spacer" />
        <div className="player-speed-slot">
          <button className={`player-control player-speed ${rate !== 1 ? "is-on" : ""}`} aria-label="倍速" aria-expanded={speedOpen}
            data-tooltip="播放速度" onClick={() => setSpeedOpen((v) => !v)}>
            {Number.isInteger(rate) ? rate.toFixed(1) : rate}x
          </button>
          {speedOpen && (
            <div className="player-speed-menu" role="menu">
              <span className="player-menu-title">播放速度</span>
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => (
                <button key={v} role="menuitemradio" aria-checked={rate === v} onClick={() => { onRate(v); setSpeedOpen(false); }}>
                  <span>{v === 1 ? "正常" : `${v}x`}</span>{rate === v && <ICheck size={14} />}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="player-volume">
          <button className="player-control" aria-label={muted ? "开启声音" : "静音"} data-tooltip="静音 M" onClick={onMute}>
            {muted || volume === 0 ? <IVolMute size={20} strokeWidth={1.6} /> : <IVol size={20} strokeWidth={1.6} />}
          </button>
          <div className="player-volume-slider">
            <input aria-label="音量" type="range" min={0} max={1} step={0.01} value={muted ? 0 : volume}
              style={{ "--fill": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
              onChange={(e) => onVolume(Number(e.target.value))} />
          </div>
        </div>
        <button className="player-control" aria-label="画中画" data-tooltip="画中画" onClick={onPip}><IPip size={20}/></button>
        <button className="player-control" aria-label="锁定播放控制" data-tooltip="锁定播放控制" onClick={onLock}><ILockF size={18}/></button>
        {onFavorite&&<button className={`player-control ${favorite?"is-on":""}`} aria-label={favorite?"取消本地收藏":"本地收藏"} aria-pressed={favorite} data-tooltip={favorite?"取消收藏":"收藏"} onClick={onFavorite}>{favorite?<IHeartF size={20}/>:<IHeart size={20}/>}</button>}
        {onEpisodes&&<button className="player-control" aria-label="选集" data-tooltip="选集 E" onClick={onEpisodes}><IList size={21}/></button>}
        <button className="player-control" aria-label={fullscreen ? "退出全屏" : "全屏"} data-tooltip={fullscreen ? "退出全屏 Esc" : "全屏 F"} onClick={onFullscreen}>
          {fullscreen ? <ICompress size={19} strokeWidth={1.6} /> : <IExpand size={19} strokeWidth={1.6} />}
        </button>
        <button className="player-control" aria-label="更多" data-tooltip="更多" onClick={onMore}><IMore size={22}/></button>
      </div>}
      </div>
    </div>
  );
}
