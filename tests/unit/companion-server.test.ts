import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanionClient } from '@/providers/asr/companion';
import type { CompanionJobResponse } from '@/shared/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.resolve(__dirname, '../../companion/server.py');
const TEST_TOKEN = 'test-tok';

interface RunningCompanion {
  proc: ChildProcess;
  baseUrl: string;
  stop: () => Promise<void>;
}

async function spawnCompanionServer(extraArgs: string[] = []): Promise<RunningCompanion> {
  const proc = spawn('python', [SERVER_SCRIPT, '--port', '0', '--token', TEST_TOKEN, ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timeout = setTimeout(() => {
      proc.kill();
      reject(new Error(`Timed out waiting for companion server startup. stderr: ${stderrBuf}`));
    }, 8000);

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');

    proc.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      const match = stdoutBuf.match(/SUBFLOW_COMPANION_LISTENING\s+(http:\/\/[^\s]+)/);
      if (match?.[1]) {
        clearTimeout(timeout);
        resolve(match[1].trim());
      }
    });

    proc.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
    });

    proc.once('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    proc.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Companion exited prematurely with code ${code}. stderr: ${stderrBuf}`));
    });
  });

  const stop = async (): Promise<void> => {
    if (proc.exitCode !== null || proc.killed) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2000);

      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        proc.kill();
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  };

  return { proc, baseUrl, stop };
}

