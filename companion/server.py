#!/usr/bin/env python3
"""
SubFlow AI Subtitle — Local Companion Server (v1.0)

Zero third-party mandatory dependencies (Python 3.12+ standard library only).
Provides optional full-video asynchronous ASR jobs for the SubFlow MV3 extension:
- Auto-detects optional local capabilities: `ffmpeg`, `yt-dlp`, `faster_whisper`
- Transcribes uploaded base64 audio or media URLs via:
  1) Local `faster-whisper` (with automatic CPU `int8` fallback), OR
  2) Forwarding to an OpenAI-compatible / Groq `/audio/transcriptions` endpoint, OR
  3) Built-in deterministic mock mode for automated testing (`mock: true` / `mock://*`)
- Security baseline:
  - Strictly binds to loopback (`127.0.0.1:8765`) by default; rejects non-loopback
    environment overrides unless `--host` is explicitly passed on the CLI
  - Optional `--token <secret>` constant-time Bearer authentication
  - Full CORS + Chrome Local Network Access (`Access-Control-Allow-Private-Network: true`) headers
"""

from __future__ import annotations

import argparse
import base64
import hmac
import importlib.util
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

SERVER_VERSION = "1.0.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
MAX_BODY_BYTES = 120 * 1024 * 1024  # 120 MB max upload payload
JOB_TTL_SECONDS = 3600
MAX_STORED_JOBS = 128
MAX_CACHED_WHISPER_MODELS = 2

ALLOWED_WHISPER_MODELS = frozenset({
    "tiny",
    "tiny.en",
    "base",
    "base.en",
    "small",
    "small.en",
    "medium",
    "medium.en",
    "large",
    "large-v1",
    "large-v2",
    "large-v3",
    "large-v3-turbo",
    "turbo",
    "distil-large-v2",
    "distil-large-v3",
    "distil-medium.en",
    "distil-small.en",
})


def is_trusted_browser_origin(origin: str | None) -> bool:
    """Allow extension pages and exact loopback origins; reject arbitrary web origins."""
    if origin is None:
        return True
    parsed = urllib.parse.urlparse(origin.strip())
    scheme = (parsed.scheme or "").lower()
    if scheme in ("chrome-extension", "moz-extension", "safari-web-extension"):
        return bool(parsed.netloc)
    if scheme in ("http", "https"):
        host = (parsed.hostname or "").lower()
        return host in ("127.0.0.1", "localhost", "::1")
    return False


def validate_remote_media_url(url: str, *, allow_private: bool = False) -> None:
    """Block SSRF against loopback, LAN, and cloud metadata IPs for remote media URLs."""
    parsed = urllib.parse.urlparse(url)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"Unsupported URL scheme: '{parsed.scheme}'.")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("Remote media URL must contain a valid hostname.")
    if allow_private:
        return
    if host in ("localhost", "ip6-localhost", "ip6-loopback") or host.endswith(".local") or host.endswith(".internal"):
        raise ValueError(f"Blocked private or loopback media host: '{host}'.")

    def _check_ip(ip_str: str) -> None:
        addr = ipaddress.ip_address(ip_str.strip("[]"))
        if (
            addr.is_private
            or addr.is_loopback
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_reserved
            or addr.is_unspecified
        ):
            raise ValueError(f"Blocked non-public media IP address: '{addr}'.")

    try:
        _check_ip(host)
        return
    except ValueError as exc:
        if "Blocked non-public" in str(exc):
            raise

    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if scheme == "https" else 80), type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ValueError(f"Unable to resolve media hostname '{host}': {exc}") from exc
    for info in infos:
        sockaddr = info[4]
        if sockaddr:
            _check_ip(str(sockaddr[0]))


def is_loopback_host(host: str) -> bool:
    normalized = host.strip().lower()
    if normalized in ("localhost", "127.0.0.1", "::1", "[::1]"):
        return True
    try:
        addr = ipaddress.ip_address(normalized.strip("[]"))
        return addr.is_loopback
    except ValueError:
        return False


def detect_capabilities() -> dict[str, Any]:
    ffmpeg_path = shutil.which("ffmpeg")
    yt_dlp_path = shutil.which("yt-dlp")
    has_faster_whisper = importlib.util.find_spec("faster_whisper") is not None
    return {
        "ffmpeg": bool(ffmpeg_path),
        "ffmpegPath": ffmpeg_path,
        "ytDlp": bool(yt_dlp_path),
        "yt_dlp": bool(yt_dlp_path),
        "ytDlpPath": yt_dlp_path,
        "fasterWhisper": has_faster_whisper,
        "faster_whisper": has_faster_whisper,
        "openaiForwarding": True,
    }


