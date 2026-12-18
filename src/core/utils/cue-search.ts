// O(log N) 二分查找当前活跃字幕句（支持 offsetMs 偏移微调）

export interface TimedCueLike {
  startMs: number;
  endMs: number;
}

/**
 * 查找在播放时刻 currentTimeMs（配合字幕偏移 offsetMs）处于活跃状态的字幕索引。
 * - offsetMs > 0 表示字幕整体延后显示（等价于查询 effectiveTime = currentTimeMs - offsetMs）。
 * - 假定 cues 已按 startMs 非递减排序；若存在轻微重叠，回扫少量前序元素取最晚开始的有效句。
 */
export function findActiveCueIndex<T extends TimedCueLike>(
  cues: ReadonlyArray<T>,
  currentTimeMs: number,
  offsetMs = 0,
): number {
  const n = cues.length;
  if (n === 0 || !Number.isFinite(currentTimeMs)) return -1;

  const target = currentTimeMs - offsetMs;
  if (target < cues[0].startMs) return -1;

  // 寻找最后一个 startMs <= target 的索引
  let lo = 0;
  let hi = n - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].startMs <= target) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate === -1) return -1;
  if (target <= cues[candidate].endMs) return candidate;

  // 容忍极少数重叠长句（最多回扫 8 条，仍保持 O(log N)）
  const floor = Math.max(0, candidate - 8);
  for (let i = candidate - 1; i >= floor; i--) {
    if (target <= cues[i].endMs) return i;
  }
  return -1;
}

export function findActiveCue<T extends TimedCueLike>(
  cues: ReadonlyArray<T>,
  currentTimeMs: number,
  offsetMs = 0,
): T | undefined {
  const idx = findActiveCueIndex(cues, currentTimeMs, offsetMs);
  return idx >= 0 ? cues[idx] : undefined;
}

/** 查找当前活跃句；若处于静音间隙，返回下一条即将出现的句索引（适合侧边栏自动滚动） */
export function findNearestCueIndex<T extends TimedCueLike>(
  cues: ReadonlyArray<T>,
  currentTimeMs: number,
  offsetMs = 0,
): number {
  const active = findActiveCueIndex(cues, currentTimeMs, offsetMs);
  if (active >= 0) return active;
  if (cues.length === 0) return -1;

  const target = currentTimeMs - offsetMs;
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].startMs < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return Math.min(lo, cues.length - 1);
}
