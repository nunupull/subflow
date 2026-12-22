/**
 * Zero-dependency MAIN world bridge (run_at: document_start).
 * Passively clones player subtitle/metadata responses & tracks SPA history navigation.
 * Communicates strictly via window.postMessage with source: 'subflow-ai-main'.
 */
export default defineContentScript({
  matches: ['https://*/*', 'http://*/*'],
  allFrames: true,
  runAt: 'document_start',
  world: 'MAIN',
  main() {
    const MAIN_SOURCE = 'subflow-ai-main';
    const ISOLATED_SOURCE = 'subflow-ai-isolated';
    const PROTOCOL_VERSION = 1;
    const RING_CAPACITY = 48;
    const GUARD_KEY = '__subflowMainBridgeInstalled__';

    const win = window as unknown as Record<string, unknown>;
    if (win[GUARD_KEY]) return;
    win[GUARD_KEY] = true;

    interface BridgeEnvelope {
      source: typeof MAIN_SOURCE;
      version: number;
      type: string;
      [key: string]: unknown;
    }

    const latestMetadata = new Map<string, BridgeEnvelope>();
    const ringBuffer: BridgeEnvelope[] = [];
    const followedHlsUrls = new Set<string>();
    const emittedSubtitleUrls = new Set<string>();
    const harvestedPerfUrls = new Set<string>();
    const probedBiliKeys = new Set<string>();
    const timedtextListeners = new Set<(url: string, body: string) => void>();
    let inFlightTimedtextProbe: Promise<void> | null = null;
    let inFlightBiliProbe: Promise<void> | null = null;
    let stagedSnapshotTimers: number[] = [];

    const isMetadataMessage = (type: string): boolean =>
      type === 'YT_PLAYER_RESPONSE' || type === 'BILI_PLAYER_INFO';

    const pushBuffer = (msg: BridgeEnvelope) => {
      if (isMetadataMessage(msg.type)) {
        latestMetadata.set(msg.type, msg);
        return;
      }
      ringBuffer.push(msg);
      if (ringBuffer.length > RING_CAPACITY) {
        ringBuffer.shift();
      }
    };

    const post = (payload: Record<string, unknown>, bufferable = false) => {
      try {
        const msg: BridgeEnvelope = {
          ...payload,
          source: MAIN_SOURCE,
          version: PROTOCOL_VERSION,
          type: String(payload.type || ''),
        };
        if (bufferable) pushBuffer(msg);
        window.postMessage(msg, '*');
      } catch {
        // Never disrupt host page execution.
      }
    };

    const resolveUrl = (raw: string, base?: string): string => {
      try {
        return new URL(raw, base || window.location.href).href;
      } catch {
        return raw;
      }
    };

    const tryParseJsonObject = (raw: unknown): Record<string, unknown> | null => {
      if (!raw) return null;
      if (typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, unknown>;
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed.startsWith('{')) return null;
        try {
          const parsed = JSON.parse(trimmed);
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        } catch {
          return null;
        }
      }
      return null;
    };

    const pickYoutubePlayerPayload = (raw: unknown): { videoId?: string; payload: unknown } | null => {
      const obj = tryParseJsonObject(raw);
      if (!obj) return null;
      const videoDetails = obj.videoDetails as Record<string, unknown> | undefined;
      const captions = obj.captions;
      if (!videoDetails && !captions) return null;
      const videoId = typeof videoDetails?.videoId === 'string' ? videoDetails.videoId : undefined;
      return {
        videoId,
        payload: {
          videoDetails,
          captions,
          microformat: obj.microformat,
        },
      };
    };

    // Keep reference to unhooked window.fetch for passive HLS subtitle playlist resolution
    const origFetch = window.fetch.bind(window);

    const isAllowedHlsSubtitleFetch = (targetUrl: string, allowCrossOriginCdn = false): boolean => {
      try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        if (parsed.origin === window.location.origin) return true;
        const host = parsed.hostname.toLowerCase();
        if (
          host === '127.0.0.1' ||
          host === 'localhost' ||
          host.endsWith('.twimg.com') ||
          host.endsWith('.x.com') ||
          host.endsWith('.twitter.com')
        ) {
          return true;
        }
        return allowCrossOriginCdn && parsed.protocol === 'https:';
      } catch {
        return false;
      }
    };

    const parseHlsSubtitleMediaUris = (manifestText: string, manifestUrl: string): string[] => {
      const uris: string[] = [];
      const lines = manifestText.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('#EXT-X-MEDIA:')) continue;
        if (!/TYPE=SUBTITLES/i.test(line)) continue;
        const uriMatch = line.match(/URI="([^"]+)"/i);
        if (uriMatch?.[1]) {
          uris.push(resolveUrl(uriMatch[1], manifestUrl));
        }
      }
      return uris;
    };

    const parseHlsVttSegmentUris = (playlistText: string, playlistUrl: string): string[] => {
      const uris: string[] = [];
      const lines = playlistText.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (/\.vtt(?:[?#]|$)/i.test(line) || /subtitle|caption|vtt/i.test(line)) {
          uris.push(resolveUrl(line, playlistUrl));
        }
      }
      return uris;
    };

    const emitTextSubtitleOnce = (
      subUrl: string,
      body: string,
      kind: 'vtt' | 'srt' | 'ttml',
    ) => {
      if (!body) return;
      if (kind === 'vtt' && !/WEBVTT/i.test(body)) return;
      if (kind === 'srt' && !/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(body)) return;
      if (kind === 'ttml' && !/<p\b[^>]*\bbegin\s*=/i.test(body)) return;
      const sig = `${kind}|${subUrl}|${body.length}`;
      if (emittedSubtitleUrls.has(sig)) return;
      emittedSubtitleUrls.add(sig);
      if (emittedSubtitleUrls.size > 96) {
        const oldest = emittedSubtitleUrls.values().next().value;
        if (oldest) emittedSubtitleUrls.delete(oldest);
      }
      post({ type: 'HLS_SUBTITLE_CAPTURED', url: subUrl, kind, body }, true);
    };

    const followHlsSubtitlePlaylist = (playlistUrl: string, allowCrossOriginCdn = true) => {
      if (!isAllowedHlsSubtitleFetch(playlistUrl, allowCrossOriginCdn)) return;
      if (followedHlsUrls.has(playlistUrl)) return;
      followedHlsUrls.add(playlistUrl);
      if (followedHlsUrls.size > 48) {
        const first = followedHlsUrls.values().next().value;
        if (first) followedHlsUrls.delete(first);
      }

      origFetch(playlistUrl)
        .then((res) => (res.ok ? res.text() : ''))
        .then(async (text) => {
          if (!text) return;
          if (/^WEBVTT\b/i.test(text.trimStart())) {
            emitTextSubtitleOnce(playlistUrl, text, 'vtt');
            return;
          }
          const segUris = parseHlsVttSegmentUris(text, playlistUrl).slice(0, 12);
          if (segUris.length === 0) return;

          const vttBodies: string[] = [];
          for (const segUri of segUris) {
            if (!isAllowedHlsSubtitleFetch(segUri, allowCrossOriginCdn)) continue;
            try {
              const segResp = await origFetch(segUri);
              if (segResp.ok) {
                const segText = await segResp.text();
                if (segText && /WEBVTT|-->/i.test(segText)) {
                  vttBodies.push(segText);
                }
              }
            } catch {
              // ignore transient segment fetch failure
            }
          }
          if (vttBodies.length === 1) {
            emitTextSubtitleOnce(segUris[0], vttBodies[0], 'vtt');
          } else if (vttBodies.length > 1) {
            const merged =
              'WEBVTT\n\n' +
              vttBodies
                .map((chunk) => chunk.replace(/^\uFEFF?WEBVTT[^\n]*\n+/i, '').trim())
                .filter(Boolean)
                .join('\n\n');
            emitTextSubtitleOnce(playlistUrl, merged, 'vtt');
          }
        })
        .catch(() => {});
    };

    const inspectAndEmitResponse = (rawUrl: string, text: string, contentType = '') => {
      try {
        if (!rawUrl || !text) return;
        const url = resolveUrl(rawUrl);

        // 1. YouTube timedtext
        if (/\/api\/timedtext\b/i.test(url) || url.includes('timedtext')) {
          const trimmedBody = text.trim();
          if (!trimmedBody) return;
          let fmt = 'json3';
          try {
            const parsedUrl = new URL(url);
            fmt =
              parsedUrl.searchParams.get('fmt') ||
              (trimmedBody.startsWith('{') ? 'json3' : 'srv3');
          } catch {
            fmt = trimmedBody.startsWith('{') ? 'json3' : 'srv3';
          }
          post({ type: 'YT_TIMEDTEXT_CAPTURED', url, fmt, body: text }, true);
          for (const listener of Array.from(timedtextListeners)) {
            try {
              listener(url, text);
            } catch {
              // ignore listener error
            }
          }
          return;
        }

        // 2. YouTube player response API (watch / shorts / live / embed / youtube-nocookie)
        if (/\/youtubei\/v1\/player\b/i.test(url)) {
          const parsed = JSON.parse(text);
          const picked = pickYoutubePlayerPayload(parsed);
          if (picked) {
            post({ type: 'YT_PLAYER_RESPONSE', videoId: picked.videoId, payload: picked.payload }, true);
          }
          return;
        }

        // 3. Bilibili player/v2 (WBI, legacy & bangumi)
        if (/\/x\/player\/(?:wbi\/)?v2\b/i.test(url)) {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed;
          const bvid = typeof data?.bvid === 'string' ? data.bvid : undefined;
          const cidVal = data?.cid;
          const cid =
            typeof cidVal === 'number' || typeof cidVal === 'string' ? String(cidVal) : undefined;
          post({ type: 'BILI_PLAYER_INFO', bvid, cid, payload: parsed }, true);
          return;
        }

        // 4. Bilibili subtitle JSON (AI + manual CC CDN & localhost E2E mock)
        if (
          url.includes('aisubtitle.hdslb.com') ||
          /\/aisubtitle\//i.test(url) ||
          /\/bfs\/(?:ai_)?subtitle\//i.test(url)
        ) {
          const parsed = JSON.parse(text);
          post({ type: 'BILI_SUBTITLE_CAPTURED', url, payload: parsed }, true);
          return;
        }

        // 5. HLS subtitle manifests (.m3u8) & WebVTT / SRT / TTML subtitles across all video players
        const trimmed = text.replace(/^\uFEFF/, '').trimStart();
        const isVtt =
          /\.vtt(?:[?#]|$)/i.test(url) ||
          /text\/vtt/i.test(contentType) ||
          trimmed.startsWith('WEBVTT');
        const isSrt =
          /\.srt(?:[?#]|$)/i.test(url) ||
          /application\/x-subrip|text\/srt/i.test(contentType) ||
          /^\d+\r?\n\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(trimmed);
        const isTtml =
          (/\.(?:ttml|dfxp)(?:[?#]|$)/i.test(url) ||
            /application\/ttml\+xml/i.test(contentType) ||
            /<tt\b/i.test(trimmed.slice(0, 400))) &&
          /<p\b[^>]*\bbegin\s*=/i.test(trimmed);
        const isM3u8 =
          /\.m3u8(?:[?#]|$)/i.test(url) ||
          /mpegurl/i.test(contentType) ||
          trimmed.startsWith('#EXTM3U');

        if (isVtt) {
          emitTextSubtitleOnce(url, text, 'vtt');
          return;
        }

        if (isSrt) {
          emitTextSubtitleOnce(url, text, 'srt');
          return;
        }

        if (isTtml) {
          emitTextSubtitleOnce(url, text, 'ttml');
          return;
        }

        if (isM3u8) {
          if (/TYPE=SUBTITLES|EXT-X-MEDIA/i.test(text)) {
            post({ type: 'HLS_SUBTITLE_CAPTURED', url, kind: 'm3u8', body: text }, true);
            const mediaUris = parseHlsSubtitleMediaUris(text, url);
            if (mediaUris.length > 0) {
              followHlsSubtitlePlaylist(mediaUris[0], true);
            }
          } else if (/\.vtt(?:[?#\r\n]|$)/i.test(text)) {
            post({ type: 'HLS_SUBTITLE_CAPTURED', url, kind: 'm3u8', body: text }, true);
            followHlsSubtitlePlaylist(url, true);
          }
        }
      } catch {
        // Ignore malformed payloads or non-JSON responses.
      }
    };

    const isWatchedUrl = (raw: string): boolean => {
      try {
        const url = resolveUrl(raw);
        return (
          /\/api\/timedtext\b/i.test(url) ||
          url.includes('timedtext') ||
          /\/youtubei\/v1\/player\b/i.test(url) ||
          /\/x\/player\/(?:wbi\/)?v2\b/i.test(url) ||
          url.includes('aisubtitle.hdslb.com') ||
          /\/aisubtitle\//i.test(url) ||
          /\/bfs\/(?:ai_)?subtitle\//i.test(url) ||
          /\.(m3u8|vtt|srt|ttml|dfxp)(?:[?#]|$)/i.test(url) ||
          /ext_tw_video|amplify_video|subtitles|captions/i.test(url)
        );
      } catch {
        return false;
      }
    };

    // Non-destructive fetch hook
    try {
      const wrappedFetch: typeof window.fetch = function (input, init) {
        let reqUrl = '';
        try {
          if (typeof input === 'string') reqUrl = input;
          else if (input instanceof URL) reqUrl = input.href;
          else if (input && typeof input === 'object' && 'url' in input) reqUrl = String(input.url);
        } catch {
          reqUrl = '';
        }

        const promise = origFetch(input, init);
        if (reqUrl && isWatchedUrl(reqUrl)) {
          promise.then(
            (response) => {
              try {
                if (!response || !response.ok) return;
                const ct = response.headers?.get?.('content-type') || '';
                const cloned = response.clone();
                cloned
                  .text()
                  .then((text) => inspectAndEmitResponse(response.url || reqUrl, text, ct))
                  .catch(() => {});
              } catch {
                // Ignore clone errors (e.g. opaque responses).
              }
            },
            () => {},
          );
        }
        return promise;
      };
      window.fetch = wrappedFetch;
    } catch {
      // Some environments freeze window.fetch.
    }

    // Non-destructive XMLHttpRequest hook
    try {
      const xhrUrls = new WeakMap<XMLHttpRequest, string>();
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;

      XMLHttpRequest.prototype.open = function (
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        ...rest: unknown[]
      ) {
        try {
          xhrUrls.set(this, typeof url === 'string' ? url : url.href);
        } catch {
          // ignore
        }
        return (origOpen as (...args: unknown[]) => unknown).apply(this, [method, url, ...rest]) as void;
      };

      XMLHttpRequest.prototype.send = function (
        this: XMLHttpRequest,
        body?: Document | XMLHttpRequestBodyInit | null,
      ) {
        try {
          const url = xhrUrls.get(this);
          if (url && isWatchedUrl(url)) {
            this.addEventListener(
              'load',
              () => {
                try {
                  if (this.status < 200 || this.status >= 300) return;
                  const ct = this.getResponseHeader?.('content-type') || '';
                  if (this.responseType === '' || this.responseType === 'text') {
                    inspectAndEmitResponse(this.responseURL || url, this.responseText, ct);
                  } else if (this.responseType === 'json' && this.response != null) {
                    inspectAndEmitResponse(this.responseURL || url, JSON.stringify(this.response), ct);
                  }
                } catch {
                  // ignore
                }
              },
              { once: true },
            );
          }
        } catch {
          // ignore
        }
        return origSend.call(this, body);
      };
    } catch {
      // ignore
    }

    // Wrap history.pushState / replaceState for SPA navigation
    let lastHref = window.location.href;
    const scheduleStagedSnapshots = () => {
      for (const tid of stagedSnapshotTimers) {
        window.clearTimeout(tid);
      }
      stagedSnapshotTimers = [];
      for (const delay of [120, 450, 1100, 2400]) {
        const tid = window.setTimeout(() => {
          emitPageSnapshots();
        }, delay);
        stagedSnapshotTimers.push(tid);
      }
    };

    const emitUrlChange = () => {
      try {
        const nextHref = window.location.href;
        if (nextHref !== lastHref) {
          const prevHref = lastHref;
          lastHref = nextHref;
          post({ type: 'URL_CHANGED', href: nextHref, prevHref }, false);
          scheduleStagedSnapshots();
        }
      } catch {
        // ignore
      }
    };

    try {
      const origPush = history.pushState.bind(history);
      history.pushState = function (...args: Parameters<History['pushState']>) {
        const ret = origPush(...args);
        emitUrlChange();
        return ret;
      };
      const origReplace = history.replaceState.bind(history);
      history.replaceState = function (...args: Parameters<History['replaceState']>) {
        const ret = origReplace(...args);
        emitUrlChange();
        return ret;
      };
    } catch {
      // ignore
    }

    window.addEventListener('popstate', emitUrlChange);
    window.addEventListener('hashchange', emitUrlChange);

    const getCurrentYoutubeVideoIdFromUrl = (): string | undefined => {
      try {
        const u = new URL(window.location.href);
        const v = u.searchParams.get('v')?.trim();
        if (v) return v;
        const m = u.pathname.match(/\/(?:shorts|live|embed)\/([^/?#]+)/);
        if (m?.[1]) return m[1];
        if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
          const mockId = document.documentElement?.dataset?.subflowMockVideoId?.trim();
          if (mockId) return mockId;
        }
      } catch {
        // ignore
      }
      return undefined;
    };

    const extractYoutubeSnapshotCandidate = (allowLoadCaptionsModule = false): unknown => {
      const expectedVid = getCurrentYoutubeVideoIdFromUrl();
      const matchesExpectedVid = (raw: unknown): boolean => {
        const obj = tryParseJsonObject(raw);
        if (!obj) return false;
        const vd = tryParseJsonObject(obj.videoDetails);
        const vid = typeof vd?.videoId === 'string' ? vd.videoId.trim() : '';
        if (expectedVid && vid && vid !== expectedVid) return false;
        return Boolean(vd || obj.captions);
      };

      const isShortsPath = window.location.pathname.startsWith('/shorts/');
      const selectors = isShortsPath
        ? [
            'ytd-reel-video-renderer[is-active] #shorts-player',
            '#shorts-player',
            '#movie_player',
            '.html5-video-player',
          ]
        : ['#movie_player', '#shorts-player', '.html5-video-player'];

      let matchedPlayer: YtMoviePlayerElement | null = null;
      let candidate: Record<string, unknown> | null = null;

      for (const sel of selectors) {
        const el = document.querySelector(sel) as YtMoviePlayerElement | null;
        if (!el) continue;
        if (
          !matchedPlayer &&
          (typeof el.getPlayerResponse === 'function' ||
            typeof el.getOption === 'function' ||
            typeof el.loadModule === 'function')
        ) {
          matchedPlayer = el;
        }
        if (typeof el.getPlayerResponse === 'function') {
          try {
            const resp = el.getPlayerResponse();
            if (matchesExpectedVid(resp)) {
              candidate = tryParseJsonObject(resp);
              matchedPlayer = el;
              break;
            }
          } catch {
            // ignore
          }
        }
      }

      if (!candidate && matchesExpectedVid(win.ytInitialPlayerResponse)) {
        candidate = tryParseJsonObject(win.ytInitialPlayerResponse);
      }

      if (!candidate) {
        try {
          const ytplayer = tryParseJsonObject(win.ytplayer);
          const config = tryParseJsonObject(ytplayer?.config);
          const args = tryParseJsonObject(config?.args);
          const rawPr = tryParseJsonObject(args?.raw_player_response ?? args?.player_response);
          if (matchesExpectedVid(rawPr)) {
            candidate = rawPr;
          }
        } catch {
          // ignore
        }
      }

      // YouTube /embed/ and youtube-nocookie.com/embed/ store embedded_player_response inside ytcfg
      if (!candidate) {
        const ytcfg = win.ytcfg as { get?: (key: string) => unknown } | undefined;
        if (typeof ytcfg?.get === 'function') {
          try {
            const playerVars = tryParseJsonObject(ytcfg.get('PLAYER_VARS'));
            if (playerVars) {
              const embedded = tryParseJsonObject(playerVars.embedded_player_response);
              if (embedded) {
                if (matchesExpectedVid(embedded)) {
                  candidate = embedded;
                } else {
                  const nested = tryParseJsonObject(embedded.playerResponse);
                  if (matchesExpectedVid(nested)) candidate = nested;
                }
              }
              if (!candidate) {
                const directResp = tryParseJsonObject(playerVars.player_response);
                if (matchesExpectedVid(directResp)) candidate = directResp;
              }
            }
          } catch {
            // ignore
          }
        }
      }

      // 若 playerResponse 暂缺 captions.captionTracks，则从播放器运行时 captions.tracklist 补充
      const existingRenderer = tryParseJsonObject(
        tryParseJsonObject(candidate?.captions)?.playerCaptionsTracklistRenderer,
      );
      const existingTracks = Array.isArray(existingRenderer?.captionTracks)
        ? existingRenderer.captionTracks
        : [];
      if (existingTracks.length === 0 && matchedPlayer) {
        try {
          let rawTrackList = matchedPlayer.getOption?.('captions', 'tracklist');
          if (
            allowLoadCaptionsModule &&
            (!Array.isArray(rawTrackList) || rawTrackList.length === 0)
          ) {
            matchedPlayer.loadModule?.('captions');
            rawTrackList = matchedPlayer.getOption?.('captions', 'tracklist');
          }
          if (Array.isArray(rawTrackList) && rawTrackList.length > 0) {
            const synthesized: Record<string, unknown>[] = [];
            for (const item of rawTrackList) {
              const rec = tryParseJsonObject(item);
              const langCode = typeof rec?.languageCode === 'string' ? rec.languageCode.trim() : '';
              if (!langCode) continue;
              const rawBase = typeof rec?.baseUrl === 'string' ? rec.baseUrl.trim() : '';
              const potUrl = rawBase || findRecentPotTimedtextUrl(expectedVid ?? null, langCode) || '';
              synthesized.push({
                languageCode: langCode,
                name: {
                  simpleText:
                    (typeof rec?.displayName === 'string' && rec.displayName) ||
                    (typeof rec?.languageName === 'string' && rec.languageName) ||
                    langCode,
                },
                kind: typeof rec?.kind === 'string' ? rec.kind : '',
                vssId: typeof rec?.vssId === 'string' ? rec.vssId : '',
                ...(potUrl ? { baseUrl: potUrl } : {}),
                isTranslatable: Boolean(rec?.isTranslatable ?? true),
              });
            }
            if (synthesized.length > 0) {
              const baseObj: Record<string, unknown> = candidate
                ? { ...candidate }
                : expectedVid
                  ? { videoDetails: { videoId: expectedVid } }
                  : {};
              baseObj.captions = {
                playerCaptionsTracklistRenderer: {
                  ...(existingRenderer ?? {}),
                  captionTracks: synthesized,
                },
              };
              return baseObj;
            }
          }
        } catch {
          // ignore
        }
      }

      return candidate;
    };

    const readBilibiliIdsFromPage = (): {
      bvid?: string;
      aid?: string;
      cid?: string;
      pageNum: number;
    } => {
      const searchParams = new URLSearchParams(window.location.search);
      const pageNum = Math.max(1, Number.parseInt(searchParams.get('p') || '1', 10) || 1);
      const state = tryParseJsonObject(win.__INITIAL_STATE__);
      const videoData =
        tryParseJsonObject(state?.videoData) ??
        tryParseJsonObject(state?.epInfo) ??
        tryParseJsonObject(state?.videoInfo);
      const pages = Array.isArray(videoData?.pages) ? videoData.pages : [];
      const activePage = tryParseJsonObject(pages[pageNum - 1]);

      const bvPathMatch = window.location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
      const avPathMatch = window.location.pathname.match(/\/video\/av(\d+)/i);
      const bpxContainer = document.querySelector('.bpx-player-container') as HTMLElement | null;

      const bvid =
        (typeof state?.bvid === 'string' && state.bvid) ||
        (typeof videoData?.bvid === 'string' && videoData.bvid) ||
        searchParams.get('bvid') ||
        bvPathMatch?.[1] ||
        bpxContainer?.dataset?.bvid ||
        undefined;
      const aidRaw =
        state?.aid ?? videoData?.aid ?? searchParams.get('aid') ?? avPathMatch?.[1];
      const aid =
        typeof aidRaw === 'number' || (typeof aidRaw === 'string' && aidRaw.trim())
          ? String(aidRaw).trim()
          : undefined;
      const cidRaw =
        activePage?.cid ??
        searchParams.get('cid') ??
        bpxContainer?.dataset?.cid ??
        state?.cid ??
        videoData?.cid;
      const cid =
        typeof cidRaw === 'number' || (typeof cidRaw === 'string' && cidRaw.trim())
          ? String(cidRaw).trim()
          : undefined;
      return { bvid, aid, cid, pageNum };
    };

    const hasCachedBiliSubtitleUrl = (bvid?: string, cid?: string): boolean => {
      const cached = latestMetadata.get('BILI_PLAYER_INFO');
      if (!cached) return false;
      if (bvid && typeof cached.bvid === 'string' && cached.bvid.toLowerCase() !== bvid.toLowerCase()) {
        return false;
      }
      if (cid && typeof cached.cid === 'string' && cached.cid !== cid) {
        return false;
      }
      const payload = tryParseJsonObject(cached.payload);
      const data = tryParseJsonObject(payload?.data) ?? payload;
      const vd = tryParseJsonObject(data?.videoData);
      const sub = tryParseJsonObject(data?.subtitle) ?? tryParseJsonObject(vd?.subtitle);
      const list = Array.isArray(sub?.subtitles)
        ? sub.subtitles
        : Array.isArray(sub?.list)
          ? sub.list
          : [];
      return list.some((item) => {
        const rec = tryParseJsonObject(item);
        return typeof rec?.subtitle_url === 'string' && rec.subtitle_url.trim().length > 0;
      });
    };

    const probeBilibiliPlayerApiIfNeeded = async (force = false): Promise<void> => {
      const host = window.location.hostname.toLowerCase();
      if (host !== 'bilibili.com' && !host.endsWith('.bilibili.com')) return;
      if (inFlightBiliProbe) {
        await inFlightBiliProbe;
        return;
      }

      const ids = readBilibiliIdsFromPage();
      if (!ids.bvid && !ids.aid) return;
      if (hasCachedBiliSubtitleUrl(ids.bvid, ids.cid)) return;

      const probeKey = `${ids.bvid || ids.aid}:${ids.cid || `p${ids.pageNum}`}`;
      if (!force && probedBiliKeys.has(probeKey)) return;
      probedBiliKeys.add(probeKey);

      inFlightBiliProbe = (async () => {
        try {
          let resolvedCid = ids.cid;
          let resolvedBvid = ids.bvid;
          let resolvedAid = ids.aid;

          if (!resolvedCid && (resolvedBvid || resolvedAid)) {
            const viewQuery = resolvedBvid
              ? `bvid=${encodeURIComponent(resolvedBvid)}`
              : `aid=${encodeURIComponent(resolvedAid!)}`;
            const viewUrl = `https://api.bilibili.com/x/web-interface/view?${viewQuery}`;
            const viewResp = await origFetch(viewUrl, { credentials: 'include' });
            if (viewResp.ok) {
              const viewJson = tryParseJsonObject(await viewResp.text());
              const viewData = tryParseJsonObject(viewJson?.data);
              const pages = Array.isArray(viewData?.pages) ? viewData.pages : [];
              const pageObj = tryParseJsonObject(pages[ids.pageNum - 1]);
              const cidVal = pageObj?.cid ?? viewData?.cid;
              if (typeof cidVal === 'number' || typeof cidVal === 'string') {
                resolvedCid = String(cidVal);
              }
              if (!resolvedBvid && typeof viewData?.bvid === 'string') {
                resolvedBvid = viewData.bvid;
              }
              if (!resolvedAid && (typeof viewData?.aid === 'number' || typeof viewData?.aid === 'string')) {
                resolvedAid = String(viewData.aid);
              }
            }
          }

          if (!resolvedCid || (!resolvedBvid && !resolvedAid)) return;
          const playerQuery = resolvedBvid
            ? `bvid=${encodeURIComponent(resolvedBvid)}&cid=${encodeURIComponent(resolvedCid)}`
            : `aid=${encodeURIComponent(resolvedAid!)}&cid=${encodeURIComponent(resolvedCid)}`;
          const apiUrl = `https://api.bilibili.com/x/player/v2?${playerQuery}`;
          const resp = await origFetch(apiUrl, { credentials: 'include' });
          if (resp.ok) {
            const body = await resp.text();
            if (body) inspectAndEmitResponse(apiUrl, body, 'application/json');
          }
        } catch {
          // ignore network errors during passive probe
        } finally {
          inFlightBiliProbe = null;
        }
      })();
      await inFlightBiliProbe;
    };

    const emitPageSnapshots = (allowLoadCaptionsModule = false) => {
      // 1. YouTube initial / active / Shorts / Embed player response
      try {
        const candidate = extractYoutubeSnapshotCandidate(allowLoadCaptionsModule);
        const picked = pickYoutubePlayerPayload(candidate);
        if (picked) {
          post({ type: 'YT_PLAYER_RESPONSE', videoId: picked.videoId, payload: picked.payload }, true);
        }
      } catch {
        // ignore
      }

      // 2. Bilibili __INITIAL_STATE__ (video / multi-part ?p=N / bangumi / festival / player embed)
      try {
        const state = tryParseJsonObject(win.__INITIAL_STATE__);
        const ids = readBilibiliIdsFromPage();
        if (state || ids.bvid || ids.cid) {
          const videoData =
            (tryParseJsonObject(state?.videoData) ??
              tryParseJsonObject(state?.epInfo) ??
              tryParseJsonObject(state?.videoInfo)) ||
            undefined;
          if (ids.bvid || ids.cid) {
            post(
              {
                type: 'BILI_PLAYER_INFO',
                bvid: ids.bvid,
                cid: ids.cid,
                payload: {
                  bvid: ids.bvid,
                  aid: ids.aid,
                  cid: ids.cid,
                  videoData: videoData
                    ? {
                        bvid: videoData.bvid ?? ids.bvid,
                        cid: ids.cid ?? videoData.cid,
                        title: videoData.title,
                        desc: videoData.desc,
                        duration: videoData.duration,
                        subtitle: videoData.subtitle,
                      }
                    : undefined,
                },
              },
              false,
            );
          }
        }
        const host = window.location.hostname.toLowerCase();
        if ((host === 'bilibili.com' || host.endsWith('.bilibili.com')) && !hasCachedBiliSubtitleUrl(ids.bvid, ids.cid)) {
          void probeBilibiliPlayerApiIfNeeded(false);
        }
      } catch {
        // ignore
      }
    };

    /**
     * Always emit live snapshots and non-evicting metadata (YT_PLAYER_RESPONSE / BILI_PLAYER_INFO)
     * FIRST before replaying payload items from ringBuffer, skipping stale YT videoIds after SPA nav.
     */
    const replaySnapshot = (allowLoadCaptionsModule = false) => {
      post({ type: 'BRIDGE_READY', href: window.location.href }, false);
      emitPageSnapshots(allowLoadCaptionsModule);

      const expectedYtVid = getCurrentYoutubeVideoIdFromUrl();
      for (const item of latestMetadata.values()) {
        try {
          if (
            item.type === 'YT_PLAYER_RESPONSE' &&
            expectedYtVid &&
            typeof item.videoId === 'string' &&
            item.videoId &&
            item.videoId !== expectedYtVid
          ) {
            continue;
          }
          window.postMessage(item, '*');
        } catch {
          // ignore
        }
      }

      for (const item of ringBuffer) {
        try {
          window.postMessage(item, '*');
        } catch {
          // ignore
        }
      }
    };

    const harvestPerformanceSubtitleResources = async (): Promise<void> => {
      try {
        const entries = performance.getEntriesByType?.('resource') ?? [];
        const candidates: string[] = [];
        const expectedYtVid = getCurrentYoutubeVideoIdFromUrl();
        for (let i = entries.length - 1; i >= 0 && candidates.length < 6; i--) {
          const rawName = entries[i]?.name;
          if (!rawName || harvestedPerfUrls.has(rawName)) continue;
          const isSubResource =
            /\.(?:vtt|srt|ttml|dfxp)(?:[?#]|$)/i.test(rawName) ||
            /\/api\/timedtext\b/i.test(rawName) ||
            rawName.includes('aisubtitle.hdslb.com') ||
            /\/bfs\/(?:ai_)?subtitle\//i.test(rawName);
          if (!isSubResource) continue;
          try {
            const u = new URL(rawName, window.location.href);
            if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
            if (
              /\/api\/timedtext\b/i.test(rawName) &&
              expectedYtVid &&
              u.searchParams.get('v') &&
              u.searchParams.get('v') !== expectedYtVid
            ) {
              continue;
            }
            candidates.push(u.href);
          } catch {
            // ignore
          }
        }

        for (const subUrl of candidates) {
          harvestedPerfUrls.add(subUrl);
          if (harvestedPerfUrls.size > 96) {
            const first = harvestedPerfUrls.values().next().value;
            if (first) harvestedPerfUrls.delete(first);
          }
          const ac = new AbortController();
          const timer = window.setTimeout(() => ac.abort(), 2000);
          try {
            const u = new URL(subUrl);
            const useCreds =
              u.origin === window.location.origin ||
              u.hostname.endsWith('.youtube.com') ||
              u.hostname.endsWith('.bilibili.com') ||
              u.hostname.endsWith('.hdslb.com');
            const resp = await origFetch(subUrl, {
              ...(useCreds ? { credentials: 'include' as const } : {}),
              signal: ac.signal,
            });
            if (resp.ok) {
              const ct = resp.headers?.get?.('content-type') || '';
              const text = await resp.text();
              if (text.trim()) {
                inspectAndEmitResponse(resp.url || subUrl, text, ct);
              }
            }
          } catch {
            // ignore transient or CORS-restricted resource fetch
          } finally {
            window.clearTimeout(timer);
          }
        }
      } catch {
        // ignore
      }
    };

    interface YtMoviePlayerElement extends HTMLElement {
      loadModule?: (mod: string) => void;
      unloadModule?: (mod: string) => void;
      getOptions?: (mod?: string) => unknown;
      getOption?: (mod: string, opt: string) => unknown;
      setOption?: (mod: string, opt: string, val: unknown) => void;
      toggleSubtitles?: () => void;
      toggleSubtitlesOn?: () => void;
      isSubtitlesOn?: () => boolean;
      getPlayerResponse?: () => unknown;
    }

    const findYoutubePlayerElement = (): YtMoviePlayerElement | null => {
      const isShortsPath = window.location.pathname.startsWith('/shorts/');
      const selectors = isShortsPath
        ? [
            'ytd-reel-video-renderer[is-active] #shorts-player',
            '#shorts-player',
            '#movie_player',
            '.html5-video-player',
          ]
        : ['#movie_player', '#shorts-player', '.html5-video-player'];

      for (const sel of selectors) {
        const el = document.querySelector(sel) as YtMoviePlayerElement | null;
        if (
          el &&
          (typeof el.loadModule === 'function' ||
            typeof el.getOption === 'function' ||
            typeof el.getPlayerResponse === 'function')
        ) {
          return el;
        }
      }
      return null;
    };

    const isAllowedYoutubeTimedtextUrl = (candidateUrl: string): boolean => {
      try {
        const parsed = new URL(candidateUrl);
        return (
          (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
          (parsed.origin === window.location.origin ||
            parsed.hostname.endsWith('.youtube.com') ||
            parsed.hostname.endsWith('.youtube-nocookie.com'))
        );
      } catch {
        return false;
      }
    };

    const fetchTextWithTimeout = async (url: string, timeoutMs: number): Promise<string> => {
      if (!isAllowedYoutubeTimedtextUrl(url)) return '';
      const ac = new AbortController();
      const timer = window.setTimeout(() => ac.abort(), timeoutMs);
      try {
        const resp = await origFetch(url, { credentials: 'include', signal: ac.signal });
        if (!resp.ok) return '';
        const text = await resp.text();
        return text.trim() ? text : '';
      } catch {
        return '';
      } finally {
        window.clearTimeout(timer);
      }
    };

    const findRecentPotTimedtextUrl = (targetVid: string | null, targetLang: string | null): string | null => {
      try {
        const entries = performance.getEntriesByType?.('resource') ?? [];
        for (let i = entries.length - 1; i >= 0; i--) {
          const rawName = entries[i]?.name;
          if (!rawName || !rawName.includes('timedtext')) continue;
          const u = new URL(rawName, window.location.href);
          if (targetVid && u.searchParams.get('v') && u.searchParams.get('v') !== targetVid) {
            continue;
          }
          if (!u.searchParams.has('pot')) continue;
          if (targetLang && u.searchParams.get('lang') && u.searchParams.get('lang') !== targetLang) {
            continue;
          }
          u.searchParams.set('fmt', 'json3');
          return u.toString();
        }
      } catch {
        // ignore
      }
      return null;
    };

    const harvestYoutubeTimedtextInMain = async (targetUrl: string): Promise<void> => {
      if (!isAllowedYoutubeTimedtextUrl(targetUrl)) return;

      // 1. Direct fetch in page MAIN context (shares cookies & origin headers)
      const directText = await fetchTextWithTimeout(targetUrl, 2200);
      if (directText) {
        inspectAndEmitResponse(targetUrl, directText);
        return;
      }

      let parsedTarget: URL | null = null;
      try {
        parsedTarget = new URL(targetUrl);
      } catch {
        parsedTarget = null;
      }
      const targetVid =
        parsedTarget?.searchParams.get('v') ||
        new URLSearchParams(window.location.search).get('v');
      const targetLang = parsedTarget?.searchParams.get('lang') || null;

      // 2. Check PerformanceResourceTiming for a pot-signed timedtext URL
      const existingPotUrl = findRecentPotTimedtextUrl(targetVid, targetLang);
      if (existingPotUrl) {
        const potText = await fetchTextWithTimeout(existingPotUrl, 1800);
        if (potText) {
          inspectAndEmitResponse(existingPotUrl, potText);
          return;
        }
      }

      // 3. Fallback to default XML / srv3 URL variant in case fmt=json3 returned empty
      if (parsedTarget && parsedTarget.searchParams.get('fmt') === 'json3') {
        const xmlUrlObj = new URL(parsedTarget.toString());
        xmlUrlObj.searchParams.delete('fmt');
        const xmlText = await fetchTextWithTimeout(xmlUrlObj.toString(), 1500);
        if (xmlText) {
          inspectAndEmitResponse(xmlUrlObj.toString(), xmlText);
          return;
        }
      }

      // 4. Trigger #movie_player captions module (generates Proof-of-Origin pot token) within 3.5s & restore original CC state
      const player = findYoutubePlayerElement();
      if (!player) return;

      const ccBtn = (player.querySelector('.ytp-subtitles-button') ??
        document.querySelector('.ytp-subtitles-button')) as HTMLElement | null;
      const wasBtnPressed = ccBtn?.getAttribute('aria-pressed') === 'true';
      let prevTrack: unknown;
      try {
        prevTrack = player.getOption?.('captions', 'track');
      } catch {
        prevTrack = undefined;
      }
      const hasActiveTrackObj = Boolean(
        prevTrack &&
          typeof prevTrack === 'object' &&
          typeof (prevTrack as Record<string, unknown>).languageCode === 'string' &&
          String((prevTrack as Record<string, unknown>).languageCode).length > 0,
      );
      let wasPlayerSubOn = false;
      try {
        wasPlayerSubOn =
          typeof player.isSubtitlesOn === 'function' ? Boolean(player.isSubtitlesOn()) : false;
      } catch {
        wasPlayerSubOn = false;
      }
      const wasCcEnabled = wasBtnPressed || hasActiveTrackObj || wasPlayerSubOn;

      const captionContainer = player.querySelector(
        '.ytp-caption-window-container',
      ) as HTMLElement | null;
      const prevVisibility = captionContainer ? captionContainer.style.visibility : '';
      if (!wasCcEnabled && captionContainer) {
        captionContainer.style.visibility = 'hidden';
      }

      // Also check live player.getPlayerResponse() in case captionTracks baseUrl was refreshed
      try {
        const liveResp = tryParseJsonObject(player.getPlayerResponse?.());
        const captions = tryParseJsonObject(liveResp?.captions);
        const renderer = tryParseJsonObject(captions?.playerCaptionsTracklistRenderer);
        const rawTracks = Array.isArray(renderer?.captionTracks) ? renderer.captionTracks : [];
        for (const rawTrack of rawTracks) {
          const rec = tryParseJsonObject(rawTrack);
          const baseUrl = typeof rec?.baseUrl === 'string' ? rec.baseUrl.trim() : '';
          if (!baseUrl) continue;
          const langCode = typeof rec?.languageCode === 'string' ? rec.languageCode : '';
          if (targetLang && langCode && langCode !== targetLang) continue;
          const refreshedUrl = new URL(baseUrl, window.location.href);
          refreshedUrl.searchParams.set('fmt', 'json3');
          if (refreshedUrl.toString() !== targetUrl) {
            void fetchTextWithTimeout(refreshedUrl.toString(), 1800).then((txt) => {
              if (txt) inspectAndEmitResponse(refreshedUrl.toString(), txt);
            });
          }
          break;
        }
      } catch {
        // ignore
      }

      let captured = false;
      const timers: number[] = [];

      const activateTrack = () => {
        if (captured) return;
        try {
          player.loadModule?.('captions');
        } catch {
          // ignore
        }
        try {
          const rawList = player.getOption?.('captions', 'tracklist');
          const trackList = Array.isArray(rawList) ? rawList : [];
          let chosen: Record<string, unknown> | undefined;
          if (targetLang) {
            chosen = trackList.find(
              (item) =>
                item &&
                typeof item === 'object' &&
                (item as Record<string, unknown>).languageCode === targetLang,
            ) as Record<string, unknown> | undefined;
          }
          if (!chosen && trackList.length > 0 && typeof trackList[0] === 'object') {
            chosen = trackList[0] as Record<string, unknown>;
          }
          player.setOption?.(
            'captions',
            'track',
            chosen ?? (targetLang ? { languageCode: targetLang } : { languageCode: 'en' }),
          );
        } catch {
          // ignore
        }
      };

      try {
        await new Promise<void>((resolve) => {
          const finish = () => {
            if (captured) return;
            captured = true;
            resolve();
          };

          const onCaptured = (capturedUrl: string, body: string) => {
            if (!body.trim()) return;
            try {
              const u = new URL(capturedUrl, window.location.href);
              if (targetVid && u.searchParams.get('v') && u.searchParams.get('v') !== targetVid) {
                return;
              }
            } catch {
              // allow
            }
            finish();
          };
          timedtextListeners.add(onCaptured);

          const hardTimeout = window.setTimeout(() => {
            timedtextListeners.delete(onCaptured);
            resolve();
          }, 3500);
          timers.push(hardTimeout);

          activateTrack();
          timers.push(window.setTimeout(activateTrack, 140));

          timers.push(
            window.setTimeout(() => {
              if (captured) return;
              if (!wasCcEnabled) {
                try {
                  if (typeof player.toggleSubtitlesOn === 'function') {
                    player.toggleSubtitlesOn();
                  } else if (typeof player.toggleSubtitles === 'function') {
                    player.toggleSubtitles();
                  } else if (ccBtn && ccBtn.getAttribute('aria-pressed') !== 'true') {
                    ccBtn.click();
                  }
                } catch {
                  // ignore
                }
              }
            }, 300),
          );

          for (const delay of [650, 1500]) {
            timers.push(
              window.setTimeout(() => {
                if (captured) return;
                const potUrl = findRecentPotTimedtextUrl(targetVid, targetLang);
                if (potUrl) {
                  void fetchTextWithTimeout(potUrl, 1400).then((txt) => {
                    if (txt && !captured) {
                      inspectAndEmitResponse(potUrl, txt);
                    }
                  });
                }
              }, delay),
            );
          }
        });
      } finally {
        for (const t of timers) {
          window.clearTimeout(t);
        }
        try {
          if (!wasCcEnabled) {
            try {
              player.setOption?.('captions', 'track', {});
            } catch {
              // ignore
            }
            try {
              player.unloadModule?.('captions');
            } catch {
              // ignore
            }
            if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'true') {
              try {
                if (typeof player.toggleSubtitles === 'function') {
                  player.toggleSubtitles();
                } else {
                  ccBtn.click();
                }
              } catch {
                // ignore
              }
            }
            if (captionContainer) {
              captionContainer.style.visibility = prevVisibility;
            }
          } else if (hasActiveTrackObj && prevTrack) {
            try {
              player.setOption?.('captions', 'track', prevTrack);
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore restore failure
        }
      }
    };

    // Listen for handshake / timedtext fetch requests from ISOLATED world
    window.addEventListener('message', (event) => {
      try {
        if (event.source !== window) return;
        const data = event.data as Record<string, unknown> | null;
        if (!data || data.source !== ISOLATED_SOURCE || typeof data.type !== 'string') return;

        if (
          data.type === 'PING' ||
          data.type === 'REQUEST_YT_PLAYER_STATE' ||
          data.type === 'REQUEST_SNAPSHOT'
        ) {
          replaySnapshot(false);
          if (data.type === 'PING' && ringBuffer.length === 0) {
            void harvestPerformanceSubtitleResources();
          }
          return;
        }

        if (data.type === 'REQUEST_NATIVE_PROBE') {
          replaySnapshot(true);
          const ytVid = getCurrentYoutubeVideoIdFromUrl();
          if (ytVid) {
            const recentPot = findRecentPotTimedtextUrl(ytVid, null);
            if (recentPot) {
              void fetchTextWithTimeout(recentPot, 1600).then((txt) => {
                if (txt) inspectAndEmitResponse(recentPot, txt);
              });
            }
          }
          void probeBilibiliPlayerApiIfNeeded(true);
          void harvestPerformanceSubtitleResources();
          return;
        }

        if (data.type === 'REQUEST_YT_TIMEDTEXT' && typeof data.url === 'string') {
          const targetUrl = resolveUrl(data.url);
          if (!inFlightTimedtextProbe) {
            inFlightTimedtextProbe = harvestYoutubeTimedtextInMain(targetUrl).finally(() => {
              inFlightTimedtextProbe = null;
            });
          }
        }
      } catch {
        // ignore
      }
    });

    // Emit initial ready & refresh on YouTube SPA finish / Shorts swipe (listen on both document & window)
    post({ type: 'BRIDGE_READY', href: window.location.href }, false);
    const onYtSpaUpdate = (ev?: Event) => {
      emitUrlChange();
      try {
        const detail = tryParseJsonObject((ev as CustomEvent | undefined)?.detail);
        const resp = tryParseJsonObject(detail?.response);
        const pr = resp?.playerResponse ?? detail?.playerResponse;
        const picked = pickYoutubePlayerPayload(pr);
        if (picked) {
          post({ type: 'YT_PLAYER_RESPONSE', videoId: picked.videoId, payload: picked.payload }, true);
        }
      } catch {
        // ignore
      }
      emitPageSnapshots(false);
      scheduleStagedSnapshots();
    };
    window.addEventListener('yt-navigate-finish', onYtSpaUpdate);
    window.addEventListener('yt-page-data-updated', onYtSpaUpdate);
    window.addEventListener('yt-player-updated', onYtSpaUpdate);
    document.addEventListener('yt-navigate-finish', onYtSpaUpdate);
    document.addEventListener('yt-page-data-updated', onYtSpaUpdate);
    document.addEventListener('yt-player-updated', onYtSpaUpdate);
  },
});
