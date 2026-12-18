// 时间覆盖区间（TimeRangeMs[]）合并与查询工具

import type { TimeRangeMs } from '../../shared/types';

/** 合并重叠或相邻（容差 toleranceMs 内）的时间区间，返回按起点升序的新数组 */
export function mergeRanges(
  ranges: ReadonlyArray<TimeRangeMs>,
  toleranceMs = 0,
): TimeRangeMs[] {
  const valid: TimeRangeMs[] = [];
  for (const [rawStart, rawEnd] of ranges) {
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const start = Math.max(0, Math.min(rawStart, rawEnd));
    const end = Math.max(start, rawEnd);
    if (end <= start) continue;
    valid.push([start, end]);
  }
  if (valid.length === 0) return [];
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const tol = Math.max(0, toleranceMs);
  const merged: TimeRangeMs[] = [[valid[0][0], valid[0][1]]];
  for (let i = 1; i < valid.length; i++) {
    const [start, end] = valid[i];
    const last = merged[merged.length - 1];
    if (start <= last[1] + tol) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** 追加单个区间并合并 */
export function addRange(
  ranges: ReadonlyArray<TimeRangeMs>,
  next: TimeRangeMs,
  toleranceMs = 0,
): TimeRangeMs[] {
  return mergeRanges([...ranges, next], toleranceMs);
}

/** 检查给定时间点是否落在已覆盖区间内（O(log N)） */
export function isTimeCovered(
  mergedRanges: ReadonlyArray<TimeRangeMs>,
  timeMs: number,
): boolean {
  let lo = 0;
  let hi = mergedRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, end] = mergedRanges[mid];
    if (timeMs < start) {
      hi = mid - 1;
    } else if (timeMs > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/** 计算总覆盖毫秒数 */
export function totalCoveredMs(ranges: ReadonlyArray<TimeRangeMs>): number {
  const merged = mergeRanges(ranges);
  let total = 0;
  for (const [start, end] of merged) {
    total += end - start;
  }
  return total;
}

/** 在 [0, durationMs] 中找出尚未覆盖的区间 */
export function findUncoveredRanges(
  ranges: ReadonlyArray<TimeRangeMs>,
  durationMs: number,
  minGapMs = 1,
): TimeRangeMs[] {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  const merged = mergeRanges(ranges);
  const gaps: TimeRangeMs[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    const clampedStart = Math.min(start, durationMs);
    if (clampedStart - cursor >= minGapMs) {
      gaps.push([cursor, clampedStart]);
    }
    cursor = Math.max(cursor, Math.min(end, durationMs));
    if (cursor >= durationMs) break;
  }
  if (durationMs - cursor >= minGapMs) {
    gaps.push([cursor, durationMs]);
  }
  return gaps;
}
