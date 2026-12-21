import type { BaseTrackSet } from '../types/buffer';

export function getMediaSource(
  preferManagedMediaSource = false,
): typeof MediaSource | undefined {
  if (typeof self === 'undefined') return undefined;
  const mms =
    (preferManagedMediaSource || !self.MediaSource) &&
    ((self as any).ManagedMediaSource as undefined | typeof MediaSource);
  return (
    mms ||
    self.MediaSource ||
    ((self as any).WebKitMediaSource as typeof MediaSource) ||
    undefined
  );
}

export function isManagedMediaSource(source: typeof MediaSource | undefined) {
  return (
    Boolean(source) &&
    typeof self !== 'undefined' &&
    source === (self as any).ManagedMediaSource
  );
}

export function isTypeSupported(
  mediaSource: typeof MediaSource | undefined,
  mimeType: string,
): boolean {
  if (typeof mediaSource?.isTypeSupported !== 'function') {
    return false;
  }
  try {
    return Boolean(mediaSource.isTypeSupported(mimeType));
  } catch (error) {
    return false;
  }
}

export function isCompatibleTrackChange(
  currentTracks: BaseTrackSet,
  requiredTracks: BaseTrackSet,
): boolean {
  const trackNames = Object.keys(currentTracks);
  const requiredTrackNames = Object.keys(requiredTracks);
  const trackCount = trackNames.length;
  const requiredTrackCount = requiredTrackNames.length;
  return (
    !trackCount ||
    !requiredTrackCount ||
    (trackCount === requiredTrackCount &&
      !trackNames.some((name) => requiredTrackNames.indexOf(name) === -1))
  );
}
