import { AudioCaptureController } from '@/runtime/audio-capture';
import { OFFSCREEN_PORT_NAME } from '@/shared/constants';
import {
  isBackgroundToOffscreenMessage,
  type BackgroundToOffscreenMessage,
  type OffscreenToBackgroundMessage,
} from '@/shared/messages';

const WORKLET_URL_PATH = 'worklets/pcm-processor.js';
const WORKLET_PROCESSOR_NAME = 'pcm16-downsample-processor';
const HEARTBEAT_INTERVAL_MS = 20_000;

interface ActiveCaptureSession {
  tabId: number;
  videoKey: string;
  stream: MediaStream;
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  workletNode: AudioWorkletNode;
  silentGain: GainNode;
  controller: AudioCaptureController;
  stopped: boolean;
}

let port: chrome.runtime.Port | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelayMs = 300;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let activeSession: ActiveCaptureSession | null = null;

function postToBackground(msg: OffscreenToBackgroundMessage): void {
  if (!port) return;
  try {
    port.postMessage(msg);
  } catch {
    // Port disconnected mid-flight; reconnect handler will recover.
  }
}

function connectPort(): void {
  if (port) return;
  try {
    const nextPort = chrome.runtime.connect({ name: OFFSCREEN_PORT_NAME });
    port = nextPort;
    reconnectDelayMs = 300;

    nextPort.onMessage.addListener((raw: unknown) => {
      if (!isBackgroundToOffscreenMessage(raw)) return;
      void handleBackgroundMessage(raw);
    });

    nextPort.onDisconnect.addListener(() => {
      if (port === nextPort) {
        port = null;
      }
      scheduleReconnect();
    });

    postToBackground({ type: 'OFFSCREEN_READY' });
  } catch {
    scheduleReconnect();
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelayMs = Math.min(3000, Math.round(reconnectDelayMs * 1.6));
    connectPort();
  }, reconnectDelayMs);
}

function startHeartbeat(): void {
  if (heartbeatTimer !== null) return;
  heartbeatTimer = setInterval(() => {
    if (activeSession && !activeSession.stopped) {
      postToBackground({ type: 'OFFSCREEN_PONG' });
    }
  }, HEARTBEAT_INTERVAL_MS);
}

async function stopActiveCapture(reason: string): Promise<void> {
  const session = activeSession;
  if (!session || session.stopped) return;
  session.stopped = true;
  activeSession = null;

  try {
    session.workletNode.port.postMessage({ type: 'flush' });
  } catch {
    // ignore
  }
  try {
    session.workletNode.port.onmessage = null;
    session.sourceNode.disconnect();
    session.workletNode.disconnect();
    session.silentGain.disconnect();
  } catch {
    // ignore
  }

  for (const track of session.stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }

  try {
    await session.audioCtx.close();
  } catch {
    // ignore
  }

  try {
    await session.controller.stop();
  } catch {
    // ignore
  }

  postToBackground({
    type: 'OFFSCREEN_CAPTURE_STOPPED',
    tabId: session.tabId,
    reason,
  });
}