@dataclass
class CompanionJob:
    job_id: str
    video_key: str
    url: str = ""
    language: str | None = None
    model: str | None = None
    status: str = "queued"
    progress: float = 0.0
    message: str = "Job queued."
    duration_ms: int | None = None
    words: list[dict[str, Any]] = field(default_factory=list)
    cues: list[dict[str, Any]] = field(default_factory=list)
    error: str | None = None
    cancelled: bool = False
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    cancel_event: threading.Event = field(default_factory=threading.Event, repr=False)
    active_proc: subprocess.Popen[Any] | None = field(default=None, repr=False)
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def to_dict(self) -> dict[str, Any]:
        with self.lock:
            payload: dict[str, Any] = {
                "jobId": self.job_id,
                "status": self.status,
                "progress": round(float(self.progress), 4),
                "message": self.message,
                "cancelled": self.cancelled,
            }
            if self.language:
                payload["language"] = self.language
            if self.duration_ms is not None:
                payload["durationMs"] = self.duration_ms
            if self.words:
                payload["words"] = self.words
            if self.cues:
                payload["cues"] = self.cues
            if self.error:
                payload["error"] = self.error
            return payload

    def update(
        self,
        *,
        status: str | None = None,
        progress: float | None = None,
        message: str | None = None,
        language: str | None = None,
        duration_ms: int | None = None,
        words: list[dict[str, Any]] | None = None,
        cues: list[dict[str, Any]] | None = None,
        error: str | None = None,
    ) -> None:
        with self.lock:
            if self.cancelled and status not in ("failed", None):
                return
            if status is not None:
                self.status = status
            if progress is not None:
                self.progress = max(0.0, min(1.0, progress))
            if message is not None:
                self.message = message
            if language is not None:
                self.language = language
            if duration_ms is not None:
                self.duration_ms = duration_ms
            if words is not None:
                self.words = words
            if cues is not None:
                self.cues = cues
            if error is not None:
                self.error = error
            self.updated_at = time.time()

    def request_cancel(self) -> None:
        self.cancel_event.set()
        with self.lock:
            self.cancelled = True
            if self.status not in ("completed", "failed"):
                self.status = "failed"
                self.error = "Job cancelled by client."
                self.message = "Job cancelled."
            proc = self.active_proc
            self.updated_at = time.time()
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass


class WhisperModelCache:
    """Thread-safe lazy loader for faster-whisper with automatic CPU int8 fallback and bounded eviction."""

    def __init__(self, *, allow_custom_models: bool = False) -> None:
        self._lock = threading.Lock()
        self._models: dict[str, Any] = {}
        self._allow_custom_models = allow_custom_models

    def validate_model_name(self, model_name: str | None) -> str:
        key = (model_name or "base").strip() or "base"
        if not self._allow_custom_models and key not in ALLOWED_WHISPER_MODELS:
            raise ValueError(
                f"Disallowed Whisper model '{key}'. Allowed models: {', '.join(sorted(ALLOWED_WHISPER_MODELS))}."
            )
        return key

    def get_model(self, model_name: str) -> Any:
        from faster_whisper import WhisperModel  # type: ignore[import-not-found]

        key = self.validate_model_name(model_name)
        with self._lock:
            if key in self._models:
                return self._models[key]

            while len(self._models) >= MAX_CACHED_WHISPER_MODELS:
                oldest_key = next(iter(self._models))
                self._models.pop(oldest_key, None)

            model = None
            # Try CUDA float16 first if available, automatically fall back to CPU int8
            try:
                model = WhisperModel(key, device="cuda", compute_type="float16")
            except Exception:
                model = WhisperModel(key, device="cpu", compute_type="int8")

            self._models[key] = model
            return model


