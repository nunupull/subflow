/**
 * Zero-dependency AudioWorkletProcessor:
 * Downmixes incoming audio (any channel count, any sampleRate) to 16kHz mono PCM16,
 * computes chunk RMS level, and emits ~100ms chunks (1600 samples) as Transferable ArrayBuffers.
 */

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 1600; // 100ms @ 16kHz

class Pcm16DownsampleProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(CHUNK_SAMPLES);
    this._offset = 0;
    this._sumSquares = 0;
    this._ratio = sampleRate / TARGET_SAMPLE_RATE;
    this._srcPos = 0;
    this._prevSample = 0;
    this._hasPrev = false;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.type === 'flush') {
        this._flush(true);
      } else if (data && data.type === 'reset') {
        this._offset = 0;
        this._sumSquares = 0;
        this._srcPos = 0;
        this._prevSample = 0;
        this._hasPrev = false;
      }
    };
  }

  _pushSample(sample) {
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    this._sumSquares += clamped * clamped;
    this._buffer[this._offset++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);

    if (this._offset >= CHUNK_SAMPLES) {
      this._flush(false);
    }
  }

  _flush(partial) {
    if (this._offset === 0) return;
    if (!partial && this._offset < CHUNK_SAMPLES) return;

    const count = this._offset;
    const out = partial && count < CHUNK_SAMPLES ? this._buffer.slice(0, count) : this._buffer;
    const rms = Math.sqrt(this._sumSquares / count);

    if (out === this._buffer) {
      this._buffer = new Int16Array(CHUNK_SAMPLES);
    }
    this._offset = 0;
    this._sumSquares = 0;

    this.port.postMessage(
      {
        pcm: out.buffer,
        rms,
        sampleCount: count,
      },
      [out.buffer],
    );
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) {
      return true;
    }

    const numChannels = input.length;
    const frameCount = ch0.length;

    // Fast path when already 16kHz
    if (Math.abs(this._ratio - 1) < 1e-6) {
      for (let i = 0; i < frameCount; i++) {
        let sum = 0;
        for (let c = 0; c < numChannels; c++) {
          sum += input[c][i] || 0;
        }
        this._pushSample(sum / numChannels);
      }
      return true;
    }

    // Downmix current render quantum to mono with lightweight linear interpolation
    const getMono = (idx) => {
      if (idx < 0) return this._hasPrev ? this._prevSample : ch0[0] || 0;
      let sum = 0;
      for (let c = 0; c < numChannels; c++) {
        sum += input[c][idx] || 0;
      }
      return sum / numChannels;
    };

    let pos = this._srcPos;
    while (pos < frameCount) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const i1 = i0 + 1;
      if (i1 >= frameCount) {
        // Wait for next render quantum so we can interpolate cleanly across boundary
        break;
      }
      const s0 = getMono(i0);
      const s1 = getMono(i1);
      this._pushSample(s0 + (s1 - s0) * frac);
      pos += this._ratio;
    }

    this._prevSample = getMono(frameCount - 1);
    this._hasPrev = true;
    this._srcPos = pos - frameCount;
    return true;
  }
}

registerProcessor('pcm16-downsample-processor', Pcm16DownsampleProcessor);