async function startCapture(
  msg: Extract<BackgroundToOffscreenMessage, { type: 'OFFSCREEN_START_CAPTURE' }>,
): Promise<void> {
  if (activeSession) {
    await stopActiveCapture(activeSession.tabId === msg.tabId ? 'restarted' : 'preempted');
  }

  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;

  try {
    const audioConstraints = {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: msg.streamId,
      },
    } as unknown as MediaTrackConstraints;

    stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });

    // 使用单个默认采样率 AudioContext（绝不强制 16000），保证原视频声音无损外放
    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const sourceNode = audioCtx.createMediaStreamSource(stream);
    // 1. 直接回环到扬声器，防止 tabCapture 导致原标签页静音
    sourceNode.connect(audioCtx.destination);

    // 2. 分路进入 AudioWorklet 降采样为 16kHz mono PCM16，经 gain=0 节点保活避免回声
    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL(WORKLET_URL_PATH));
    const workletNode = new AudioWorkletNode(audioCtx, WORKLET_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;

    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioCtx.destination);

    const controller = new AudioCaptureController(
      {
        tabId: msg.tabId,
        videoKey: msg.videoKey,
        asrProfile: msg.asrProfile,
        sourceLang: msg.sourceLang,
        vad: msg.vad,
        initialTimeline: msg.initialTimeline,
      },
      {
        onResult: (result) => {
          postToBackground({
            type: 'OFFSCREEN_ASR_RESULT',
            tabId: msg.tabId,
            videoKey: msg.videoKey,
            result,
          });
        },
        onUtteranceEnd: (videoTimeMs) => {
          postToBackground({
            type: 'OFFSCREEN_UTTERANCE_END',
            tabId: msg.tabId,
            videoKey: msg.videoKey,
            videoTimeMs,
          });
        },
        onAudioLevel: (rms) => {
          postToBackground({
            type: 'OFFSCREEN_AUDIO_LEVEL',
            tabId: msg.tabId,
            rms,
          });
        },
        onError: (code, detail, retryable) => {
          postToBackground({
            type: 'OFFSCREEN_ERROR',
            tabId: msg.tabId,
            code,
            detail,
            retryable,
          });
        },
      },
    );

    const session: ActiveCaptureSession = {
      tabId: msg.tabId,
      videoKey: msg.videoKey,
      stream,
      audioCtx,
      sourceNode,
      workletNode,
      silentGain,
      controller,
      stopped: false,
    };
    activeSession = session;

    for (const track of stream.getAudioTracks()) {
      track.addEventListener(
        'ended',
        () => {
          if (activeSession === session) {
            void stopActiveCapture('track-ended');
          }
        },
        { once: true },
      );
    }

    workletNode.port.onmessage = (event: MessageEvent<{ pcm?: ArrayBuffer; rms?: number }>) => {
      if (session.stopped) return;
      const data = event.data;
      if (!data || !(data.pcm instanceof ArrayBuffer)) return;
      controller.pushPcmFrame(new Int16Array(data.pcm), typeof data.rms === 'number' ? data.rms : 0);
    };

    await controller.start();

    postToBackground({
      type: 'OFFSCREEN_CAPTURE_STARTED',
      tabId: msg.tabId,
      sampleRate: audioCtx.sampleRate,
    });
  } catch (err) {
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    if (audioCtx) {
      try {
        await audioCtx.close();
      } catch {
        // ignore
      }
    }
    if (activeSession?.tabId === msg.tabId) {
      activeSession = null;
    }
    const message = err instanceof Error ? err.message : String(err);
    const code = /NotAllowedError|Permission/i.test(message) ? 'PERMISSION_DENIED' : 'ASR_ERROR';
    postToBackground({
      type: 'OFFSCREEN_ERROR',
      tabId: msg.tabId,
      code,
      detail: message,
      retryable: code !== 'PERMISSION_DENIED',
    });
  }
}

async function handleBackgroundMessage(msg: BackgroundToOffscreenMessage): Promise<void> {
  switch (msg.type) {
    case 'OFFSCREEN_PING':
      postToBackground({ type: 'OFFSCREEN_PONG' });
      break;
    case 'OFFSCREEN_START_CAPTURE':
      await startCapture(msg);
      break;
    case 'OFFSCREEN_STOP_CAPTURE':
      if (activeSession && activeSession.tabId === msg.tabId) {
        await stopActiveCapture(msg.reason || 'stopped');
      }
      break;
    case 'OFFSCREEN_TIMELINE_SYNC':
      if (activeSession && activeSession.tabId === msg.tabId) {
        activeSession.controller.updateTimeline(msg.event);
      }
      break;
    case 'OFFSCREEN_UPDATE_VAD':
      if (activeSession && activeSession.tabId === msg.tabId) {
        activeSession.controller.updateVad(msg.vad);
      }
      break;
  }
}

connectPort();
startHeartbeat();