def build_multipart_form_data(
    fields: dict[str, list[str] | str],
    file_field: str,
    filename: str,
    content_type: str,
    file_bytes: bytes,
) -> tuple[bytes, str]:
    boundary = f"----SubFlowCompanionBoundary{uuid.uuid4().hex}"
    chunks: list[bytes] = []

    for name, raw_val in fields.items():
        values = raw_val if isinstance(raw_val, list) else [raw_val]
        for val in values:
            chunks.append(f"--{boundary}\r\n".encode("utf-8"))
            chunks.append(
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n{val}\r\n'.encode("utf-8")
            )

    chunks.append(f"--{boundary}\r\n".encode("utf-8"))
    chunks.append(
        (
            f'Content-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8")
    )
    chunks.append(file_bytes)
    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))

    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def normalize_openai_verbose_json(
    data: dict[str, Any],
    fallback_lang: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str, int | None]:
    lang = str(data.get("language") or fallback_lang or "en").strip() or "en"
    duration_raw = data.get("duration")
    duration_ms = (
        max(0, round(float(duration_raw) * 1000))
        if isinstance(duration_raw, (int, float))
        else None
    )

    words: list[dict[str, Any]] = []
    raw_words = data.get("words")
    if isinstance(raw_words, list):
        for idx, item in enumerate(raw_words):
            if not isinstance(item, dict):
                continue
            token = str(item.get("word") or item.get("text") or "").strip()
            if not token:
                continue
            start_s = float(item.get("start") or 0.0)
            end_s = float(item.get("end") or max(start_s + 0.08, start_s))
            start_ms = max(0, round(start_s * 1000))
            end_ms = max(start_ms + 20, round(end_s * 1000))
            words.append(
                {
                    "text": token,
                    "startMs": start_ms,
                    "endMs": end_ms,
                    "hasLeadingSpace": idx > 0 and bool(re.match(r"^[A-Za-z0-9]", token)),
                }
            )

    cues: list[dict[str, Any]] = []
    raw_segments = data.get("segments")
    if isinstance(raw_segments, list):
        for idx, seg in enumerate(raw_segments):
            if not isinstance(seg, dict):
                continue
            text = str(seg.get("text") or "").strip()
            if not text:
                continue
            start_s = float(seg.get("start") or 0.0)
            end_s = float(seg.get("end") or max(start_s + 0.5, start_s))
            start_ms = max(0, round(start_s * 1000))
            end_ms = max(start_ms + 100, round(end_s * 1000))
            cues.append(
                {
                    "id": f"comp-seg-{idx}",
                    "startMs": start_ms,
                    "endMs": end_ms,
                    "text": text,
                }
            )

    full_text = str(data.get("text") or "").strip()
    if not cues and full_text:
        end_ms = words[-1]["endMs"] if words else (duration_ms or 3000)
        start_ms = words[0]["startMs"] if words else 0
        cues.append(
            {
                "id": "comp-seg-0",
                "startMs": start_ms,
                "endMs": max(start_ms + 200, end_ms),
                "text": full_text,
            }
        )

    if duration_ms is None and cues:
        duration_ms = cues[-1]["endMs"]

    return words, cues, lang, duration_ms


