import { useEffect, useRef } from 'react';
import type { VideoChapter } from '@/shared/types';

interface CinemaStageCanvasProps {
  waveformPeaks: readonly number[];
  currentTimeMs: number;
  durationMs: number;
  playing: boolean;
  title: string;
  isDemo?: boolean;
  chapters?: readonly VideoChapter[];
}

function formatTimecode(ms: number): string {
  const safeSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function CinemaStageCanvas({
  waveformPeaks,
  currentTimeMs,
  durationMs,
  playing,
  title,
  isDemo = false,
  chapters = [],
}: CinemaStageCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeChapter = (() => {
    if (chapters.length === 0) return undefined;
    let current = chapters[0];
    for (const ch of chapters) {
      if (currentTimeMs >= ch.startMs) {
        current = ch;
      } else {
        break;
      }
    }
    return current;
  })();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(320, Math.round(rect.width || 800));
    const height = Math.max(180, Math.round(rect.height || 450));

    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    // 1. 克制深色影院渐变背景（无廉价霓虹）
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, '#141824');
    bgGrad.addColorStop(0.54, '#0f121b');
    bgGrad.addColorStop(1, '#090b10');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    const glowGrad = ctx.createRadialGradient(
      width * 0.5,
      height * 0.36,
      16,
      width * 0.5,
      height * 0.38,
      width * 0.55,
    );
    glowGrad.addColorStop(0, 'rgba(129, 140, 248, 0.13)');
    glowGrad.addColorStop(0.55, 'rgba(71, 85, 118, 0.06)');
    glowGrad.addColorStop(1, 'rgba(10, 12, 18, 0)');
    ctx.fillStyle = glowGrad;
    ctx.fillRect(0, 0, width, height);

    // 2. 极细水平基准线
    const centerY = height * 0.43;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(width * 0.07, centerY);
    ctx.lineTo(width * 0.93, centerY);
    ctx.stroke();

    // 3. 180 柱音频包络频谱与播放进度游标
    const peaks = waveformPeaks.length > 0 ? waveformPeaks : new Array<number>(96).fill(0.18);
    const barAreaLeft = width * 0.08;
    const barAreaWidth = width * 0.84;
    const count = Math.min(peaks.length, Math.max(48, Math.floor(barAreaWidth / 5)));
    const step = barAreaWidth / count;
    const barWidth = Math.max(2, Math.min(4, step * 0.58));
    const maxBarHalf = Math.min(68, height * 0.16);
    const progress = durationMs > 0 ? Math.max(0, Math.min(1, currentTimeMs / durationMs)) : 0;
    const activeIdx = Math.floor(progress * count);

    for (let i = 0; i < count; i++) {
      const srcIdx = Math.min(peaks.length - 1, Math.floor((i * peaks.length) / count));
      let amp = peaks[srcIdx] ?? 0.12;
      if (playing && Math.abs(i - activeIdx) <= 3) {
        const boost = 1 + (4 - Math.abs(i - activeIdx)) * 0.045;
        amp = Math.min(1, amp * boost);
      }
      const halfH = Math.max(3, amp * maxBarHalf);
      const x = barAreaLeft + i * step + (step - barWidth) * 0.5;
      const isPlayed = i <= activeIdx;
      const isHead = Math.abs(i - activeIdx) <= 1;

      if (isHead) {
        ctx.fillStyle = '#c7d2fe';
      } else if (isPlayed) {
        ctx.fillStyle = 'rgba(129, 140, 248, 0.86)';
      } else {
        ctx.fillStyle = 'rgba(245, 246, 250, 0.18)';
      }

      ctx.beginPath();
      ctx.roundRect(x, centerY - halfH, barWidth, halfH * 2, barWidth * 0.5);
      ctx.fill();
    }

    // 4. 章节锚点微刻度
    if (durationMs > 0 && chapters.length > 0) {
      for (const ch of chapters) {
        const ratio = Math.max(0, Math.min(1, ch.startMs / durationMs));
        const cx = barAreaLeft + ratio * barAreaWidth;
        ctx.strokeStyle = 'rgba(129, 140, 248, 0.36)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, centerY - maxBarHalf - 8);
        ctx.lineTo(cx, centerY - maxBarHalf - 2);
        ctx.stroke();
      }
    }

    ctx.restore();
  }, [waveformPeaks, currentTimeMs, durationMs, playing, chapters]);

  return (
    <div className="absolute inset-0 pointer-events-none select-none overflow-hidden">
      <canvas ref={canvasRef} className="w-full h-full block" />

      {/* 左上角轻量化轨道信息 HUD */}
      <div className="absolute top-[14px] left-[16px] right-[16px] flex items-center justify-between gap-[12px]">
        <div className="flex items-center gap-[8px] min-w-0">
          <span
            className="px-[8px] py-[2px] rounded-full text-[11px] font-medium shrink-0"
            style={{
              backgroundColor: isDemo ? 'rgba(129, 140, 248, 0.18)' : 'rgba(52, 211, 153, 0.14)',
              color: isDemo ? '#c7d2fe' : '#6ee7b7',
              border: isDemo
                ? '1px solid rgba(129, 140, 248, 0.32)'
                : '1px solid rgba(52, 211, 153, 0.28)',
            }}
          >
            {isDemo ? '免 Key 交互沙盒' : 'Web Audio 16kHz 音轨'}
          </span>
          <span
            className="text-[12px] font-medium truncate"
            style={{ color: 'rgba(245, 246, 250, 0.72)' }}
          >
            {title}
          </span>
        </div>

        <span
          className="sf-mono text-[11px] px-[8px] py-[2px] rounded-[6px] shrink-0"
          style={{
            backgroundColor: 'rgba(14, 15, 20, 0.68)',
            color: 'rgba(245, 246, 250, 0.68)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          {formatTimecode(currentTimeMs)} / {formatTimecode(durationMs)}
        </span>
      </div>

      {/* 当前章节轻提示 */}
      {activeChapter && (
        <div className="absolute top-[46px] left-[16px] max-w-[76%]">
          <div
            className="inline-flex items-center gap-[6px] px-[10px] py-[4px] rounded-[8px] text-[11px]"
            style={{
              backgroundColor: 'rgba(16, 17, 22, 0.72)',
              border: '1px solid rgba(255, 255, 255, 0.07)',
              color: 'rgba(245, 246, 250, 0.68)',
            }}
          >
            <span className="sf-mono" style={{ color: 'var(--sf-accent)' }}>
              {formatTimecode(activeChapter.startMs)}
            </span>
            <span className="truncate">{activeChapter.title}</span>
          </div>
        </div>
      )}
    </div>
  );
}
