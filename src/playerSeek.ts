/** HTML media may have a finite duration before any range can be sought. */
export function canSeekMedia(duration: number, ranges: TimeRanges | undefined) {
  return Number.isFinite(duration) && duration > 0 && !!ranges?.length;
}

export function clampSeek(time: number, duration: number) {
  return Math.max(0, Math.min(Math.max(0, duration - .15), time));
}