class CompanionService:
    def __init__(
        self,
        *,
        token: str | None = None,
        require_auth: bool = True,
        allow_private_media: bool = False,
        allow_custom_models: bool = False,
        default_whisper_model: str = "base",
        default_asr_base_url: str | None = None,
        default_asr_api_key: str | None = None,
        default_asr_model: str = "whisper-large-v3-turbo",
        max_workers: int = 2,
    ) -> None:
        cleaned_token = token.strip() if token and token.strip() else None
        if require_auth and not cleaned_token:
            cleaned_token = secrets.token_urlsafe(24)
            try:
                token_dir = Path.home() / ".subflow"
                token_dir.mkdir(parents=True, exist_ok=True)
                token_file = token_dir / "companion.token"
                token_file.write_text(cleaned_token, encoding="utf-8")
                try:
                    os.chmod(token_file, 0o600)
                except OSError:
                    pass
            except OSError:
                pass
            sys.stderr.write(
                f"[subflow-companion] Generated session Bearer token (saved to ~/.subflow/companion.token): {cleaned_token}\n"
            )
            sys.stderr.flush()
        self.token = cleaned_token
        self.allow_private_media = allow_private_media
        self.default_whisper_model = default_whisper_model
        self.default_asr_base_url = (default_asr_base_url or os.environ.get("SUBFLOW_ASR_BASE_URL") or "").strip()
        self.default_asr_api_key = (default_asr_api_key or os.environ.get("SUBFLOW_ASR_API_KEY") or "").strip()
        self.default_asr_model = default_asr_model
        self._jobs: dict[str, CompanionJob] = {}
        self._jobs_lock = threading.Lock()
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="subflow-job")
        self._whisper_cache = WhisperModelCache(allow_custom_models=allow_custom_models)

    def shutdown(self) -> None:
        with self._jobs_lock:
            jobs = list(self._jobs.values())
        for job in jobs:
            job.request_cancel()
        self._executor.shutdown(wait=False, cancel_futures=True)

    def check_auth(self, auth_header: str | None) -> bool:
        if not self.token:
            return True
        if not auth_header:
            return False
        parts = auth_header.strip().split(" ", 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return False
        provided = parts[1].strip()
        return hmac.compare_digest(provided.encode("utf-8"), self.token.encode("utf-8"))

    def _prune_old_jobs_locked(self) -> None:
        now = time.time()
        expired = [
            jid
            for jid, j in self._jobs.items()
            if j.status in ("completed", "failed") and (now - j.updated_at) > JOB_TTL_SECONDS
        ]
        for jid in expired:
            self._jobs.pop(jid, None)

        if len(self._jobs) > MAX_STORED_JOBS:
            removable = sorted(
                (j for j in self._jobs.values() if j.status in ("completed", "failed")),
                key=lambda x: x.updated_at,
            )
            while len(self._jobs) > MAX_STORED_JOBS and removable:
                victim = removable.pop(0)
                self._jobs.pop(victim.job_id, None)

    def create_job(self, payload: dict[str, Any]) -> CompanionJob:
        url = str(payload.get("url") or "").strip()
        audio_b64 = str(payload.get("audioBase64") or "").strip()
        is_mock = bool(payload.get("mock")) or url.startswith("mock://")

        if not url and not audio_b64 and not is_mock:
            raise ValueError("Either 'url', 'audioBase64', or 'mock: true' is required.")

        if url and not is_mock:
            parsed = urllib.parse.urlparse(url)
            if parsed.scheme not in ("http", "https", "data"):
                raise ValueError(f"Unsupported URL scheme: '{parsed.scheme}'.")
            if parsed.scheme in ("http", "https"):
                validate_remote_media_url(url, allow_private=self.allow_private_media)

        job_id = f"job-{uuid.uuid4().hex[:16]}"
        video_key = str(payload.get("videoKey") or "local:companion:main").strip()
        raw_lang = payload.get("language")
        language = str(raw_lang).strip() if isinstance(raw_lang, str) and raw_lang.strip() else None
        raw_model = payload.get("model") or payload.get("whisperModel")
        model = str(raw_model).strip() if isinstance(raw_model, str) and raw_model.strip() else None
        if model is not None:
            model = self._whisper_cache.validate_model_name(model)

        job = CompanionJob(
            job_id=job_id,
            video_key=video_key,
            url=url,
            language=language,
            model=model,
        )
        with self._jobs_lock:
            self._prune_old_jobs_locked()
            self._jobs[job_id] = job

        self._executor.submit(self._run_job, job, payload)
        return job

    def get_job(self, job_id: str) -> CompanionJob | None:
        with self._jobs_lock:
            return self._jobs.get(job_id)

    def cancel_job(self, job_id: str) -> CompanionJob | None:
        job = self.get_job(job_id)
        if job is None:
            return None
        job.request_cancel()
        return job

    def _run_job(self, job: CompanionJob, payload: dict[str, Any]) -> None:
        try:
            if job.cancel_event.is_set():
                return

            is_mock = bool(payload.get("mock")) or job.url.startswith("mock://")
            if is_mock:
                self._execute_mock_job(job, payload)
                return

            with tempfile.TemporaryDirectory(prefix="subflow_companion_") as tmp_dir:
                tmp_path = Path(tmp_dir)
                audio_file = self._acquire_audio(job, payload, tmp_path)
                if job.cancel_event.is_set():
                    return

                forward_cfg = self._resolve_forward_config(payload)
                caps = detect_capabilities()

                if forward_cfg is not None:
                    self._transcribe_via_remote_endpoint(job, audio_file, forward_cfg)
                elif caps["fasterWhisper"]:
                    normalized_audio = self._maybe_normalize_wav_with_ffmpeg(job, audio_file, tmp_path, caps)
                    if job.cancel_event.is_set():
                        return
                    self._transcribe_via_faster_whisper(job, normalized_audio)
                else:
                    raise RuntimeError(
                        "Neither local 'faster_whisper' is installed nor a remote OpenAI-compatible ASR "
                        "endpoint ('forwardAsr' / '--asr-base-url') was configured."
                    )
        except Exception as exc:
            if job.cancel_event.is_set():
                return
            job.update(
                status="failed",
                error=str(exc),
                message=f"Transcription failed: {exc}",
            )

    def _execute_mock_job(self, job: CompanionJob, payload: dict[str, Any]) -> None:
        delay_ms = int(payload.get("mockDelayMs") or 120)
        steps = 4
        step_sec = max(0.01, (delay_ms / 1000.0) / steps)

        job.update(status="downloading", progress=0.15, message="Preparing mock audio stream...")
        for step in range(steps):
            if job.cancel_event.wait(step_sec):
                return
            if step == 1:
                job.update(status="extracting", progress=0.4, message="Extracting mock audio track...")
            elif step >= 2:
                job.update(
                    status="transcribing",
                    progress=0.65 + (step - 2) * 0.15,
                    message="Transcribing mock words...",
                )

        if job.cancel_event.is_set():
            return

        custom_words = payload.get("mockWords")
        custom_cues = payload.get("mockCues")

        default_words: list[dict[str, Any]] = [
            {"text": "Welcome", "startMs": 0, "endMs": 420, "confidence": 0.99, "hasLeadingSpace": False},
            {"text": "to", "startMs": 430, "endMs": 580, "confidence": 0.99, "hasLeadingSpace": True},
            {"text": "SubFlow", "startMs": 590, "endMs": 1120, "confidence": 0.98, "hasLeadingSpace": True},
            {"text": "companion", "startMs": 1140, "endMs": 1680, "confidence": 0.97, "hasLeadingSpace": True},
            {"text": "server.", "startMs": 1700, "endMs": 2200, "confidence": 0.99, "hasLeadingSpace": True},
        ]
        words = custom_words if isinstance(custom_words, list) and custom_words else default_words
        cues = (
            custom_cues
            if isinstance(custom_cues, list) and custom_cues
            else [
                {
                    "id": "mock-cue-0",
                    "startMs": words[0]["startMs"],
                    "endMs": words[-1]["endMs"],
                    "text": " ".join(str(w.get("text", "")) for w in words).strip(),
                    "words": words,
                }
            ]
        )
        job.update(
            status="completed",
            progress=1.0,
            language=job.language or "en",
            duration_ms=int(cues[-1]["endMs"]) if cues else 2200,
            words=words,
            cues=cues,
            message="Transcription completed.",
        )

    def _acquire_audio(self, job: CompanionJob, payload: dict[str, Any], tmp_path: Path) -> Path:
        audio_b64 = str(payload.get("audioBase64") or "").strip()
        mime_type = str(payload.get("mimeType") or "audio/wav").strip()
        filename = Path(str(payload.get("filename") or "")).name

        # 1. Direct base64 upload or data: URL
        if not audio_b64 and job.url.startswith("data:"):
            header, _, b64_part = job.url.partition(",")
            audio_b64 = b64_part
            if ";" in header and ":" in header:
                mime_type = header.split(":", 1)[1].split(";", 1)[0] or mime_type

        if audio_b64:
            job.update(status="extracting", progress=0.2, message="Decoding uploaded audio payload...")
            raw_bytes = base64.b64decode(audio_b64)
            ext = Path(filename).suffix or mimetypes.guess_extension(mime_type.split(";")[0].strip()) or ".wav"
            target = tmp_path / (filename or f"upload{ext}")
            target.write_bytes(raw_bytes)
            return target

        # 2. HTTP(S) media URL — use direct download for direct audio files, or yt-dlp if installed
        validate_remote_media_url(job.url, allow_private=self.allow_private_media)
        caps = detect_capabilities()
        parsed = urllib.parse.urlparse(job.url)
        direct_audio_exts = (".wav", ".mp3", ".m4a", ".ogg", ".opus", ".webm", ".flac", ".aac", ".mp4")
        looks_direct = parsed.path.lower().endswith(direct_audio_exts)

        if caps["ytDlp"] and not looks_direct:
            job.update(status="downloading", progress=0.18, message="Downloading audio stream via yt-dlp...")
            out_template = str(tmp_path / "media.%(ext)s")
            cmd = [
                str(caps["ytDlpPath"]),
                "--no-playlist",
                "--no-warnings",
                "-f",
                "bestaudio/best",
                "-o",
                out_template,
            ]
            if caps["ffmpeg"]:
                cmd.extend(["-x", "--audio-format", "wav", "--postprocessor-args", "ffmpeg:-ar 16000 -ac 1"])
            cmd.append(job.url)

            self._run_cancellable_subprocess(job, cmd)
            candidates = [p for p in tmp_path.iterdir() if p.is_file() and p.name.startswith("media.")]
            if not candidates:
                raise RuntimeError("yt-dlp completed without producing an audio file.")
            return candidates[0]

        # Direct HTTP(S) download via stdlib urllib
        job.update(status="downloading", progress=0.2, message="Fetching remote audio stream...")
        ext = Path(parsed.path).suffix or ".wav"
        target = tmp_path / f"remote{ext}"
        req = urllib.request.Request(
            job.url,
            headers={"User-Agent": f"SubFlowCompanion/{SERVER_VERSION}"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=45) as resp, target.open("wb") as out_fp:
            total = int(resp.headers.get("Content-Length") or 0)
            downloaded = 0
            while True:
                if job.cancel_event.is_set():
                    raise RuntimeError("Cancelled during download.")
                chunk = resp.read(65536)
                if not chunk:
                    break
                out_fp.write(chunk)
                downloaded += len(chunk)
                if downloaded > MAX_BODY_BYTES:
                    raise RuntimeError("Remote media exceeds maximum allowed size (120 MB).")
                if total > 0:
                    job.update(progress=min(0.45, 0.2 + 0.25 * (downloaded / total)))

        return target

    def _maybe_normalize_wav_with_ffmpeg(
        self,
        job: CompanionJob,
        audio_file: Path,
        tmp_path: Path,
        caps: dict[str, Any],
    ) -> Path:
        if not caps["ffmpeg"] or audio_file.suffix.lower() == ".wav":
            return audio_file

        job.update(status="extracting", progress=0.48, message="Normalizing 16kHz mono PCM via ffmpeg...")
        out_wav = tmp_path / "normalized_16k.wav"
        cmd = [
            str(caps["ffmpegPath"]),
            "-y",
            "-v",
            "error",
            "-i",
            str(audio_file),
            "-vn",
            "-ar",
            "16000",
            "-ac",
            "1",
            str(out_wav),
        ]
        self._run_cancellable_subprocess(job, cmd)
        return out_wav if out_wav.exists() else audio_file

    def _run_cancellable_subprocess(self, job: CompanionJob, cmd: list[str]) -> None:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        with job.lock:
            job.active_proc = proc
        try:
            while proc.poll() is None:
                if job.cancel_event.wait(0.1):
                    proc.terminate()
                    try:
                        proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                    raise RuntimeError("Job cancelled.")
            _, stderr_text = proc.communicate(timeout=2)
            if proc.returncode != 0:
                detail = (stderr_text or "").strip()[-400:]
                raise RuntimeError(f"Subprocess '{Path(cmd[0]).name}' exited with code {proc.returncode}: {detail}")
        finally:
            with job.lock:
                job.active_proc = None

    def _resolve_forward_config(self, payload: dict[str, Any]) -> dict[str, str] | None:
        forward = payload.get("forwardAsr")
        if isinstance(forward, dict) and str(forward.get("baseUrl") or "").strip():
            return {
                "baseUrl": str(forward.get("baseUrl") or "").strip().rstrip("/"),
                "apiKey": str(forward.get("apiKey") or "").strip(),
                "model": str(forward.get("model") or job_or_default_model(payload, self.default_asr_model)).strip(),
            }

        asr_base = str(payload.get("asrBaseUrl") or self.default_asr_base_url).strip().rstrip("/")
        if asr_base:
            return {
                "baseUrl": asr_base,
                "apiKey": str(payload.get("asrApiKey") or self.default_asr_api_key).strip(),
                "model": str(payload.get("asrModel") or payload.get("model") or self.default_asr_model).strip(),
            }
        return None

    def _transcribe_via_remote_endpoint(
        self,
        job: CompanionJob,
        audio_file: Path,
        forward_cfg: dict[str, str],
    ) -> None:
        job.update(
            status="transcribing",
            progress=0.55,
            message=f"Forwarding audio to ASR endpoint ({forward_cfg['baseUrl']})...",
        )
        endpoint = forward_cfg["baseUrl"]
        if not endpoint.endswith("/audio/transcriptions"):
            endpoint = f"{endpoint}/audio/transcriptions"

        fields: dict[str, list[str] | str] = {
            "model": forward_cfg["model"] or self.default_asr_model,
            "response_format": "verbose_json",
            "timestamp_granularities[]": ["word", "segment"],
        }
        if job.language and job.language not in ("auto", "multi"):
            fields["language"] = job.language.split("-")[0]

        mime = mimetypes.guess_type(audio_file.name)[0] or "audio/wav"
        body_bytes, content_type = build_multipart_form_data(
            fields=fields,
            file_field="file",
            filename=audio_file.name,
            content_type=mime,
            file_bytes=audio_file.read_bytes(),
        )

        headers: dict[str, str] = {
            "Content-Type": content_type,
            "Accept": "application/json",
            "User-Agent": f"SubFlowCompanion/{SERVER_VERSION}",
        }
        if forward_cfg["apiKey"]:
            headers["Authorization"] = f"Bearer {forward_cfg['apiKey']}"

        req = urllib.request.Request(endpoint, data=body_bytes, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=180) as resp:
                raw_json = resp.read().decode("utf-8")
        except urllib.error.HTTPError as http_err:
            err_body = ""
            try:
                err_body = http_err.read().decode("utf-8", errors="replace")[:400]
            except Exception:
                pass
            raise RuntimeError(f"Remote ASR returned HTTP {http_err.code}: {err_body}") from http_err

        if job.cancel_event.is_set():
            return

        parsed = json.loads(raw_json)
        if not isinstance(parsed, dict):
            raise RuntimeError("Remote ASR returned non-object JSON payload.")

        words, cues, lang, duration_ms = normalize_openai_verbose_json(parsed, job.language)
        job.update(
            status="completed",
            progress=1.0,
            language=lang,
            duration_ms=duration_ms,
            words=words,
            cues=cues,
            message="Transcription completed via remote ASR endpoint.",
        )

    def _transcribe_via_faster_whisper(self, job: CompanionJob, audio_file: Path) -> None:
        model_name = job.model or self.default_whisper_model
        job.update(
            status="transcribing",
            progress=0.52,
            message=f"Loading local faster-whisper ({model_name})...",
        )
        whisper_model = self._whisper_cache.get_model(model_name)
        if job.cancel_event.is_set():
            return

        lang_arg = (
            job.language.split("-")[0]
            if job.language and job.language not in ("auto", "multi")
            else None
        )
        segments_iter, info = whisper_model.transcribe(
            str(audio_file),
            language=lang_arg,
            word_timestamps=True,
            vad_filter=True,
        )

        total_duration_s = float(getattr(info, "duration", 0.0) or 0.0)
        detected_lang = str(getattr(info, "language", "") or job.language or "en")

        all_words: list[dict[str, Any]] = []
        all_cues: list[dict[str, Any]] = []

        for seg_idx, seg in enumerate(segments_iter):
            if job.cancel_event.is_set():
                return

            seg_text = str(getattr(seg, "text", "") or "").strip()
            if not seg_text:
                continue

            seg_start_ms = max(0, round(float(getattr(seg, "start", 0.0)) * 1000))
            seg_end_ms = max(seg_start_ms + 80, round(float(getattr(seg, "end", 0.0)) * 1000))

            seg_words: list[dict[str, Any]] = []
            raw_seg_words = getattr(seg, "words", None) or []
            for w in raw_seg_words:
                raw_w_text = str(getattr(w, "word", "") or "")
                trimmed = raw_w_text.strip()
                if not trimmed:
                    continue
                w_start_ms = max(0, round(float(getattr(w, "start", 0.0)) * 1000))
                w_end_ms = max(w_start_ms + 20, round(float(getattr(w, "end", 0.0)) * 1000))
                prob = getattr(w, "probability", None)
                token_obj: dict[str, Any] = {
                    "text": trimmed,
                    "startMs": w_start_ms,
                    "endMs": w_end_ms,
                    "hasLeadingSpace": raw_w_text.startswith(" "),
                }
                if isinstance(prob, (int, float)):
                    token_obj["confidence"] = round(max(0.0, min(1.0, float(prob))), 4)
                seg_words.append(token_obj)
                all_words.append(token_obj)

            cue_obj: dict[str, Any] = {
                "id": f"fw-cue-{seg_idx}",
                "startMs": seg_start_ms,
                "endMs": seg_end_ms,
                "text": seg_text,
            }
            if seg_words:
                cue_obj["words"] = seg_words
            all_cues.append(cue_obj)

            if total_duration_s > 0:
                ratio = min(1.0, (seg_end_ms / 1000.0) / total_duration_s)
                job.update(
                    progress=0.55 + 0.43 * ratio,
                    message=f"Transcribing ({len(all_cues)} segments)...",
                )

        duration_ms = (
            round(total_duration_s * 1000)
            if total_duration_s > 0
            else (int(all_cues[-1]["endMs"]) if all_cues else 0)
        )
        job.update(
            status="completed",
            progress=1.0,
            language=detected_lang,
            duration_ms=duration_ms,
            words=all_words,
            cues=all_cues,
            message="Transcription completed via faster-whisper.",
        )


def job_or_default_model(payload: dict[str, Any], fallback: str) -> str:
    raw = payload.get("model")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return fallback


class CompanionHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], service: CompanionService) -> None:
        super().__init__(server_address, CompanionRequestHandler)
        self.service = service


