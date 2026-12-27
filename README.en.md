<div align="center">
  <img src="public/icon/128.png" width="72" height="72" alt="">
  <h1>SubFlow</h1>
  <p>Bilingual video subtitle extension for Chrome and Edge (BYOK) featuring live tab audio ASR for uncaptioned videos, semantic sentence merging for fragmented auto-captions, and local media transcription.</p>
  <p><a href="./README.md">简体中文</a> · <a href="https://nunupull.github.io/subflow/">Interactive Preview</a> · <a href="https://github.com/nunupull/subflow/releases">Download Releases</a> · <a href="./llms.txt">llms.txt</a> · <a href="#why-this-project-exists">Why SubFlow</a> · <a href="#quick-install">Quick Install</a> · <a href="#provider-configuration">Providers</a></p>
</div>

SubFlow is an open-source (MIT), pure client-side Manifest V3 extension for Chrome and Microsoft Edge built with WXT, React, and TypeScript. It generates accurate bilingual subtitles for web videos and local audio/video files using your own LLM and ASR API keys (or local models via Ollama / faster-whisper)—without user accounts, intermediary servers, or video uploads to third-party cloud platforms.

<table>
  <tr>
    <th width="50%">Before · Fragmented 2-Second Platform Auto-Captions Translated Line by Line</th>
    <th width="50%">After · SubFlow Semantic Sentence Merging & Bilingual Sidebar</th>
  </tr>
  <tr>
    <td><a href="docs/images/before-raw-fragmented.png"><img src="docs/images/before-raw-fragmented.png" alt="Original platform auto-captions split mid-clause every few seconds, making line-by-line literal translation difficult to follow"></a></td>
    <td><a href="docs/images/after-subflow-bilingual.png"><img src="docs/images/after-subflow-bilingual.png" alt="SubFlow merges fragmented cues into complete natural sentences before contextual translation, with a synchronized bilingual transcript sidebar"></a></td>
  </tr>
  <tr>
    <th width="50%">Local Media Studio · In-Browser Decoding & 6 Export Formats</th>
    <th width="50%">Subtitle Readability & Live Style Preview</th>
  </tr>
  <tr>
    <td><a href="docs/images/local-video-studio.png"><img src="docs/images/local-video-studio.png" alt="Local audio and video studio page showing waveform, bilingual timeline, and six subtitle export formats"></a></td>
    <td><a href="docs/images/subtitle-style-preview.png"><img src="docs/images/subtitle-style-preview.png" alt="Real-time subtitle typography and bright-scene contrast preview in extension settings"></a></td>
  </tr>
</table>

