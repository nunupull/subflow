import { useCallback, useEffect, useRef, useState } from 'react';
import { encodeInt16Base64 } from '@/shared/messages';
import type { TimelineSyncEvent } from '@/shared/types';
import { TOAST_COPY } from './copy';
import { isExtensionContextValid, sendBgMessage } from './runtime';

interface DisplayMediaFallbackOptions {
  video: HTMLVideoElement;
  videoKey: string;
  getEpochId: () => number;
  onStatusMessage: (message: string, severity?: 'info' | 'warning' | 'error') => void;
}

interface DisplayMediaFallbackResult {
  isCapturing: boolean;
  start: () => Promise<boolean>;
  stop: (notifyBackground?: boolean) => void;
}

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 1600; // ~100ms @ 16kHz

function downsampleToInt16(input: Float32Array, inputRate: number, outputRate: number): Int16Array {
  if (inputRate === outputRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / outputRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    const sample = Math.max(-1, Math.min(1, a + (b - a) * frac));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

function computeRms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] / 0x8000;
    sum += v * v;
  }
  return Math.sqrt(sum / pcm.length);
}

export function useDisplayMediaFallback(
  options: DisplayMediaFallbackOptions,
): DisplayMediaFallbackResult {
  const [isCapturing, setIsCapturing] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const seqRef = useRef(0);
  const activeVideoKeyRef = useRef('');
  const pendingRef = useRef<number[]>([]);
  const activeRef = useRef(false);

  const stop = useCallback((notifyBackground = true) => {
    const wasActive = activeRef.current;
    activeRef.current = false;
    setIsCapturing(false);

    if (workletRef.current) {
      try {
        workletRef.current.port.onmessage = null;
        workletRef.current.disconnect();
      } catch {
        // 忽略断开异常
      }
      workletRef.current = null;
    }

    if (processorRef.current) {
      try {
        processorRef.current.onaudioprocess = null;
        processorRef.current.disconnect();
      } catch {
        // 忽略断开异常
      }
      processorRef.current = null;
    }

    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // 忽略停止异常
        }
      }
      streamRef.current = null;
    }

    pendingRef.current = [];
    seqRef.current = 0;

    if (wasActive && notifyBackground && activeVideoKeyRef.current) {
      void sendBgMessage({
        type: 'STOP_DISPLAY_MEDIA_SESSION',
        videoKey: activeVideoKeyRef.current,
      });
    }
    activeVideoKeyRef.current = '';
  }, []);

  const emitChunk = useCallback((pcm: Int16Array, rms: number) => {
    if (!activeRef.current || !isExtensionContextValid()) return;
    const { video, getEpochId } = optionsRef.current;
    const videoKey = activeVideoKeyRef.current;
    if (!videoKey) return;

    const seq = seqRef.current++;
    const durationMs = Math.round((pcm.length / TARGET_SAMPLE_RATE) * 1000);
    const currentMs = Math.max(0, Math.round((video.currentTime || 0) * 1000));
    const startVideoMs = Math.max(0, currentMs - durationMs);

    void sendBgMessage({
      type: 'DISPLAY_MEDIA_AUDIO_CHUNK',
      videoKey,
      epochId: getEpochId(),
      seq,
      audioBase64: encodeInt16Base64(pcm),
      mimeType: 'audio/pcm',
      rms,
      sampleRate: TARGET_SAMPLE_RATE,
      startVideoMs,
      durationMs,
      playbackRate: video.playbackRate || 1,
    });
  }, []);

  const start = useCallback(async (): Promise<boolean> => {
    const { video, videoKey, getEpochId, onStatusMessage } = optionsRef.current;
    if (!videoKey) return false;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      onStatusMessage(TOAST_COPY.displayMediaUnsupported, 'warning');
      return false;
    }

    stop(true);

    let stream: MediaStream;
    try {
      const constraints = {
        video: true,
        audio: true,
        preferCurrentTab: true,
      } as DisplayMediaStreamOptions;
      stream = await navigator.mediaDevices.getDisplayMedia(constraints);
    } catch {
      onStatusMessage(TOAST_COPY.displayMediaNoAudio, 'info');
      return false;
    }

    // 仅保留音频轨，立即释放无用视频轨以节省开销
    for (const vTrack of stream.getVideoTracks()) {
      vTrack.stop();
      stream.removeTrack(vTrack);
    }

    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      onStatusMessage(TOAST_COPY.displayMediaNoAudio, 'warning');
      return false;
    }

    streamRef.current = stream;
    activeVideoKeyRef.current = videoKey;
    seqRef.current = 0;
    pendingRef.current = [];

    const initialTimeline: TimelineSyncEvent = {
      epochId: getEpochId(),
      videoTimeMs: Math.max(0, Math.round((video.currentTime || 0) * 1000)),
      playbackRate: video.playbackRate || 1,
      paused: video.paused,
    };

    const startRes = await sendBgMessage({
      type: 'START_DISPLAY_MEDIA_SESSION',
      videoKey,
      sampleRate: TARGET_SAMPLE_RATE,
      initialTimeline,
    });
    if (!startRes.ok) {
      stop(false);
      onStatusMessage(startRes.error.message, 'error');
      return false;
    }

    const audioCtx = new AudioContext();
    audioCtxRef.current = audioCtx;
    const source = audioCtx.createMediaStreamSource(stream);
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(audioCtx.destination);

    let usedWorklet = false;
    if (audioCtx.audioWorklet && isExtensionContextValid()) {
      try {
        const workletUrl = chrome.runtime.getURL('worklets/pcm-processor.js');
        await audioCtx.audioWorklet.addModule(workletUrl);
        const node = new AudioWorkletNode(audioCtx, 'pcm16-downsample-processor');
        node.port.onmessage = (ev: MessageEvent) => {
          const data = ev.data as { pcm?: ArrayBuffer; rms?: number } | null;
          if (!data?.pcm) return;
          const pcm = new Int16Array(data.pcm);
          const rms = typeof data.rms === 'number' ? data.rms : computeRms(pcm);
          emitChunk(pcm, rms);
        };
        source.connect(node);
        node.connect(silentGain);
        workletRef.current = node;
        usedWorklet = true;
      } catch {
        usedWorklet = false;
      }
    }

    if (!usedWorklet) {
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (ev: AudioProcessingEvent) => {
        if (!activeRef.current) return;
        const channel = ev.inputBuffer.getChannelData(0);
        const converted = downsampleToInt16(channel, audioCtx.sampleRate, TARGET_SAMPLE_RATE);
        const buf = pendingRef.current;
        for (let i = 0; i < converted.length; i++) {
          buf.push(converted[i]);
        }
        while (buf.length >= CHUNK_SAMPLES) {
          const slice = new Int16Array(buf.splice(0, CHUNK_SAMPLES));
          emitChunk(slice, computeRms(slice));
        }
      };
      source.connect(processor);
      processor.connect(silentGain);
      processorRef.current = processor;
    }

    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => undefined);
    }

    for (const aTrack of audioTracks) {
      aTrack.addEventListener('ended', () => stop(true), { once: true });
    }

    activeRef.current = true;
    setIsCapturing(true);
    onStatusMessage(TOAST_COPY.displayMediaStarted, 'info');
    return true;
  }, [emitChunk, stop]);

  useEffect(() => {
    return () => {
      stop(true);
    };
  }, [stop]);

  // 视频切换时停止旧的捕获会话
  useEffect(() => {
    if (activeRef.current && activeVideoKeyRef.current && activeVideoKeyRef.current !== options.videoKey) {
      stop(true);
    }
  }, [options.videoKey, stop]);

  return { isCapturing, start, stop };
}