class CompanionRequestHandler(BaseHTTPRequestHandler):
    server_version = f"SubFlowCompanion/{SERVER_VERSION}"

    def log_message(self, fmt: str, *args: Any) -> None:
        # Log to stderr so stdout remains clean and deterministic for port discovery
        sys.stderr.write(f"[subflow-companion] {self.address_string()} - {fmt % args}\n")
        sys.stderr.flush()

    @property
    def companion_service(self) -> CompanionService:
        return self.server.service  # type: ignore[attr-defined]

    def _write_cors_and_lna_headers(self) -> None:
        origin = self.headers.get("Origin")
        if origin is None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        elif is_trusted_browser_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            # Chrome 159+ Local Network Access (LNA / Private Network Access) support for extension origins
            self.send_header("Access-Control-Allow-Private-Network", "true")
        else:
            # Never grant CORS or Private Network Access to arbitrary websites
            self.send_header("Vary", "Origin")

        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Authorization, Content-Type, Accept, Access-Control-Request-Private-Network",
        )
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("X-Content-Type-Options", "nosniff")

    def _reject_untrusted_origin(self) -> bool:
        origin = self.headers.get("Origin")
        if origin is not None and not is_trusted_browser_origin(origin):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {
                    "ok": False,
                    "error": "Forbidden browser origin.",
                    "errorCode": "UNTRUSTED_ORIGIN",
                },
            )
            return True
        return False

    def _send_json(self, status: int | HTTPStatus, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(int(status))
        self._write_cors_and_lna_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _require_auth(self) -> bool:
        if self.companion_service.check_auth(self.headers.get("Authorization")):
            return True
        self._send_json(
            HTTPStatus.UNAUTHORIZED,
            {
                "ok": False,
                "error": "Unauthorized: invalid or missing Bearer token.",
                "errorCode": "UNAUTHORIZED",
            },
        )
        return False

    def _read_json_body(self) -> dict[str, Any] | None:
        length_str = self.headers.get("Content-Length")
        if not length_str:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Missing Content-Length header."})
            return None
        try:
            length = int(length_str)
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid Content-Length header."})
            return None

        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE if length > MAX_BODY_BYTES else HTTPStatus.BAD_REQUEST,
                {"error": f"Payload size must be between 1 and {MAX_BODY_BYTES} bytes."},
            )
            return None

        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Malformed JSON body: {exc}"})
            return None

        if not isinstance(parsed, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON body must be an object."})
            return None
        return parsed

    def do_OPTIONS(self) -> None:
        if self._reject_untrusted_origin():
            return
        self.send_response(int(HTTPStatus.NO_CONTENT))
        self._write_cors_and_lna_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        if self._reject_untrusted_origin():
            return
        if not self._require_auth():
            return

        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path.rstrip("/") or "/"

        if path == "/health":
            caps = detect_capabilities()
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "status": "ok",
                    "service": "subflow-companion",
                    "version": SERVER_VERSION,
                    "pythonVersion": sys.version.split()[0],
                    "ffmpeg": caps["ffmpeg"],
                    "ytDlp": caps["ytDlp"],
                    "fasterWhisper": caps["fasterWhisper"],
                    "capabilities": caps,
                },
            )
            return

        job_match = re.fullmatch(r"/v1/jobs/([^/]+)", path)
        if job_match:
            job_id = urllib.parse.unquote(job_match.group(1))
            job = self.companion_service.get_job(job_id)
            if job is None:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Job not found.", "jobId": job_id})
                return
            self._send_json(HTTPStatus.OK, job.to_dict())
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown endpoint: {path}"})

    def do_POST(self) -> None:
        if self._reject_untrusted_origin():
            return
        if not self._require_auth():
            return

        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path.rstrip("/") or "/"

        if path == "/v1/jobs":
            body = self._read_json_body()
            if body is None:
                return
            try:
                job = self.companion_service.create_job(body)
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.ACCEPTED, job.to_dict())
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown endpoint: {path}"})

    def do_DELETE(self) -> None:
        if self._reject_untrusted_origin():
            return
        if not self._require_auth():
            return

        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path.rstrip("/") or "/"

        job_match = re.fullmatch(r"/v1/jobs/([^/]+)", path)
        if job_match:
            job_id = urllib.parse.unquote(job_match.group(1))
            job = self.companion_service.cancel_job(job_id)
            if job is None:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Job not found.", "jobId": job_id})
                return
            self._send_json(HTTPStatus.OK, job.to_dict())
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown endpoint: {path}"})


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="subflow-companion",
        description="SubFlow AI Subtitle local companion server (Python 3.12+ zero-dependency).",
    )
    parser.add_argument(
        "--host",
        default=None,
        help="Bind host (defaults strictly to 127.0.0.1; non-loopback requires explicit --host).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("SUBFLOW_COMPANION_PORT", str(DEFAULT_PORT))),
        help="Bind port (default: 8765; pass 0 for an OS-assigned ephemeral port).",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("SUBFLOW_COMPANION_TOKEN", ""),
        help="Bearer token required on all requests (auto-generated by default when omitted).",
    )
    parser.add_argument(
        "--insecure-no-auth",
        action="store_true",
        default=False,
        help="Disable mandatory Bearer token authentication (not recommended).",
    )
    parser.add_argument(
        "--allow-private-media",
        action="store_true",
        default=False,
        help="Allow downloading media URLs from loopback/LAN private IP addresses.",
    )
    parser.add_argument(
        "--allow-custom-models",
        action="store_true",
        default=False,
        help="Allow loading Whisper model identifiers outside the built-in allowlist.",
    )
    parser.add_argument(
        "--whisper-model",
        default=os.environ.get("SUBFLOW_WHISPER_MODEL", "base"),
        help="Default local faster-whisper model name (default: base).",
    )
    parser.add_argument(
        "--asr-base-url",
        default=os.environ.get("SUBFLOW_ASR_BASE_URL", ""),
        help="Optional OpenAI-compatible ASR base URL (e.g. https://api.groq.com/openai/v1).",
    )
    parser.add_argument(
        "--asr-api-key",
        default=os.environ.get("SUBFLOW_ASR_API_KEY", ""),
        help="Optional API key for remote OpenAI-compatible ASR forwarding.",
    )
    parser.add_argument(
        "--asr-model",
        default=os.environ.get("SUBFLOW_ASR_MODEL", "whisper-large-v3-turbo"),
        help="Default model name when forwarding to remote OpenAI-compatible ASR.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    env_host = os.environ.get("SUBFLOW_COMPANION_HOST", "").strip()
    if args.host is not None:
        bind_host = args.host.strip()
        if not is_loopback_host(bind_host):
            sys.stderr.write(
                f"[subflow-companion] WARNING: Binding to non-loopback host '{bind_host}'. "
                "Use --token <secret> to protect local network access.\n"
            )
            sys.stderr.flush()
    else:
        if env_host and not is_loopback_host(env_host):
            sys.stderr.write(
                f"[subflow-companion] ERROR: Refusing non-loopback SUBFLOW_COMPANION_HOST='{env_host}' "
                "without explicit --host CLI flag.\n"
            )
            sys.stderr.flush()
            return 2
        bind_host = env_host or DEFAULT_HOST

    service = CompanionService(
        token=args.token,
        require_auth=not args.insecure_no_auth,
        allow_private_media=args.allow_private_media,
        allow_custom_models=args.allow_custom_models,
        default_whisper_model=args.whisper_model,
        default_asr_base_url=args.asr_base_url,
        default_asr_api_key=args.asr_api_key,
        default_asr_model=args.asr_model,
    )

    server = CompanionHTTPServer((bind_host, args.port), service)
    actual_host, actual_port = server.server_address[:2]
    display_host = f"[{actual_host}]" if ":" in str(actual_host) else str(actual_host)
    listen_url = f"http://{display_host}:{actual_port}"

    print(f"SUBFLOW_COMPANION_LISTENING {listen_url}", flush=True)

    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        service.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