describe('companion/server.py (real Python subprocess)', () => {
  let companion: RunningCompanion | null = null;

  beforeAll(async () => {
    companion = await spawnCompanionServer();
  });

  afterAll(async () => {
    if (companion) {
      await companion.stop();
      companion = null;
    }
  });

  it('responds to CORS + Chrome LNA preflight OPTIONS without requiring Bearer token', async () => {
    const res = await fetch(`${companion!.baseUrl}/v1/jobs`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type',
        'Access-Control-Request-Private-Network': 'true',
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    );
    expect(res.headers.get('access-control-allow-private-network')).toBe('true');
  });

  it('enforces 401 Bearer token authentication while preserving CORS/LNA headers', async () => {
    const missingAuth = await fetch(`${companion!.baseUrl}/health`);
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.headers.get('access-control-allow-origin')).toBe('*');
    expect(missingAuth.headers.get('access-control-allow-private-network')).toBe('true');

    const badAuth = await fetch(`${companion!.baseUrl}/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(badAuth.status).toBe(401);
  });

  it('reports capabilities on GET /health and passes CompanionClient.healthCheck()', async () => {
    const res = await fetch(`${companion!.baseUrl}/health`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-private-network')).toBe('true');

    const body = (await res.json()) as {
      ok: boolean;
      version: string;
      ffmpeg: boolean;
      ytDlp: boolean;
      fasterWhisper: boolean;
      capabilities: Record<string, unknown>;
    };
    expect(body.ok).toBe(true);
    expect(body.version).toBe('1.0.0');
    expect(typeof body.ffmpeg).toBe('boolean');
    expect(typeof body.ytDlp).toBe('boolean');
    expect(typeof body.fasterWhisper).toBe('boolean');
    expect(body.capabilities.openaiForwarding).toBe(true);

    const client = createCompanionClient({
      enabled: true,
      baseUrl: companion!.baseUrl,
      apiKey: TEST_TOKEN,
      preferFullBatch: true,
      useAsWsProxy: false,
    });
    const hc = await client.healthCheck();
    expect(hc.ok).toBe(true);
  });

  it('submits an async job, polls progress until completed, and returns word-level tokens', async () => {
    const submitRes = await fetch(`${companion!.baseUrl}/v1/jobs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'mock://demo-video',
        videoKey: 'youtube:demo123:main',
        language: 'en',
        mock: true,
        mockDelayMs: 80,
      }),
    });
    expect(submitRes.status).toBe(202);
    const created = (await submitRes.json()) as CompanionJobResponse;
    expect(created.jobId).toMatch(/^job-/);

    let current = created;
    const deadline = Date.now() + 4000;
    while (current.status !== 'completed' && current.status !== 'failed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 35));
      const pollRes = await fetch(`${companion!.baseUrl}/v1/jobs/${created.jobId}`, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      expect(pollRes.status).toBe(200);
      current = (await pollRes.json()) as CompanionJobResponse;
    }

    expect(current.status).toBe('completed');
    expect(current.progress).toBe(1);
    expect(current.words?.length).toBeGreaterThanOrEqual(5);
    expect(current.words?.[0]?.text).toBe('Welcome');
    expect(current.cues?.[0]?.text).toContain('SubFlow companion');
  });

  it('forwards uploaded base64 audio to an OpenAI-compatible ASR endpoint', async () => {
    let receivedAuth = '';
    let receivedContentType = '';
    const mockAsrServer = http.createServer((req, res) => {
      receivedAuth = req.headers.authorization ?? '';
      receivedContentType = req.headers['content-type'] ?? '';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            language: 'en',
            duration: 1.5,
            text: 'Hello forwarded audio.',
            words: [
              { word: 'Hello', start: 0.0, end: 0.45 },
              { word: 'forwarded', start: 0.48, end: 1.02 },
              { word: 'audio.', start: 1.05, end: 1.5 },
            ],
            segments: [{ id: 0, start: 0.0, end: 1.5, text: 'Hello forwarded audio.' }],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockAsrServer.listen(0, '127.0.0.1', resolve));
    const addr = mockAsrServer.address();
    const asrPort = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const dummyWavBase64 = Buffer.from('RIFF$\x00\x00\x00WAVEfmt ').toString('base64');
      const submitRes = await fetch(`${companion!.baseUrl}/v1/jobs`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          videoKey: 'local:forward-test:main',
          audioBase64: dummyWavBase64,
          filename: 'sample.wav',
          mimeType: 'audio/wav',
          language: 'en',
          forwardAsr: {
            baseUrl: `http://127.0.0.1:${asrPort}/v1`,
            apiKey: 'gsk-forward-test',
            model: 'whisper-large-v3-turbo',
          },
        }),
      });
      expect(submitRes.status).toBe(202);
      const { jobId } = (await submitRes.json()) as CompanionJobResponse;

      let finalJob: CompanionJobResponse | null = null;
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const pollRes = await fetch(`${companion!.baseUrl}/v1/jobs/${jobId}`, {
          headers: { Authorization: `Bearer ${TEST_TOKEN}` },
        });
        const polled = (await pollRes.json()) as CompanionJobResponse;
        if (polled.status === 'completed' || polled.status === 'failed') {
          finalJob = polled;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }

      expect(finalJob?.status).toBe('completed');
      expect(receivedAuth).toBe('Bearer gsk-forward-test');
      expect(receivedContentType).toContain('multipart/form-data');
      expect(finalJob?.words).toHaveLength(3);
      expect(finalJob?.words?.[1]?.text).toBe('forwarded');
      expect(finalJob?.cues?.[0]?.text).toBe('Hello forwarded audio.');
    } finally {
      await new Promise<void>((resolve) => mockAsrServer.close(() => resolve()));
    }
  });

  it('cancels an in-flight job via DELETE /v1/jobs/{jobId}', async () => {
    const submitRes = await fetch(`${companion!.baseUrl}/v1/jobs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'mock://long-job',
        videoKey: 'youtube:long:main',
        mock: true,
        mockDelayMs: 3000,
      }),
    });
    expect(submitRes.status).toBe(202);
    const { jobId } = (await submitRes.json()) as CompanionJobResponse;

    const delRes = await fetch(`${companion!.baseUrl}/v1/jobs/${jobId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(delRes.status).toBe(200);
    const cancelled = (await delRes.json()) as CompanionJobResponse & { cancelled?: boolean };
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.status).toBe('failed');

    const pollAfter = await fetch(`${companion!.baseUrl}/v1/jobs/${jobId}`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    const afterBody = (await pollAfter.json()) as CompanionJobResponse & { cancelled?: boolean };
    expect(afterBody.cancelled).toBe(true);
    expect(afterBody.status).toBe('failed');
  });

  it('rejects non-loopback SUBFLOW_COMPANION_HOST unless explicit --host is passed', async () => {
    const exitCode = await new Promise<number | null>((resolve) => {
      const p = spawn('python', [SERVER_SCRIPT, '--port', '0'], {
        env: { ...process.env, SUBFLOW_COMPANION_HOST: '0.0.0.0' },
        stdio: 'ignore',
      });
      p.once('exit', (code) => resolve(code));
    });
    expect(exitCode).toBe(2);
  });

  it('blocks arbitrary web Origins and prefix-spoofed localhost Origins without emitting CORS/PNA headers', async () => {
    for (const badOrigin of ['https://evil.example', 'http://localhost.evil.example']) {
      const optRes = await fetch(`${companion!.baseUrl}/v1/jobs`, {
        method: 'OPTIONS',
        headers: {
          Origin: badOrigin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      expect(optRes.status).toBe(403);
      expect(optRes.headers.get('access-control-allow-origin')).toBeNull();
      expect(optRes.headers.get('access-control-allow-private-network')).toBeNull();

      const postRes = await fetch(`${companion!.baseUrl}/v1/jobs`, {
        method: 'POST',
        headers: {
          Origin: badOrigin,
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: 'mock://x', mock: true }),
      });
      expect(postRes.status).toBe(403);
      expect(postRes.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('auto-generates and enforces a Bearer token by default when --token is omitted', async () => {
    const proc = spawn('python', [SERVER_SCRIPT, '--port', '0'], {
      env: { ...process.env, SUBFLOW_COMPANION_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const baseUrl = await new Promise<string>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error('timeout starting default-auth companion'));
      }, 8000);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        out += chunk;
        const m = out.match(/SUBFLOW_COMPANION_LISTENING\s+(http:\/\/[^\s]+)/);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(m[1].trim());
        }
      });
    });
    try {
      const res = await fetch(`${baseUrl}/health`);
      expect(res.status).toBe(401);
    } finally {
      proc.kill();
    }
  });

  it('blocks private/metadata SSRF media URLs and unapproved Whisper model names', async () => {
    const ssrfRes = await fetch(`${companion!.baseUrl}/v1/jobs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'http://169.254.169.254/latest/meta-data/audio.mp3',
        videoKey: 'ssrf:test',
      }),
    });
    expect(ssrfRes.status).toBe(400);

    const badModelRes = await fetch(`${companion!.baseUrl}/v1/jobs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'mock://model-check',
        mock: true,
        model: 'attacker/malicious-repo',
      }),
    });
    expect(badModelRes.status).toBe(400);
  });
});
