// 字幕轨道摘要、优先级排序与缓存筛选纯函数（零 IndexedDB 依赖）

import { formatTrackLabel, getTrackPriority } from '@/shared/constants';
import type { SegmentMode, SubtitleTrack, TrackSummary } from '@/shared/types';

export interface BestTrackPreference {
  preferredBaseKey?: string;
  preferredSegmentMode?: SegmentMode;
  preferredProviderId?: string;
  preferredModel?: string;
  excludeNativeBaseline?: boolean;
  touchAccessTime?: boolean;
}

export function toTrackSummary(track: SubtitleTrack): TrackSummary {
  return {
    baseKey: track.baseKey,
    label: formatTrackLabel(track.origin, track.segmentMode),
    sourceLang: track.sourceLang,
    origin: track.origin,
    segmentMode: track.segmentMode,
    timingPrecision: track.timingPrecision,
    cueCount: track.cues.length,
    isComplete: track.isComplete,
    isNativeBaseline: track.segmentMode === 'native',
    updatedAt: track.updatedAt,
  };
}

export function sortTracksByPriority(tracks: ReadonlyArray<SubtitleTrack>): SubtitleTrack[] {
  return tracks.slice().sort((a, b) => {
    const prioDiff =
      getTrackPriority(b.origin, b.segmentMode) - getTrackPriority(a.origin, a.segmentMode);
    if (prioDiff !== 0) return prioDiff;
    if (a.isComplete !== b.isComplete) return a.isComplete ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

export function selectBestTrackCandidate(
  sortedTracks: ReadonlyArray<SubtitleTrack>,
  preference?: BestTrackPreference,
): SubtitleTrack | undefined {
  if (sortedTracks.length === 0) return undefined;
  let chosen: SubtitleTrack | undefined;
  if (preference?.preferredBaseKey) {
    chosen = sortedTracks.find((t) => t.baseKey === preference.preferredBaseKey);
  }
  if (!chosen && preference?.preferredSegmentMode) {
    chosen = sortedTracks.find((t) => t.segmentMode === preference.preferredSegmentMode);
  }
  if (!chosen && preference?.excludeNativeBaseline) {
    chosen = sortedTracks.find((t) => t.segmentMode !== 'native');
  }
  return chosen ?? sortedTracks[0];
}
