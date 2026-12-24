// 字幕轨道摘要、优先级排序与缓存筛选纯函数（零 IndexedDB 依赖）

import { formatTrackLabel, getTrackPriority, SEGMENT_VERSION } from '@/shared/constants';
import type { SegmentMode, SubtitleTrack, TrackSummary } from '@/shared/types';

export interface BestTrackPreference {
  preferredBaseKey?: string;
  preferredSegmentMode?: SegmentMode;
  preferredProviderId?: string;
  preferredModel?: string;
  excludeNativeBaseline?: boolean;
  /** 当宿主视频确认存在原生字幕时，禁止自动命中未完成的 asr-stream 碎片轨 */
  hasNativeSubtitles?: boolean;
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
  if (preference?.preferredBaseKey) {
    const exact = sortedTracks.find((t) => t.baseKey === preference.preferredBaseKey);
    if (exact) return exact;
  }

  // 自动恢复仅命中当前 SEGMENT_VERSION 的断句轨，避免算法升级后继续吐出旧版错位缓存；
  // 存在原生字幕时，禁止未完成的 asr-stream 碎片轨抢占显示。
  const eligible = sortedTracks.filter((t) => {
    if (t.segmentMode !== 'native' && (t.segmentVersion ?? 0) !== SEGMENT_VERSION) {
      return false;
    }
    if (preference?.hasNativeSubtitles && t.origin === 'asr-stream' && !t.isComplete) {
      return false;
    }
    return true;
  });

  if (eligible.length === 0) return undefined;

  let chosen: SubtitleTrack | undefined;
  if (preference?.preferredSegmentMode) {
    chosen = eligible.find((t) => t.segmentMode === preference.preferredSegmentMode);
  }
  if (!chosen && preference?.excludeNativeBaseline) {
    chosen = eligible.find((t) => t.segmentMode !== 'native');
    return chosen;
  }
  return chosen ?? eligible[0];
}