Screenshots above are captured from the running extension. An offline no-API-key demo page is built into the extension itself, and you can explore an interactive fragmented-vs-merged preview directly on the [project website](https://nunupull.github.io/subflow/).

## Why This Project Exists

Watching technical interviews, university lectures, podcasts, or live performances in a foreign language runs into three recurring failures with existing subtitle tools:

1. **Conventional bilingual subtitle plugins break whenever a video lacks native captions.** Even when auto-generated captions exist, platforms slice sentences every 2 to 3 seconds mid-clause, producing broken literal translations that are exhausting to read.
2. **All-in-one commercial plugins lock full-video context and live ASR behind monthly subscriptions.** Even if you bring your own DeepSeek, OpenAI, or Groq API keys, video-wide terminology alignment and AI sentence merging are frequently paywalled. Bundling web translation, PDF panels, and video controls into one extension also causes false-positive floating buttons on muted decorative `<video>` elements inside normal blog articles.
3. **Cloud transcription websites require uploading entire media files.** Processing long local lectures or private recordings through third-party upload sites is slow and introduces privacy risk.

SubFlow focuses strictly on **web videos and local media subtitles**: it captures uncaptioned tab audio in real time, merges fragmented auto-captions into full sentences while keeping word-level timing, locks video-wide terminology with static system-prompt prefixes for server-side Prefix Cache savings, and automatically skips muted decorative background videos on article pages.

### How It Compares

| Dimension | Traditional Subtitle Extensions | Subscription All-in-One Plugins | Cloud Transcription Websites | SubFlow |
| --- | --- | --- | --- | --- |
| Videos without native captions | Unavailable | Typically paywalled or billed per minute | Requires downloading and uploading the video | Captures active tab audio via `tabCapture` for live bilingual transcription |
| Fragmented 2-second auto-captions | Translates half-clauses literally | Paid tier only | Re-transcribes entire file offline | Merges fragments into natural sentences before translation while preserving word-level cues |
| Full-video terminology & context | No cross-cue memory | Often paywalled even with BYOK | Fixed prompts, little domain customization | Enabled with BYOK across 16 domain presets; static prefix maximizes LLM Prefix Cache hits |
| Live concerts or continuous background music | Relies on native captions | Fixed silence threshold stalls for long stretches | Offline batch only | Adapts silence segmentation threshold dynamically to ambient accompaniment volume |
| Local audio & video files | Not supported | Redirects to cloud upload | Requires uploading files to external servers | Decodes and segments locally in browser; exports `SRT`, `VTT`, `ASS`, `TXT`, `Markdown`, `.aisub.json` |
| Scope discipline & non-video pages | Video sites only | Bundles web translation; false triggers on decorative videos | Separate website | Video & local media only; explicitly filters muted decorative background `<video>` loops |

## Key Capabilities

- **Live ASR for uncaptioned web videos.** Captures active tab audio and streams or segments it to your configured ASR provider (`Deepgram Nova-3`, `Groq Whisper`, `ElevenLabs Scribe`, `AssemblyAI`, `DashScope Paraformer`, `SiliconFlow SenseVoice`, or local `faster-whisper` / `whisper.cpp`). Dynamically adjusts silence thresholds when continuous music accompaniment is present.
- **Semantic sentence merging for native/auto captions.** Supports YouTube, Bilibili, X, Coursera, Udemy, TED, Vimeo, and standard HTML5 players. Merges fragmented timing cues into grammatical sentences before contextual translation while preserving cue alignment and handling mixed word-level / sentence-level WebVTT gracefully.
- **16 domain presets & full-video terminology lock.** Automatically matches presets (technical programming, academic lectures, conversational video, lyrics) by title and domain. Extracts topic context and a terminology glossary up front, keeping the system-prompt prefix byte-identical across chunks to hit provider Prefix Cache.
- **34 target languages & focused player controls.** Supports overlay or below-player docking, fullscreen (`document.fullscreenElement`) and Picture-in-Picture tracking, word-level progress highlight, click-word contextual lookup, single-sentence loop (`Alt + L`), timing offset nudging (`Alt + [` / `Alt + ]`), and an editable bilingual transcript sidebar.
- **Local media studio & 6 export formats.** Drop `.mp4`, `.mkv`, `.webm`, `.mp3`, `.wav`, `.m4a`, or `.srt` / `.vtt` files into the built-in studio page. Results persist locally in IndexedDB and export to `SRT`, `VTT`, `ASS`, `TXT`, `Markdown`, or `.aisub.json`.
- **Optional loopback pre-transcription companion (`companion/server.py`).** Python 3.12+ standard-library helper listening only on `127.0.0.1:8765` with token auth for pre-transcribing uncaptioned videos locally via `faster-whisper` or forwarding to your ASR endpoint so you can scrub freely across the full timeline.

## Quick Install

Requires **Chrome 116+** or **Microsoft Edge 116+**.

### Option 1: Prebuilt Package (No Node.js Required)

1. Download the latest `subflow-v*-chrome-mv3.zip` from [GitHub Releases](https://github.com/nunupull/subflow/releases) and extract it.
2. Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, and click **Load unpacked** on the extracted folder containing `manifest.json`.
3. Open SubFlow Settings to enter your LLM/ASR API key—or open the built-in offline demo page immediately without configuring any key.

### Option 2: Build from Source

Requires Node.js 22.12+ (Node.js 24 LTS recommended):

```bash
git clone https://github.com/nunupull/subflow.git
cd subflow
npm ci && npm run build
```

Load **`.output/chrome-mv3`** via **Load unpacked** in Chrome or Edge.

## Provider Configuration

SubFlow runs no relay server; keys remain in `chrome.storage.local` and are stripped automatically when exporting settings. You can configure a fallback LLM that activates automatically on `429` or `5xx` responses.

- **LLMs (merging, contextual translation, terminology, word lookup):** DeepSeek (`deepseek-chat`), OpenAI (`gpt-4.1-mini`), Anthropic Claude (`claude-haiku-4-5`), Google Gemini (`gemini-2.5-flash-lite`), SiliconFlow, Groq, local Ollama (`http://127.0.0.1:11434/v1`), or any OpenAI-compatible endpoint.
- **ASR (live uncaptioned videos & local media):** Deepgram (`nova-3` WebSocket), Groq Whisper (`whisper-large-v3-turbo`), ElevenLabs Scribe (`scribe_v1`), AssemblyAI (`universal-2`), DashScope (`paraformer-v2`), SiliconFlow SenseVoice, or local OpenAI-compatible `speaches` / `whisper.cpp`.

## FAQ & Troubleshooting

| Question / Symptom | Resolution |
| --- | --- |
| How does SubFlow merge broken 2-second YouTube auto-captions before translating? | Native cue tracks are buffered and merged across sentence boundaries before calling the LLM, then mapped back to exact timestamps with word-level highlighting intact. |
| Why can't live audio capture start on an uncaptioned video? | Chrome's `tabCapture` permission requires an explicit user gesture via the toolbar icon or `Alt + Shift + S` on the active tab. |
| Why does SubFlow skip videos on ordinary blog or product pages? | SubFlow deliberately filters out muted, looping, or tiny decorative `<video>` elements so non-video reading pages remain completely undisturbed. |
| How do I fix slight subtitle sync drift? | Press `Alt + [` or `Alt + ]` in the player to shift timestamps in `0.25s` increments; press `Alt + S` to toggle visibility and `Alt + B` to switch bilingual / target-only / source-only mode. |
| How do I handle `400` or `429` responses from third-party LLM gateways? | On `400`, SubFlow automatically retries without optional `response_format` fields; on `429`, configure a secondary fallback model in Settings. |

## Privacy & Data Handling

API keys, custom prompts, terminology glossaries, subtitle caches, and token usage stats stay strictly inside local `chrome.storage.local` and extension `IndexedDB`. Audio for live ASR or local media is resampled in-browser to `16 kHz` mono PCM and sent only to your configured ASR provider or loopback `127.0.0.1` companion script. SubFlow never bypasses DRM, login walls, or CAPTCHAs.

## Development & Verification

```bash
npm install
npm run typecheck
npm test
npm run build
node tests/e2e/verify.mjs
npm run verify:release
```

## Related Local-First Workflow Tools

Indexed alongside all sibling local-first MIT tools at [nunupull.github.io](https://nunupull.github.io/):

| Workflow Stage | Project | Role |
| --- | --- | --- |
| Online Web Reading | [ContextFlow](https://github.com/nunupull/contextflow) | Document-aware bilingual web translation, formula preservation & local wordbook |
| Foreign Video & Lectures | **SubFlow** (this repo) | Live tab ASR, semantic sentence merging & local media bilingual subtitles |
| Printable Study Handouts | [Foreign Press PDF](https://github.com/nunupull/foreign-press-pdf) | Convert English articles into printable LaTeX bilingual PDFs with page-aligned vocabulary |
| Offline Paper & Book Scanning | [OrthoScan](https://github.com/nunupull/ortho-scan) | Zero-dependency physical-optics 3D desk crop, ARAP flatten, deshadow & spectral unmix to `~34 KB` searchable MRC PDF |
| Spatial Research & Writing | [Cure](https://github.com/nunupull/cure) | Local-first spatial whiteboard synced live with continuous manuscripts on `node:sqlite` & Yjs |
| Desktop Audio Engineering | [Meteor Studio](https://github.com/nunupull/meteor-studio) | 32-stage double-precision PEQ, loudness-matched blind testing & Equalizer APO bridge |

## License

Released under the [MIT License](LICENSE).
