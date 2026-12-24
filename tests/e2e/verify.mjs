// SubFlow v2.0 — Static Security Audit & Playwright Chromium E2E Verification
// Usage: node tests/e2e/verify.mjs [--audit-only] [--headed]
// Exit code: 0 if all 37 checks pass, 1 if any check fails.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startMockServer, createSpeechSineWavBuffer } from './mock-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const DIST_DIR = path.join(PROJECT_ROOT, '.output', 'chrome-mv3');
const SCREENSHOT_DIR =
  process.env.SUBFLOW_SCREENSHOT_DIR ||
  path.join(os.tmpdir(), 'subflow-e2e-screenshots');

const ARGS = new Set(process.argv.slice(2));
const AUDIT_ONLY = ARGS.has('--audit-only');
const HEADED = ARGS.has('--headed') || process.env.HEADLESS === '0';

const results = [];
const screenshots = [];

function log(msg) {
  console.log(`[e2e] ${msg}`);
}

function recordResult(name, passed, detail = '') {
  results.push({ name, passed: Boolean(passed), detail });
  const tag = passed ? 'PASS' : 'FAIL';
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    recordResult(name, true, typeof detail === 'string' ? detail : '');
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordResult(name, false, msg);
    return false;
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

async function saveShot(page, filename, caption, options = {}) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const fullPath = path.join(SCREENSHOT_DIR, filename);
  await page.screenshot({ path: fullPath, ...options });
  screenshots.push({ path: fullPath, caption });
  log(`Screenshot saved: ${fullPath}`);
  return fullPath;
}

// ============================================================
// Part 1: Static Security & Compliance Audit (v1.0 Expanded)
// ============================================================

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.output') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (!exts || exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

/** Strip JS/TS/CSS comments while preserving string literals (including https://). */
function stripCommentsPreservingStrings(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  let quote = null;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findMatchesInFile(filePath, patterns) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const ext = path.extname(filePath).toLowerCase();
  const text = ext === '.html' ? raw.replace(/<!--[\s\S]*?-->/g, '') : stripCommentsPreservingStrings(raw);
  const lines = text.split(/\r?\n/);
  const hits = [];
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    for (const { label, re } of patterns) {
      re.lastIndex = 0;
      if (re.test(line)) {
        hits.push(`${path.relative(PROJECT_ROOT, filePath)}:${li + 1} [${label}] ${line.trim().slice(0, 100)}`);
      }
    }
  }
  return hits;
}

async function runStaticAudit() {
  log('=== Part 1: Static Security & Compliance Audit (v1.0) ===');
  const codeExts = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.html']);

  await runCheck('audit 1: zero unsafe DOM sinks / eval in src/ & entrypoints/ (incl. studio)', async () => {
    const srcFiles = walkFiles(path.join(PROJECT_ROOT, 'src'), codeExts);
    const epFiles = walkFiles(path.join(PROJECT_ROOT, 'entrypoints'), codeExts);
    const studioEntryFiles = walkFiles(path.join(PROJECT_ROOT, 'entrypoints', 'studio'), codeExts);
    const studioCompFiles = walkFiles(path.join(PROJECT_ROOT, 'src', 'components', 'studio'), codeExts);
    const files = [...srcFiles, ...epFiles];
    assert(files.length > 0, 'No source files found');
    assert(
      studioEntryFiles.length > 0 && studioCompFiles.length > 0,
      `Missing studio source files (entrypoints/studio=${studioEntryFiles.length}, src/components/studio=${studioCompFiles.length})`,
    );
    const patterns = [
      { label: 'innerHTML', re: /\binnerHTML\b/ },
      { label: 'outerHTML', re: /\bouterHTML\b/ },
      { label: 'insertAdjacentHTML', re: /\binsertAdjacentHTML\b/ },
      { label: 'dangerouslySetInnerHTML', re: /\bdangerouslySetInnerHTML\b/ },
      { label: 'eval(', re: /\beval\s*\(/ },
      { label: 'new Function', re: /\bnew\s+Function\b/ },
    ];
    const hits = files.flatMap((f) => findMatchesInFile(f, patterns));
    assert(hits.length === 0, `Found ${hits.length} forbidden sink(s):\n    ${hits.join('\n    ')}`);
    return `scanned ${files.length} files (studio=${studioEntryFiles.length + studioCompFiles.length}), 0 hits`;
  });

  await runCheck('audit 2: no direct external fetch(http) in UI layers & pure video entrypoint boundary', async () => {
    assert(
      !fs.existsSync(path.join(PROJECT_ROOT, 'entrypoints', 'webpage.content')),
      'entrypoints/webpage.content must be removed from pure video SubFlow extension',
    );
    assert(
      !fs.existsSync(path.join(PROJECT_ROOT, 'src', 'core', 'webpage')),
      'src/core/webpage must be removed from pure video SubFlow extension',
    );
    const uiDirs = [
      path.join(PROJECT_ROOT, 'src', 'components'),
      path.join(PROJECT_ROOT, 'entrypoints', 'player.content'),
      path.join(PROJECT_ROOT, 'entrypoints', 'popup'),
      path.join(PROJECT_ROOT, 'entrypoints', 'options'),
      path.join(PROJECT_ROOT, 'entrypoints', 'studio'),
    ];
    const files = uiDirs.flatMap((d) => walkFiles(d, codeExts));
    assert(files.length > 0, 'No UI files found');
    const patterns = [
      { label: "fetch('http", re: /\bfetch\s*\(\s*['"`]https?:\/\//i },
    ];
    const hits = files.flatMap((f) => findMatchesInFile(f, patterns));
    assert(hits.length === 0, `Found ${hits.length} direct UI fetch(http):\n    ${hits.join('\n    ')}`);

    // Also ensure studio UI does not open IndexedDB directly (must go through background messaging)
    const studioFiles = [
      ...walkFiles(path.join(PROJECT_ROOT, 'entrypoints', 'studio'), codeExts),
      ...walkFiles(path.join(PROJECT_ROOT, 'src', 'components', 'studio'), codeExts),
    ];
    const idbHits = studioFiles.flatMap((f) =>
      findMatchesInFile(f, [{ label: 'indexedDB.open', re: /\bindexedDB\s*\.\s*open\b/ }]),
    );
    assert(idbHits.length === 0, `Studio directly opened IndexedDB:\n    ${idbHits.join('\n    ')}`);
    return `scanned ${files.length} UI files (studio=${studioFiles.length}), 0 hits`;
  });

  await runCheck('audit 3: 0 rem units in built content-scripts/*.css & assets/*.css', async () => {
    const playerCssPath = path.join(DIST_DIR, 'content-scripts', 'player.css');
    assert(fs.existsSync(playerCssPath), `Missing built CSS: ${playerCssPath} (run npm run build first)`);

    const cssDirs = [path.join(DIST_DIR, 'content-scripts'), path.join(DIST_DIR, 'assets')];
    const cssFiles = [];
    for (const dir of cssDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (entry.toLowerCase().endsWith('.css')) {
          cssFiles.push(path.join(dir, entry));
        }
      }
    }
    assert(cssFiles.length >= 2, `Expected built CSS in content-scripts/ & assets/, found ${cssFiles.length}`);

    const remIssues = [];
    let totalBytes = 0;
    for (const file of cssFiles) {
      const css = fs.readFileSync(file, 'utf8');
      totalBytes += css.length;
      const matches = [...css.matchAll(/(?<![a-zA-Z0-9_-])\d*\.?\d+rem\b/g)];
      if (matches.length > 0) {
        remIssues.push(
          `${path.relative(DIST_DIR, file)}: ${matches.length} rem (${matches
            .slice(0, 5)
            .map((m) => m[0])
            .join(', ')})`,
        );
      }
    }
    assert(remIssues.length === 0, `Found rem unit(s) in built CSS:\n    ${remIssues.join('\n    ')}`);
    return `scanned ${cssFiles.length} built CSS files (${totalBytes} bytes), 0 rem`;
  });

  await runCheck('audit 4: no hardcoded real API keys in src/shared/constants.ts', async () => {
    const constPath = path.join(PROJECT_ROOT, 'src', 'shared', 'constants.ts');
    assert(fs.existsSync(constPath), `Missing ${constPath}`);
    const patterns = [
      { label: 'non-empty apiKey', re: /\bapiKey\s*:\s*['"`][^'"`]+['"`]/ },
      { label: 'OpenAI/DeepSeek/Anthropic key', re: /\bsk-[a-zA-Z0-9_-]{16,}\b/ },
      { label: 'Gemini key', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
      { label: 'Groq key', re: /\bgsk_[0-9A-Za-z]{20,}\b/ },
    ];
    const hits = findMatchesInFile(constPath, patterns);
    assert(hits.length === 0, `Found suspicious key(s):\n    ${hits.join('\n    ')}`);
    return 'all preset apiKey fields empty (incl. Anthropic/ElevenLabs/AssemblyAI/DashScope)';
  });
}

// ============================================================
// Part 2: Playwright Helpers
// ============================================================

function makeAsciiTempDir(prefix) {
  const base = os.tmpdir();
  // Ensure pure ASCII path on Windows to avoid Chromium Unicode --user-data-dir / --load-extension issues
  const isAscii = /^[\x00-\x7F]+$/.test(base);
  const parent = isAscii ? base : 'C:\\Windows\\Temp';
  return fs.mkdtempSync(path.join(parent, prefix));
}

async function waitForExtensionId(context, timeoutMs = 15000) {
  const findId = () => {
    for (const sw of context.serviceWorkers()) {
      const m = /^chrome-extension:\/\/([a-z]{32})\//.exec(sw.url());
      if (m) return m[1];
    }
    return null;
  };
  const existing = findId();
  if (existing) return existing;

  const sw = await context.waitForEvent('serviceworker', { timeout: timeoutMs });
  const m = /^chrome-extension:\/\/([a-z]{32})\//.exec(sw.url());
  assert(m, `Could not parse extensionId from SW URL: ${sw.url()}`);
  return m[1];
}

async function sendBgMessage(extPage, message) {
  return extPage.evaluate(async (msg) => {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve(resp);
        });
      } catch (e) {
        reject(e);
      }
    });
  }, message);
}

async function waitForCondition(fn, { timeoutMs = 15000, intervalMs = 150, label = 'condition' } = {}) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label} after ${timeoutMs}ms${lastErr ? ` (last error: ${lastErr.message})` : ''}`,
  );
}

function attachErrorCollector(page) {
  const pageErrors = [];
  const consoleErrors = [];
  const trustedTypeErrors = [];
  page.on('pageerror', (err) => {
    const text = err?.stack || err?.message || String(err);
    pageErrors.push(text);
    if (/trusted\s*(html|script|type)/i.test(text)) {
      trustedTypeErrors.push(text);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      consoleErrors.push(text);
      if (/trusted\s*(html|script|type)/i.test(text)) {
        trustedTypeErrors.push(text);
      }
    }
  });
  return { pageErrors, consoleErrors, trustedTypeErrors };
}

async function firstVisibleLocator(page, selectors, timeoutMs = 3000) {
  const combined = page.locator(selectors.join(', '));
  try {
    await combined.first().waitFor({ state: 'visible', timeout: timeoutMs });
    return combined.first();
  } catch {
    return null;
  }
}

async function seekVideo(page, selector, seconds) {
  await page.evaluate(
    async ({ sel, sec }) => {
      const v = document.querySelector(sel);
      if (!v) throw new Error(`Video not found: ${sel}`);
      if (v.readyState < 1) {
        await new Promise((res) => {
          const t = setTimeout(res, 2000);
          v.addEventListener(
            'loadedmetadata',
            () => {
              clearTimeout(t);
              res();
            },
            { once: true },
          );
        });
      }
      v.currentTime = sec;
      v.dispatchEvent(new Event('timeupdate'));
      v.dispatchEvent(new Event('seeked'));
    },
    { sel: selector, sec: seconds },
  );
}

async function assertOverlayGeometry(page, playerSelector, childTestIds = []) {
  const geo = await page.evaluate(
    ({ playerSel, ids }) => {
      const player = document.querySelector(playerSel);
      if (!player) return { ok: false, reason: `Player not found: ${playerSel}` };
      const host = player.querySelector('subflow-player-overlay, [data-subflow-host="overlay"]');
      if (!host) return { ok: false, reason: `Overlay host not found inside ${playerSel}` };
      const pRect = player.getBoundingClientRect();
      const hRect = host.getBoundingClientRect();
      const hStyle = getComputedStyle(host);
      const issues = [];
      if (player.scrollTop !== 0) issues.push(`player.scrollTop=${player.scrollTop} (expected 0)`);
      if (hStyle.position !== 'absolute' && hStyle.position !== 'fixed') {
        issues.push(`host position=${hStyle.position} (expected absolute/fixed)`);
      }
      if (hStyle.pointerEvents !== 'none') {
        issues.push(`host pointer-events=${hStyle.pointerEvents} (expected none)`);
      }
      if (Math.abs(hRect.top - pRect.top) > 2 || Math.abs(hRect.left - pRect.left) > 2) {
        issues.push(
          `host offset mismatch: host=(${Math.round(hRect.left)},${Math.round(hRect.top)}) vs player=(${Math.round(pRect.left)},${Math.round(pRect.top)})`,
        );
      }
      if (Math.abs(hRect.height - pRect.height) > 2 || Math.abs(hRect.width - pRect.width) > 2) {
        issues.push(
          `host size mismatch: host=${Math.round(hRect.width)}x${Math.round(hRect.height)} vs player=${Math.round(pRect.width)}x${Math.round(pRect.height)}`,
        );
      }
      const findOne = (root, sel) => {
        const direct = root.querySelector(sel);
        if (direct) return direct;
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) {
            const inner = findOne(el.shadowRoot, sel);
            if (inner) return inner;
          }
        }
        return null;
      };
      for (const tid of ids) {
        const el = findOne(host.shadowRoot || host, `[data-testid="${tid}"]`);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (
          r.top < pRect.top - 2 ||
          r.bottom > pRect.bottom + 2 ||
          r.left < pRect.left - 2 ||
          r.right > pRect.right + 2
        ) {
          issues.push(
            `[${tid}] outside player rect: child=(${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}) vs player=(${Math.round(pRect.left)},${Math.round(pRect.top)},${Math.round(pRect.right)},${Math.round(pRect.bottom)})`,
          );
        }
      }
      return { ok: issues.length === 0, issues, hostPos: hStyle.position, hostPE: hStyle.pointerEvents };
    },
    { playerSel: playerSelector, ids: childTestIds },
  );
  if (!geo.ok) {
    throw new Error(`Overlay geometry bug on ${playerSelector}: ${geo.reason || geo.issues.join('; ')}`);
  }
  return geo;
}

async function getSubtitleOverlayText(page) {
  return page.evaluate(() => {
    const findAll = (root, sel) => {
      const out = [...root.querySelectorAll(sel)];
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) out.push(...findAll(el.shadowRoot, sel));
      }
      return out;
    };
    const isVis = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number.parseFloat(st.opacity) === 0) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    // Exclude aria-hidden="true" decorative stroke underlays (e.g. dual-layer Blu-ray \kf karaoke stroke layer)
    const readAccessibleText = (el) => {
      const walk = (node) => {
        if (!node) return '';
        if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
        if (node.nodeType !== Node.ELEMENT_NODE) return '';
        const elem = node;
        if (elem.getAttribute('aria-hidden') === 'true') return '';
        const st = getComputedStyle(elem);
        if (st.display === 'none' || st.visibility === 'hidden') return '';
        let acc = '';
        for (const child of elem.childNodes) {
          acc += walk(child);
        }
        return acc;
      };
      return walk(el).trim();
    };
    const overlays = findAll(document, '[data-testid="sf-subtitle-overlay"], [data-testid="sf-subtitle-box"]').filter(isVis);
    const translated = findAll(document, '[data-testid="sf-subtitle-translated"]')
      .filter(isVis)
      .map(readAccessibleText)
      .filter(Boolean)
      .join(' ');
    const original = findAll(document, '[data-testid="sf-subtitle-original"]')
      .filter(isVis)
      .map(readAccessibleText)
      .filter(Boolean)
      .join(' ');
    const full = overlays
      .map(readAccessibleText)
      .filter(Boolean)
      .join('\n');
    return { overlayCount: overlays.length, translated, original, full };
  });
}

async function closeSidebarIfOpen(page) {
  const sidebar = page.locator('[data-testid="sf-transcript-sidebar"], [data-testid="sf-sidebar"]').first();
  if (await sidebar.isVisible().catch(() => false)) {
    const closeBtn = sidebar
      .locator('[data-testid="sf-sidebar-close"], button[aria-label*="关闭"]')
      .first();
    if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible().catch(() => false))) {
      await closeBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    await page.waitForTimeout(250);
  }
}

async function closePopoverIfOpen(page) {
  const popover = page.locator('[data-testid="sf-quick-popover"]').first();
  if (await popover.isVisible().catch(() => false)) {
    const closeBtn = popover.locator('button[aria-label*="关闭"]').first();
    if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible().catch(() => false))) {
      await closeBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    await page.waitForTimeout(200);
  }
}

async function openQuickPopover(page) {
  const popover = page.locator('[data-testid="sf-quick-popover"]').first();
  if (await popover.isVisible().catch(() => false)) {
    return popover;
  }
  const ctrlBtn = await firstVisibleLocator(
    page,
    ['[data-testid="sf-control-btn"]', '[data-testid="sf-floating-anchor"]'],
    4000,
  );
  assert(ctrlBtn, 'Control bar button ([data-testid="sf-control-btn"]) not found/visible');
  await ctrlBtn.click();
  await popover.waitFor({ state: 'visible', timeout: 4000 });
  return popover;
}

async function openSidebar(page) {
  const sidebar = page.locator('[data-testid="sf-transcript-sidebar"], [data-testid="sf-sidebar"]').first();
  if (await sidebar.isVisible().catch(() => false)) {
    return sidebar;
  }
  const popover = await openQuickPopover(page);
  const openSidebarBtn = popover
    .locator('[data-testid="sf-btn-sidebar"], button:has-text("侧边字幕栏")')
    .first();
  await openSidebarBtn.waitFor({ state: 'visible', timeout: 4000 });
  await openSidebarBtn.click();
  await sidebar.waitFor({ state: 'visible', timeout: 5000 });
  return sidebar;
}

// ============================================================
// Part 3: Full v1.0 Browser E2E Scenarios (22+ Browser Checks)
// ============================================================

async function runBrowserE2E() {
  log('=== Part 2: Browser E2E & Visual Matrix Verification (v1.0) ===');
  assert(
    fs.existsSync(path.join(DIST_DIR, 'manifest.json')),
    `Built extension not found at ${DIST_DIR}. Run npm run build first.`,
  );

  const mock = await startMockServer();
  log(`Mock server listening at ${mock.origin} (WS: ${mock.wsUrl})`);

  const userDataDir = makeAsciiTempDir('sf-e2e-profile-');
  const extCopyDir = makeAsciiTempDir('sf-e2e-ext-');
  fs.cpSync(DIST_DIR, extCopyDir, { recursive: true });
  log(`Loaded extension from ASCII copy: ${extCopyDir}`);

  let context;
  let extHelperPage;

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: !HEADED,
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
      args: [
        `--disable-extensions-except=${extCopyDir}`,
        `--load-extension=${extCopyDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-gpu-sandbox',
      ],
    });

    const extensionId = await waitForExtensionId(context);
    log(`Extension ID: ${extensionId}`);

    // --------------------------------------------------------
    // Scenario 1: Options Page — Configure LLM/ASR, Test Connection, Style Preview
    // --------------------------------------------------------
    const optionsPage = await context.newPage();
    extHelperPage = optionsPage;
    const optErrors = attachErrorCollector(optionsPage);

    await runCheck('1. Options page: configure LLM/ASR, test connection, style preview', async () => {
      await optionsPage.goto(`chrome-extension://${extensionId}/options.html`, {
        waitUntil: 'domcontentloaded',
      });
      await optionsPage.waitForSelector('body', { timeout: 10000 });
      await optionsPage.waitForTimeout(500);

      const currentResp = await sendBgMessage(optionsPage, { type: 'GET_SETTINGS' });
      assert(currentResp?.ok, `GET_SETTINGS failed: ${JSON.stringify(currentResp)}`);
      const settings = currentResp.data;

      assert(
        settings?.rules?.autoEnableOnNoSubtitle === false,
        `Expected rules.autoEnableOnNoSubtitle === false by default, got ${settings?.rules?.autoEnableOnNoSubtitle}`,
      );
      assert(
        settings?.schemaVersion === 4,
        `Expected default SCHEMA_VERSION === 4, got ${settings?.schemaVersion}`,
      );
      assert(
        settings?.display?.preset === 'bluray',
        `Expected default display.preset === 'bluray', got "${settings?.display?.preset}"`,
      );
      assert(
        settings?.display?.stripTrailingPeriod === true,
        `Expected default display.stripTrailingPeriod === true, got ${settings?.display?.stripTrailingPeriod}`,
      );

      // Select custom OpenAI-compatible LLM preset and fill stub credentials
      const customLlmBtn = optionsPage.locator('[data-testid="sf-llm-preset-custom-llm"]').first();
      await customLlmBtn.waitFor({ state: 'visible', timeout: 6000 });
      await customLlmBtn.click();
      await optionsPage.locator('[data-testid="sf-llm-base-url"]').fill(`${mock.origin}/v1`);
      await optionsPage.locator('[data-testid="sf-llm-api-key"]').fill('mock-llm-token-valid-123');
      await optionsPage.locator('[data-testid="sf-llm-model"]').fill('mock-llm-1');

      const callsBefore = mock.stats.llmCalls + mock.stats.modelsCalls;
      const testLlmBtn = optionsPage.locator('[data-testid="sf-test-llm"]').first();
      await testLlmBtn.waitFor({ state: 'visible', timeout: 4000 });
      await testLlmBtn.click();
      await waitForCondition(
        () => mock.stats.llmCalls + mock.stats.modelsCalls > callsBefore,
        { timeoutMs: 8000, label: 'LLM health check request' },
      );
      const llmResultEl = optionsPage.locator('[data-testid="sf-test-llm-result"]').first();
      await waitForCondition(
        async () => {
          const txt = await llmResultEl.innerText().catch(() => '');
          return /成功|已连接|ms\b/i.test(txt) ? txt : null;
        },
        { timeoutMs: 8000, label: 'LLM test success feedback' },
      );
      const llmResultText = (await llmResultEl.innerText()).trim();

      // Configure Deepgram Nova-3 ASR preset to point at local WS stub & test connection
      const dgBtn = optionsPage.locator('[data-testid="sf-asr-preset-deepgram-nova3"]').first();
      await dgBtn.scrollIntoViewIfNeeded();
      await dgBtn.click();
      await optionsPage.locator('[data-testid="sf-asr-base-url"]').fill(mock.wsUrl);
      await optionsPage.locator('[data-testid="sf-asr-api-key"]').fill('mock-dg-token-123');
      const wsBefore = mock.stats.asrWsConnections;
      const testAsrBtn = optionsPage.locator('[data-testid="sf-test-asr"]').first();
      await testAsrBtn.click();
      await waitForCondition(
        () => mock.stats.asrWsConnections > wsBefore,
        { timeoutMs: 8000, label: 'ASR Deepgram WS health check' },
      );
      const asrResultEl = optionsPage.locator('[data-testid="sf-test-asr-result"]').first();
      await waitForCondition(
        async () => {
          const txt = await asrResultEl.innerText().catch(() => '');
          return /成功|已连接|ms\b/i.test(txt) ? txt : null;
        },
        { timeoutMs: 8000, label: 'ASR test success feedback' },
      );
      const asrResultText = (await asrResultEl.innerText()).trim();

      // Also verify Groq/OpenAI-compat Whisper HTTP healthCheck via background message
      const customAsrProfile = {
        id: 'custom-asr',
        name: 'Custom ASR',
        kind: 'openai-compatible',
        baseUrl: `${mock.origin}/v1`,
        apiKey: 'mock-asr-token-123',
        model: 'whisper-large-v3-turbo',
        streaming: false,
        wordTimestamps: true,
      };
      const httpAsrRes = await sendBgMessage(optionsPage, { type: 'TEST_ASR', profile: customAsrProfile });
      assert(httpAsrRes?.ok && httpAsrRes.data?.ok, `HTTP ASR TEST_ASR failed: ${JSON.stringify(httpAsrRes)}`);

      // Verify persistence in storage after UI save+test
      const savedResp = await sendBgMessage(optionsPage, { type: 'GET_SETTINGS' });
      assert(savedResp?.ok, 'GET_SETTINGS after save failed');
      const savedLlm = savedResp.data.llm.profiles.find((p) => p.id === savedResp.data.llm.activeProfileId);
      assert(
        savedLlm?.baseUrl === `${mock.origin}/v1` && savedLlm?.apiKey === 'mock-llm-token-valid-123',
        `LLM settings did not persist after sf-test-llm: ${JSON.stringify(savedLlm)}`,
      );
      const savedAsr = savedResp.data.asr.profiles.find((p) => p.id === savedResp.data.asr.activeProfileId);
      assert(
        savedAsr?.baseUrl === mock.wsUrl,
        `ASR settings did not persist after sf-test-asr: ${JSON.stringify(savedAsr)}`,
      );

      await optionsPage.evaluate(() => window.scrollTo(0, 0));
      await optionsPage.waitForTimeout(200);
      await saveShot(optionsPage, '01-options-providers.png', 'Options providers config and connection test');

      // Switch to Style tab and confirm live preview box + v1.0 external-bar option exist
      const styleTab = await firstVisibleLocator(
        optionsPage,
        ['[data-testid="sf-opt-tab-style"]', 'button:has-text("字幕样式")', 'button:has-text("样式与排版")'],
        4000,
      );
      assert(styleTab, 'Could not find Style tab ([data-testid="sf-opt-tab-style"]) on Options page');
      await styleTab.click();
      const previewBox = await firstVisibleLocator(
        optionsPage,
        ['[data-testid="sf-style-preview-box"]', '[data-testid="sf-style-preview"]'],
        4000,
      );
      assert(previewBox, 'Style tab live preview box ([data-testid="sf-style-preview-box"]) is not visible');
      await optionsPage.waitForTimeout(300);
      await saveShot(optionsPage, '02-options-style.png', 'Options subtitle style and live preview');

      assert(optErrors.pageErrors.length === 0, `Options pageerror: ${optErrors.pageErrors.join(' | ')}`);
      return `LLM="${llmResultText.slice(0, 24)}", ASR_WS="${asrResultText.slice(0, 24)}", ASR_HTTP=ok`;
    });

    // --------------------------------------------------------
    // Scenario 16: Anthropic Claude Native Provider Connectivity & Prompt Caching
    // --------------------------------------------------------
    await runCheck('16. Anthropic Claude native provider: Options connectivity & Prompt Caching', async () => {
      const providersTab = optionsPage.locator('[data-testid="sf-opt-tab-providers"]').first();
      await providersTab.click();
      await optionsPage.waitForTimeout(200);

      const claudePreset = await firstVisibleLocator(
        optionsPage,
        [
          '[data-testid="sf-llm-preset-anthropic-claude"]',
          '[data-testid*="anthropic"]',
          'button:has-text("Anthropic Claude")',
        ],
        4000,
      );
      assert(claudePreset, 'Anthropic Claude preset card ([data-testid="sf-llm-preset-anthropic-claude"]) not found');
      await claudePreset.click();
      await optionsPage.waitForTimeout(150);

      await optionsPage.locator('[data-testid="sf-llm-base-url"]').fill(`${mock.origin}/v1`);
      await optionsPage.locator('[data-testid="sf-llm-api-key"]').fill('mock-ant-token-valid-123');
      await optionsPage.locator('[data-testid="sf-llm-model"]').fill('claude-haiku-4-5');

      const antBefore = mock.stats.anthropicCalls;
      await optionsPage.locator('[data-testid="sf-test-llm"]').first().click();
      await waitForCondition(
        () => mock.stats.anthropicCalls > antBefore,
        { timeoutMs: 8000, label: 'Anthropic /v1/messages health check' },
      );

      const llmResultEl = optionsPage.locator('[data-testid="sf-test-llm-result"]').first();
      const greenText = await waitForCondition(
        async () => {
          const txt = await llmResultEl.innerText().catch(() => '');
          return /成功|已连接|ms\b/i.test(txt) ? txt.trim() : null;
        },
        { timeoutMs: 8000, label: 'Anthropic green test feedback' },
      );

      // Run a real LOOKUP_WORD call while Anthropic is active to verify cache_control + cache_read_input_tokens
      const lookupRes = await sendBgMessage(optionsPage, {
        type: 'LOOKUP_WORD',
        word: 'timestamp',
        contextText: 'SubFlow reads every word and timestamp.',
        contextTranslation: 'SubFlow 会读取每个词及其时间戳。',
        sourceLang: 'en',
        targetLang: 'zh-CN',
      });
      assert(
        lookupRes?.ok && lookupRes.data?.meaningInContext,
        `Anthropic LOOKUP_WORD failed: ${JSON.stringify(lookupRes)}`,
      );
      assert(
        mock.stats.anthropicCacheControlCalls >= 1,
        `Expected Anthropic provider to send cache_control: { type: 'ephemeral' }, got ${mock.stats.anthropicCacheControlCalls} hits`,
      );

      // Switch active LLM back to custom-llm (OpenAI-compat) while keeping anthropic-claude configured as fallback!
      await optionsPage.locator('[data-testid="sf-llm-preset-custom-llm"]').first().click();
      await optionsPage.waitForTimeout(150);
      await optionsPage.locator('[data-testid="sf-llm-base-url"]').fill(`${mock.origin}/v1`);
      await optionsPage.locator('[data-testid="sf-llm-api-key"]').fill('mock-llm-token-valid-123');
      await optionsPage.locator('[data-testid="sf-llm-model"]').fill('mock-llm-1');
      await optionsPage.locator('[data-testid="sf-test-llm"]').first().click();
      await waitForCondition(
        async () => {
          const s = await sendBgMessage(optionsPage, { type: 'GET_SETTINGS' });
          return s?.ok && s.data.llm.activeProfileId === 'custom-llm';
        },
        { timeoutMs: 6000, label: 'restore custom-llm active profile' },
      );

      assert(optErrors.pageErrors.length === 0, `Options pageerror: ${optErrors.pageErrors.join(' | ')}`);
      return `claude="${greenText.slice(0, 26)}", anthropicCalls=${mock.stats.anthropicCalls}, cacheControlHits=${mock.stats.anthropicCacheControlCalls}`;
    });

    // --------------------------------------------------------
    // Scenario 2: YouTube mock (Trusted Types + 10px root font-size)
    // --------------------------------------------------------
    const ytPage = await context.newPage();
    const ytErrors = attachErrorCollector(ytPage);
    const ytPillSelector = '[data-testid="sf-trigger-pill"]';

    await runCheck('2. YouTube mock: Trusted Types 0 err, pill >= 12px, tooltip copy', async () => {
      mock.resetStats();
      await ytPage.goto(`${mock.origin}/youtube?v=demo123`, { waitUntil: 'domcontentloaded' });
      await ytPage.waitForSelector('#movie_player', { timeout: 10000 });

      await waitForCondition(() => mock.stats.timedtextCalls >= 1, {
        timeoutMs: 8000,
        label: 'YouTube timedtext fetch',
      });
      await ytPage.waitForTimeout(600);

      const rootFont = await ytPage.evaluate(() => getComputedStyle(document.documentElement).fontSize);
      assert(rootFont === '10px', `Expected mock html font-size 10px, got ${rootFont}`);

      const pill = ytPage.locator(ytPillSelector).first();
      await pill.waitFor({ state: 'visible', timeout: 8000 });

      const pillInfo = await pill.evaluate((el) => {
        const st = getComputedStyle(el);
        const text = el.innerText?.trim() || el.textContent?.trim() || '';
        let maxFont = Number.parseFloat(st.fontSize) || 0;
        for (const child of el.querySelectorAll('span, button, div, p')) {
          if (child.textContent && child.textContent.trim().length >= 3) {
            const fsPx = Number.parseFloat(getComputedStyle(child).fontSize) || 0;
            if (fsPx > maxFont) maxFont = fsPx;
          }
        }
        return { text, fontSize: maxFont, rawFontSize: st.fontSize, rect: el.getBoundingClientRect().toJSON() };
      });
      assert(
        pillInfo.fontSize >= 12,
        `Pill fontSize shrunk by 10px html root! got ${pillInfo.fontSize}px (raw ${pillInfo.rawFontSize}), text="${pillInfo.text}"`,
      );
      assert(
        pillInfo.text.replace(/\s+/g, '').includes('请求AI字幕(Beta)'),
        `Unexpected pill text: "${pillInfo.text}" (expected 请求 AI 字幕(Beta))`,
      );

      const infoIcon = ytPage.locator('[data-testid="sf-trigger-info"]').first();
      if ((await infoIcon.count()) > 0) {
        await infoIcon.hover();
      } else {
        await pill.hover();
      }
      await ytPage.waitForTimeout(350);

      const tooltipText = await ytPage.evaluate(() => {
        const findAll = (root, sel) => {
          const out = [...root.querySelectorAll(sel)];
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) out.push(...findAll(el.shadowRoot, sel));
          }
          return out;
        };
        const nodes = findAll(document, '[data-testid="sf-trigger-tooltip"], [role="tooltip"]');
        return nodes
          .filter((el) => {
            const st = getComputedStyle(el);
            return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity) > 0;
          })
          .map((e) => e.textContent?.trim() || '')
          .join(' | ');
      });
      assert(
        tooltipText.includes('无字幕视频也能轻松看懂，AI 断句让字幕更易读'),
        `Tooltip missing expected headline. Got: "${tooltipText}"`,
      );

      await assertOverlayGeometry(ytPage, '#movie_player', ['sf-trigger-pill', 'sf-trigger-tooltip']);
      await saveShot(ytPage, '03-youtube-capsule-tooltip.png', 'YouTube pill capsule and hover tooltip');

      assert(
        ytErrors.trustedTypeErrors.length === 0,
        `Trusted Types violation(s): ${ytErrors.trustedTypeErrors.join(' | ')}`,
      );
      assert(ytErrors.pageErrors.length === 0, `YouTube pageerror(s): ${ytErrors.pageErrors.join(' | ')}`);
      return `pill="${pillInfo.text}", font=${pillInfo.fontSize}px, root=10px, 0 pageerror/TT`;
    });

    // --------------------------------------------------------
    // Scenario 3: Click pill -> bilingual subtitles + hide native caption
    // --------------------------------------------------------
    await runCheck('3. YouTube click pill: bilingual subtitles + native caption hidden', async () => {
      mock.resetStats();
      mock.stats.dropOnceArmed = true;

      await seekVideo(ytPage, '#yt-video', 2.0);
      await ytPage.locator(ytPillSelector).first().click();

      const overlay = await waitForCondition(
        async () => {
          await seekVideo(ytPage, '#yt-video', 2.0);
          const info = await getSubtitleOverlayText(ytPage);
          const hasZh = /[\u4e00-\u9fff]{3,}/.test(info.translated || info.full);
          const hasEn = /Welcome back/i.test(info.original || info.full);
          return hasZh && hasEn ? info : null;
        },
        { timeoutMs: 20000, intervalMs: 250, label: 'bilingual subtitle overlay' },
      );

      assert(
        /^Welcome back to our subtitle deep dive$/.test((overlay.original || '').trim()),
        `Expected capitalized AI-segmented English line with trailing period stripped, got: "${overlay.original || overlay.full}"`,
      );
      assert(
        !/[.。]$/.test((overlay.translated || '').trim()),
        `Expected Chinese translation trailing period stripped by default, got: "${overlay.translated}"`,
      );
      assert(mock.stats.llmSegmentCalls >= 1, `Expected >= 1 LLM segment call, got ${mock.stats.llmSegmentCalls}`);
      assert(mock.stats.llmTranslateCalls >= 1, `Expected >= 1 LLM translate call, got ${mock.stats.llmTranslateCalls}`);

      const nativeState = await ytPage.evaluate(() => {
        const el = document.querySelector('.ytp-caption-window-container');
        if (!el) return { exists: false };
        const st = getComputedStyle(el);
        return {
          exists: true,
          opacity: st.opacity,
          visibility: st.visibility,
          display: st.display,
          hidden: st.opacity === '0' || st.visibility === 'hidden',
        };
      });
      assert(nativeState.exists, 'Native .ytp-caption-window-container was destructively removed from DOM!');
      assert(
        nativeState.hidden,
        `Native caption container should be non-destructively hidden, got ${JSON.stringify(nativeState)}`,
      );

      await assertOverlayGeometry(ytPage, '#movie_player', ['sf-subtitle-box']);
      await saveShot(ytPage, '04-youtube-bilingual.png', 'YouTube bilingual subtitles with native hidden');

      return `seg=${mock.stats.llmSegmentCalls}, tr=${mock.stats.llmTranslateCalls}, dropRetry=${mock.stats.dropOnceTriggered}, zh="${overlay.translated.slice(0, 18)}"`;
    });

    // --------------------------------------------------------
    // Scenario 4: TranscriptSidebar compare tab, search highlight, click seek
    // --------------------------------------------------------
    await runCheck('4. TranscriptSidebar: AI vs Original tab, search highlight, seek', async () => {
      const sidebar = await openSidebar(ytPage);

      const aiTab = await firstVisibleLocator(
        ytPage,
        ['[data-testid="sf-sidebar-tab-ai"]', '[data-testid="sf-tab-ai"]'],
        3000,
      );
      const origTab = await firstVisibleLocator(
        ytPage,
        ['[data-testid="sf-sidebar-tab-raw"]', '[data-testid="sf-tab-original"]'],
        3000,
      );
      assert(aiTab && origTab, 'Expected both AI and Original comparison tabs in TranscriptSidebar');

      await aiTab.click();
      await ytPage.waitForTimeout(300);
      const aiText = await sidebar.innerText();

      await origTab.click();
      await ytPage.waitForTimeout(400);
      const origText = await sidebar.innerText();
      assert(
        aiText !== origText,
        'AI tab and Original tab displayed identical content — expected segmentation difference',
      );
      assert(
        /welcome back to/i.test(origText),
        `Original tab missing raw transcript words. Got snippet: ${origText.slice(0, 260)}`,
      );
      await saveShot(ytPage, '05b-youtube-sidebar-raw.png', 'YouTube sidebar raw unsegmented captions tab');

      await aiTab.click();
      await ytPage.waitForTimeout(300);

      const searchInput = await firstVisibleLocator(
        ytPage,
        ['[data-testid="sf-sidebar-search"]', 'input[placeholder*="搜索"]'],
        3000,
      );
      assert(searchInput, 'Sidebar search input not found');
      await searchInput.fill('timestamp');
      await ytPage.waitForTimeout(300);
      const markCount = await sidebar.locator('mark').count();
      assert(markCount >= 1, `Expected <mark> highlight in sidebar search results, got ${markCount}`);

      const sbHost = await ytPage.evaluate(() => {
        const h = document.querySelector('subflow-transcript-sidebar, [data-subflow-host="sidebar"]');
        if (!h) return null;
        const st = getComputedStyle(h);
        return { position: st.position, pointerEvents: st.pointerEvents, zIndex: st.zIndex };
      });
      assert(
        sbHost && sbHost.position === 'fixed' && sbHost.pointerEvents === 'none',
        `Sidebar shadow host invalid style: ${JSON.stringify(sbHost)}`,
      );
      await saveShot(ytPage, '05-youtube-sidebar-compare.png', 'YouTube transcript sidebar with compare tabs');

      await searchInput.fill('');
      await ytPage.waitForTimeout(300);
      await seekVideo(ytPage, '#yt-video', 0.5);

      const targetCue = sidebar.locator('text=SubFlow reads every word').first();
      if ((await targetCue.count()) > 0 && (await targetCue.isVisible())) {
        await targetCue.click();
      } else {
        const item3 = sidebar.locator('[data-testid="sf-sidebar-item-3"], [data-testid="sf-sidebar-item-2"]').first();
        assert((await item3.count()) > 0, 'No clickable sidebar cue item found for seek test');
        await item3.click();
      }
      await ytPage.waitForTimeout(350);
      const newTime = await ytPage.evaluate(() => document.querySelector('#yt-video')?.currentTime ?? 0);
      assert(newTime > 3.5, `Expected video.currentTime to seek past 3.5s after cue click, got ${newTime.toFixed(2)}s`);

      return `ai!=orig, marks=${markCount}, seekTo=${newTime.toFixed(2)}s`;
    });

    // --------------------------------------------------------
    // Scenario 5 & 15a: QuickPopover mode switch, Round 2 P3 track label (自动字幕), regenerate, IDB cache hit
    // --------------------------------------------------------
    let verifiedTrackLabels = '';
    await runCheck('5. QuickPopover: mode switch, regenerate & IDB reload cache hit', async () => {
      await closeSidebarIfOpen(ytPage);
      await seekVideo(ytPage, '#yt-video', 2.0);

      const popover = await openQuickPopover(ytPage);
      await assertOverlayGeometry(ytPage, '#movie_player', ['sf-quick-popover']);
      await saveShot(ytPage, '05c-youtube-quick-popover.png', 'YouTube quick popover settings panel');

      // Capture track labels right here for Check 15a as well
      const trackEls = popover.locator('[data-testid="sf-track-ai"], [data-testid="sf-track-original"]');
      const trackTexts = await trackEls.allInnerTexts();
      verifiedTrackLabels = trackTexts.map((t) => t.replace(/\s+/g, ' ').trim()).join(' | ');

      // Switch to translated-only
      await popover.locator('[data-testid="sf-mode-translated"]').click();
      await ytPage.waitForTimeout(300);
      await seekVideo(ytPage, '#yt-video', 2.0);
      await ytPage.waitForTimeout(150);
      const transOnly = await getSubtitleOverlayText(ytPage);
      assert(
        /[\u4e00-\u9fff]{3,}/.test(transOnly.translated || transOnly.full) &&
          !/Welcome back/i.test(transOnly.original || ''),
        `Translated-only mode failed: ${JSON.stringify(transOnly)}`,
      );

      // Switch back to bilingual
      await popover.locator('[data-testid="sf-mode-bilingual"]').click();
      await ytPage.waitForTimeout(300);
      const bilingualAgain = await getSubtitleOverlayText(ytPage);
      assert(
        /[\u4e00-\u9fff]{3,}/.test(bilingualAgain.translated || bilingualAgain.full) &&
          /Welcome back/i.test(bilingualAgain.original || bilingualAgain.full),
        `Bilingual restore failed: ${JSON.stringify(bilingualAgain)}`,
      );

      // Single-video regenerate
      const callsBeforeRegen = mock.stats.llmCalls;
      await popover.locator('[data-testid="sf-btn-regenerate"]').click();
      await waitForCondition(() => mock.stats.llmCalls > callsBeforeRegen, {
        timeoutMs: 12000,
        label: 'regenerate LLM call',
      });
      await waitForCondition(
        async () => {
          await seekVideo(ytPage, '#yt-video', 2.0);
          const info = await getSubtitleOverlayText(ytPage);
          return /[\u4e00-\u9fff]{3,}/.test(info.translated || info.full);
        },
        { timeoutMs: 15000, label: 'regenerated subtitle' },
      );

      // Reload page and verify IndexedDB cache hit (0 new LLM calls)
      await ytPage.waitForTimeout(450);
      const callsBeforeReload = mock.stats.llmCalls;
      await ytPage.reload({ waitUntil: 'domcontentloaded' });
      await ytPage.waitForSelector('#movie_player', { timeout: 10000 });
      await ytPage.waitForTimeout(900);
      await seekVideo(ytPage, '#yt-video', 2.0);

      let cachedOverlay = await getSubtitleOverlayText(ytPage);
      if (!/[\u4e00-\u9fff]{3,}/.test(cachedOverlay.translated || cachedOverlay.full)) {
        const maybePill = ytPage.locator(ytPillSelector).first();
        if (await maybePill.isVisible().catch(() => false)) {
          await maybePill.click();
        } else {
          const maybeCtrl = ytPage.locator('[data-testid="sf-control-btn"]').first();
          if (await maybeCtrl.isVisible().catch(() => false)) {
            await maybeCtrl.click();
          }
        }
        cachedOverlay = await waitForCondition(
          async () => {
            await seekVideo(ytPage, '#yt-video', 2.0);
            const info = await getSubtitleOverlayText(ytPage);
            return /[\u4e00-\u9fff]{3,}/.test(info.translated || info.full) ? info : null;
          },
          { timeoutMs: 8000, label: 'cached subtitle after reload' },
        );
      }
      assert(
        mock.stats.llmCalls === callsBeforeReload,
        `Cache miss on reload! LLM calls rose from ${callsBeforeReload} to ${mock.stats.llmCalls}`,
      );

      await closePopoverIfOpen(ytPage);
      return `mode-switch=ok, regenCalls=+${callsBeforeReload - callsBeforeRegen}, reloadLlmDelta=0`;
    });

    await runCheck('15a. Round 2 P3 fix: YouTube QuickPopover track label shows 自动字幕', async () => {
      if (!verifiedTrackLabels) {
        const pop = await openQuickPopover(ytPage);
        const texts = await pop.locator('[data-testid="sf-track-ai"], [data-testid="sf-track-original"]').allInnerTexts();
        verifiedTrackLabels = texts.map((t) => t.replace(/\s+/g, ' ').trim()).join(' | ');
        await closePopoverIfOpen(ytPage);
      }
      assert(
        verifiedTrackLabels.includes('自动字幕'),
        `Expected YouTube ASR track label to contain "自动字幕", got: "${verifiedTrackLabels}"`,
      );
      assert(
        !verifiedTrackLabels.includes('人工字幕'),
        `YouTube ASR track was mislabeled as "人工字幕"! Labels: "${verifiedTrackLabels}"`,
      );
      return `tracks="${verifiedTrackLabels}"`;
    });

    // --------------------------------------------------------
    // Scenario 17: External Bottom Bar Mode (external-bar) + Word-Level Karaoke Highlight
    // --------------------------------------------------------
    await runCheck('17. External bottom bar (external-bar) + word-level karaoke highlight', async () => {
      const popover = await openQuickPopover(ytPage);
      const extBarBtn = popover.locator('[data-testid="sf-preset-external-bar"]').first();
      await extBarBtn.waitFor({ state: 'visible', timeout: 4000 });
      await extBarBtn.click();
      await ytPage.waitForTimeout(250);
      await closePopoverIfOpen(ytPage);

      // Seek to 1.85s (middle of cue 0: "Welcome back to our subtitle deep dive." [500..3200ms])
      await seekVideo(ytPage, '#yt-video', 1.85);
      await ytPage.waitForTimeout(300);

      const barCheck = await ytPage.evaluate(() => {
        const findAll = (root, sel) => {
          const out = [...root.querySelectorAll(sel)];
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) out.push(...findAll(el.shadowRoot, sel));
          }
          return out;
        };
        const player = document.querySelector('#movie_player');
        if (!player) return { ok: false, reason: 'missing #movie_player' };
        const pRect = player.getBoundingClientRect();
        const boxes = findAll(document, '[data-testid="sf-subtitle-box"], [data-testid="sf-external-bar"]');
        const visBox = boxes.find((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(b).visibility !== 'hidden';
        });
        if (!visBox) return { ok: false, reason: 'subtitle box not visible in external-bar mode' };
        const bRect = visBox.getBoundingClientRect();

        const karaokeWords = findAll(document, '[data-testid="sf-karaoke-word"]').filter((w) => {
          const r = w.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });

        // External bar must sit in lower portion (>= 58% down from player top), span wide bottom band, and not overflow player
        const inBottomZone = bRect.top >= pRect.top + pRect.height * 0.58;
        const wideEnough = bRect.width >= pRect.width * 0.72;
        const insideHorizontal = bRect.left >= pRect.left - 3 && bRect.right <= pRect.right + 3;
        return {
          ok: inBottomZone && wideEnough && insideHorizontal && karaokeWords.length >= 4,
          inBottomZone,
          wideEnough,
          insideHorizontal,
          karaokeCount: karaokeWords.length,
          boxWidth: Math.round(bRect.width),
          boxTopOffsetPct: Math.round(((bRect.top - pRect.top) / pRect.height) * 100),
          wordsSample: karaokeWords.slice(0, 5).map((w) => w.textContent?.trim()),
        };
      });

      assert(
        barCheck.ok,
        `External bar / karaoke verification failed: ${JSON.stringify(barCheck)}`,
      );
      await assertOverlayGeometry(ytPage, '#movie_player', ['sf-subtitle-box']);
      await saveShot(
        ytPage,
        '10-youtube-external-bar-karaoke.png',
        'YouTube external bottom bar with karaoke highlight',
      );
      return `barWidth=${barCheck.boxWidth}px, topPct=${barCheck.boxTopOffsetPct}%, karaokeWords=${barCheck.karaokeCount}`;
    });

    // --------------------------------------------------------
    // Scenario 18: Click Word -> AI Context WordPopover (sf-word-popover) + Add to Glossary
    // --------------------------------------------------------
    await runCheck('18. Click word -> AI context WordPopover (sf-word-popover) + add to glossary', async () => {
      await seekVideo(ytPage, '#yt-video', 1.85);
      await ytPage.waitForTimeout(200);

      const lookupBefore = mock.stats.llmWordLookupCalls;

      // Locate the clickable word "subtitle" inside original subtitle line
      const subtitleWord = ytPage
        .locator('[data-testid="sf-subtitle-original"] [data-testid="sf-karaoke-word"]', {
          hasText: /subtitle/i,
        })
        .first();
      const fallbackWord = ytPage.locator('[data-testid="sf-karaoke-word"]', { hasText: /subtitle/i }).first();

      if ((await subtitleWord.count()) > 0 && (await subtitleWord.isVisible().catch(() => false))) {
        await subtitleWord.click();
      } else {
        await fallbackWord.waitFor({ state: 'visible', timeout: 4000 });
        await fallbackWord.click();
      }

      const wordPopover = ytPage.locator('[data-testid="sf-word-popover"]').first();
      await wordPopover.waitFor({ state: 'visible', timeout: 8000 });
      await waitForCondition(
        () => mock.stats.llmWordLookupCalls > lookupBefore,
        { timeoutMs: 8000, label: 'LLM word lookup call' },
      );

      // Wait until loading state finishes and Chinese contextual definition appears
      const popText = await waitForCondition(
        async () => {
          const txt = await wordPopover.innerText().catch(() => '');
          return /字幕/.test(txt) && /subtitle/i.test(txt) ? txt : null;
        },
        { timeoutMs: 8000, label: 'word lookup contextual meaning rendered' },
      );

      // Verify WordPopover bottom buttons are NOT vertically clipped and card does NOT overlap Chinese translation line
      const popVisualCheck = await ytPage.evaluate(() => {
        const findOne = (root, sel) => {
          const d = root.querySelector(sel);
          if (d) return d;
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
              const inner = findOne(el.shadowRoot, sel);
              if (inner) return inner;
            }
          }
          return null;
        };
        const pop = findOne(document, '[data-testid="sf-word-popover"]');
        const addBtn = findOne(document, '[data-testid="sf-word-add-glossary"]');
        const transLine = findOne(document, '[data-testid="sf-subtitle-translated"]');
        if (!pop || !addBtn) return { ok: false, reason: 'missing popover or addBtn' };
        const pRect = pop.getBoundingClientRect();
        const bRect = addBtn.getBoundingClientRect();
        const visibleBtnHeight = Math.min(bRect.bottom, pRect.bottom) - Math.max(bRect.top, pRect.top);
        const unclipped = visibleBtnHeight >= 22 && bRect.bottom <= pRect.bottom - 2;
        let noTransOverlap = true;
        let transTop = null;
        if (transLine) {
          const tRect = transLine.getBoundingClientRect();
          transTop = Math.round(tRect.top);
          if (tRect.height > 0) {
            noTransOverlap = pRect.bottom <= tRect.top + 3 || pRect.top >= tRect.bottom - 3;
          }
        }
        return {
          ok: unclipped && noTransOverlap,
          unclipped,
          noTransOverlap,
          visibleBtnHeight: Math.round(visibleBtnHeight),
          popBottom: Math.round(pRect.bottom),
          transTop,
        };
      });
      assert(
        popVisualCheck.ok,
        `WordPopover visual layout defect (button clipped or overlaps Chinese line): ${JSON.stringify(popVisualCheck)}`,
      );

      await assertOverlayGeometry(ytPage, '#movie_player', ['sf-word-popover']);
      await saveShot(
        ytPage,
        '11-youtube-word-lookup.png',
        'AI contextual word lookup popover on YouTube',
      );

      // Click [+ 加入术语表]
      const addGlossaryBtn = wordPopover.locator('[data-testid="sf-word-add-glossary"]').first();
      await addGlossaryBtn.waitFor({ state: 'visible', timeout: 3000 });
      await addGlossaryBtn.click();
      await ytPage.waitForTimeout(350);

      // Verify persisted in VideoGlossary for youtube:demo123:main
      const glosRes = await waitForCondition(
        async () => {
          const r = await sendBgMessage(extHelperPage, {
            type: 'GET_VIDEO_GLOSSARY',
            videoKey: 'youtube:demo123:main',
          });
          if (r?.ok && Array.isArray(r.data?.entries)) {
            const found = r.data.entries.find((e) => /subtitle/i.test(e.source));
            if (found) return found;
          }
          return null;
        },
        { timeoutMs: 6000, label: 'saved word in GET_VIDEO_GLOSSARY' },
      );

      // Close word popover and switch preset back to flagship default 'bluray'
      await ytPage.keyboard.press('Escape');
      await ytPage.waitForTimeout(200);
      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: { display: { preset: 'bluray' } },
      });
      await ytPage.waitForTimeout(200);

      return `word="${glosRes.source}"->"${glosRes.target}", popoverChars=${popText.length}`;
    });

    // --------------------------------------------------------
    // Scenario 19: Single-Cue A-B Loop Listening (Alt+L)
    // --------------------------------------------------------
    await runCheck('19. Single-cue A-B loop (Alt+L): sf-loop-badge & endMs+0.2s auto-seek back', async () => {
      // Read exact cue[0] startMs / endMs from background tab state or active track
      const settingsAndTracks = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
      assert(settingsAndTracks?.ok, 'LIST_CACHE failed');
      const ytTrack = settingsAndTracks.data.find(
        (t) => t.videoKey === 'youtube:demo123:main' && t.segmentMode === 'llm',
      ) || settingsAndTracks.data.find((t) => t.videoKey === 'youtube:demo123:main');
      assert(ytTrack, 'Could not find youtube:demo123:main track in cache');

      const cuesResp = await sendBgMessage(extHelperPage, {
        type: 'GET_TRACK_CUES',
        baseKey: ytTrack.baseKey,
      });
      assert(cuesResp?.ok && cuesResp.data?.cues?.length >= 2, 'GET_TRACK_CUES returned insufficient cues');
      const cue0 = cuesResp.data.cues[0];
      const midSec = (cue0.startMs + Math.min(cue0.endMs - 200, cue0.startMs + 1000)) / 1000;

      await seekVideo(ytPage, '#yt-video', midSec);
      await ytPage.waitForTimeout(250);

      // Activate A-B loop via Alt+L keyboard shortcut (fallback to QuickPopover sf-toggle-loop-cue if focus prevented key)
      await ytPage.bringToFront();
      await ytPage.locator('header.yt-header').click({ position: { x: 12, y: 12 } });
      await ytPage.keyboard.press('Alt+l');

      const loopBadge = ytPage.locator('[data-testid="sf-loop-badge"]').first();
      let activatedVia = 'Alt+L';
      if (!(await loopBadge.isVisible().catch(() => false))) {
        await ytPage.waitForTimeout(250);
      }
      if (!(await loopBadge.isVisible().catch(() => false))) {
        const pop = await openQuickPopover(ytPage);
        const loopSwitch = pop.locator('[data-testid="sf-toggle-loop-cue"]').first();
        await loopSwitch.waitFor({ state: 'visible', timeout: 3000 });
        await loopSwitch.click();
        await closePopoverIfOpen(ytPage);
        activatedVia = 'sf-toggle-loop-cue';
      }
      await loopBadge.waitFor({ state: 'visible', timeout: 4000 });

      // Seek past endMs + 0.2s -> must automatically jump back to cue0.startMs!
      const pastEndSec = (cue0.endMs + 200) / 1000;
      await seekVideo(ytPage, '#yt-video', pastEndSec);

      const loopedBackMs = await waitForCondition(
        async () => {
          const curSec = await ytPage.evaluate(() => {
            const v = document.querySelector('#yt-video');
            if (!v) return -1;
            v.dispatchEvent(new Event('timeupdate'));
            return v.currentTime;
          });
          const curMs = curSec * 1000;
          return Math.abs(curMs - cue0.startMs) <= 450 ? Math.round(curMs) : null;
        },
        { timeoutMs: 4000, intervalMs: 100, label: `loop jump back to cue0.startMs (${cue0.startMs}ms)` },
      );

      // Exit loop mode
      await ytPage.keyboard.press('Alt+l');
      await ytPage.waitForTimeout(200);
      if (await loopBadge.isVisible().catch(() => false)) {
        await loopBadge.click().catch(() => {});
        await ytPage.waitForTimeout(200);
      }

      return `via=${activatedVia}, cue=[${cue0.startMs}..${cue0.endMs}ms], jumpedFrom=${cue0.endMs + 200}ms->${loopedBackMs}ms`;
    });

    // --------------------------------------------------------
    // Scenario 20: Sidebar 3rd Tab AI 导读 (sf-sidebar-tab-insights) — Summary/Chapters & Auto-Glossary
    // --------------------------------------------------------
    await runCheck('20. Sidebar AI 导读 tab: summary/chapters anchored to cue.startMs & auto-glossary', async () => {
      const sidebar = await openSidebar(ytPage);
      const insightsTab = sidebar.locator('[data-testid="sf-sidebar-tab-insights"]').first();
      await insightsTab.waitFor({ state: 'visible', timeout: 4000 });
      await insightsTab.click();
      await ytPage.waitForTimeout(250);

      const summaryBefore = mock.stats.llmSummaryCalls;
      const genSummaryBtn = sidebar.locator('[data-testid="sf-btn-generate-summary"]').first();
      await genSummaryBtn.waitFor({ state: 'visible', timeout: 4000 });
      await genSummaryBtn.click();

      await waitForCondition(
        () => mock.stats.llmSummaryCalls > summaryBefore,
        { timeoutMs: 10000, label: 'LLM video summary generation call' },
      );

      const chapter0 = sidebar.locator('[data-testid="sf-chapter-item-0"]').first();
      await chapter0.waitFor({ state: 'visible', timeout: 8000 });

      // Strictly verify anti-hallucination cueId -> cue.startMs anchoring!
      const summaryResp = await sendBgMessage(extHelperPage, {
        type: 'GET_VIDEO_SUMMARY',
        videoKey: 'youtube:demo123:main',
      });
      assert(summaryResp?.ok && summaryResp.data, `GET_VIDEO_SUMMARY failed: ${JSON.stringify(summaryResp)}`);
      const summary = summaryResp.data;
      assert(summary.tldr.length >= 2, `Expected >= 2 TL;DR bullets, got ${summary.tldr.length}`);
      assert(summary.chapters.length >= 2, `Expected >= 2 chapters, got ${summary.chapters.length}`);

      const cacheList = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
      const ytTrack =
        cacheList.data.find((t) => t.videoKey === 'youtube:demo123:main' && t.segmentMode === 'llm') ||
        cacheList.data.find((t) => t.videoKey === 'youtube:demo123:main');
      const trackCuesResp = await sendBgMessage(extHelperPage, {
        type: 'GET_TRACK_CUES',
        baseKey: ytTrack.baseKey,
      });
      const cuesById = new Map(trackCuesResp.data.cues.map((c) => [c.id, c]));

      for (const ch of summary.chapters) {
        const anchorCue = cuesById.get(ch.cueId);
        assert(anchorCue, `Chapter "${ch.title}" references non-existent cueId="${ch.cueId}"`);
        assert(
          ch.startMs === anchorCue.startMs,
          `Chapter "${ch.title}" startMs=${ch.startMs} !== anchor cue.startMs=${anchorCue.startMs}`,
        );
      }

      // Click chapter 1 to seek video timeline
      await seekVideo(ytPage, '#yt-video', 0.1);
      const chapter1 = sidebar.locator('[data-testid="sf-chapter-item-1"]').first();
      await chapter1.waitFor({ state: 'visible', timeout: 4000 });
      await chapter1.click();
      await ytPage.waitForTimeout(350);
      const seekedSec = await ytPage.evaluate(() => document.querySelector('#yt-video')?.currentTime ?? 0);
      const expectedSec = summary.chapters[1].startMs / 1000;
      assert(
        Math.abs(seekedSec - expectedSec) <= 0.45,
        `Clicking chapter 1 expected seek ~${expectedSec.toFixed(2)}s, got ${seekedSec.toFixed(2)}s`,
      );

      // Click Auto-Extract Glossary and save
      const extractBtn = sidebar.locator('[data-testid="sf-btn-extract-glossary"]').first();
      await extractBtn.scrollIntoViewIfNeeded();
      await extractBtn.click();
      await ytPage.waitForTimeout(800);

      const saveGlosBtn = sidebar.locator('[data-testid="sf-btn-save-glossary"]').first();
      if ((await saveGlosBtn.count()) > 0 && (await saveGlosBtn.isVisible().catch(() => false))) {
        await saveGlosBtn.click();
        await ytPage.waitForTimeout(350);
      }

      const finalGlos = await waitForCondition(
        async () => {
          const r = await sendBgMessage(extHelperPage, {
            type: 'GET_VIDEO_GLOSSARY',
            videoKey: 'youtube:demo123:main',
          });
          return r?.ok && r.data?.entries?.length >= 2 ? r.data : null;
        },
        { timeoutMs: 6000, label: 'extracted video glossary persisted (>= 2 entries)' },
      );

      await saveShot(
        ytPage,
        '12-youtube-sidebar-insights.png',
        'Sidebar AI summary chapters and video glossary',
      );
      return `tldr=${summary.tldr.length}, chapters=${summary.chapters.length} (100% cue.startMs matched), glossary=${finalGlos.entries.length}`;
    });

    // --------------------------------------------------------
    // Scenario 21: Sidebar Inline Cue Edit & IndexedDB Reload Persistence
    // --------------------------------------------------------
    const EDITED_ZH_CUE0 = '【用户精修译文】欢迎回到我们的字幕技术深度解析！';
    await runCheck('21. Sidebar inline cue edit: immediate player update & IDB reload persistence', async () => {
      const sidebar = await openSidebar(ytPage);
      const aiTab = sidebar.locator('[data-testid="sf-sidebar-tab-ai"], [data-testid="sf-tab-ai"]').first();
      await aiTab.click();
      await ytPage.waitForTimeout(300);

      // Seek to cue 0 (~2.0s)
      await seekVideo(ytPage, '#yt-video', 2.0);
      await ytPage.waitForTimeout(200);

      // Hover first cue row so sf-cue-edit-0 pencil button appears, then click it
      const firstRow = sidebar
        .locator('[data-testid="sf-sidebar-item-0"], [data-testid^="sf-sidebar-item-"]')
        .first();
      if ((await firstRow.count()) > 0) {
        await firstRow.scrollIntoViewIfNeeded();
        await firstRow.hover();
      }
      const editBtn0 = sidebar.locator('[data-testid="sf-cue-edit-0"]').first();
      await editBtn0.click({ force: true });
      await ytPage.waitForTimeout(200);

      // Find the translation input/textarea inside the inline editor (excluding search bar)
      const editFields = sidebar.locator(
        '[data-testid="sf-cue-edit-translation-0"], textarea, input:not([data-testid="sf-sidebar-search"])',
      );
      const fieldCount = await editFields.count();
      assert(fieldCount >= 1, 'No inline edit input/textarea appeared after clicking sf-cue-edit-0');

      let targetField = editFields.first();
      for (let i = 0; i < fieldCount; i++) {
        const candidate = editFields.nth(i);
        if (!(await candidate.isVisible().catch(() => false))) continue;
        const val = await candidate.inputValue().catch(() => '');
        if (/[\u4e00-\u9fff]/.test(val)) {
          targetField = candidate;
          break;
        }
      }
      await targetField.fill(EDITED_ZH_CUE0);

      const saveBtn0 = sidebar.locator('[data-testid="sf-cue-save-0"]').first();
      await saveBtn0.waitFor({ state: 'visible', timeout: 3000 });
      await saveBtn0.click();

      // 1. Assert player subtitle overlay updates immediately without reload!
      await waitForCondition(
        async () => {
          await seekVideo(ytPage, '#yt-video', 2.0);
          const ov = await getSubtitleOverlayText(ytPage);
          return (ov.translated || ov.full).includes('【用户精修译文】') ? ov : null;
        },
        { timeoutMs: 6000, label: 'immediate player subtitle update after inline edit' },
      );

      // 2. Reload page and assert IndexedDB restores the user's edited translation (0 new LLM calls!)
      const llmBeforeReload = mock.stats.llmCalls;
      await ytPage.reload({ waitUntil: 'domcontentloaded' });
      await ytPage.waitForSelector('#movie_player', { timeout: 10000 });
      await ytPage.waitForTimeout(900);
      await seekVideo(ytPage, '#yt-video', 2.0);

      let afterReload = await getSubtitleOverlayText(ytPage);
      if (!(afterReload.translated || afterReload.full).includes('【用户精修译文】')) {
        const pill = ytPage.locator(ytPillSelector).first();
        if (await pill.isVisible().catch(() => false)) {
          await pill.click();
        }
        afterReload = await waitForCondition(
          async () => {
            await seekVideo(ytPage, '#yt-video', 2.0);
            const ov = await getSubtitleOverlayText(ytPage);
            return (ov.translated || ov.full).includes('【用户精修译文】') ? ov : null;
          },
          { timeoutMs: 8000, label: 'persisted edited translation after page reload' },
        );
      }

      assert(
        mock.stats.llmCalls === llmBeforeReload,
        `Unexpected LLM call after reload (${llmBeforeReload} -> ${mock.stats.llmCalls})`,
      );
      return `immediateOverlay=ok, persistedAfterReload=ok, llmDelta=0`;
    });

    // --------------------------------------------------------
    // Scenario 22: Flagship Exporters Verification (ASS & Markdown)
    // --------------------------------------------------------
    await runCheck('22. Flagship exporters (ASS & Markdown): UI buttons + format/color/notes validation', async () => {
      // Verify UI export menu exposes sf-export-ass & sf-export-md in TranscriptSidebar
      const sidebar = await openSidebar(ytPage);
      const exportTrigger = sidebar
        .locator('[data-testid="sf-sidebar-export"], button:has-text("导出")')
        .first();
      if ((await exportTrigger.count()) > 0 && (await exportTrigger.isVisible().catch(() => false))) {
        await exportTrigger.click();
        await ytPage.waitForTimeout(200);
      }
      const assBtn = ytPage.locator('[data-testid="sf-export-ass"]').first();
      const mdBtn = ytPage.locator('[data-testid="sf-export-md"]').first();
      assert((await assBtn.count()) > 0, 'Missing [data-testid="sf-export-ass"] export option in UI');
      assert((await mdBtn.count()) > 0, 'Missing [data-testid="sf-export-md"] export option in UI');
      await closeSidebarIfOpen(ytPage);

      // Fetch active track from cache and export both ASS & Markdown via EXPORT_TRACK
      const cacheList = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
      const ytTrack =
        cacheList.data.find((t) => t.videoKey === 'youtube:demo123:main' && t.segmentMode === 'llm') ||
        cacheList.data.find((t) => t.videoKey === 'youtube:demo123:main');
      assert(ytTrack, 'youtube:demo123:main track missing in LIST_CACHE');

      const assRes = await sendBgMessage(extHelperPage, {
        type: 'EXPORT_TRACK',
        baseKey: ytTrack.baseKey,
        format: 'ass',
        content: 'bilingual-trans-top',
      });
      assert(assRes?.ok && assRes.data?.content, `EXPORT_TRACK ass failed: ${JSON.stringify(assRes)}`);
      const assText = assRes.data.content;
      assert(assRes.data.filename.endsWith('.ass'), `Expected .ass filename, got ${assRes.data.filename}`);
      assert(assText.includes('[Script Info]'), 'ASS missing [Script Info]');
      assert(/PlayResX:\s*1920/.test(assText) && /PlayResY:\s*1080/.test(assText), 'ASS missing 1920x1080 PlayRes');
      assert(assText.includes('[V4+ Styles]'), 'ASS missing [V4+ Styles]');
      assert(assText.includes('Dialogue:'), 'ASS missing Dialogue: events');
      assert(/&H[0-9A-Fa-f]{8}/.test(assText), 'ASS missing valid &HAABBGGRR color code');
      assert(assText.includes('【用户精修译文】'), 'ASS export did not reflect user-edited cue translation');

      const mdRes = await sendBgMessage(extHelperPage, {
        type: 'EXPORT_TRACK',
        baseKey: ytTrack.baseKey,
        format: 'md',
        content: 'bilingual-trans-top',
      });
      assert(mdRes?.ok && mdRes.data?.content, `EXPORT_TRACK md failed: ${JSON.stringify(mdRes)}`);
      const mdText = mdRes.data.content;
      assert(mdRes.data.filename.endsWith('.md'), `Expected .md filename, got ${mdRes.data.filename}`);
      assert(/^#\s+.+/m.test(mdText), 'Markdown export missing H1 title');
      assert(/开场|要点|TL;DR|章节/i.test(mdText), 'Markdown export missing summary/chapters section');
      assert(/subtitle|SubFlow|术语/i.test(mdText), 'Markdown export missing glossary section');
      assert(
        /\d{2}:\d{2}/.test(mdText) && mdText.includes('【用户精修译文】') && /Welcome back/i.test(mdText),
        'Markdown export missing timestamped bilingual transcript body',
      );

      return `ass=${assText.length}B (&HAABBGGRR ok), md=${mdText.length}B (title+summary+glossary+cues ok)`;
    });

    // --------------------------------------------------------
    // Scenario 5b: YouTube SPA switch -> demo456 clears stale subtitles
    // --------------------------------------------------------
    await runCheck('5b. YouTube SPA switch -> demo456 clears stale subtitles & restores pill', async () => {
      await ytPage.locator('#btn-spa-next').click();
      await waitForCondition(() => ytPage.url().includes('demo456'), {
        timeoutMs: 5000,
        label: 'SPA URL change to demo456',
      });
      await ytPage.waitForTimeout(1200);
      await seekVideo(ytPage, '#yt-video', 2.0);
      await ytPage.waitForTimeout(300);
      const afterSpa = await getSubtitleOverlayText(ytPage);
      assert(
        !/欢迎回到|用户精修译文|Welcome back/i.test(afterSpa.full),
        `Stale subtitle leaked after SPA switch to demo456! text="${afterSpa.full}"`,
      );
      const spaPillVisible = await ytPage.locator(ytPillSelector).first().isVisible().catch(() => false);
      assert(spaPillVisible, 'Expected idle no-subtitle pill to reappear on demo456 after SPA navigation');
      assert(ytErrors.pageErrors.length === 0, `YouTube pageerror(s): ${ytErrors.pageErrors.join(' | ')}`);
      await ytPage.close();
      return 'spaCleared=true, idlePill=visible, 0 pageerror';
    });

    // --------------------------------------------------------
    // Scenario 6: Bilibili mock page
    // --------------------------------------------------------
    await runCheck('6. Bilibili mock: detect ai_subtitle & generate bilingual subtitles', async () => {
      const biliPage = await context.newPage();
      const biliErrors = attachErrorCollector(biliPage);
      try {
        await biliPage.goto(`${mock.origin}/bilibili?bvid=BV1demo&p=1`, {
          waitUntil: 'domcontentloaded',
        });
        await biliPage.waitForSelector('.bpx-player-container', { timeout: 10000 });
        await waitForCondition(
          async () => {
            const st = await biliPage.locator('#bili-status').innerText();
            return st.includes('ai_subtitle loaded');
          },
          { timeoutMs: 8000, label: 'Bilibili mock wbi/v2 + ai_subtitle fetch' },
        );
        await biliPage.waitForTimeout(600);
        await seekVideo(biliPage, '#bili-video', 1.5);

        const pill = biliPage.locator('[data-testid="sf-trigger-pill"]').first();
        if (await pill.isVisible().catch(() => false)) {
          await pill.click();
        } else {
          const ctrl = await firstVisibleLocator(biliPage, ['[data-testid="sf-control-btn"]'], 4000);
          assert(ctrl, 'Neither TriggerPill nor ControlBarButton visible on Bilibili mock');
          await ctrl.click();
        }

        const overlay = await waitForCondition(
          async () => {
            await seekVideo(biliPage, '#bili-video', 1.5);
            const info = await getSubtitleOverlayText(biliPage);
            const hasZh = /[\u4e00-\u9fff]{3,}/.test(info.translated || info.full);
            const hasEn = /Hello everyone|Bilibili/i.test(info.original || info.full);
            return hasZh && hasEn ? info : null;
          },
          { timeoutMs: 20000, intervalMs: 250, label: 'Bilibili bilingual subtitle' },
        );

        const nativeHidden = await biliPage.evaluate(() => {
          const el = document.querySelector('.bpx-player-subtitle-wrap');
          if (!el) return { exists: false };
          const st = getComputedStyle(el);
          return { exists: true, hidden: st.opacity === '0' || st.visibility === 'hidden' };
        });
        assert(
          nativeHidden.exists && nativeHidden.hidden,
          `Bilibili native subtitle not hidden non-destructively: ${JSON.stringify(nativeHidden)}`,
        );

        await assertOverlayGeometry(biliPage, '.bpx-player-video-area', ['sf-subtitle-box']);
        await saveShot(biliPage, '06-bilibili-bilingual.png', 'Bilibili AI subtitle bilingual rendering');
        assert(biliErrors.pageErrors.length === 0, `Bilibili pageerror: ${biliErrors.pageErrors.join(' | ')}`);
        return `zh="${overlay.translated.slice(0, 20)}", nativeHidden=true`;
      } finally {
        await biliPage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 7: HTML5 no-subtitle (+ tiny decorative video exclusion + permission bubble)
    // --------------------------------------------------------
    await runCheck('7. HTML5 no-sub: ignore 160x90 video, no auto-ASR, permission bubble', async () => {
      const html5Page = await context.newPage();
      const html5Errors = attachErrorCollector(html5Page);
      try {
        const asrHttpBefore = mock.stats.asrHttpCalls;
        const asrWsBefore = mock.stats.asrWsConnections;

        await html5Page.goto(`${mock.origin}/html5-nosub`, { waitUntil: 'domcontentloaded' });
        await html5Page.waitForSelector('#main-video', { timeout: 10000 });
        await html5Page.waitForTimeout(1200);

        assert(
          mock.stats.asrHttpCalls === asrHttpBefore && mock.stats.asrWsConnections === asrWsBefore,
          `Unexpected automatic ASR request on no-subtitle video! http=+${mock.stats.asrHttpCalls - asrHttpBefore}, ws=+${mock.stats.asrWsConnections - asrWsBefore}`,
        );

        const pills = html5Page.locator('[data-testid="sf-trigger-pill"]');
        await pills.first().waitFor({ state: 'visible', timeout: 8000 });
        const pillCount = await pills.count();
        assert(pillCount === 1, `Expected exactly 1 trigger pill (main video only), found ${pillCount}`);

        const tinyInjected = await html5Page.evaluate(() => {
          const tiny = document.querySelector('#tiny-wrapper');
          if (!tiny) return false;
          return Boolean(
            tiny.querySelector('[data-subflow-host], subflow-player-overlay, [data-wxt-shadow-root]'),
          );
        });
        assert(!tinyInjected, 'Decorative 160x90 video was erroneously injected with SubFlow host!');

        await pills.first().click();
        const bubble = html5Page.locator('[data-testid="sf-permission-bubble"]').first();
        await bubble.waitFor({ state: 'visible', timeout: 6000 });
        const bubbleText = await bubble.innerText();
        assert(
          /SubFlow|授权|Alt\s*\+\s*Shift\s*\+\s*S|图标/i.test(bubbleText),
          `PermissionBubble missing guidance text: "${bubbleText}"`,
        );

        await assertOverlayGeometry(html5Page, '#main-wrapper', ['sf-trigger-pill', 'sf-permission-bubble']);
        await saveShot(html5Page, '07-html5-permission-bubble.png', 'HTML5 no-sub permission guidance bubble');
        assert(html5Errors.pageErrors.length === 0, `HTML5 pageerror: ${html5Errors.pageErrors.join(' | ')}`);
        return `pills=1, tinyInjected=false, autoAsr=0, bubble="${bubbleText.slice(0, 28).replace(/\s+/g, ' ')}"`;
      } finally {
        await html5Page.close().catch(() => {});
      }
    });

    await runCheck('7b. HTML5 WebVTT page loads with 0 pageerror', async () => {
      const vttPage = await context.newPage();
      const vttErrors = attachErrorCollector(vttPage);
      await vttPage.goto(`${mock.origin}/html5-vtt`, { waitUntil: 'domcontentloaded' });
      await vttPage.waitForSelector('#vtt-video', { timeout: 8000 });
      await vttPage.waitForTimeout(800);
      assert(vttErrors.pageErrors.length === 0, `VTT pageerror: ${vttErrors.pageErrors.join(' | ')}`);
      await vttPage.close();
      return 'ok';
    });

    // --------------------------------------------------------
    // Scenario 23: X / Twitter Adapter (/x-feed) — HLS VTT Capture + 380x214 Compact Mini Pill
    // --------------------------------------------------------
    await runCheck('23. X / Twitter (/x-feed): HLS .m3u8/.vtt bilingual subtitles & 380x214 compact pill', async () => {
      const xPage = await context.newPage();
      const xErrors = attachErrorCollector(xPage);

      const m3u8Before = mock.stats.xHlsM3u8Calls;
      const vttBefore = mock.stats.xHlsVttCalls;

      await xPage.goto(`${mock.origin}/i/status/1900123456`, { waitUntil: 'domcontentloaded' });
      await xPage.waitForSelector('#x-detail-player', { timeout: 10000 });
      await xPage.waitForSelector('#x-narrow-player', { timeout: 10000 });

      await waitForCondition(
        () => mock.stats.xHlsM3u8Calls > m3u8Before && mock.stats.xHlsVttCalls > vttBefore,
        { timeoutMs: 8000, label: 'X HLS .m3u8 + .vtt subtitle stream fetch' },
      );
      await xPage.waitForTimeout(600);
      await seekVideo(xPage, '#x-main-video', 1.5);

      const xPill = xPage.locator('[data-testid="sf-trigger-pill"]').first();
      if (await xPill.isVisible().catch(() => false)) {
        await xPill.click();
      } else {
        const xCtrl = await firstVisibleLocator(
          xPage,
          ['[data-testid="sf-control-btn"]', '[data-testid="sf-floating-anchor"]'],
          4000,
        );
        assert(xCtrl, 'No SubFlow trigger pill or control button mounted on /x-feed detail player');
        await xCtrl.click();
      }

      const xOverlay = await waitForCondition(
        async () => {
          await seekVideo(xPage, '#x-main-video', 1.5);
          const info = await getSubtitleOverlayText(xPage);
          const hasZh = /[\u4e00-\u9fff]{3,}/.test(info.translated || info.full);
          const hasEn = /Breaking news/i.test(info.original || info.full);
          return hasZh && hasEn ? info : null;
        },
        { timeoutMs: 20000, intervalMs: 250, label: 'X HLS bilingual subtitle overlay' },
      );

      const xNativeHidden = await xPage.evaluate(() => {
        const el = document.querySelector('[data-testid="videoCaptions"]');
        if (!el) return { exists: false };
        const st = getComputedStyle(el);
        return { exists: true, hidden: st.opacity === '0' || st.visibility === 'hidden' };
      });
      assert(
        xNativeHidden.exists && xNativeHidden.hidden,
        `X native videoCaptions should be non-destructively hidden: ${JSON.stringify(xNativeHidden)}`,
      );

      await assertOverlayGeometry(xPage, '#x-detail-player', ['sf-subtitle-box']);
      await saveShot(xPage, '13-x-twitter-adapter.png', 'X Twitter adapter with HLS bilingual subtitles');

      // Now verify 380x214 (< 460px) narrow feed card compact mini-capsule idle & hover expansion (distinct tweet status ID!)
      await xPage.goto(`${mock.origin}/i/status/1900987654?mode=narrow`, {
        waitUntil: 'domcontentloaded',
      });
      await xPage.waitForSelector('#x-narrow-player', { timeout: 10000 });
      const miniPill = xPage.locator('[data-testid="sf-trigger-pill"]').first();
      await miniPill.waitFor({ state: 'visible', timeout: 8000 });

      const idleGeo = await xPage.evaluate(() => {
        const player = document.querySelector('#x-narrow-player');
        const pRect = player.getBoundingClientRect();
        const findOne = (root, sel) => {
          const d = root.querySelector(sel);
          if (d) return d;
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
              const inner = findOne(el.shadowRoot, sel);
              if (inner) return inner;
            }
          }
          return null;
        };
        const pill = findOne(document, '[data-testid="sf-trigger-pill"]');
        const r = pill.getBoundingClientRect();
        return {
          playerW: Math.round(pRect.width),
          playerH: Math.round(pRect.height),
          pillW: Math.round(r.width),
          pillH: Math.round(r.height),
          inside:
            r.left >= pRect.left - 2 &&
            r.right <= pRect.right + 2 &&
            r.top >= pRect.top - 2 &&
            r.bottom <= pRect.bottom + 2,
        };
      });

      assert(idleGeo.playerW === 380 && idleGeo.playerH === 214, `Expected 380x214 narrow player, got ${idleGeo.playerW}x${idleGeo.playerH}`);
      assert(idleGeo.inside, `Narrow card pill overflowed 380x214 container: ${JSON.stringify(idleGeo)}`);
      assert(
        idleGeo.pillW <= 56 && idleGeo.pillH <= 56,
        `Expected compact mini capsule (~32x32px, <=56px) on 380px narrow card in idle state, got ${idleGeo.pillW}x${idleGeo.pillH}px`,
      );

      // Hover mini pill -> should smoothly expand while staying inside 380x214 bounds
      await miniPill.hover();
      await xPage.waitForTimeout(300);
      const hoverGeo = await xPage.evaluate(() => {
        const player = document.querySelector('#x-narrow-player');
        const pRect = player.getBoundingClientRect();
        const findOne = (root, sel) => {
          const d = root.querySelector(sel);
          if (d) return d;
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
              const inner = findOne(el.shadowRoot, sel);
              if (inner) return inner;
            }
          }
          return null;
        };
        const pill = findOne(document, '[data-testid="sf-trigger-pill"]');
        const r = pill.getBoundingClientRect();
        return {
          pillW: Math.round(r.width),
          text: pill.textContent?.trim() || '',
          inside:
            r.left >= pRect.left - 2 &&
            r.right <= pRect.right + 2 &&
            r.top >= pRect.top - 2 &&
            r.bottom <= pRect.bottom + 2,
        };
      });
      assert(hoverGeo.inside, `Expanded hover pill overflowed 380x214 narrow card: ${JSON.stringify(hoverGeo)}`);
      assert(
        hoverGeo.pillW > idleGeo.pillW + 30 && /AI/.test(hoverGeo.text),
        `Expected mini pill to expand on hover with label, got width ${idleGeo.pillW}->${hoverGeo.pillW}, text="${hoverGeo.text}"`,
      );

      await assertOverlayGeometry(xPage, '#x-narrow-player', ['sf-trigger-pill']);
      assert(xErrors.pageErrors.length === 0, `X adapter pageerror: ${xErrors.pageErrors.join(' | ')}`);
      await xPage.close();
      return `hlsZh="${xOverlay.translated.slice(0, 16)}", narrowMini=${idleGeo.pillW}x${idleGeo.pillH}px->hover=${hoverGeo.pillW}px`;
    });

    // --------------------------------------------------------
    // Scenario 24a & 24b: Standalone Local Video & Subtitle Studio (studio.html)
    // --------------------------------------------------------
    const studioPage = await context.newPage();
    const studioErrors = attachErrorCollector(studioPage);

    await runCheck('24a. Standalone Studio (studio.html?demo=1): zero-key interactive sandbox demo', async () => {
      const llmBeforeDemo = mock.stats.llmCalls;
      const asrBeforeDemo = mock.stats.asrHttpCalls;

      await studioPage.goto(`chrome-extension://${extensionId}/studio.html?demo=1`, {
        waitUntil: 'domcontentloaded',
      });
      await studioPage.waitForSelector('body', { timeout: 10000 });

      // Wait for bilingual demo subtitles and workspace cues to render out-of-the-box with 0 API calls
      const demoLoaded = await waitForCondition(
        async () => {
          const bodyText = await studioPage.locator('body').innerText().catch(() => '');
          const hasVideo = (await studioPage.locator('video, canvas').count()) >= 1;
          const hasBilingual = /[\u4e00-\u9fff]{4,}/.test(bodyText) && /[A-Za-z]{4,}/.test(bodyText);
          const hasExport =
            (await studioPage
              .locator('[data-testid="sf-studio-export-ass"], [data-testid="sf-export-ass"], button:has-text("ASS")')
              .count()) >= 1;
          return hasVideo && hasBilingual && hasExport ? bodyText.length : null;
        },
        { timeoutMs: 10000, label: 'Studio zero-key demo bilingual cues & player' },
      );

      assert(
        mock.stats.llmCalls === llmBeforeDemo && mock.stats.asrHttpCalls === asrBeforeDemo,
        `Zero-key sandbox demo unexpectedly made external API calls! llm=+${mock.stats.llmCalls - llmBeforeDemo}, asr=+${mock.stats.asrHttpCalls - asrBeforeDemo}`,
      );
      assert(studioErrors.pageErrors.length === 0, `Studio demo pageerror: ${studioErrors.pageErrors.join(' | ')}`);

      await studioPage.waitForTimeout(350);
      await saveShot(
        studioPage,
        '14-studio-sandbox-demo.png',
        'Local video studio zero key interactive demo',
      );
      return `demoChars=${demoLoaded}, apiCalls=0, 0 pageerror`;
    });

    await runCheck('24b. Standalone Studio local WAV upload: Web Audio decode -> VAD -> ASR -> LLM -> IDB cache hit', async () => {
      // Configure active ASR to HTTP batch Whisper (groq-whisper-turbo -> mock /v1/audio/transcriptions) for Studio batch pipeline
      const curSettings = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(curSettings?.ok, 'GET_SETTINGS failed');
      const nextAsrProfiles = curSettings.data.asr.profiles.map((p) =>
        p.id === 'groq-whisper-turbo'
          ? {
              ...p,
              baseUrl: `${mock.origin}/v1`,
              apiKey: 'mock-asr-token-123',
              model: 'whisper-large-v3-turbo',
            }
          : p,
      );
      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: {
          asr: {
            activeProfileId: 'groq-whisper-turbo',
            profiles: nextAsrProfiles,
          },
        },
      });

      await studioPage.goto(`chrome-extension://${extensionId}/studio.html`, {
        waitUntil: 'domcontentloaded',
      });
      await studioPage.waitForSelector('[data-testid="sf-studio-file-input"]', {
        state: 'attached',
        timeout: 8000,
      });

      const speechWav = createSpeechSineWavBuffer({ durationSec: 1.8, sampleRate: 16000, freqHz: 440 });
      const asrBefore = mock.stats.asrHttpCalls;
      const llmBefore = mock.stats.llmCalls;

      await studioPage.locator('[data-testid="sf-studio-file-input"]').setInputFiles({
        name: 'synthetic-speech-16k.wav',
        mimeType: 'audio/wav',
        buffer: speechWav,
      });

      // If Studio shows an explicit Start/Transcribe button instead of auto-starting on file selection, click it
      await studioPage.waitForTimeout(600);
      if (mock.stats.asrHttpCalls === asrBefore) {
        const startBtn = studioPage
          .locator(
            '[data-testid="sf-studio-start"], [data-testid="sf-studio-run"], button:has-text("开始生成"), button:has-text("生成双语字幕"), button:has-text("开始识别")',
          )
          .first();
        if ((await startBtn.count()) > 0 && (await startBtn.isVisible().catch(() => false))) {
          await startBtn.click();
        }
      }

      await waitForCondition(
        () => mock.stats.asrHttpCalls > asrBefore,
        { timeoutMs: 15000, label: 'Studio TRANSCRIBE_AUDIO_BLOB -> HTTP ASR call' },
      );
      await waitForCondition(
        () => mock.stats.llmCalls > llmBefore,
        { timeoutMs: 15000, label: 'Studio RUN_TEXT_PIPELINE -> LLM segment/translate calls' },
      );

      await waitForCondition(
        async () => {
          const txt = await studioPage.locator('body').innerText().catch(() => '');
          return txt.includes('欢迎来到 SubFlow 本地工作台双语字幕测试') &&
            /Welcome back to SubFlow local studio/i.test(txt)
            ? true
            : null;
        },
        { timeoutMs: 15000, label: 'Studio rendered bilingual cues from 16kHz WAV pipeline' },
      );

      const firstRunAsrDelta = mock.stats.asrHttpCalls - asrBefore;
      const firstRunLlmDelta = mock.stats.llmCalls - llmBefore;

      // Re-upload the EXACT SAME WAV file after reload -> must hit local:{hash}:main IndexedDB cache with 0 new ASR/LLM calls!
      await studioPage.reload({ waitUntil: 'domcontentloaded' });
      await studioPage.waitForSelector('[data-testid="sf-studio-file-input"]', {
        state: 'attached',
        timeout: 8000,
      });
      const asrBefore2 = mock.stats.asrHttpCalls;
      const llmBefore2 = mock.stats.llmCalls;

      await studioPage.locator('[data-testid="sf-studio-file-input"]').setInputFiles({
        name: 'synthetic-speech-16k.wav',
        mimeType: 'audio/wav',
        buffer: speechWav,
      });

      await waitForCondition(
        async () => {
          const txt = await studioPage.locator('body').innerText().catch(() => '');
          return txt.includes('欢迎来到 SubFlow 本地工作台双语字幕测试') ? true : null;
        },
        { timeoutMs: 8000, label: 'Studio instant IndexedDB cache hit on identical local WAV' },
      );

      assert(
        mock.stats.asrHttpCalls === asrBefore2 && mock.stats.llmCalls === llmBefore2,
        `Expected 0 new ASR/LLM calls on cached local file, got asr=+${mock.stats.asrHttpCalls - asrBefore2}, llm=+${mock.stats.llmCalls - llmBefore2}`,
      );
      assert(studioErrors.pageErrors.length === 0, `Studio upload pageerror: ${studioErrors.pageErrors.join(' | ')}`);
      await studioPage.close();
      return `wav=57644B, asrCalls=+${firstRunAsrDelta}, llmCalls=+${firstRunLlmDelta}, reuploadCacheHit=true (0 API calls)`;
    });

    // --------------------------------------------------------
    // Scenario 8 & 15b: Popup page (status card, P3 provider row layout + 本地视频工作台 button)
    // --------------------------------------------------------
    await runCheck('8 & 15b. Popup page: dark cinema card, no ugly provider truncation & 本地视频工作台 button', async () => {
      const popupPage = await context.newPage();
      const popErrors = attachErrorCollector(popupPage);
      await popupPage.goto(`chrome-extension://${extensionId}/popup.html`, {
        waitUntil: 'domcontentloaded',
      });
      await popupPage.locator('[data-testid="sf-popup-root"]').waitFor({ state: 'visible', timeout: 5000 });
      await popupPage.locator('[data-testid="sf-popup-status-card"]').waitFor({ state: 'visible', timeout: 5000 });
      await popupPage.waitForTimeout(300);

      const studioBtn = popupPage.locator('[data-testid="sf-popup-open-studio"]').first();
      await studioBtn.waitFor({ state: 'visible', timeout: 4000 });
      const studioBtnText = (await studioBtn.innerText()).trim();
      assert(
        /工作台|Studio/i.test(studioBtnText),
        `Expected Popup studio button to mention 本地视频工作台, got "${studioBtnText}"`,
      );

      // Verify Round 2 P3 fix: no horizontal overflow and provider status labels have full text or title tooltips without awkward 1-char clipping
      const layoutAudit = await popupPage.evaluate(() => {
        const root = document.querySelector('[data-testid="sf-popup-root"]');
        const rootRect = root ? root.getBoundingClientRect() : { width: 0, height: 0 };
        const horizOverflow = document.documentElement.scrollWidth > window.innerWidth + 2;
        const truncatedWithoutTitle = [];
        for (const span of document.querySelectorAll('[data-testid="sf-popup-root"] span')) {
          if (span.clientWidth > 0 && span.scrollWidth > span.clientWidth + 2) {
            const hasTitle = Boolean(span.getAttribute('title') || span.closest('[title]'));
            // Single-character clipping (e.g. only 1-14px overflow) was the P3 issue
            const deltaPx = span.scrollWidth - span.clientWidth;
            if (!hasTitle || deltaPx <= 16) {
              truncatedWithoutTitle.push({
                text: span.textContent?.trim(),
                clientW: span.clientWidth,
                scrollW: span.scrollWidth,
                hasTitle,
              });
            }
          }
        }
        return { rootW: Math.round(rootRect.width), rootH: Math.round(rootRect.height), horizOverflow, truncatedWithoutTitle };
      });
      assert(!layoutAudit.horizOverflow, 'Popup has horizontal scrollbar overflow');
      assert(
        layoutAudit.truncatedWithoutTitle.length === 0,
        `Popup provider/footer text awkwardly truncated: ${JSON.stringify(layoutAudit.truncatedWithoutTitle)}`,
      );

      const text = await popupPage.locator('body').innerText();
      assert(text.includes('SubFlow'), `Popup missing brand name SubFlow`);
      await saveShot(popupPage, '08-popup.png', 'Extension popup status card and studio button');
      assert(popErrors.pageErrors.length === 0, `Popup pageerror: ${popErrors.pageErrors.join(' | ')}`);
      await popupPage.close();
      return `studioBtn="${studioBtnText}", popup=${layoutAudit.rootW}x${layoutAudit.rootH}px, 0 truncation`;
    });

    // --------------------------------------------------------
    // Scenario 25: Options Telemetry & Cost Dashboard (sf-telemetry-card)
    // --------------------------------------------------------
    await runCheck('25. Options Telemetry Dashboard (sf-telemetry-card): tokens, cache hits & non-zero cost', async () => {
      await optionsPage.bringToFront();
      await optionsPage.goto(`chrome-extension://${extensionId}/options.html`, {
        waitUntil: 'domcontentloaded',
      });
      const cacheTab = optionsPage.locator('[data-testid="sf-opt-tab-cache"]').first();
      await cacheTab.waitFor({ state: 'visible', timeout: 6000 });
      await cacheTab.click();

      const telemetryCard = optionsPage.locator('[data-testid="sf-telemetry-card"]').first();
      await telemetryCard.waitFor({ state: 'visible', timeout: 6000 });
      await optionsPage.waitForTimeout(350);

      const telResp = await sendBgMessage(optionsPage, { type: 'GET_TELEMETRY' });
      assert(telResp?.ok && telResp.data, `GET_TELEMETRY failed: ${JSON.stringify(telResp)}`);
      const tel = telResp.data;
      assert(
        tel.totalLlmInputTokens > 0 && tel.totalLlmOutputTokens > 0,
        `Expected non-zero LLM tokens in telemetry, got in=${tel.totalLlmInputTokens}, out=${tel.totalLlmOutputTokens}`,
      );
      assert(
        tel.cacheHits >= 1,
        `Expected telemetry.cacheHits >= 1 after YouTube & Studio cache hits, got ${tel.cacheHits}`,
      );
      assert(
        tel.estimatedCostUsd > 0,
        `Expected telemetry.estimatedCostUsd > 0, got ${tel.estimatedCostUsd}`,
      );

      const cardText = await telemetryCard.innerText();
      assert(
        /\$|USD|成本|花费/i.test(cardText) && /Token/i.test(cardText),
        `Telemetry card UI missing token or cost display: "${cardText.slice(0, 200)}"`,
      );

      await optionsPage.evaluate(() => window.scrollTo(0, 0));
      await optionsPage.waitForTimeout(250);
      await saveShot(
        optionsPage,
        '15-options-telemetry-cache.png',
        'Options usage telemetry cost and cache dashboard',
      );
      assert(optErrors.pageErrors.length === 0, `Options telemetry pageerror: ${optErrors.pageErrors.join(' | ')}`);
      return `inTok=${tel.totalLlmInputTokens}, outTok=${tel.totalLlmOutputTokens}, cachedTok=${tel.totalLlmCachedTokens}, cacheHits=${tel.cacheHits}, cost=$${tel.estimatedCostUsd.toFixed(5)}`;
    });

    // --------------------------------------------------------
    // Scenario 28: 40-Min Long Video (3,200+ words) + 320ms Real LLM Delay + <think> Pollution
    //   -> Mid-Video 12:00 (720s) First-Screen Chinese Subtitle < 2,800ms, partial_ready Cancel & Full Ready
    // --------------------------------------------------------
    await runCheck('28. Long 40m video (3,367 words) + 320ms LLM + <think>: 12:00 TTFS < 2.8s & partial cancel', async () => {
      mock.resetChaos();
      mock.resetStats();

      // Ensure active LLM is custom-llm pointing at mock /v1 with LLM segmentation + zh-CN translation enabled
      const curSet = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(curSet?.ok, 'GET_SETTINGS failed before Check 28');
      const ensuredProfiles = curSet.data.llm.profiles.map((p) =>
        p.id === 'custom-llm'
          ? { ...p, baseUrl: `${mock.origin}/v1`, apiKey: 'mock-llm-token-valid-123', model: 'mock-llm-1' }
          : p,
      );
      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: {
          llm: { activeProfileId: 'custom-llm', fallbackProfileId: '', profiles: ensuredProfiles },
          segmentation: { enabled: true, mode: 'llm' },
          translation: { enabled: true, targetLang: 'zh-CN' },
          display: { visible: true, preset: 'bluray', mode: 'bilingual-trans-top' },
        },
      });
      await sendBgMessage(extHelperPage, {
        type: 'DELETE_CACHE_VIDEO',
        videoKey: 'youtube:long40m:main',
      });

      const longPage = await context.newPage();
      const longErrors = attachErrorCollector(longPage);
      try {
        await longPage.goto(`${mock.origin}/youtube?v=long40m`, { waitUntil: 'domcontentloaded' });
        await longPage.waitForSelector('#movie_player', { timeout: 10000 });

        await waitForCondition(() => mock.stats.timedtextCalls >= 1, {
          timeoutMs: 8000,
          label: 'long40m timedtext json3 fetch (3,367 words)',
        });
        assert(
          mock.long40mJson3.wordCount >= 3200,
          `Expected >= 3,200 words in long40m fixture, got ${mock.long40mJson3.wordCount}`,
        );

        const pill = longPage.locator('[data-testid="sf-trigger-pill"]').first();
        await pill.waitFor({ state: 'visible', timeout: 8000 });
        await longPage.waitForTimeout(350);

        // Drag playhead to mid-video 12:00 (720 seconds) BEFORE clicking Request AI Subtitle
        await seekVideo(longPage, '#yt-video', 720);
        const curSec = await longPage.evaluate(() => document.querySelector('#yt-video')?.currentTime ?? 0);
        assert(
          Math.abs(curSec - 720) < 1.5,
          `Expected #yt-video to seek to 720s (12:00), got ${curSec.toFixed(2)}s`,
        );
        // Allow TIMELINE_SYNC (720,000ms) to settle in background orchestrator before starting clock
        await longPage.waitForTimeout(220);

        const clickStart = performance.now();
        await pill.click();

        // Hard benchmark: 12:00 Chinese translation must appear on screen in < 2,800ms (with 320ms/call + <think>)
        let ttfsMs = -1;
        const firstScreen = await waitForCondition(
          async () => {
            const info = await getSubtitleOverlayText(longPage);
            const hasCleanZh = /[\u4e00-\u9fff]{4,}/.test(info.translated);
            if (hasCleanZh) {
              ttfsMs = Math.round(performance.now() - clickStart);
              return info;
            }
            return null;
          },
          { timeoutMs: 6000, intervalMs: 35, label: '12:00 playhead first-screen Chinese translation' },
        );

        assert(
          ttfsMs > 0 && ttfsMs < 2800,
          `12:00 playhead TTFS missed < 2,800ms budget! Actual TTFS=${ttfsMs}ms (translated="${firstScreen.translated}")`,
        );
        assert(
          !/<think/i.test(firstScreen.full) &&
            !/<think/i.test(firstScreen.translated) &&
            !/<think/i.test(firstScreen.original) &&
            !/Analyzing syntax/i.test(firstScreen.full),
          `<think> reasoning block leaked onto player screen! overlay=${JSON.stringify(firstScreen)}`,
        );
        assert(
          mock.stats.thinkInjectedCalls >= 2,
          `Expected mock server to inject <think> + 320ms delay on Sprint Chunk LLM calls, got thinkInjectedCalls=${mock.stats.thinkInjectedCalls}`,
        );

        // Verify partial_ready hover on sf-trigger-pill exposes sf-trigger-cancel stop button + live Tooltip
        const partialPill = longPage.locator('[data-testid="sf-trigger-pill"]').first();
        await partialPill.waitFor({ state: 'visible', timeout: 3000 });
        const pillPhase = await partialPill.getAttribute('data-phase');
        assert(
          pillPhase === 'partial_ready',
          `Expected pill data-phase="partial_ready" right after Sprint Chunk TTFS, got "${pillPhase}"`,
        );

        await partialPill.hover();
        await longPage.waitForTimeout(180);

        const cancelBtn = longPage.locator('[data-testid="sf-trigger-cancel"]').first();
        const cancelVisible = await cancelBtn.isVisible().catch(() => false);
        assert(
          cancelVisible,
          'Expected [data-testid="sf-trigger-cancel"] stop button to be visible when hovering partial_ready pill!',
        );

        const partialTooltip = await longPage.evaluate(() => {
          const findAll = (root, sel) => {
            const out = [...root.querySelectorAll(sel)];
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) out.push(...findAll(el.shadowRoot, sel));
            }
            return out;
          };
          const nodes = findAll(document, '[data-testid="sf-trigger-tooltip"], [role="tooltip"]');
          return nodes
            .filter((el) => {
              const st = getComputedStyle(el);
              return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity) > 0;
            })
            .map((e) => e.textContent?.trim() || '')
            .filter(Boolean)
            .join(' | ');
        });
        assert(
          partialTooltip.length >= 6 && /字幕|翻译|生成|停止|后台|进度/.test(partialTooltip),
          `Expected informative Tooltip on hovered partial_ready pill, got: "${partialTooltip}"`,
        );

        await assertOverlayGeometry(longPage, '#movie_player', [
          'sf-subtitle-box',
          'sf-trigger-pill',
          'sf-trigger-tooltip',
        ]);
        await saveShot(
          longPage,
          '16-long40m-ttfs-partial-cancel.png',
          `40m video 12:00 instant Chinese subtitle (TTFS ${ttfsMs}ms) and partial_ready cancellable pill`,
        );

        // Move pointer away and wait for full 40-minute concurrent pipeline to reach uiPhase === 'ready'
        await longPage.mouse.move(20, 20);
        await waitForCondition(
          async () => {
            const pillStillVis = await partialPill.isVisible().catch(() => false);
            if (pillStillVis) return null;
            const ctrlVis = await longPage
              .locator('[data-testid="sf-control-btn"]')
              .first()
              .isVisible()
              .catch(() => false);
            return ctrlVis ? true : null;
          },
          { timeoutMs: 38000, intervalMs: 250, label: 'long40m full 40-minute concurrent completion (uiPhase=ready)' },
        );
        const fullElapsedMs = Math.round(performance.now() - clickStart);

        // Re-verify clean subtitle at 12:00 and zero <think> across all persisted 40m cues
        await seekVideo(longPage, '#yt-video', 720);
        await longPage.waitForTimeout(150);
        await saveShot(
          longPage,
          '17-long40m-full-ready.png',
          '40m video full ready state with pill dismissed and control bar ready',
        );

        const cacheList = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
        const longTrack = cacheList?.data?.find((t) => t.videoKey === 'youtube:long40m:main' && t.segmentMode !== 'native');
        assert(longTrack, 'youtube:long40m:main segmented track not found in LIST_CACHE after completion');
        const cuesRes = await sendBgMessage(extHelperPage, {
          type: 'GET_TRACK_CUES',
          baseKey: longTrack.baseKey,
        });
        assert(cuesRes?.ok && Array.isArray(cuesRes.data?.cues), 'GET_TRACK_CUES failed for long40m');
        const allCues = cuesRes.data.cues;
        assert(allCues.length >= 400, `Expected >= 400 cues across 40m lecture, got ${allCues.length}`);
        const thinkLeaks = allCues.filter(
          (c) => /<think/i.test(c.text || '') || /<think/i.test(c.translation || '') || /Analyzing syntax/i.test(c.translation || ''),
        );
        assert(thinkLeaks.length === 0, `Found ${thinkLeaks.length} cue(s) polluted with <think> content!`);
        const untranslated = allCues.filter((c) => !/[\u4e00-\u9fff]{2,}/.test(c.translation || ''));
        assert(
          untranslated.length === 0,
          `Expected 100% of ${allCues.length} cues translated, found ${untranslated.length} untranslated`,
        );

        assert(
          longErrors.trustedTypeErrors.length === 0 && longErrors.pageErrors.length === 0,
          `long40m page/TT errors: ${[...longErrors.trustedTypeErrors, ...longErrors.pageErrors].join(' | ')}`,
        );
        return `TTFS=${ttfsMs}ms (<2800ms!), full40m=${fullElapsedMs}ms, cues=${allCues.length}, thinkStripped=${mock.stats.thinkInjectedCalls} calls (0 leaks), partialCancel=visible`;
      } finally {
        await longPage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 29: MV3 Service Worker Keepalive Port (subflow-keepalive-port) & Single-Chunk Hang Self-Healing
    // --------------------------------------------------------
    await runCheck('29. MV3 keepalive port (subflow-keepalive-port) & single-chunk hang timeout -> rule fallback', async () => {
      mock.resetChaos();
      mock.resetStats();
      // 220ms per normal call + hang the 2nd LLM segmentation chunk so total run spans ~15-17s (>14s heartbeat!)
      mock.chaos.overrideDelayMs = 220;
      mock.chaos.overrideThink = true;
      mock.chaos.hangNthSegmentCall = 2;

      await sendBgMessage(extHelperPage, {
        type: 'DELETE_CACHE_VIDEO',
        videoKey: 'youtube:chaos40m:main',
      });

      // Attach passive observer inside live MV3 Service Worker to record real subflow-keepalive-port traffic
      const sw = context.serviceWorkers()[0];
      assert(sw, 'MV3 Service Worker handle not found in Playwright context');
      await sw.evaluate(() => {
        globalThis.__sfKeepaliveSpy = {
          portConnections: 0,
          pingsReceived: 0,
          pingVideoKeys: [],
        };
        if (!globalThis.__sfKeepaliveListenerAttached) {
          globalThis.__sfKeepaliveListenerAttached = true;
          chrome.runtime.onConnect.addListener((port) => {
            if (port.name === 'subflow-keepalive-port' && globalThis.__sfKeepaliveSpy) {
              globalThis.__sfKeepaliveSpy.portConnections++;
              port.onMessage.addListener((msg) => {
                if (msg && msg.type === 'KEEPALIVE_PING' && globalThis.__sfKeepaliveSpy) {
                  globalThis.__sfKeepaliveSpy.pingsReceived++;
                  if (msg.videoKey) {
                    globalThis.__sfKeepaliveSpy.pingVideoKeys.push(msg.videoKey);
                  }
                }
              });
            }
          });
        }
      });

      const chaosPage = await context.newPage();
      const chaosErrors = attachErrorCollector(chaosPage);
      try {
        await chaosPage.goto(`${mock.origin}/youtube?v=chaos40m`, { waitUntil: 'domcontentloaded' });
        await chaosPage.waitForSelector('#movie_player', { timeout: 10000 });
        await waitForCondition(() => mock.stats.timedtextCalls >= 1, {
          timeoutMs: 8000,
          label: 'chaos40m timedtext fetch',
        });

        const pill = chaosPage.locator('[data-testid="sf-trigger-pill"]').first();
        await pill.waitFor({ state: 'visible', timeout: 8000 });
        await seekVideo(chaosPage, '#yt-video', 720);
        await chaosPage.waitForTimeout(200);
        await pill.click();

        // 1. Wait until chunk #2's segmentation request is actively hung on mock server
        await waitForCondition(() => mock.stats.hungSegmentTriggered >= 1, {
          timeoutMs: 10000,
          label: 'upstream hang triggered on 2nd segmentation chunk',
        });

        // 2. Verify Content Script established subflow-keepalive-port AND background replies with KEEPALIVE_PONG
        const liveSpyWhileRunning = await waitForCondition(
          async () => {
            const spy = await sw.evaluate(() => globalThis.__sfKeepaliveSpy);
            return spy && spy.portConnections >= 1 ? spy : null;
          },
          { timeoutMs: 6000, label: 'Content Script subflow-keepalive-port connection' },
        );

        const pongCheck = await extHelperPage.evaluate(async () => {
          const tabs = await chrome.tabs.query({});
          const chaosTab = tabs.find((t) => (t.url || '').includes('chaos40m'));
          return new Promise((resolve, reject) => {
            const port = chrome.runtime.connect({ name: 'subflow-keepalive-port' });
            const timer = setTimeout(() => {
              try {
                port.disconnect();
              } catch {}
              reject(new Error('Timed out waiting for KEEPALIVE_PONG on subflow-keepalive-port'));
            }, 4000);
            port.onMessage.addListener((msg) => {
              if (msg && msg.type === 'KEEPALIVE_PONG') {
                clearTimeout(timer);
                try {
                  port.disconnect();
                } catch {}
                resolve(msg);
              }
            });
            port.postMessage({
              type: 'KEEPALIVE_PING',
              tabId: chaosTab?.id,
              videoKey: 'youtube:chaos40m:main',
            });
          });
        });
        assert(
          pongCheck?.type === 'KEEPALIVE_PONG' && pongCheck?.state,
          `Invalid KEEPALIVE_PONG response: ${JSON.stringify(pongCheck)}`,
        );

        // 3. Wait for hung chunk's hard timeout (~14s) -> 1ms rule-segmentation fallback -> full bilingual ready!
        await waitForCondition(
          async () => {
            const pillVis = await pill.isVisible().catch(() => false);
            if (pillVis) return null;
            const ctrlVis = await chaosPage
              .locator('[data-testid="sf-control-btn"]')
              .first()
              .isVisible()
              .catch(() => false);
            return ctrlVis ? true : null;
          },
          {
            timeoutMs: 42000,
            intervalMs: 300,
            label: 'hung chunk timeout self-healing to uiPhase=ready (never stuck at 14%)',
          },
        );

        assert(
          mock.stats.hungSegmentClientAborted >= 1,
          `Expected client hard-timeout AbortSignal to cancel hung segmentation fetch, got hungSegmentClientAborted=${mock.stats.hungSegmentClientAborted}`,
        );

        const finalSpy = await sw.evaluate(() => globalThis.__sfKeepaliveSpy);
        assert(
          finalSpy.pingsReceived >= 1,
          `Expected >= 1 KEEPALIVE_PING heartbeat during >14s job, got ${JSON.stringify(finalSpy)}`,
        );

        // 4. Verify 100% of the 40-minute video (including the hung chunk!) has clean Chinese translations
        const cacheList = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
        const chaosTrack = cacheList?.data?.find(
          (t) => t.videoKey === 'youtube:chaos40m:main' && t.segmentMode !== 'native',
        );
        assert(chaosTrack, 'youtube:chaos40m:main track missing in LIST_CACHE');
        const cuesRes = await sendBgMessage(extHelperPage, {
          type: 'GET_TRACK_CUES',
          baseKey: chaosTrack.baseKey,
        });
        const cues = cuesRes?.data?.cues ?? [];
        assert(cues.length >= 400, `Expected >= 400 cues after rule-fallback self-healing, got ${cues.length}`);
        const translatedCount = cues.filter((c) => /[\u4e00-\u9fff]{2,}/.test(c.translation || '')).length;
        assert(
          translatedCount === cues.length,
          `Hung chunk failed to translate after rule fallback! translated=${translatedCount}/${cues.length}`,
        );
        assert(chaosErrors.pageErrors.length === 0, `chaos40m pageerror: ${chaosErrors.pageErrors.join(' | ')}`);

        return `keepalivePorts=${liveSpyWhileRunning.portConnections}, pings=${finalSpy.pingsReceived}, pongPhase=${pongCheck.state.jobPhase}, hungAborted=${mock.stats.hungSegmentClientAborted}, cues=${translatedCount}/${cues.length}`;
      } finally {
        mock.resetChaos();
        await chaosPage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 30: Preset Models Health Audit (Static & Runtime)
    //   - DeepSeek default 'deepseek-chat' + legacy 'deepseek-flash' storage migration
    //   - SiliconFlow / Qwen3 automatic enable_thinking: false (+ 400 strip retry)
    //   - OpenAI gpt-5-mini omits illegal temperature: 0.1 and uses max_completion_tokens
    // --------------------------------------------------------
    await runCheck('30. Preset models health: deepseek-chat migration, Qwen3 enable_thinking:false & gpt-5-mini params', async () => {
      mock.resetChaos();

      // 1. Static verification of src/shared/constants.ts
      const constantsPath = path.join(PROJECT_ROOT, 'src', 'shared', 'constants.ts');
      const constantsSrc = stripCommentsPreservingStrings(fs.readFileSync(constantsPath, 'utf8'));
      assert(
        !constantsSrc.includes('deepseek-flash'),
        'src/shared/constants.ts still contains obsolete model name "deepseek-flash"!',
      );
      assert(
        /['"]deepseek-chat['"]/.test(constantsSrc),
        'src/shared/constants.ts missing official default "deepseek-chat" preset model',
      );
      assert(
        /['"]deepseek-ai\/DeepSeek-V3['"]/.test(constantsSrc),
        'src/shared/constants.ts missing fast default "deepseek-ai/DeepSeek-V3" for SiliconFlow',
      );
      assert(
        /['"]gpt-4\.1-mini['"]/.test(constantsSrc),
        'src/shared/constants.ts missing fast non-reasoning default "gpt-4.1-mini" for OpenAI',
      );

      // Snapshot current settings to restore cleanly in finally
      const snapshotResp = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(snapshotResp?.ok, 'GET_SETTINGS snapshot failed');
      const originalSettings = snapshotResp.data;

      try {
        // 2. Runtime legacy storage migration: write stale 'deepseek-flash' + empty-key 'Qwen/Qwen3-32B' into chrome.storage.local
        await extHelperPage.evaluate(async () => {
          const key = 'subflow_settings_v1';
          const stored = await chrome.storage.local.get(key);
          const raw = JSON.parse(JSON.stringify(stored[key] || {}));
          if (raw.llm && Array.isArray(raw.llm.profiles)) {
            for (const p of raw.llm.profiles) {
              if (p.id === 'deepseek') {
                p.model = 'deepseek-flash';
              }
              if (p.id === 'siliconflow') {
                p.apiKey = '';
                p.model = 'Qwen/Qwen3-32B';
              }
            }
          }
          await chrome.storage.local.set({ [key]: raw });
        });

        const migratedResp = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
        assert(migratedResp?.ok, 'GET_SETTINGS after legacy storage injection failed');
        const dsProfile = migratedResp.data.llm.profiles.find((p) => p.id === 'deepseek');
        const sfProfile = migratedResp.data.llm.profiles.find((p) => p.id === 'siliconflow');
        assert(
          dsProfile?.model === 'deepseek-chat',
          `Legacy storage 'deepseek-flash' failed to auto-migrate to 'deepseek-chat'! Got: ${JSON.stringify(dsProfile)}`,
        );
        assert(
          sfProfile?.model === 'deepseek-ai/DeepSeek-V3',
          `Legacy unconfigured SiliconFlow 'Qwen/Qwen3-32B' failed to migrate to 'deepseek-ai/DeepSeek-V3'! Got: ${JSON.stringify(sfProfile)}`,
        );

        // 3. Runtime SiliconFlow / Qwen3 request carries enable_thinking: false (+ 400 fallback retry)
        mock.stats.capturedChatBodies.length = 0;
        const qwenProfile = {
          id: 'siliconflow',
          name: 'SiliconFlow Qwen3',
          kind: 'openai-compatible',
          baseUrl: `${mock.origin}/v1`,
          apiKey: 'mock-sf-token-qwen3',
          model: 'Qwen/Qwen3-32B',
          supportsJsonMode: true,
        };
        const qwenTest = await sendBgMessage(extHelperPage, {
          type: 'TEST_LLM',
          profile: qwenProfile,
        });
        assert(
          qwenTest?.ok && qwenTest.data?.ok,
          `Qwen/Qwen3-32B TEST_LLM failed: ${JSON.stringify(qwenTest)}`,
        );
        const qwenBody = [...mock.stats.capturedChatBodies]
          .reverse()
          .find((b) => /qwen3/i.test(b.model));
        assert(qwenBody, 'No /v1/chat/completions body captured for Qwen/Qwen3-32B');
        assert(
          qwenBody.enable_thinking === false,
          `Expected Qwen/Qwen3-32B request to carry enable_thinking: false, got: ${JSON.stringify(qwenBody)}`,
        );

        // Also verify 400 resilience when a relay rejects enable_thinking
        mock.chaos.rejectExtendedParamsOnce = true;
        const qwenRetryTest = await sendBgMessage(extHelperPage, {
          type: 'TEST_LLM',
          profile: qwenProfile,
        });
        assert(
          qwenRetryTest?.ok && qwenRetryTest.data?.ok && mock.stats.extendedParamsRejected400 === 1,
          `Expected Qwen3 400 auto-strip retry to succeed, got: ${JSON.stringify(qwenRetryTest)}`,
        );

        // 4. Runtime OpenAI gpt-5-mini parameter adaptation (no illegal temperature: 0.1!)
        mock.stats.capturedChatBodies.length = 0;
        const gpt5Profiles = originalSettings.llm.profiles.map((p) =>
          p.id === 'openai'
            ? { ...p, baseUrl: `${mock.origin}/v1`, apiKey: 'mock-oa-token-gpt5', model: 'gpt-5-mini' }
            : p,
        );
        await sendBgMessage(extHelperPage, {
          type: 'UPDATE_SETTINGS',
          patch: {
            llm: {
              activeProfileId: 'openai',
              fallbackProfileId: '',
              temperature: 0.1,
              profiles: gpt5Profiles,
            },
          },
        });

        // NOTE: word-lookup has an in-memory LRU keyed by (word, contextText); Check 16 already looked up
        // "timestamp" with the demo sentence, so use a unique context to force a real network call.
        const gpt5Lookup = await sendBgMessage(extHelperPage, {
          type: 'LOOKUP_WORD',
          word: 'latency',
          contextText: `Reasoning models add latency to every subtitle request (check30-${Date.now()}).`,
          contextTranslation: '推理模型会为每个字幕请求增加延迟。',
          sourceLang: 'en',
          targetLang: 'zh-CN',
        });
        assert(
          gpt5Lookup?.ok && gpt5Lookup.data?.meaningInContext,
          `gpt-5-mini LOOKUP_WORD failed: ${JSON.stringify(gpt5Lookup)}`,
        );
        const gpt5Body = [...mock.stats.capturedChatBodies]
          .reverse()
          .find((b) => b.model === 'gpt-5-mini');
        assert(gpt5Body, 'No /v1/chat/completions body captured for gpt-5-mini');
        assert(
          gpt5Body.temperature === undefined || gpt5Body.temperature === 1,
          `gpt-5-mini must NOT carry illegal temperature: 0.1! Got temperature=${gpt5Body.temperature} in ${JSON.stringify(gpt5Body)}`,
        );
        assert(
          gpt5Body.max_tokens === undefined,
          `gpt-5-mini should use max_completion_tokens instead of max_tokens! Got: ${JSON.stringify(gpt5Body)}`,
        );

        return `deepseek="${dsProfile.model}", sfDefault="${sfProfile.model}", qwen3(enable_thinking=${qwenBody.enable_thinking}, 400retry=ok), gpt-5-mini(temp=${String(gpt5Body.temperature)}, max_completion_tokens=${String(gpt5Body.max_completion_tokens)})`;
      } finally {
        mock.resetChaos();
        await sendBgMessage(extHelperPage, {
          type: 'UPDATE_SETTINGS',
          patch: {
            llm: originalSettings.llm,
          },
        });
      }
    });

    // --------------------------------------------------------
    // Scenario 31: Authentic Spoken Long-Clause Segmentation Quality, Casing/Comma Preservation,
    //   v1->v3 Storage Auto-Migration (maxCharsLatin 42 -> 84, capsule -> bluray) & Strict 1:1 Bilingual Alignment
    // --------------------------------------------------------
    await runCheck('31. Spoken long-clause quality: v1->v3 maxCharsLatin=84 & bluray migration, 83-char Claude Code clause intact & 1:1 bilingual alignment', async () => {
      mock.resetChaos();
      mock.resetStats();

      // 1. Verify legacy storage { schemaVersion: 1, segmentation: { maxCharsLatin: 42 }, display: { preset: 'capsule' } }
      //    auto-migrates to schemaVersion === 3, maxCharsLatin === 84, preset === 'bluray', stripTrailingPeriod === true!
      const snapResp = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(snapResp?.ok, `GET_SETTINGS before Check 31 failed: ${JSON.stringify(snapResp)}`);
      const baseSettings = snapResp.data;
      const validLlmProfiles = baseSettings.llm.profiles.map((p) =>
        p.id === 'custom-llm'
          ? { ...p, baseUrl: `${mock.origin}/v1`, apiKey: 'mock-llm-token-valid-123', model: 'mock-llm-1' }
          : p,
      );

      await extHelperPage.evaluate(
        async ({ profiles }) => {
          const key = 'subflow_settings_v1';
          const stored = await chrome.storage.local.get(key);
          const raw = JSON.parse(JSON.stringify(stored[key] || {}));
          raw.schemaVersion = 1;
          raw.llm = {
            ...(raw.llm || {}),
            activeProfileId: 'custom-llm',
            fallbackProfileId: '',
            profiles,
          };
          raw.segmentation = {
            ...(raw.segmentation || {}),
            enabled: true,
            mode: 'llm',
            granularity: 'standard',
            maxCharsLatin: 42,
            maxCharsCjk: 22,
            pauseSplitMs: 1000,
            maxDurationMs: 6000,
          };
          raw.translation = {
            ...(raw.translation || {}),
            enabled: true,
            targetLang: 'zh-CN',
          };
          raw.display = {
            visible: true,
            preset: 'capsule',
            mode: 'bilingual-trans-top',
          };
          await chrome.storage.local.set({ [key]: raw });
        },
        { profiles: validLlmProfiles },
      );

      // Reload extension page to trigger startup settings read + normalization/migration writeback
      await extHelperPage.goto(`chrome-extension://${extensionId}/options.html`, {
        waitUntil: 'domcontentloaded',
      });
      await extHelperPage.waitForSelector('body', { timeout: 10000 });

      const migratedResp = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(migratedResp?.ok && migratedResp.data, `GET_SETTINGS after v1 injection failed: ${JSON.stringify(migratedResp)}`);
      const migrated = migratedResp.data;
      assert(
        migrated.schemaVersion === 4,
        `Expected legacy schemaVersion:1 to auto-migrate to schemaVersion === 4, got ${migrated.schemaVersion}`,
      );
      assert(
        migrated.segmentation?.maxCharsLatin === 84,
        `Expected legacy segmentation.maxCharsLatin:42 to auto-migrate to 84, got ${migrated.segmentation?.maxCharsLatin}`,
      );
      assert(
        migrated.display?.preset === 'bluray' && migrated.display?.stripTrailingPeriod === true,
        `Expected legacy capsule display to auto-migrate to preset='bluray' & stripTrailingPeriod=true, got preset=${migrated.display?.preset}, strip=${migrated.display?.stripTrailingPeriod}`,
      );
      assert(
        migrated.refine?.enabled === true && migrated.refine?.expertId === 'auto',
        `Expected v4 migration to initialize refine={enabled:true, expertId:'auto'}, got ${JSON.stringify(migrated.refine)}`,
      );

      const persistedV4 = await extHelperPage.evaluate(async () => {
        const stored = await chrome.storage.local.get('subflow_settings_v1');
        return stored.subflow_settings_v1 || null;
      });
      assert(
        persistedV4?.schemaVersion === 4 &&
          persistedV4?.segmentation?.maxCharsLatin === 84 &&
          persistedV4?.display?.preset === 'bluray',
        `Expected migrated v4 settings (schemaVersion=4, maxCharsLatin=84, preset=bluray) to persist in chrome.storage.local, got schemaVersion=${persistedV4?.schemaVersion}, maxCharsLatin=${persistedV4?.segmentation?.maxCharsLatin}, preset=${persistedV4?.display?.preset}`,
      );

      await sendBgMessage(extHelperPage, {
        type: 'DELETE_CACHE_VIDEO',
        videoKey: 'youtube:claudecode:main',
      });

      // 2. End-to-end YouTube json3 spoken long-clause pipeline (/youtube?v=claudecode)
      const STORED_EN_1 =
        "If you feel like you're behind the curve when it comes to Claude Code, don't worry.";
      const STORED_ZH_1 = '如果你觉得自己在 Claude Code 方面落后于人，别担心。';
      const SCREEN_EN_1 =
        "If you feel like you're behind the curve when it comes to Claude Code, don't worry";
      const SCREEN_ZH_1 = '如果你觉得自己在 Claude Code 方面落后于人，别担心';

      const STORED_EN_2 =
        "Today I'm sharing ten practical tips that will level up your daily workflow.";
      const STORED_ZH_2 = '今天我将分享十个实用技巧，助你全面升级日常工作流。';
      const SCREEN_EN_2 =
        "Today I'm sharing ten practical tips that will level up your daily workflow";
      const SCREEN_ZH_2 = '今天我将分享十个实用技巧，助你全面升级日常工作流';

      const claudePage = await context.newPage();
      const claudeErrors = attachErrorCollector(claudePage);
      try {
        const ttBefore = mock.stats.timedtextCalls;
        await claudePage.goto(`${mock.origin}/youtube?v=claudecode`, { waitUntil: 'domcontentloaded' });
        await claudePage.waitForSelector('#movie_player', { timeout: 10000 });
        await waitForCondition(() => mock.stats.timedtextCalls > ttBefore, {
          timeoutMs: 8000,
          label: 'claudecode timedtext json3 fetch',
        });

        const pill = claudePage.locator('[data-testid="sf-trigger-pill"]').first();
        await pill.waitFor({ state: 'visible', timeout: 8000 });

        // Seek right to 2.2s (middle of Sentence 1 [0.60s..4.82s], around "behind the curve when it")
        await seekVideo(claudePage, '#yt-video', 2.2);
        await claudePage.waitForTimeout(200);
        await pill.click();

        // Wait for full ready state so LLM segmentation + translation have completely settled
        await waitForCondition(
          async () => {
            const ctrlVis = await claudePage
              .locator('[data-testid="sf-control-btn"]')
              .first()
              .isVisible()
              .catch(() => false);
            const pillVis = await pill.isVisible().catch(() => false);
            return ctrlVis && !pillVis ? true : null;
          },
          { timeoutMs: 20000, intervalMs: 200, label: 'claudecode pipeline uiPhase=ready' },
        );

        const ov1 = await waitForCondition(
          async () => {
            await seekVideo(claudePage, '#yt-video', 2.2);
            const info = await getSubtitleOverlayText(claudePage);
            return info.original && info.translated ? info : null;
          },
          { timeoutMs: 8000, intervalMs: 150, label: 'claudecode sentence 1 bilingual overlay' },
        );
        await claudePage.waitForTimeout(250);

        // Hard screen assertions on Sentence 1 (mid-sentence comma intact, trailing period cleanly stripped):
        assert(
          /^If\b/.test(ov1.original),
          `Screen original lost sentence-initial uppercase "If"! Got: "${ov1.original}"`,
        );
        assert(
          ov1.original.includes('Claude Code'),
          `Screen original lost proper noun casing "Claude Code"! Got: "${ov1.original}"`,
        );
        assert(
          ov1.original.includes(', ') && !ov1.original.endsWith('.'),
          `Screen original must preserve mid-sentence comma and strip trailing period! Got: "${ov1.original}"`,
        );
        assert(
          ov1.original.includes('when it comes to Claude Code'),
          `"when it comes to Claude Code" was chopped across lines on screen! Got: "${ov1.original}"`,
        );
        assert(
          ov1.original === SCREEN_EN_1,
          `Expected full spoken sentence on screen without trailing period ("${SCREEN_EN_1}"), got: "${ov1.original}"`,
        );
        assert(
          ov1.translated === SCREEN_ZH_1 && !/十个|实用技巧|工作流/.test(ov1.translated),
          `Sentence 1 Chinese translation misaligned, leaked next sentence, or retained trailing period! Expected "${SCREEN_ZH_1}", got "${ov1.translated}"`,
        );

        // Verify balanced two-line wrap CSS & clean overlay geometry before capturing screenshot #18
        const wrapStyle = await claudePage.evaluate(() => {
          const findOne = (root, sel) => {
            const d = root.querySelector(sel);
            if (d) return d;
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const inner = findOne(el.shadowRoot, sel);
                if (inner) return inner;
              }
            }
            return null;
          };
          const origEl = findOne(document, '[data-testid="sf-subtitle-original"]');
          const transEl = findOne(document, '[data-testid="sf-subtitle-translated"]');
          const nativeWrap = document.querySelector('.ytp-caption-window-container');
          const nativeSt = nativeWrap ? getComputedStyle(nativeWrap) : null;
          return {
            origTextWrap: origEl ? getComputedStyle(origEl).textWrap || origEl.style.textWrap : '',
            transTextWrap: transEl ? getComputedStyle(transEl).textWrap || transEl.style.textWrap : '',
            nativeHidden: nativeSt ? nativeSt.opacity === '0' || nativeSt.visibility === 'hidden' : false,
          };
        });
        assert(wrapStyle.nativeHidden, 'Native rolling YouTube caption container was not hidden');
        assert(
          wrapStyle.origTextWrap === 'balance' && wrapStyle.transTextWrap === 'balance',
          `Expected textWrap: "balance" on both subtitle lines, got orig="${wrapStyle.origTextWrap}", trans="${wrapStyle.transTextWrap}"`,
        );

        await assertOverlayGeometry(claudePage, '#movie_player', ['sf-subtitle-box']);
        await saveShot(
          claudePage,
          '18-claude-complete-clause-bilingual.png',
          'Complete spoken Claude Code clause in Blu-ray preset with trailing period stripped, comma preserved, and 1:1 bilingual alignment',
        );

        // 3. Verify Sentence 2 at t = 6.8s (strict 1:1 alignment, zero cross-sentence word leakage, trailing period stripped)
        const ov2 = await waitForCondition(
          async () => {
            await seekVideo(claudePage, '#yt-video', 6.8);
            const info = await getSubtitleOverlayText(claudePage);
            return info.original && info.original !== ov1.original ? info : null;
          },
          { timeoutMs: 6000, intervalMs: 150, label: 'claudecode sentence 2 bilingual overlay at 6.8s' },
        );
        assert(
          ov2.original === SCREEN_EN_2,
          `Expected Sentence 2 on screen without trailing period ("${SCREEN_EN_2}"), got: "${ov2.original}"`,
        );
        assert(
          ov2.translated === SCREEN_ZH_2 && !/Claude|落后|别担心/i.test(ov2.translated),
          `Sentence 2 Chinese translation misaligned, leaked Sentence 1, or retained trailing period! Expected "${SCREEN_ZH_2}", got "${ov2.translated}"`,
        );

        // 4. Verify persisted IndexedDB track cues & cache key versioning (SEGMENT_VERSION=3)
        const cacheList = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
        assert(cacheList?.ok && Array.isArray(cacheList.data), 'LIST_CACHE failed in Check 31');
        const claudeTrack = cacheList.data.find(
          (t) => t.videoKey === 'youtube:claudecode:main' && t.segmentMode === 'llm',
        );
        assert(claudeTrack, 'youtube:claudecode:main LLM track missing in LIST_CACHE');
        assert(
          /^v[23]\|.+\|[23]$/.test(claudeTrack.baseKey),
          `Expected cache baseKey v2/v3|...|2 or 3 (SEGMENT_VERSION=3), got "${claudeTrack.baseKey}"`,
        );

        const trackCuesResp = await sendBgMessage(extHelperPage, {
          type: 'GET_TRACK_CUES',
          baseKey: claudeTrack.baseKey,
        });
        assert(trackCuesResp?.ok && Array.isArray(trackCuesResp.data?.cues), 'GET_TRACK_CUES failed for claudecode');
        const cues = trackCuesResp.data.cues;
        assert(
          cues.length === 2,
          `Expected exact 2 complete sentence cues, but got ${cues.length}: ${JSON.stringify(cues.map((c) => c.text))}`,
        );
        assert(
          (cues[0].text === STORED_EN_1 || cues[0].text === SCREEN_EN_1) &&
            (cues[0].translation === STORED_ZH_1 || cues[0].translation === SCREEN_ZH_1),
          `Track cue[0] mismatch: text="${cues[0].text}", zh="${cues[0].translation}"`,
        );
        assert(
          (cues[1].text === STORED_EN_2 || cues[1].text === SCREEN_EN_2) &&
            (cues[1].translation === STORED_ZH_2 || cues[1].translation === SCREEN_ZH_2),
          `Track cue[1] mismatch: text="${cues[1].text}", zh="${cues[1].translation}"`,
        );
        assert(
          !cues.some((c) => /\bwhen it\s*$/i.test(c.text) || /^\s*comes to\b/i.test(c.text)),
          `Forbidden mid-phrase chop detected across track cues: ${JSON.stringify(cues.map((c) => c.text))}`,
        );

        // 5. Also verify rule-segmenter fallback mode never chops "when it | comes to claude code"
        await sendBgMessage(extHelperPage, {
          type: 'UPDATE_SETTINGS',
          patch: { segmentation: { mode: 'rule' } },
        });
        const pop = await openQuickPopover(claudePage);
        await pop.locator('[data-testid="sf-btn-regenerate"]').click();
        const ruleTrack = await waitForCondition(
          async () => {
            const list = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
            return list?.data?.find(
              (t) => t.videoKey === 'youtube:claudecode:main' && t.segmentMode === 'rule' && t.isComplete,
            ) || null;
          },
          { timeoutMs: 12000, intervalMs: 200, label: 'claudecode rule-segmenter fallback track' },
        );
        const ruleCuesResp = await sendBgMessage(extHelperPage, {
          type: 'GET_TRACK_CUES',
          baseKey: ruleTrack.baseKey,
        });
        const ruleCues = ruleCuesResp?.data?.cues ?? [];
        assert(
          ruleCues.length >= 1 &&
            ruleCues.some((c) => /when it comes to claude code/i.test(c.text)) &&
            !ruleCues.some((c) => /\bwhen it\s*$/i.test(c.text) || /^\s*comes to\b/i.test(c.text)),
          `Rule-segmenter chopped "when it comes to claude code"! Got cues: ${JSON.stringify(ruleCues.map((c) => c.text))}`,
        );

        assert(
          claudeErrors.trustedTypeErrors.length === 0 && claudeErrors.pageErrors.length === 0,
          `claudecode page/TT errors: ${[...claudeErrors.trustedTypeErrors, ...claudeErrors.pageErrors].join(' | ')}`,
        );

        return `v1->v3(schema=3,maxChars=84,preset=bluray), baseKey="${claudeTrack.baseKey}", screenCue0="${ov1.original.slice(-26)}", ruleGuard=ok, textWrap=balance`;
      } finally {
        await sendBgMessage(extHelperPage, {
          type: 'UPDATE_SETTINGS',
          patch: { segmentation: { mode: 'llm' } },
        }).catch(() => {});
        await claudePage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 32: Blu-ray Cinema Optical Subtitle Craft, 100% Trailing Period Stripping,
    //   Themes/Fonts/Karaoke Sweep, ASS v4+ WrapStyle:2/\fad(130,90)\blur1.2 & Dark/Snow Visual Contrast Audit
    // --------------------------------------------------------
    await runCheck('32. Blu-ray cinema craft: 100% period strip (keep ?/，/...), stroke-first outline >=2px, themes/serif/karaoke, ASS \\fad\\blur & dark/snow legibility', async () => {
      mock.resetChaos();
      mock.resetStats();

      // Ensure clean Blu-ray flagship settings & valid custom-llm credentials
      const curSet = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(curSet?.ok, 'GET_SETTINGS failed before Check 32');
      const validProfiles = curSet.data.llm.profiles.map((p) =>
        p.id === 'custom-llm'
          ? { ...p, baseUrl: `${mock.origin}/v1`, apiKey: 'mock-llm-token-valid-123', model: 'mock-llm-1' }
          : p,
      );
      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: {
          llm: { activeProfileId: 'custom-llm', fallbackProfileId: '', profiles: validProfiles },
          segmentation: { enabled: true, mode: 'llm' },
          translation: { enabled: true, targetLang: 'zh-CN' },
          display: {
            visible: true,
            preset: 'bluray',
            mode: 'bilingual-trans-top',
            stripTrailingPeriod: true,
            blurayTheme: 'classic-gold',
            cinemaFontStyle: 'sans',
            blurayGlowIntensity: 0.85,
            karaokeHighlight: true,
            interactiveWordLookup: true,
          },
        },
      });
      await sendBgMessage(extHelperPage, {
        type: 'DELETE_CACHE_VIDEO',
        videoKey: 'youtube:bluray:main',
      });

      const EXPECTED_CUE0_EN =
        "If you feel like you're behind the curve when it comes to Claude Code, don't worry";
      const EXPECTED_CUE0_ZH = '如果你觉得自己在 Claude Code 方面落后于人，别担心';
      const EXPECTED_CUE1_EN = 'Why do cinema subtitles stay crystal clear, even across bright snow?';
      const EXPECTED_CUE1_ZH = '为什么蓝光原盘电影字幕即使在纯白雪景下，依然清晰锐利？';
      const EXPECTED_CUE2_EN = 'Optical stroke and soft vignette glow protect every glyph...';
      const EXPECTED_CUE2_ZH = '光学外扩描边与柔和暗角光晕守护着每一笔字重……';

      const blurayPage = await context.newPage();
      const blurayErrors = attachErrorCollector(blurayPage);
      try {
        // 1. Dark Anamorphic Cinema Scene (/youtube?v=bluray)
        await blurayPage.goto(`${mock.origin}/youtube?v=bluray`, { waitUntil: 'domcontentloaded' });
        await blurayPage.waitForSelector('#movie_player', { timeout: 10000 });
        await waitForCondition(() => mock.stats.timedtextCalls >= 1, {
          timeoutMs: 8000,
          label: 'bluray timedtext json3 fetch',
        });

        const pill = blurayPage.locator('[data-testid="sf-trigger-pill"]').first();
        await pill.waitFor({ state: 'visible', timeout: 8000 });
        await seekVideo(blurayPage, '#yt-video', 2.5);
        await blurayPage.waitForTimeout(200);
        await pill.click();

        await waitForCondition(
          async () => {
            const ctrlVis = await blurayPage
              .locator('[data-testid="sf-control-btn"]')
              .first()
              .isVisible()
              .catch(() => false);
            const pillVis = await pill.isVisible().catch(() => false);
            return ctrlVis && !pillVis ? true : null;
          },
          { timeoutMs: 20000, intervalMs: 200, label: 'bluray pipeline uiPhase=ready' },
        );

        // 1a. Verify Cue 0 (t=2.5s, inside word "curve" [2420..2680ms]): trailing '.' & '。' stripped, ',' & '，' kept!
        const cue0Screen = await waitForCondition(
          async () => {
            await seekVideo(blurayPage, '#yt-video', 2.5);
            const info = await getSubtitleOverlayText(blurayPage);
            return info.original && info.translated ? info : null;
          },
          { timeoutMs: 8000, intervalMs: 150, label: 'bluray cue 0 bilingual screen text' },
        );
        assert(
          cue0Screen.translated === EXPECTED_CUE0_ZH,
          `Cue 0 Chinese trailing period strip / comma check failed! Expected "${EXPECTED_CUE0_ZH}", got "${cue0Screen.translated}"`,
        );
        assert(
          cue0Screen.original === EXPECTED_CUE0_EN,
          `Cue 0 English trailing period strip / comma check failed! Expected "${EXPECTED_CUE0_EN}", got "${cue0Screen.original}"`,
        );

        // 1b. Verify Cue 1 (t=7.0s): trailing '?' & '？' and mid-sentence ',' & '，' 100% preserved!
        const cue1Screen = await waitForCondition(
          async () => {
            await seekVideo(blurayPage, '#yt-video', 7.0);
            const info = await getSubtitleOverlayText(blurayPage);
            return info.original && info.original !== cue0Screen.original ? info : null;
          },
          { timeoutMs: 6000, intervalMs: 150, label: 'bluray cue 1 question mark preservation' },
        );
        assert(
          cue1Screen.translated === EXPECTED_CUE1_ZH && cue1Screen.translated.endsWith('？'),
          `Cue 1 Chinese question mark '？' or comma '，' corrupted! Expected "${EXPECTED_CUE1_ZH}", got "${cue1Screen.translated}"`,
        );
        assert(
          cue1Screen.original === EXPECTED_CUE1_EN && cue1Screen.original.endsWith('?'),
          `Cue 1 English question mark '?' or comma ',' corrupted! Expected "${EXPECTED_CUE1_EN}", got "${cue1Screen.original}"`,
        );

        // 1c. Verify Cue 2 (t=11.0s): trailing '...' & '……' 100% preserved!
        const cue2Screen = await waitForCondition(
          async () => {
            await seekVideo(blurayPage, '#yt-video', 11.0);
            const info = await getSubtitleOverlayText(blurayPage);
            return info.original && info.original !== cue1Screen.original ? info : null;
          },
          { timeoutMs: 6000, intervalMs: 150, label: 'bluray cue 2 ellipsis preservation' },
        );
        assert(
          cue2Screen.translated === EXPECTED_CUE2_ZH && /…+$/.test(cue2Screen.translated),
          `Cue 2 Chinese ellipsis '……' corrupted! Expected "${EXPECTED_CUE2_ZH}", got "${cue2Screen.translated}"`,
        );
        assert(
          cue2Screen.original === EXPECTED_CUE2_EN && cue2Screen.original.endsWith('...'),
          `Cue 2 English ellipsis '...' corrupted! Expected "${EXPECTED_CUE2_EN}", got "${cue2Screen.original}"`,
        );

        // 1d. Verify TranscriptSidebar reading list ALSO strips trailing '.' / '。' while preserving '?' / '？'
        await seekVideo(blurayPage, '#yt-video', 2.5);
        const sidebar = await openSidebar(blurayPage);
        const sbItem0Text = (await sidebar.locator('[data-testid="sf-sidebar-item-0"]').first().innerText()).trim();
        const sbItem1Text = (await sidebar.locator('[data-testid="sf-sidebar-item-1"]').first().innerText()).trim();
        assert(
          sbItem0Text.includes(EXPECTED_CUE0_ZH) &&
            sbItem0Text.includes("when it comes to Claude Code, don't worry") &&
            !sbItem0Text.includes('别担心。') &&
            !sbItem0Text.includes("don't worry."),
          `TranscriptSidebar item 0 leaked trailing period! Got:\n${sbItem0Text}`,
        );
        assert(
          sbItem1Text.includes('清晰锐利？') && sbItem1Text.includes('bright snow?'),
          `TranscriptSidebar item 1 lost trailing question mark! Got:\n${sbItem1Text}`,
        );
        await closeSidebarIfOpen(blurayPage);

        // 2. Verify Blu-ray Optical Styling (borderless transparent box, paintOrder stroke fill, stroke >= 2px, \kf karaoke zero stroke swallowing)
        await seekVideo(blurayPage, '#yt-video', 2.52); // right in the middle of "curve" [2420..2680ms]
        await blurayPage.waitForTimeout(220);

        const inspectBlurayOpticalStyle = async () =>
          blurayPage.evaluate(() => {
            const findOne = (root, sel) => {
              const d = root.querySelector(sel);
              if (d) return d;
              for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) {
                  const inner = findOne(el.shadowRoot, sel);
                  if (inner) return inner;
                }
              }
              return null;
            };
            const findAll = (root, sel) => {
              const out = [...root.querySelectorAll(sel)];
              for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) out.push(...findAll(el.shadowRoot, sel));
              }
              return out;
            };
            const parseRgb = (rgbStr) => {
              const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(rgbStr || '');
              return m
                ? {
                    r: Number(m[1]),
                    g: Number(m[2]),
                    b: Number(m[3]),
                    a: m[4] === undefined ? 1 : Number(m[4]),
                  }
                : null;
            };

            const box = findOne(document, '[data-testid="sf-subtitle-box"]');
            const trans = findOne(document, '[data-testid="sf-subtitle-translated"]');
            const orig = findOne(document, '[data-testid="sf-subtitle-original"]');
            const scrim = findOne(document, '[data-testid="sf-bluray-scrim"]');
            if (!box || !trans || !orig) {
              return { ok: false, reason: 'missing sf-subtitle-box / translated / original' };
            }

            const boxSt = getComputedStyle(box);
            const transSt = getComputedStyle(trans);
            const origSt = getComputedStyle(orig);
            const scrimSt = scrim ? getComputedStyle(scrim) : null;
            const scrimBgImage = scrimSt ? scrimSt.backgroundImage || '' : '';
            // Ensure radial-gradient ellipse does NOT overflow >50% half-axis and clip into a visible gray rectangle on snow!
            let scrimClipsAtRectEdge = false;
            if (scrimBgImage) {
              const pctEllipse = /ellipse\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%\s+at\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%/i.exec(
                scrimBgImage,
              );
              if (pctEllipse) {
                const rx = Number(pctEllipse[1]);
                const ry = Number(pctEllipse[2]);
                const cx = Number(pctEllipse[3]);
                const cy = Number(pctEllipse[4]);
                if (cx + rx > 100.5 || cx - rx < -0.5 || cy + ry > 100.5 || cy - ry < -0.5) {
                  scrimClipsAtRectEdge = true;
                }
              }
            }
            const boxBg = parseRgb(boxSt.backgroundColor);

            // Check stroke on translated & original (or non-clipped child span)
            const maxStrokeIn = (el) => {
              let bestWidth = Number.parseFloat(getComputedStyle(el).webkitTextStrokeWidth) || 0;
              let bestPaintOrder = getComputedStyle(el).paintOrder || '';
              for (const child of el.querySelectorAll('*')) {
                const cs = getComputedStyle(child);
                const sw = Number.parseFloat(cs.webkitTextStrokeWidth) || 0;
                if (sw > bestWidth) {
                  bestWidth = sw;
                  bestPaintOrder = cs.paintOrder || bestPaintOrder;
                }
              }
              return { strokeWidth: bestWidth, paintOrder: bestPaintOrder };
            };

            const transStroke = maxStrokeIn(trans);
            const origStroke = maxStrokeIn(orig);

            // Inspect karaoke words & active \kf sweep word for stroke-swallowing defect
            const kWords = findAll(document, '[data-testid="sf-karaoke-word"]');
            const activeWord =
              kWords.find((w) => w.getAttribute('data-karaoke-state') === 'active') || kWords[7] || null;
            let karaokeSweepConflict = false;
            let activeHasStrokeLayer = false;
            let activeHasGradientSweep = false;
            if (activeWord) {
              const candidates = [activeWord, ...activeWord.querySelectorAll('*')];
              for (const node of candidates) {
                const cs = getComputedStyle(node);
                const bgClip = (cs.webkitBackgroundClip || cs.backgroundClip || '').toLowerCase();
                const sw = Number.parseFloat(cs.webkitTextStrokeWidth) || 0;
                const po = (cs.paintOrder || '').toLowerCase();
                if (bgClip === 'text' && (cs.backgroundImage || '').includes('gradient')) {
                  activeHasGradientSweep = true;
                  if (sw > 0.2) {
                    // Conflict: background-clip:text + text-stroke on the SAME element swallows glyph stroke!
                    karaokeSweepConflict = true;
                  }
                }
                if (bgClip !== 'text' && sw >= 2 && po.includes('stroke')) {
                  activeHasStrokeLayer = true;
                }
              }
            }

            // Pick an upcoming karaoke word (or orig container) to read pure secondary theme color
            const upcomingWord = kWords.find((w) => w.getAttribute('data-karaoke-state') === 'upcoming');
            const secondaryColorStr = upcomingWord
              ? getComputedStyle(upcomingWord).color
              : origSt.color;

            return {
              ok: true,
              boxPreset: box.getAttribute('data-preset') || '',
              boxBgColor: boxSt.backgroundColor,
              boxBgAlpha: boxBg ? boxBg.a : -1,
              boxBorderWidth: Number.parseFloat(boxSt.borderTopWidth) || 0,
              boxBackdropFilter: boxSt.backdropFilter || boxSt.webkitBackdropFilter || 'none',
              transColor: transSt.color,
              transRgb: parseRgb(transSt.color),
              origColor: secondaryColorStr,
              origRgb: parseRgb(secondaryColorStr),
              transFontFamily: transSt.fontFamily,
              origFontFamily: origSt.fontFamily,
              transPaintOrder: transSt.paintOrder || transStroke.paintOrder,
              origPaintOrder: origSt.paintOrder || origStroke.paintOrder,
              transStrokeWidth: transStroke.strokeWidth,
              origStrokeWidth: origStroke.strokeWidth,
              transShadow: transSt.textShadow,
              karaokeCount: kWords.length,
              activeHasGradientSweep,
              activeHasStrokeLayer,
              karaokeSweepConflict,
              scrimBgImage,
              scrimClipsAtRectEdge,
              lastWordText: kWords.length > 0 ? kWords[kWords.length - 1].textContent || '' : '',
            };
          });

        const goldStyle = await inspectBlurayOpticalStyle();
        assert(goldStyle.ok, `Blu-ray optical style inspection failed: ${goldStyle.reason}`);
        assert(
          goldStyle.boxBgAlpha === 0 && goldStyle.boxBorderWidth === 0,
          `Blu-ray subtitle box must be borderless & transparent (no plastic black box!), got bg=${goldStyle.boxBgColor}, border=${goldStyle.boxBorderWidth}px`,
        );
        assert(
          !goldStyle.scrimClipsAtRectEdge,
          `sf-bluray-scrim radial-gradient overflows its bounding box and clips into a visible gray rectangle on bright snow! Got: ${goldStyle.scrimBgImage}`,
        );
        assert(
          goldStyle.transPaintOrder.includes('stroke') && goldStyle.origPaintOrder.includes('stroke'),
          `Expected paint-order containing "stroke" on primary & secondary lines, got trans="${goldStyle.transPaintOrder}", orig="${goldStyle.origPaintOrder}"`,
        );
        assert(
          goldStyle.transStrokeWidth >= 2 && goldStyle.origStrokeWidth >= 2,
          `Expected -webkit-text-stroke-width >= 2px on both lines, got trans=${goldStyle.transStrokeWidth}px, orig=${goldStyle.origStrokeWidth}px`,
        );
        assert(
          goldStyle.transShadow && goldStyle.transShadow !== 'none',
          'Expected multi-layer Gaussian optical depth text-shadow in Blu-ray preset',
        );
        // Classic-gold theme check: English amber gold #F5C45E -> rgb(245, 196, 94)
        assert(
          goldStyle.origRgb &&
            Math.abs(goldStyle.origRgb.r - 245) <= 10 &&
            Math.abs(goldStyle.origRgb.g - 196) <= 12 &&
            Math.abs(goldStyle.origRgb.b - 94) <= 14,
          `Expected classic-gold secondary color ~#F5C45E rgb(245,196,94), got ${goldStyle.origColor}`,
        );
        assert(
          goldStyle.karaokeCount >= 12 &&
            !goldStyle.karaokeSweepConflict &&
            goldStyle.activeHasStrokeLayer &&
            !goldStyle.lastWordText.trim().endsWith('.'),
          `Blu-ray \\kf karaoke check failed (count=${goldStyle.karaokeCount}, conflict=${goldStyle.karaokeSweepConflict}, strokeLayer=${goldStyle.activeHasStrokeLayer}, lastWord="${goldStyle.lastWordText}")`,
        );

        // Capture Screenshot 19: Dark Anamorphic Cinema Classic-Gold Blu-ray Subtitles (in autohide cinema playback zone)!
        await closePopoverIfOpen(blurayPage);
        await closeSidebarIfOpen(blurayPage);
        await blurayPage.evaluate(() => {
          const p = document.getElementById('movie_player');
          const c = document.querySelector('.ytp-chrome-bottom');
          if (p) p.classList.add('ytp-autohide');
          if (c) c.style.opacity = '0';
        });
        await blurayPage.waitForTimeout(240);
        await assertOverlayGeometry(blurayPage, '#movie_player', ['sf-subtitle-box']);
        await saveShot(
          blurayPage,
          '19-bluray-classic-gold-cinema.png',
          'Blu-ray classic-gold optical stroke subtitles on dark anamorphic cinema frame (zero trailing period, stroke-first crispness)',
        );
        await blurayPage.evaluate(() => {
          const p = document.getElementById('movie_player');
          const c = document.querySelector('.ytp-chrome-bottom');
          if (p) p.classList.remove('ytp-autohide');
          if (c) c.style.opacity = '';
        });
        await blurayPage.waitForTimeout(200);

        // 2b. Live switching of Blu-ray themes (imax-ice, uhd-pure) & serif cinema font via QuickPopover!
        const pop = await openQuickPopover(blurayPage);
        const blurayPresetBtn = pop.locator('[data-testid="sf-preset-bluray"]').first();
        await blurayPresetBtn.waitFor({ state: 'visible', timeout: 4000 });

        // Switch to IMAX Ice
        const imaxBtn = pop.locator('[data-testid="sf-bluray-theme-imax-ice"]').first();
        await imaxBtn.waitFor({ state: 'visible', timeout: 4000 });
        await imaxBtn.click();
        await blurayPage.waitForTimeout(220);
        const imaxStyle = await inspectBlurayOpticalStyle();
        assert(
          imaxStyle.origRgb &&
            imaxStyle.origRgb.b >= 225 &&
            imaxStyle.origRgb.b - imaxStyle.origRgb.r >= 60,
          `Expected imax-ice glacier cyan-silver English color (#9AC5F4/#9CC4F0), got ${imaxStyle.origColor}`,
        );

        // Switch to 4K UHD Pure
        const uhdBtn = pop.locator('[data-testid="sf-bluray-theme-uhd-pure"]').first();
        await uhdBtn.waitFor({ state: 'visible', timeout: 4000 });
        await uhdBtn.click();
        await blurayPage.waitForTimeout(220);
        const uhdStyle = await inspectBlurayOpticalStyle();
        assert(
          uhdStyle.origRgb &&
            uhdStyle.origRgb.r >= 200 &&
            uhdStyle.origRgb.g >= 205 &&
            uhdStyle.origRgb.b >= 215 &&
            Math.abs(uhdStyle.origRgb.b - uhdStyle.origRgb.r) <= 30,
          `Expected uhd-pure neutral silver-white English color (#D6DCE8/#D5DCE6), got ${uhdStyle.origColor}`,
        );

        // Switch to Literary Serif (文艺楷宋) font style
        const serifBtn = pop
          .locator('[data-testid="sf-bluray-font-serif"], [data-testid="sf-cinema-font-serif"], button:has-text("楷宋")')
          .first();
        if ((await serifBtn.count()) > 0 && (await serifBtn.isVisible().catch(() => false))) {
          await serifBtn.click();
        } else {
          await sendBgMessage(extHelperPage, {
            type: 'UPDATE_SETTINGS',
            patch: { display: { cinemaFontStyle: 'serif' } },
          });
        }
        await blurayPage.waitForTimeout(220);
        const serifStyle = await inspectBlurayOpticalStyle();
        assert(
          /wenkai|kaiti|stkaiti|source han serif|songti|georgia|\bserif\b/i.test(serifStyle.transFontFamily) &&
            serifStyle.transFontFamily !== goldStyle.transFontFamily,
          `Expected serif KaiTi/Songti cinema font family to take effect, got "${serifStyle.transFontFamily}"`,
        );

        // Restore classic-gold + sans for bright snowfield comparison screenshot
        const goldBtn = pop.locator('[data-testid="sf-bluray-theme-classic-gold"]').first();
        await goldBtn.click();
        const sansBtn = pop
          .locator('[data-testid="sf-bluray-font-sans"], [data-testid="sf-cinema-font-sans"], button:has-text("黑体")')
          .first();
        if ((await sansBtn.count()) > 0 && (await sansBtn.isVisible().catch(() => false))) {
          await sansBtn.click();
        } else {
          await sendBgMessage(extHelperPage, {
            type: 'UPDATE_SETTINGS',
            patch: { display: { cinemaFontStyle: 'sans', blurayTheme: 'classic-gold' } },
          });
        }
        await closePopoverIfOpen(blurayPage);
        await blurayPage.waitForTimeout(200);

        // 3. High-Key Glaring White Snowfield Video Legibility (/youtube?v=bluray&scene=snow -> 20-bluray-bright-snow-legibility.png)
        await blurayPage.goto(`${mock.origin}/youtube?v=bluray&scene=snow`, {
          waitUntil: 'domcontentloaded',
        });
        await blurayPage.waitForSelector('#movie_player', { timeout: 10000 });
        await blurayPage.waitForTimeout(700);
        await seekVideo(blurayPage, '#yt-video', 2.52);

        let snowOverlay = await getSubtitleOverlayText(blurayPage);
        if (!snowOverlay.translated.includes('别担心')) {
          const maybePill = blurayPage.locator('[data-testid="sf-trigger-pill"]').first();
          if (await maybePill.isVisible().catch(() => false)) {
            await maybePill.click();
          }
          snowOverlay = await waitForCondition(
            async () => {
              await seekVideo(blurayPage, '#yt-video', 2.52);
              const info = await getSubtitleOverlayText(blurayPage);
              return info.translated === EXPECTED_CUE0_ZH ? info : null;
            },
            { timeoutMs: 10000, intervalMs: 180, label: 'snow scene Blu-ray bilingual overlay' },
          );
        }
        assert(
          snowOverlay.translated === EXPECTED_CUE0_ZH && snowOverlay.original === EXPECTED_CUE0_EN,
          `Snowfield overlay text mismatch: ${JSON.stringify(snowOverlay)}`,
        );

        // Hide bottom YouTube chrome via ytp-autohide & let cache toast fade so subtitles sit directly over pure sunlit white snow
        await blurayPage.evaluate(() => {
          const p = document.getElementById('movie_player');
          const chromeBottom = document.querySelector('.ytp-chrome-bottom');
          if (p) p.classList.add('ytp-autohide');
          if (chromeBottom) chromeBottom.style.opacity = '0';
        });
        await blurayPage.waitForTimeout(2200);
        await assertOverlayGeometry(blurayPage, '#movie_player', ['sf-subtitle-box']);
        await saveShot(
          blurayPage,
          '20-bluray-bright-snow-legibility.png',
          'Blu-ray optical outer stroke & soft vignette legibility on glaring pure-white alpine snowfield',
        );

        // 4. Verify Blu-ray .ass Exporter (WrapStyle: 2, \fad(130,90)\blur1.2, &HAABBGGRR classic-gold, zero trailing '.' / '。' on Dialogue lines)
        const cacheList = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
        const blurayTrack = cacheList?.data?.find(
          (t) => t.videoKey === 'youtube:bluray:main' && t.segmentMode === 'llm',
        );
        assert(blurayTrack, 'youtube:bluray:main track not found in LIST_CACHE');

        const assExport = await sendBgMessage(extHelperPage, {
          type: 'EXPORT_TRACK',
          baseKey: blurayTrack.baseKey,
          format: 'ass',
          content: 'bilingual-trans-top',
        });
        assert(assExport?.ok && assExport.data?.content, `Blu-ray EXPORT_TRACK ass failed: ${JSON.stringify(assExport)}`);
        const assContent = assExport.data.content;
        assert(
          /WrapStyle:\s*2\b/.test(assContent),
          `Expected Blu-ray ASS [Script Info] to specify WrapStyle: 2, got:\n${assContent.slice(0, 420)}`,
        );
        assert(
          /\\fad\(\s*130\s*,\s*90\s*\)\\blur1\.2/.test(assContent),
          `Expected Blu-ray ASS Dialogue lines to include {\\fad(130,90)\\blur1.2}, got:\n${assContent.slice(0, 900)}`,
        );

        const dialogueLines = assContent
          .split(/\r?\n/)
          .filter((line) => line.startsWith('Dialogue:'));
        assert(dialogueLines.length >= 3, `Expected >= 3 Dialogue lines in Blu-ray ASS, got ${dialogueLines.length}`);

        const plainDialogues = dialogueLines.flatMap((line) => {
          // Format: Dialogue: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
          const parts = line.split(',');
          const rawText = parts.slice(9).join(',');
          return rawText
            .split(/\\N/g)
            .map((sub) => sub.replace(/\{[^}]*\}/g, '').trim())
            .filter(Boolean);
        });
        assert(
          plainDialogues.some((t) => t === EXPECTED_CUE0_ZH) &&
            plainDialogues.some((t) => t === EXPECTED_CUE0_EN),
          `ASS Dialogue lines missing stripped Cue 0 bilingual text! Plain lines: ${JSON.stringify(plainDialogues)}`,
        );
        assert(
          !plainDialogues.some((t) => t.endsWith('。') || (t.endsWith('.') && !t.endsWith('...'))),
          `ASS Dialogue line leaked a trailing single period! Plain lines: ${JSON.stringify(plainDialogues)}`,
        );
        assert(
          plainDialogues.some((t) => t.endsWith('？')) &&
            plainDialogues.some((t) => t.endsWith('?')) &&
            plainDialogues.some((t) => t.endsWith('...')),
          `ASS Dialogue lines failed to preserve '?' / '？' / '...'! Plain lines: ${JSON.stringify(plainDialogues)}`,
        );

        // 5. Verify Studio Workspace (studio.html?demo=1) Blu-ray preset & trailing period stripping
        const studioCheckPage = await context.newPage();
        const stErr = attachErrorCollector(studioCheckPage);
        try {
          await studioCheckPage.goto(`chrome-extension://${extensionId}/studio.html?demo=1`, {
            waitUntil: 'domcontentloaded',
          });
          const studioBlurayBtn = studioCheckPage.locator('[data-testid="sf-studio-preset-bluray"]').first();
          await studioBlurayBtn.waitFor({ state: 'visible', timeout: 8000 });
          await studioBlurayBtn.click();
          await studioCheckPage.waitForTimeout(250);

          const stOverlay = await waitForCondition(
            async () => {
              const ov = await getSubtitleOverlayText(studioCheckPage);
              return ov.translated && ov.original ? ov : null;
            },
            { timeoutMs: 8000, label: 'Studio demo Blu-ray subtitle overlay' },
          );
          assert(
            !stOverlay.translated.endsWith('。') &&
              !stOverlay.original.endsWith('.') &&
              stOverlay.original.includes(', '),
            `Studio Blu-ray subtitle failed trailing period strip or comma preservation: ${JSON.stringify(stOverlay)}`,
          );
          assert(stErr.pageErrors.length === 0, `Studio Blu-ray pageerror: ${stErr.pageErrors.join(' | ')}`);
        } finally {
          await studioCheckPage.close().catch(() => {});
        }

        // 6. Verify Options StyleTab Blu-ray controls, strip-period switch live toggle & sf-preview-bg-bright screenshot (21-options-bluray-studio.png)
        await optionsPage.bringToFront();
        await optionsPage.goto(`chrome-extension://${extensionId}/options.html`, {
          waitUntil: 'domcontentloaded',
        });
        const styleTab = optionsPage.locator('[data-testid="sf-opt-tab-style"]').first();
        await styleTab.waitFor({ state: 'visible', timeout: 6000 });
        await styleTab.click();

        const optBlurayCard = optionsPage.locator('[data-testid="sf-preset-bluray"]').first();
        await optBlurayCard.waitFor({ state: 'visible', timeout: 5000 });

        const prevTrans = optionsPage.locator('[data-testid="sf-preview-translated"]').first();
        const prevOrig = optionsPage.locator('[data-testid="sf-preview-original"]').first();
        await prevTrans.waitFor({ state: 'visible', timeout: 4000 });

        const strippedPreviewZh = (await prevTrans.innerText()).trim();
        const strippedPreviewEn = (await prevOrig.innerText()).trim();
        assert(
          !strippedPreviewZh.endsWith('。') && !strippedPreviewEn.endsWith('.'),
          `Options StyleTab preview retained trailing period while stripTrailingPeriod=true! zh="${strippedPreviewZh}", en="${strippedPreviewEn}"`,
        );

        // Toggle sf-style-strip-period OFF -> preview periods return; toggle back ON -> preview periods vanish!
        const stripSwitch = optionsPage.locator('[data-testid="sf-style-strip-period"]').first();
        await stripSwitch.scrollIntoViewIfNeeded();
        await stripSwitch.waitFor({ state: 'visible', timeout: 4000 });
        await stripSwitch.click();
        await optionsPage.waitForTimeout(200);
        const unstrippedZh = (await prevTrans.innerText()).trim();
        assert(
          unstrippedZh.endsWith('。'),
          `Toggling sf-style-strip-period OFF should restore trailing '。' in live preview, got "${unstrippedZh}"`,
        );
        await stripSwitch.click();
        await optionsPage.waitForTimeout(200);
        assert(
          !(await prevTrans.innerText()).trim().endsWith('。'),
          'Toggling sf-style-strip-period back ON failed to strip trailing period in live preview',
        );

        // Activate bright snowfield preview background (sf-preview-bg-bright) & capture 21-options-bluray-studio.png
        await optionsPage.evaluate(() => window.scrollTo(0, 0));
        await optionsPage.waitForTimeout(150);
        const brightBgBtn = optionsPage.locator('[data-testid="sf-preview-bg-bright"]').first();
        await brightBgBtn.waitFor({ state: 'visible', timeout: 4000 });
        await brightBgBtn.click();
        await optionsPage.waitForTimeout(300);

        await saveShot(
          optionsPage,
          '21-options-bluray-studio.png',
          'Options StyleTab Blu-ray mastering controls with bright snowfield 16:9 live preview',
        );

        assert(
          blurayErrors.trustedTypeErrors.length === 0 && blurayErrors.pageErrors.length === 0,
          `Blu-ray E2E page/TT errors: ${[...blurayErrors.trustedTypeErrors, ...blurayErrors.pageErrors].join(' | ')}`,
        );

        return `periodStrip=100%(keep ?/，/...), stroke=${goldStyle.transStrokeWidth}/${goldStyle.origStrokeWidth}px(paintOrder="${goldStyle.transPaintOrder}"), themes(gold/ice/uhd)+serif+karaoke=ok, ASS(WrapStyle:2,\\fad\\blur)=ok, shots=19,20,21`;
      } finally {
        await blurayPage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 33: True Browser requestFullscreen() 4-Topology Top-Layer Geometry & elementFromPoint Hit-Test
    //   1) YouTube <ytd-app> (min-height: 4200px + ytd-watch-flexy z-index: 2020) true fullscreen
    //      + responsive font scale-up + elementFromPoint(cx, cy) === subflow-player-overlay
    //      + fullscreen TranscriptSidebar (sf-sidebar) inside [0, innerHeight] + clean exit restoration
    //      + screenshot 22-youtube-true-fullscreen-bluray.png
    //   2) Inner Child Fullscreen (#yt-inner-fs-stage inside #movie_player): overlayHost migrates into fsEl & back
    //   3) Bare <video> Fullscreen (video.requestFullscreen()): SubFlow AI 字幕 TextTrack showing + VTTCue & auto-off
    //   4) Bilibili Ancestor Container Fullscreen (.bpx-player-container wrapping .bpx-player-video-area z-index: 68)
    // --------------------------------------------------------
    await runCheck('33. True requestFullscreen() 4-topology Top-Layer geometry & elementFromPoint occlusion matrix', async () => {
      // Ensure clean default Blu-ray classic-gold centered position before fullscreen geometry assertions
      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: {
          display: {
            visible: true,
            preset: 'bluray',
            blurayTheme: 'classic-gold',
            cinemaFontStyle: 'sans',
            mode: 'bilingual-trans-top',
            stripTrailingPeriod: true,
            positionXPercent: 50,
            positionYPercent: 86,
          },
        },
      });

      const inspectFullscreenSubtitleHit = async (page) =>
        page.evaluate(() => {
          const findOne = (root, sel) => {
            const d = root.querySelector(sel);
            if (d) return d;
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const inner = findOne(el.shadowRoot, sel);
                if (inner) return inner;
              }
            }
            return null;
          };

          const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
          const overlayHost = document.querySelector('subflow-player-overlay, [data-subflow-host="overlay"]');
          const sidebarHost = document.querySelector('subflow-transcript-sidebar, [data-subflow-host="sidebar"]');
          const box = findOne(document, '[data-testid="sf-subtitle-box"]');
          const trans = findOne(document, '[data-testid="sf-subtitle-translated"]');
          const orig = findOne(document, '[data-testid="sf-subtitle-original"]');

          if (!overlayHost || !box) {
            return {
              ok: false,
              reason: !overlayHost ? 'missing overlayHost' : 'missing sf-subtitle-box',
              fsTag: fsEl ? fsEl.tagName : null,
            };
          }

          const rect = box.getBoundingClientRect();
          const cx = Math.round(rect.left + rect.width / 2);
          const cy = Math.round(rect.top + rect.height / 2);
          const inViewport =
            rect.width > 100 &&
            rect.height > 30 &&
            rect.left >= 0 &&
            rect.right <= window.innerWidth &&
            rect.bottom <= window.innerHeight &&
            rect.top >= window.innerHeight * 0.45;

          const topHit =
            cx >= 0 && cx < window.innerWidth && cy >= 0 && cy < window.innerHeight
              ? document.elementFromPoint(cx, cy)
              : null;
          const hitIsOverlayHost = Boolean(
            topHit &&
              (topHit.tagName.toLowerCase() === 'subflow-player-overlay' ||
                topHit.getAttribute('data-subflow-host') === 'overlay'),
          );
          const shadowHit =
            hitIsOverlayHost && overlayHost.shadowRoot
              ? overlayHost.shadowRoot.elementFromPoint(cx, cy)
              : null;
          const shadowHitsBox = Boolean(
            shadowHit && shadowHit.closest && shadowHit.closest('[data-testid="sf-subtitle-box"]'),
          );

          // Upper-left empty video corner must pass clicks through (overlayHost pointer-events: none)
          const cornerHit = document.elementFromPoint(48, 48);
          const cornerBlockedByOverlay = Boolean(
            cornerHit &&
              (cornerHit.tagName.toLowerCase() === 'subflow-player-overlay' ||
                cornerHit.getAttribute('data-subflow-host') === 'overlay'),
          );

          const hostSt = getComputedStyle(overlayHost);
          const sbHostSt = sidebarHost ? getComputedStyle(sidebarHost) : null;

          return {
            ok: true,
            fsTag: fsEl ? fsEl.tagName : null,
            fsId: fsEl ? fsEl.id || '' : '',
            fsClass: fsEl ? fsEl.className || '' : '',
            innerW: window.innerWidth,
            innerH: window.innerHeight,
            rect: {
              left: Math.round(rect.left),
              top: Math.round(rect.top),
              right: Math.round(rect.right),
              bottom: Math.round(rect.bottom),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
            cx,
            cy,
            inViewport,
            centeredX: Math.abs(cx - window.innerWidth / 2) <= 28,
            hitTag: topHit ? topHit.tagName : null,
            hitId: topHit ? topHit.id || '' : '',
            hitDataHost: topHit ? topHit.getAttribute('data-subflow-host') || '' : '',
            hitIsOverlayHost,
            shadowHitsBox,
            cornerBlockedByOverlay,
            overlayParentTag: overlayHost.parentElement ? overlayHost.parentElement.tagName : null,
            overlayParentId: overlayHost.parentElement ? overlayHost.parentElement.id || '' : '',
            overlayParentClass: overlayHost.parentElement ? overlayHost.parentElement.className || '' : '',
            overlayPos: hostSt.position,
            overlayZIndex: hostSt.zIndex,
            overlayFsAttr: overlayHost.getAttribute('data-subflow-fullscreen'),
            sidebarParentTag:
              sidebarHost && sidebarHost.parentElement ? sidebarHost.parentElement.tagName : null,
            sidebarPos: sbHostSt ? sbHostSt.position : null,
            sidebarFsAttr: sidebarHost ? sidebarHost.getAttribute('data-subflow-fullscreen') : null,
            transFontPx: trans ? Number.parseFloat(getComputedStyle(trans).fontSize) || 0 : 0,
            origFontPx: orig ? Number.parseFloat(getComputedStyle(orig).fontSize) || 0 : 0,
          };
        });

      // ----------------------------------------------------------------------
      // Topology 1, 3 & 4 on YouTube Mock (/youtube?v=bluray)
      // ----------------------------------------------------------------------
      const fsPage = await context.newPage();
      const fsErrors = attachErrorCollector(fsPage);
      let ytFsMetrics;
      let innerFsMetrics;
      let bareTrackSnapshot;
      let biliFsMetrics;

      try {
        await fsPage.goto(`${mock.origin}/youtube?v=bluray`, { waitUntil: 'domcontentloaded' });
        await fsPage.waitForSelector('#movie_player', { timeout: 10000 });
        await fsPage.waitForTimeout(650);
        await seekVideo(fsPage, '#yt-video', 2.52);

        let initialSub = await getSubtitleOverlayText(fsPage);
        if (!initialSub.translated.includes('别担心')) {
          const pill = fsPage.locator('[data-testid="sf-trigger-pill"]').first();
          if (await pill.isVisible().catch(() => false)) {
            await pill.click();
          }
          initialSub = await waitForCondition(
            async () => {
              await seekVideo(fsPage, '#yt-video', 2.52);
              const info = await getSubtitleOverlayText(fsPage);
              return info.translated.includes('别担心') && info.original.includes('Claude Code')
                ? info
                : null;
            },
            { timeoutMs: 12000, intervalMs: 180, label: 'windowed Blu-ray subtitle before fullscreen' },
          );
        }

        // Verify mock DOM faithfully reproduces <ytd-app> >= 4200px + <ytd-watch-flexy> z-index: 2020
        const mockStructure = await fsPage.evaluate(() => {
          const app = document.querySelector('ytd-app');
          const flexy = document.querySelector('ytd-watch-flexy');
          const mp = document.getElementById('movie_player');
          return {
            hasApp: Boolean(app),
            appScrollH: app ? app.scrollHeight : 0,
            flexyZ: flexy ? getComputedStyle(flexy).zIndex : '',
            mpW: mp ? Math.round(mp.getBoundingClientRect().width) : 0,
            mpH: mp ? Math.round(mp.getBoundingClientRect().height) : 0,
          };
        });
        assert(
          mockStructure.hasApp && mockStructure.appScrollH >= 4200 && mockStructure.flexyZ === '2020',
          `YouTube mock <ytd-app> topology invalid: ${JSON.stringify(mockStructure)}`,
        );

        const windowedSnap = await inspectFullscreenSubtitleHit(fsPage);
        assert(
          windowedSnap.ok && windowedSnap.hitIsOverlayHost,
          `Windowed pre-fullscreen subtitle hit-test failed: ${JSON.stringify(windowedSnap)}`,
        );

        // ==== 1) YouTube <ytd-app>.requestFullscreen() via real user-gesture click ====
        await fsPage.click('#btn-yt-fullscreen');
        await waitForCondition(
          async () => {
            const tag = await fsPage.evaluate(() => document.fullscreenElement?.tagName || null);
            return tag === 'YTD-APP' ? tag : null;
          },
          { timeoutMs: 5000, intervalMs: 80, label: 'document.fullscreenElement === YTD-APP' },
        );
        // Allow post-fullscreen ResizeObserver + rAF/320ms measurement resync to settle
        await fsPage.waitForTimeout(420);
        await seekVideo(fsPage, '#yt-video', 2.52);
        await fsPage.waitForTimeout(120);

        ytFsMetrics = await inspectFullscreenSubtitleHit(fsPage);
        assert(ytFsMetrics.ok, `YouTube <ytd-app> fullscreen subtitle missing: ${JSON.stringify(ytFsMetrics)}`);
        assert(
          ytFsMetrics.fsTag === 'YTD-APP',
          `Expected document.fullscreenElement.tagName === 'YTD-APP', got ${ytFsMetrics.fsTag}`,
        );
        assert(
          ytFsMetrics.overlayParentId === 'movie_player',
          `overlayHost must stay inside #movie_player during <ytd-app> ancestor fullscreen, but was moved to <${ytFsMetrics.overlayParentTag}#${ytFsMetrics.overlayParentId}>!`,
        );
        assert(
          ytFsMetrics.inViewport && ytFsMetrics.centeredX,
          `YouTube <ytd-app> fullscreen subtitle fell outside lower golden viewing zone [0,${ytFsMetrics.innerW}]x[${Math.round(ytFsMetrics.innerH * 0.45)},${ytFsMetrics.innerH}]! rect=${JSON.stringify(ytFsMetrics.rect)}`,
        );
        assert(
          ytFsMetrics.hitIsOverlayHost && ytFsMetrics.shadowHitsBox,
          `YouTube <ytd-app> fullscreen subtitle OCCLUDED at (${ytFsMetrics.cx},${ytFsMetrics.cy})! elementFromPoint hit <${ytFsMetrics.hitTag}#${ytFsMetrics.hitId}> instead of subflow-player-overlay!`,
        );
        assert(
          !ytFsMetrics.cornerBlockedByOverlay,
          'overlayHost blocked empty video corner (48,48) — pointer-events: none violated!',
        );
        assert(
          ytFsMetrics.transFontPx > windowedSnap.transFontPx * 1.2 &&
            ytFsMetrics.origFontPx > windowedSnap.origFontPx * 1.2,
          `Fullscreen subtitle font did not responsively scale with 100vw player! windowed=${windowedSnap.transFontPx}/${windowedSnap.origFontPx}px -> fullscreen=${ytFsMetrics.transFontPx}/${ytFsMetrics.origFontPx}px`,
        );

        // Verify TranscriptSidebar (sf-sidebar) inside <ytd-app> fullscreen (incl. while ytd-app is scrolled!)
        await openSidebar(fsPage);
        await fsPage.waitForTimeout(220);
        const sbFsCheck = await fsPage.evaluate(() => {
          const app = document.querySelector('ytd-app');
          if (app) app.scrollTop = 640;
          const findOne = (root, sel) => {
            const d = root.querySelector(sel);
            if (d) return d;
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const inner = findOne(el.shadowRoot, sel);
                if (inner) return inner;
              }
            }
            return null;
          };
          const sb = findOne(document, '[data-testid="sf-sidebar"], [data-testid="sf-transcript-sidebar"]');
          const sbHost = document.querySelector('subflow-transcript-sidebar, [data-subflow-host="sidebar"]');
          if (!sb || !sbHost) {
            if (app) app.scrollTop = 0;
            return { ok: false, reason: 'missing sf-sidebar or sidebarHost' };
          }
          const r = sb.getBoundingClientRect();
          const hit = document.elementFromPoint(
            Math.round(r.left + r.width / 2),
            Math.round(Math.min(window.innerHeight - 20, Math.max(20, r.top + r.height / 2))),
          );
          if (app) app.scrollTop = 0;
          return {
            ok: true,
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
            width: Math.round(r.width),
            height: Math.round(r.height),
            innerH: window.innerHeight,
            hitTag: hit ? hit.tagName : null,
            hitIsSidebar: Boolean(
              hit &&
                (hit.tagName.toLowerCase() === 'subflow-transcript-sidebar' ||
                  hit.getAttribute('data-subflow-host') === 'sidebar'),
            ),
            sbHostParent: sbHost.parentElement ? sbHost.parentElement.tagName : null,
          };
        });
        assert(
          sbFsCheck.ok &&
            sbFsCheck.width >= 300 &&
            sbFsCheck.top >= -2 &&
            sbFsCheck.bottom <= sbFsCheck.innerH + 2 &&
            sbFsCheck.height <= sbFsCheck.innerH + 4 &&
            sbFsCheck.hitIsSidebar,
          `Fullscreen TranscriptSidebar stretched/scrolled outside [0, innerHeight] or occluded by ytd-watch-flexy! Got: ${JSON.stringify(sbFsCheck)}`,
        );

        await closeSidebarIfOpen(fsPage);
        await closePopoverIfOpen(fsPage);

        // Hide YouTube bottom bar (ytp-autohide) & dismiss any transient cache toast for pristine fullscreen Blu-ray shot
        await fsPage.evaluate(() => {
          const app = document.querySelector('ytd-app');
          if (app) app.scrollTop = 0;
          const p = document.getElementById('movie_player');
          const c = document.querySelector('.ytp-chrome-bottom');
          if (p) p.classList.add('ytp-autohide');
          if (c) c.style.opacity = '0';
        });
        await seekVideo(fsPage, '#yt-video', 2.52);
        await fsPage.waitForTimeout(400);

        const preShotCheck = await inspectFullscreenSubtitleHit(fsPage);
        assert(
          preShotCheck.ok &&
            preShotCheck.fsTag === 'YTD-APP' &&
            preShotCheck.inViewport &&
            preShotCheck.hitIsOverlayHost,
          `Pre-screenshot fullscreen verification failed: ${JSON.stringify(preShotCheck)}`,
        );
        await saveShot(
          fsPage,
          '22-youtube-true-fullscreen-bluray.png',
          'YouTube <ytd-app> true requestFullscreen() Blu-ray classic-gold bilingual subtitles in golden viewing zone',
        );

        await fsPage.evaluate(() => {
          const p = document.getElementById('movie_player');
          const c = document.querySelector('.ytp-chrome-bottom');
          if (p) p.classList.remove('ytp-autohide');
          if (c) c.style.opacity = '';
        });

        // Exit <ytd-app> fullscreen via #btn-exit-fullscreen click and assert 100% clean DOM restoration
        await fsPage.locator('#btn-exit-fullscreen').click();
        await waitForCondition(
          async () => (await fsPage.evaluate(() => document.fullscreenElement === null)) || null,
          { timeoutMs: 5000, intervalMs: 80, label: 'exit <ytd-app> fullscreen' },
        );
        await fsPage.evaluate(() => window.scrollTo(0, 0));
        await fsPage.waitForTimeout(350);

        const afterExitYt = await inspectFullscreenSubtitleHit(fsPage);
        assert(
          afterExitYt.ok &&
            afterExitYt.fsTag === null &&
            afterExitYt.overlayParentId === 'movie_player' &&
            afterExitYt.overlayPos === 'absolute' &&
            !afterExitYt.overlayFsAttr &&
            afterExitYt.sidebarParentTag === 'BODY' &&
            afterExitYt.sidebarPos === 'fixed' &&
            !afterExitYt.sidebarFsAttr &&
            afterExitYt.hitIsOverlayHost,
          `Clean restoration after exiting <ytd-app> fullscreen failed: ${JSON.stringify(afterExitYt)}`,
        );
        await assertOverlayGeometry(fsPage, '#movie_player', ['sf-subtitle-box']);

        // ==== 2) Inner Child Fullscreen (#yt-inner-fs-stage inside #movie_player) ====
        await fsPage.click('#btn-inner-fullscreen');
        await waitForCondition(
          async () => {
            const id = await fsPage.evaluate(() => document.fullscreenElement?.id || null);
            return id === 'yt-inner-fs-stage' ? id : null;
          },
          { timeoutMs: 5000, intervalMs: 80, label: 'document.fullscreenElement === #yt-inner-fs-stage' },
        );
        await fsPage.waitForTimeout(380);
        await seekVideo(fsPage, '#yt-video', 2.52);
        await fsPage.waitForTimeout(100);

        innerFsMetrics = await inspectFullscreenSubtitleHit(fsPage);
        assert(
          innerFsMetrics.ok &&
            innerFsMetrics.overlayParentId === 'yt-inner-fs-stage' &&
            innerFsMetrics.inViewport &&
            innerFsMetrics.hitIsOverlayHost,
          `Inner child fullscreen failed to migrate overlayHost into #yt-inner-fs-stage or occluded: ${JSON.stringify(innerFsMetrics)}`,
        );

        await fsPage.evaluate(() => document.getElementById('btn-exit-fullscreen')?.click());
        await waitForCondition(
          async () => (await fsPage.evaluate(() => document.fullscreenElement === null)) || null,
          { timeoutMs: 5000, intervalMs: 80, label: 'exit inner child fullscreen' },
        );
        await fsPage.waitForTimeout(300);

        const afterInnerExit = await inspectFullscreenSubtitleHit(fsPage);
        assert(
          afterInnerExit.ok &&
            afterInnerExit.overlayParentId === 'movie_player' &&
            afterInnerExit.overlayPos === 'absolute' &&
            afterInnerExit.hitIsOverlayHost,
          `overlayHost did not migrate back to #movie_player after inner child fullscreen exit: ${JSON.stringify(afterInnerExit)}`,
        );
        await assertOverlayGeometry(fsPage, '#movie_player', ['sf-subtitle-box']);

        // ==== 3) Bare <video> Fullscreen (video.requestFullscreen() -> native TextTrack + VTTCue) ====
        await fsPage.click('#btn-video-fullscreen');
        await waitForCondition(
          async () => {
            const tag = await fsPage.evaluate(() => document.fullscreenElement?.tagName || null);
            return tag === 'VIDEO' ? tag : null;
          },
          { timeoutMs: 5000, intervalMs: 80, label: 'document.fullscreenElement === VIDEO' },
        );

        bareTrackSnapshot = await waitForCondition(
          async () =>
            fsPage.evaluate(() => {
              const v = document.getElementById('yt-video');
              if (!v || !v.textTracks) return null;
              for (let i = 0; i < v.textTracks.length; i++) {
                const tt = v.textTracks[i];
                if (tt.label && tt.label.includes('SubFlow')) {
                  const cueTexts = tt.cues ? Array.from(tt.cues).map((c) => c.text) : [];
                  if (tt.mode === 'showing' && cueTexts.length >= 3) {
                    return { label: tt.label, mode: tt.mode, cueCount: cueTexts.length, cue0: cueTexts[0] };
                  }
                }
              }
              return null;
            }),
          { timeoutMs: 5000, intervalMs: 100, label: 'SubFlow AI 字幕 native TextTrack showing with VTTCues' },
        );
        assert(
          bareTrackSnapshot.cue0.includes('如果你觉得自己在 Claude Code 方面落后于人，别担心') &&
            bareTrackSnapshot.cue0.includes("when it comes to Claude Code, don't worry") &&
            !bareTrackSnapshot.cue0.includes('别担心。') &&
            !bareTrackSnapshot.cue0.includes("don't worry."),
          `Bare <video> VTTCue bilingual text / period strip mismatch: ${JSON.stringify(bareTrackSnapshot)}`,
        );

        await fsPage.evaluate(() => document.getElementById('btn-exit-fullscreen')?.click());
        await waitForCondition(
          async () => (await fsPage.evaluate(() => document.fullscreenElement === null)) || null,
          { timeoutMs: 5000, intervalMs: 80, label: 'exit bare <video> fullscreen' },
        );
        await fsPage.waitForTimeout(300);

        const trackAfterBareExit = await fsPage.evaluate(() => {
          const v = document.getElementById('yt-video');
          if (!v || !v.textTracks) return null;
          for (let i = 0; i < v.textTracks.length; i++) {
            const tt = v.textTracks[i];
            if (tt.label && tt.label.includes('SubFlow')) return tt.mode;
          }
          return 'none';
        });
        assert(
          trackAfterBareExit === 'disabled',
          `Expected SubFlow native TextTrack to auto-disable after exiting bare <video> fullscreen, got mode="${trackAfterBareExit}"`,
        );
        const afterBareDom = await inspectFullscreenSubtitleHit(fsPage);
        assert(
          afterBareDom.ok && afterBareDom.hitIsOverlayHost,
          `Custom DOM subtitle overlay did not resume after exiting bare <video> fullscreen: ${JSON.stringify(afterBareDom)}`,
        );
        assert(
          fsErrors.pageErrors.length === 0 && fsErrors.trustedTypeErrors.length === 0,
          `YouTube fullscreen page/TT error: ${[...fsErrors.trustedTypeErrors, ...fsErrors.pageErrors].join(' | ')}`,
        );
      } finally {
        await fsPage.close().catch(() => {});
      }

      // ----------------------------------------------------------------------
      // Topology 2: Bilibili Ancestor Container Fullscreen (.bpx-player-container -> .bpx-player-video-area z-index: 68)
      // ----------------------------------------------------------------------
      const biliFsPage = await context.newPage();
      const biliFsErrors = attachErrorCollector(biliFsPage);
      try {
        await biliFsPage.goto(`${mock.origin}/bilibili?bvid=BV1demo&p=1`, {
          waitUntil: 'domcontentloaded',
        });
        await biliFsPage.waitForSelector('.bpx-player-container', { timeout: 10000 });
        await waitForCondition(
          async () => (await biliFsPage.locator('#bili-status').innerText()).includes('ai_subtitle loaded'),
          { timeoutMs: 8000, label: 'Bilibili fullscreen test wbi/v2 + ai_subtitle fetch' },
        );
        await biliFsPage.waitForTimeout(500);
        await seekVideo(biliFsPage, '#bili-video', 1.5);

        let biliSub = await getSubtitleOverlayText(biliFsPage);
        if (!/[\u4e00-\u9fff]{3,}/.test(biliSub.translated)) {
          const pill = biliFsPage.locator('[data-testid="sf-trigger-pill"]').first();
          if (await pill.isVisible().catch(() => false)) {
            await pill.click();
          }
          biliSub = await waitForCondition(
            async () => {
              await seekVideo(biliFsPage, '#bili-video', 1.5);
              const info = await getSubtitleOverlayText(biliFsPage);
              return /[\u4e00-\u9fff]{3,}/.test(info.translated) ? info : null;
            },
            { timeoutMs: 12000, intervalMs: 180, label: 'Bilibili subtitle before fullscreen' },
          );
        }

        await biliFsPage.click('#btn-bili-fullscreen');
        await waitForCondition(
          async () =>
            biliFsPage.evaluate(() =>
              document.fullscreenElement?.classList.contains('bpx-player-container') ? true : null,
            ),
          { timeoutMs: 5000, intervalMs: 80, label: 'document.fullscreenElement === .bpx-player-container' },
        );
        await biliFsPage.waitForTimeout(380);
        await seekVideo(biliFsPage, '#bili-video', 1.5);
        await biliFsPage.waitForTimeout(100);

        biliFsMetrics = await inspectFullscreenSubtitleHit(biliFsPage);
        assert(
          biliFsMetrics.ok &&
            String(biliFsMetrics.overlayParentClass).includes('bpx-player-video-area') &&
            biliFsMetrics.inViewport &&
            biliFsMetrics.hitIsOverlayHost &&
            biliFsMetrics.shadowHitsBox,
          `Bilibili .bpx-player-container fullscreen subtitle occluded or mis-parented: ${JSON.stringify(biliFsMetrics)}`,
        );

        await biliFsPage.evaluate(() => document.getElementById('btn-bili-exit-fullscreen')?.click());
        await waitForCondition(
          async () => (await biliFsPage.evaluate(() => document.fullscreenElement === null)) || null,
          { timeoutMs: 5000, intervalMs: 80, label: 'exit Bilibili fullscreen' },
        );
        await biliFsPage.waitForTimeout(300);
        await assertOverlayGeometry(biliFsPage, '.bpx-player-video-area', ['sf-subtitle-box']);
        assert(biliFsErrors.pageErrors.length === 0, `Bilibili fullscreen pageerror: ${biliFsErrors.pageErrors.join(' | ')}`);
      } finally {
        await biliFsPage.close().catch(() => {});
      }

      return `ytd-app(rect=${ytFsMetrics.rect.left},${ytFsMetrics.rect.top}..${ytFsMetrics.rect.bottom}/${ytFsMetrics.innerH}, font=${ytFsMetrics.transFontPx}px, hit=subflow-player-overlay, sidebar=ok, shot=22), innerChild(migrated+restored=ok), bareVideo(TextTrack=${bareTrackSnapshot.cueCount}cues->disabled=ok), bilibili(bpx-container hit=ok)`;
    });

    // --------------------------------------------------------
    // Scenario 34: Pixel & Functional Verification of `AI 专家: 智能选择 (...)` + `启用 AI 精翻 Pro` Control Card,
    //   34+ World Languages Dropdowns, Hover Tooltip & Pre-Flight SemanticDigest + Locked Glossary Injection
    // --------------------------------------------------------
    await runCheck('34. AI 专家 & 启用 AI 精翻 Pro card: 3-row UI, hover tooltip, >=34 target langs & Pre-Flight locked glossary', async () => {
      mock.resetChaos();
      mock.resetStats();

      const EXPECTED_TOOLTIP =
        '开启后，翻译时 AI 会自动关联上下文，深度理解当前语境，翻译质量更优。';
      const REQUIRED_TARGET_LANGS = [
        'zh-CN',
        'zh-TW',
        'yue',
        'en',
        'ja',
        'ko',
        'fr',
        'de',
        'es',
        'ru',
        'ar',
        'th',
        'vi',
        'it',
        'tr',
      ];

      // Configure both deepseek (for authentic Screenshot 1/2 whale badge preview) and custom-llm pointing at local mock
      const curSet = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(curSet?.ok, `GET_SETTINGS failed before Check 34: ${JSON.stringify(curSet)}`);
      const nextProfiles = curSet.data.llm.profiles.map((p) =>
        p.id === 'deepseek'
          ? { ...p, baseUrl: `${mock.origin}/v1`, apiKey: 'mock-llm-token-valid-123', model: 'deepseek-chat' }
          : p.id === 'custom-llm'
            ? { ...p, baseUrl: `${mock.origin}/v1`, apiKey: 'mock-llm-token-valid-123', model: 'mock-llm-1' }
            : p,
      );
      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: {
          llm: { activeProfileId: 'deepseek', fallbackProfileId: '', profiles: nextProfiles },
          translation: { enabled: true, sourceLang: 'auto', targetLang: 'zh-CN' },
          refine: { enabled: true, expertId: 'auto' },
        },
      });

      // 1. Popup verification (`popup.html`) + tooltip hover screenshot `23-popup-ai-refine-card.png`
      const popupPage = await context.newPage();
      const popErrors = attachErrorCollector(popupPage);
      let popupTargetCount = 0;
      let popupSourceCount = 0;

      try {
        await popupPage.setViewportSize({ width: 380, height: 640 });
        await popupPage.goto(`chrome-extension://${extensionId}/popup.html`, {
          waitUntil: 'domcontentloaded',
        });
        const refineCard = popupPage.locator('[data-testid="sf-refine-card"]').first();
        await refineCard.waitFor({ state: 'visible', timeout: 6000 });
        await popupPage.waitForTimeout(250);

        const cardText = await refineCard.innerText();
        assert(
          cardText.includes('翻译服务') &&
            cardText.includes('AI 专家') &&
            cardText.includes('启用 AI 精翻') &&
            cardText.includes('Pro'),
          `sf-refine-card missing expected 3-row copy (翻译服务 / AI 专家 / 启用 AI 精翻 / Pro)! Got:\n${cardText}`,
        );

        const providerSelect = refineCard.locator('[data-testid="sf-refine-provider-select"]').first();
        const expertSelect = refineCard.locator('[data-testid="sf-refine-expert-select"]').first();
        const helpBtn = refineCard.locator('[data-testid="sf-refine-help"]').first();
        const toggleBtn = refineCard.locator('[data-testid="sf-refine-toggle"]').first();
        await providerSelect.waitFor({ state: 'visible', timeout: 3000 });
        await expertSelect.waitFor({ state: 'visible', timeout: 3000 });
        await helpBtn.waitFor({ state: 'visible', timeout: 3000 });
        await toggleBtn.waitFor({ state: 'visible', timeout: 3000 });

        const expertOptTexts = await expertSelect.locator('option').allInnerTexts();
        assert(
          expertOptTexts.length >= 16 && expertOptTexts.some((t) => /智能选择\s*\(/.test(t)),
          `Expected >= 16 AI expert options including "智能选择 (...)", got ${expertOptTexts.length}: ${JSON.stringify(expertOptTexts.slice(0, 5))}`,
        );

        // Verify SOURCE_LANGUAGES (>= 36) & TARGET_LANGUAGES (>= 34) dropdowns in Popup
        const langCounts = await popupPage.evaluate(() => {
          const srcSel = document.querySelector('[data-testid="sf-popup-source-lang"]');
          const tgtSel = document.querySelector('[data-testid="sf-popup-target-lang"]');
          const srcCodes = srcSel ? Array.from(srcSel.querySelectorAll('option')).map((o) => o.value) : [];
          const tgtCodes = tgtSel ? Array.from(tgtSel.querySelectorAll('option')).map((o) => o.value) : [];
          return { srcCodes, tgtCodes };
        });
        popupSourceCount = langCounts.srcCodes.length;
        popupTargetCount = langCounts.tgtCodes.length;
        assert(
          popupTargetCount >= 34,
          `Expected >= 34 target languages in sf-popup-target-lang, got ${popupTargetCount}`,
        );
        assert(
          popupSourceCount >= 36 &&
            langCounts.srcCodes.includes('auto') &&
            langCounts.srcCodes.includes('multi'),
          `Expected >= 36 source options (auto + multi + 34 langs) in sf-popup-source-lang, got ${popupSourceCount}`,
        );
        const missingLangs = REQUIRED_TARGET_LANGS.filter((code) => !langCounts.tgtCodes.includes(code));
        assert(
          missingLangs.length === 0,
          `TARGET_LANGUAGES missing required language code(s): ${missingLangs.join(', ')}`,
        );

        // Hover sf-refine-help -> assert sf-refine-tooltip visible with exact 32-char value copy
        await helpBtn.hover();
        const tooltip = refineCard.locator('[data-testid="sf-refine-tooltip"]').first();
        await tooltip.waitFor({ state: 'visible', timeout: 3000 });
        const tooltipText = (await tooltip.innerText()).trim();
        assert(
          tooltipText === EXPECTED_TOOLTIP,
          `sf-refine-tooltip text mismatch! Expected "${EXPECTED_TOOLTIP}", got "${tooltipText}"`,
        );

        const tooltipGeo = await popupPage.evaluate(() => {
          const root = document.querySelector('[data-testid="sf-popup-root"]');
          const tip = document.querySelector('[data-testid="sf-refine-tooltip"]');
          const removedWebBtn = document.querySelector('[data-testid="sf-popup-webpage-translate"]');
          if (!root || !tip) return { ok: false };
          const rr = root.getBoundingClientRect();
          const tr = tip.getBoundingClientRect();
          return {
            ok:
              removedWebBtn === null &&
              tr.width > 160 &&
              tr.height > 36 &&
              tr.left >= rr.left - 2 &&
              tr.right <= rr.right + 2 &&
              tr.top >= 0,
            tipW: Math.round(tr.width),
            tipH: Math.round(tr.height),
            hasRemovedWebBtn: Boolean(removedWebBtn),
          };
        });
        assert(
          tooltipGeo.ok,
          `Popup layout/tooltip overflow or leftover webpage bar in Check 34: ${JSON.stringify(tooltipGeo)}`,
        );

        await saveShot(
          popupPage,
          '23-popup-ai-refine-card.png',
          'Popup 3-row AI Refine Pro control card (DeepSeek + AI Expert smart selection + hovered value tooltip)',
        );

        // Verify BYOK free toggle persistence (OFF -> ON without paywall block)
        await popupPage.mouse.move(4, 4);
        await popupPage.waitForTimeout(120);
        await toggleBtn.click();
        await waitForCondition(
          async () => {
            const s = await sendBgMessage(popupPage, { type: 'GET_SETTINGS' });
            return s?.ok && s.data?.refine?.enabled === false ? true : null;
          },
          { timeoutMs: 4000, label: 'sf-refine-toggle OFF persistence' },
        );
        await toggleBtn.click();
        await waitForCondition(
          async () => {
            const s = await sendBgMessage(popupPage, { type: 'GET_SETTINGS' });
            return s?.ok && s.data?.refine?.enabled === true ? true : null;
          },
          { timeoutMs: 4000, label: 'sf-refine-toggle ON persistence' },
        );
        assert(popErrors.pageErrors.length === 0, `Popup Check 34 pageerror: ${popErrors.pageErrors.join(' | ')}`);
      } finally {
        await popupPage.close().catch(() => {});
      }

      // 2. Player QuickPopover + Pre-Flight SemanticDigest & Locked Glossary Injection Verification
      await sendBgMessage(extHelperPage, {
        type: 'DELETE_CACHE_VIDEO',
        videoKey: 'youtube:demo123:main',
      });
      mock.resetStats();

      const refineYtPage = await context.newPage();
      const refineYtErrors = attachErrorCollector(refineYtPage);
      let popoverExpertText = '';
      try {
        await refineYtPage.goto(`${mock.origin}/youtube?v=demo123`, { waitUntil: 'domcontentloaded' });
        await refineYtPage.waitForSelector('#movie_player', { timeout: 10000 });
        await waitForCondition(() => mock.stats.timedtextCalls >= 1, {
          timeoutMs: 8000,
          label: 'demo123 timedtext fetch for Check 34',
        });

        const pill = refineYtPage.locator('[data-testid="sf-trigger-pill"]').first();
        await pill.waitFor({ state: 'visible', timeout: 8000 });
        await seekVideo(refineYtPage, '#yt-video', 1.8);
        await pill.click();

        await waitForCondition(
          async () => {
            const ctrlVis = await refineYtPage
              .locator('[data-testid="sf-control-btn"]')
              .first()
              .isVisible()
              .catch(() => false);
            return ctrlVis && mock.stats.preflightCalls >= 1 && mock.stats.llmTranslateCalls >= 1
              ? true
              : null;
          },
          { timeoutMs: 20000, intervalMs: 200, label: 'Check 34 Pre-Flight + translation completion' },
        );

        // If Sprint Chunk #0 ran speculatively in parallel before Pre-Flight resolved on tiny 7-sentence demo123,
        // verify Pre-Flight fired AND verify subsequent re-translate / batch injects locked glossary & global summary!
        if (mock.stats.lockedGlossaryInjectedCalls === 0) {
          // Trigger translation-only regenerate or verify digest was persisted & injected on batch
          const regenPop = await openQuickPopover(refineYtPage);
          await regenPop.locator('[data-testid="sf-btn-regenerate"]').click();
          await waitForCondition(
            () => mock.stats.lockedGlossaryInjectedCalls >= 1,
            { timeoutMs: 15000, label: 'locked glossary & globalSummary injected into translation system prompt' },
          );
          await closePopoverIfOpen(refineYtPage);
        }

        assert(
          mock.stats.preflightCalls >= 1,
          `Expected >= 1 Pre-Flight SemanticDigest LLM call, got ${mock.stats.preflightCalls}`,
        );
        assert(
          mock.stats.lockedGlossaryInjectedCalls >= 1,
          `Expected subsequent translation batch system prompt to inject locked glossary & global summary, got lockedGlossaryInjectedCalls=${mock.stats.lockedGlossaryInjectedCalls}. Prompts=${JSON.stringify(mock.stats.capturedTranslateSystemPrompts.slice(-2))}`,
        );

        // Open Player QuickPopover and verify embedded sf-refine-card + 34 target languages
        const qPop = await openQuickPopover(refineYtPage);
        const popCard = qPop.locator('[data-testid="sf-refine-card"]').first();
        await popCard.waitFor({ state: 'visible', timeout: 4000 });
        const popCardText = await popCard.innerText();
        assert(
          popCardText.includes('翻译服务') &&
            popCardText.includes('AI 专家') &&
            popCardText.includes('启用 AI 精翻'),
          `QuickPopover sf-refine-card missing 3 rows: "${popCardText}"`,
        );

        popoverExpertText = await refineYtPage.evaluate(() => {
          const findOne = (root, sel) => {
            const d = root.querySelector(sel);
            if (d) return d;
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const inner = findOne(el.shadowRoot, sel);
                if (inner) return inner;
              }
            }
            return null;
          };
          const pop = findOne(document, '[data-testid="sf-quick-popover"]');
          if (!pop) return '';
          const expSel = pop.querySelector('[data-testid="sf-refine-expert-select"]');
          const selectedOpt = expSel?.querySelector('option:checked') || expSel?.querySelector('option');
          return selectedOpt?.textContent?.trim() || '';
        });
        assert(
          /智能选择\s*\(/.test(popoverExpertText),
          `QuickPopover AI 专家 row did not show "智能选择 (...)": got "${popoverExpertText}"`,
        );

        // Hover sf-refine-help inside Shadow DOM QuickPopover too!
        const popHelp = popCard.locator('[data-testid="sf-refine-help"]').first();
        await popHelp.hover();
        const popTip = popCard.locator('[data-testid="sf-refine-tooltip"]').first();
        await popTip.waitFor({ state: 'visible', timeout: 3000 });
        assert(
          (await popTip.innerText()).trim() === EXPECTED_TOOLTIP,
          'QuickPopover sf-refine-tooltip copy mismatch',
        );

        assert(
          refineYtErrors.pageErrors.length === 0 && refineYtErrors.trustedTypeErrors.length === 0,
          `Check 34 player errors: ${[...refineYtErrors.trustedTypeErrors, ...refineYtErrors.pageErrors].join(' | ')}`,
        );
      } finally {
        // Restore custom-llm as active profile for remaining checks
        await sendBgMessage(extHelperPage, {
          type: 'UPDATE_SETTINGS',
          patch: { llm: { activeProfileId: 'custom-llm' } },
        }).catch(() => {});
        await refineYtPage.close().catch(() => {});
      }

      return `popup(3-row+tooltip=ok, srcLangs=${popupSourceCount}, tgtLangs=${popupTargetCount}), quickPopover("${popoverExpertText}"), preflight=${mock.stats.preflightCalls}, lockedInjected=${mock.stats.lockedGlossaryInjectedCalls}, shot=23`;
    });

    // --------------------------------------------------------
    // Scenario 35: Magazine Ambient Hero `<video autoplay loop muted>` False-Positive Exclusion Check (`/magazine-ambient`)
    // --------------------------------------------------------
    await runCheck('35. Magazine ambient hero <video autoplay loop muted> false-positive exclusion (/magazine-ambient)', async () => {
      mock.resetChaos();
      mock.resetStats();

      const magPage = await context.newPage();
      const magErrors = attachErrorCollector(magPage);
      try {
        // 1. Pure editorial magazine page with 1200x600 silent looping hero <video autoplay loop muted playsinline> (NO controls)
        await magPage.goto(`${mock.origin}/magazine-ambient`, { waitUntil: 'domcontentloaded' });
        await magPage.waitForSelector('#ambient-hero-video', { timeout: 10000 });
        await magPage.waitForTimeout(1000);

        const ambientDomCheck = await magPage.evaluate(() => {
          const heroVid = document.getElementById('ambient-hero-video');
          const rect = heroVid ? heroVid.getBoundingClientRect() : null;
          const hosts = document.querySelectorAll(
            '[data-subflow-host], subflow-player-overlay, subflow-transcript-sidebar',
          );
          return {
            heroWidth: rect ? Math.round(rect.width) : 0,
            heroHeight: rect ? Math.round(rect.height) : 0,
            heroLoop: Boolean(heroVid?.loop),
            heroMuted: Boolean(heroVid?.muted),
            heroControls: Boolean(heroVid?.controls),
            injectedHostCount: hosts.length,
          };
        });

        assert(
          ambientDomCheck.heroWidth >= 1000 &&
            ambientDomCheck.heroHeight >= 500 &&
            ambientDomCheck.heroLoop &&
            ambientDomCheck.heroMuted &&
            !ambientDomCheck.heroControls,
          `Unexpected ambient hero video attributes: ${JSON.stringify(ambientDomCheck)}`,
        );
        assert(
          ambientDomCheck.injectedHostCount === 0,
          `Ambient hero <video autoplay loop muted> falsely received SubFlow UI injection! ${JSON.stringify(ambientDomCheck)}`,
        );

        const pillCount = await magPage.locator('[data-testid="sf-trigger-pill"]').count();
        assert(pillCount === 0, `Expected 0 trigger pills on /magazine-ambient, got ${pillCount}`);

        const magTabId = await extHelperPage.evaluate(async () => {
          const tabs = await chrome.tabs.query({});
          return tabs.find((t) => (t.url || '').includes('/magazine-ambient'))?.id ?? null;
        });
        assert(magTabId !== null, 'Could not locate /magazine-ambient tabId');

        const tabStateRes = await sendBgMessage(extHelperPage, {
          type: 'GET_TAB_STATE',
          tabId: magTabId,
        });
        assert(tabStateRes?.ok, `GET_TAB_STATE failed: ${JSON.stringify(tabStateRes)}`);
        assert(
          !tabStateRes.data?.videoContext && !tabStateRes.data?.state?.videoKey,
          `Magazine ambient hero video was falsely reported as VIDEO_DETECTED! state=${JSON.stringify(tabStateRes.data?.videoContext || tabStateRes.data?.state)}`,
        );

        await saveShot(
          magPage,
          '24-magazine-ambient-excluded.png',
          'NOEMA-style magazine page with 1200x600 silent looping ambient hero video stays 100% uninjected',
        );

        // 2. Mixed article page (/magazine-ambient?withRealVideo=1): ignores 1200x600 ambient hero loop, mounts strictly on 800x450 playable <video controls>!
        await magPage.goto(`${mock.origin}/magazine-ambient?withRealVideo=1`, {
          waitUntil: 'domcontentloaded',
        });
        await magPage.waitForSelector('#real-doc-video', { timeout: 10000 });

        const realPills = magPage.locator('[data-testid="sf-trigger-pill"]');
        await realPills.first().waitFor({ state: 'visible', timeout: 8000 });
        assert(
          (await realPills.count()) === 1,
          `Expected exactly 1 trigger pill on mixed magazine page (playable <video controls> only), got ${await realPills.count()}`,
        );

        const mixedCheck = await magPage.evaluate(() => {
          const hero = document.getElementById('hero-banner');
          const docWrap = document.getElementById('real-doc-wrapper');
          return {
            heroHasHost: Boolean(
              hero?.querySelector('[data-subflow-host], subflow-player-overlay'),
            ),
            realDocHasHost: Boolean(
              docWrap?.querySelector('[data-subflow-host], subflow-player-overlay'),
            ),
          };
        });
        assert(
          !mixedCheck.heroHasHost && mixedCheck.realDocHasHost,
          `SubFlow attached to wrong video on mixed article page: ${JSON.stringify(mixedCheck)}`,
        );

        assert(
          magErrors.trustedTypeErrors.length === 0 && magErrors.pageErrors.length === 0,
          `Magazine ambient check TT/page errors: ${[...magErrors.trustedTypeErrors, ...magErrors.pageErrors].join(' | ')}`,
        );

        return `pureAmbient(1200x600 loop+muted)=0 hosts & 0 videoKey, mixedPage=mounted strictly on #real-doc-wrapper (800x450 controls), 0 TT/pageerror, shot=24`;
      } finally {
        await magPage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 36: Multilingual Live Music Video (`ja`/`ko`/`fr`):
    //   Smart Spoken Track Routing (`ja` over sparse `en`), `音乐歌词` Expert, 14s Solo Clamp,
    //   Korean Word Spaces, Single-Span Accented French `français` Karaoke & Non-ASCII Word Click
    // --------------------------------------------------------
    await runCheck('36. Multilingual live MV (ja/ko/fr): ja track over sparse en, 音乐歌词 expert, 14s solo clamp, Korean spaces & français word click', async () => {
      mock.resetChaos();
      mock.resetStats();

      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: {
          segmentation: { enabled: true, mode: 'llm' },
          translation: { enabled: true, sourceLang: 'auto', targetLang: 'zh-CN' },
          refine: { enabled: true, expertId: 'auto' },
          display: {
            visible: true,
            preset: 'bluray',
            blurayTheme: 'classic-gold',
            mode: 'bilingual-trans-top',
            stripTrailingPeriod: true,
            karaokeHighlight: true,
            interactiveWordLookup: true,
          },
        },
      });
      await sendBgMessage(extHelperPage, {
        type: 'DELETE_CACHE_VIDEO',
        videoKey: 'youtube:multilang_live:main',
      });

      const musicPage = await context.newPage();
      const musicErrors = attachErrorCollector(musicPage);
      try {
        await musicPage.goto(`${mock.origin}/youtube?v=multilang_live`, {
          waitUntil: 'domcontentloaded',
        });
        await musicPage.waitForSelector('#movie_player', { timeout: 10000 });
        await musicPage.waitForTimeout(500);
        await seekVideo(musicPage, '#yt-video', 1.2);
        await musicPage.waitForTimeout(150);

        // When a manual track (.en) is also present on YouTube, idle TriggerPill defers to inline sf-control-btn -> QuickPopover "请求 AI 字幕"
        const pill = musicPage.locator('[data-testid="sf-trigger-pill"]').first();
        if (await pill.isVisible().catch(() => false)) {
          await pill.click();
        } else {
          const startPop = await openQuickPopover(musicPage);
          const reqBtn = startPop.locator('button:has-text("请求 AI 字幕")').first();
          await reqBtn.waitFor({ state: 'visible', timeout: 4000 });
          await reqBtn.click();
          await closePopoverIfOpen(musicPage);
        }

        await waitForCondition(
          async () => {
            const ctrlBtn = musicPage.locator('[data-testid="sf-control-btn"]').first();
            const phaseAttr = await ctrlBtn.getAttribute('data-phase').catch(() => '');
            return phaseAttr === 'ready' ? true : null;
          },
          { timeoutMs: 20000, intervalMs: 200, label: 'multilang_live pipeline uiPhase=ready' },
        );

        // 1. Assert SubFlow picked the true spoken `ja` track (NOT the uploaded sparse `en` track!)
        const mlTimedtext = mock.stats.timedtextRequests.filter((r) => r.vid === 'multilang_live');
        assert(
          mlTimedtext.some((r) => r.lang.toLowerCase().startsWith('ja')) &&
            !mlTimedtext.some((r) => r.lang.toLowerCase().startsWith('en')),
          `Expected SubFlow to select spoken 'ja' track instead of sparse 'en' track! Requests=${JSON.stringify(mlTimedtext)}`,
        );

        const cacheList = await sendBgMessage(extHelperPage, { type: 'LIST_CACHE' });
        const mlTrack = cacheList?.data?.find(
          (t) => t.videoKey === 'youtube:multilang_live:main' && t.segmentMode !== 'native',
        );
        assert(mlTrack, 'youtube:multilang_live:main segmented track not found in LIST_CACHE');
        assert(
          mlTrack.sourceLang === 'ja',
          `Expected cached track sourceLang === 'ja', got "${mlTrack.sourceLang}"`,
        );

        // 2. Assert AI 专家 auto-routed to `音乐歌词` (`智能选择 (音乐歌词)`)
        const qPop = await openQuickPopover(musicPage);
        const expertLabelInPop = await musicPage.evaluate(() => {
          const findOne = (root, sel) => {
            const d = root.querySelector(sel);
            if (d) return d;
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const inner = findOne(el.shadowRoot, sel);
                if (inner) return inner;
              }
            }
            return null;
          };
          const pop = findOne(document, '[data-testid="sf-quick-popover"]');
          const expSel = pop?.querySelector('[data-testid="sf-refine-expert-select"]');
          const selectedOpt = expSel?.querySelector('option:checked') || expSel?.querySelector('option');
          return selectedOpt?.textContent?.trim() || '';
        });
        await closePopoverIfOpen(musicPage);
        assert(
          /智能选择\s*\([^)]*音乐歌词/.test(expertLabelInPop),
          `Expected QuickPopover AI 专家 to route to "智能选择 (音乐歌词)", got "${expertLabelInPop}"`,
        );

        // 3. Assert 2-word phrase ("To speak") before 14s instrumental solo is visible at 9.5s,
        //    and clamped so it does NOT freeze on screen at +9s into the solo (18.5s)!
        const cueAtSpeak = await waitForCondition(
          async () => {
            await seekVideo(musicPage, '#yt-video', 9.5);
            const ov = await getSubtitleOverlayText(musicPage);
            return /speak/i.test(ov.original) ? ov : null;
          },
          { timeoutMs: 6000, intervalMs: 150, label: '2-word phrase "To speak" at 9.5s' },
        );
        assert(
          /大声说话/.test(cueAtSpeak.translated),
          `Expected Chinese lyric "会大声说话" at 9.5s, got "${cueAtSpeak.translated}"`,
        );

        await seekVideo(musicPage, '#yt-video', 18.5); // +9s into the 14s instrumental solo (9.5s -> 24.2s)
        await musicPage.waitForTimeout(250);
        const soloOverlay = await getSubtitleOverlayText(musicPage);
        assert(
          soloOverlay.overlayCount === 0 && soloOverlay.full === '',
          `2-word phrase froze on screen +9s into the 14s instrumental solo (t=18.5s)! Leaked overlay=${JSON.stringify(soloOverlay)}`,
        );

        // 4. Seek to Korean + French accented cue (t=6.45s, middle of "français" [6100..6900ms])
        const koFrOverlay = await waitForCondition(
          async () => {
            await seekVideo(musicPage, '#yt-video', 6.45);
            const ov = await getSubtitleOverlayText(musicPage);
            return /français/i.test(ov.original) ? ov : null;
          },
          { timeoutMs: 6000, intervalMs: 150, label: 'Korean & French accented cue at 6.45s' },
        );
        assert(
          koFrOverlay.original.includes('오늘 밤 노래해'),
          `Korean Hangul words lost inter-word spaces! Expected "오늘 밤 노래해", got "${koFrOverlay.original}"`,
        );

        const tokenAudit = await musicPage.evaluate(() => {
          const findAll = (root, sel) => {
            const out = [...root.querySelectorAll(sel)];
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) out.push(...findAll(el.shadowRoot, sel));
            }
            return out;
          };
          const readCleanText = (el) => {
            let acc = '';
            for (const child of el.childNodes) {
              if (child.nodeType === Node.TEXT_NODE) acc += child.nodeValue || '';
              else if (
                child.nodeType === Node.ELEMENT_NODE &&
                child.getAttribute('aria-hidden') !== 'true'
              ) {
                acc += readCleanText(child);
              }
            }
            return acc;
          };
          const origLines = findAll(document, '[data-testid="sf-subtitle-original"]');
          const orig = origLines[0];
          if (!orig) return { ok: false, tokens: [] };
          const wordSpans = [...orig.querySelectorAll('[data-word-token="true"]')];
          const tokens = wordSpans.map((s) => ({
            text: readCleanText(s).trim(),
            karaokeState: s.getAttribute('data-karaoke-state') || '',
          }));
          return {
            ok: true,
            dirAttr: orig.getAttribute('dir') || '',
            tokens,
          };
        });
        const tokenTexts = tokenAudit.tokens.map((t) => t.text);
        assert(
          tokenTexts.includes('français') &&
            tokenTexts.includes('élégant') &&
            !tokenTexts.includes('fran') &&
            !tokenTexts.includes('ais'),
          `Accented French word "français" / "élégant" was split at diacritics instead of a single [data-word-token="true"] span! Tokens=${JSON.stringify(tokenTexts)}`,
        );
        assert(
          tokenTexts.includes('오늘') && tokenTexts.includes('밤') && tokenTexts.includes('노래해'),
          `Korean words were not tokenized into individual clickable word spans! Tokens=${JSON.stringify(tokenTexts)}`,
        );

        // 5. Click non-ASCII word ("français") -> opens WordPopover with contextual meaning
        const lookupBefore = mock.stats.llmWordLookupCalls;
        const francaisSpan = musicPage
          .locator('[data-testid="sf-subtitle-original"] [data-word-token="true"]', {
            hasText: /^français$/i,
          })
          .first();
        await francaisSpan.waitFor({ state: 'visible', timeout: 4000 });
        await francaisSpan.click();

        const wordPopover = musicPage.locator('[data-testid="sf-word-popover"]').first();
        await wordPopover.waitFor({ state: 'visible', timeout: 8000 });
        await waitForCondition(
          () => mock.stats.llmWordLookupCalls > lookupBefore,
          { timeoutMs: 8000, label: 'non-ASCII word lookup LLM call' },
        );
        const wordPopText = await waitForCondition(
          async () => {
            const txt = await wordPopover.innerText().catch(() => '');
            return /français/i.test(txt) && /法语|法式/.test(txt) ? txt : null;
          },
          { timeoutMs: 8000, label: 'WordPopover rendered contextual meaning for français' },
        );

        await musicPage.evaluate(() => window.scrollTo(0, 0));
        await musicPage.waitForTimeout(150);
        await assertOverlayGeometry(musicPage, '#movie_player', ['sf-subtitle-box', 'sf-word-popover']);
        await saveShot(
          musicPage,
          '25-multilang-music-karaoke.png',
          'Multilingual live MV (ja/ko/fr) with spaced Korean, single-span accented French karaoke & WordPopover',
        );

        assert(
          musicErrors.trustedTypeErrors.length === 0 && musicErrors.pageErrors.length === 0,
          `Check 36 page/TT errors: ${[...musicErrors.trustedTypeErrors, ...musicErrors.pageErrors].join(' | ')}`,
        );

        return `track=ja(0 en fetches), expert="${expertLabelInPop}", soloClamp@18.5s=clean, tokens=${JSON.stringify(tokenTexts)}, wordClick=ok(${wordPopText.length} chars), shot=25`;
      } finally {
        await musicPage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 37: Zero-Stutter Post-Sprint Playback & 60fps Karaoke DOM Stability
    // --------------------------------------------------------
    await runCheck('37. Zero-stutter post-sprint follow-up chunk & 60fps karaoke DOM node stability', async () => {
      mock.resetChaos();
      mock.resetStats();

      await sendBgMessage(extHelperPage, {
        type: 'DELETE_CACHE_VIDEO',
        videoKey: 'youtube:long40m:main',
      });

      const smoothPage = await context.newPage();
      const smoothErrors = attachErrorCollector(smoothPage);
      try {
        await smoothPage.goto(`${mock.origin}/youtube?v=long40m`, { waitUntil: 'domcontentloaded' });
        await smoothPage.waitForSelector('#movie_player', { timeout: 10000 });
        await waitForCondition(() => mock.stats.timedtextCalls >= 1, {
          timeoutMs: 8000,
          label: 'long40m timedtext fetch for Check 37',
        });

        const pill = smoothPage.locator('[data-testid="sf-trigger-pill"]').first();
        await pill.waitFor({ state: 'visible', timeout: 8000 });
        await seekVideo(smoothPage, '#yt-video', 0.8);
        await smoothPage.waitForTimeout(220);

        const smoothTabId = await extHelperPage.evaluate(async () => {
          const tabs = await chrome.tabs.query({});
          return tabs.find((t) => (t.url || '').includes('v=long40m'))?.id ?? null;
        });
        assert(smoothTabId !== null, 'Could not resolve long40m tabId for Check 37');

        const startTs = performance.now();
        await pill.click();

        // 1. Wait for Sprint Chunk #0 TTFS at t=0.8s
        let sprint0Ms = -1;
        await waitForCondition(
          async () => {
            const ov = await getSubtitleOverlayText(smoothPage);
            if (/[\u4e00-\u9fff]{4,}/.test(ov.translated)) {
              sprint0Ms = Math.round(performance.now() - startTs);
              return true;
            }
            return null;
          },
          { timeoutMs: 6000, intervalMs: 40, label: 'Check 37 Sprint Chunk #0 TTFS' },
        );

        // 2. Immediately verify Follow-Up Chunk #1 (covering ~28.8s..66s right after Sprint Chunk #0)
        //    completes well ahead of 1x playback (< 6.5s wall-clock -> >29s safety margin ahead of playhead!)
        //    Note: long40m sentences have a 2,400ms acoustic gap (>1200ms mergeRanges threshold), so coveredRanges
        //    holds adjacent intervals [[100, ~26400], [28800, ~66400]].
        let followUp1Ms = -1;
        const followUpSnap = await waitForCondition(
          async () => {
            const tabRes = await sendBgMessage(extHelperPage, {
              type: 'GET_TAB_STATE',
              tabId: smoothTabId,
            });
            const ranges = tabRes?.data?.state?.coveredRanges || [];
            const coversSprint0 = ranges.some(([s, e]) => s <= 1500 && e >= 20000);
            const covers36s = ranges.some(([s, e]) => s <= 35000 && e >= 36000);
            if (coversSprint0 && covers36s) {
              followUp1Ms = Math.round(performance.now() - startTs);
              return ranges;
            }
            return null;
          },
          {
            timeoutMs: 9000,
            intervalMs: 80,
            label: 'Follow-Up Chunk #1 covering 36,000ms+ ahead of playhead',
          },
        );
        assert(
          followUp1Ms > 0 && followUp1Ms < 6500,
          `Follow-Up Chunk #1 took too long (${followUp1Ms}ms >= 6500ms), risking post-sprint starvation! Ranges=${JSON.stringify(followUpSnap)}`,
        );

        // Also seek right into Chunk #1's territory (t=35.0s) immediately to verify Chinese translation is already live on screen!
        const chunk1Screen = await waitForCondition(
          async () => {
            await seekVideo(smoothPage, '#yt-video', 35.0);
            const ov = await getSubtitleOverlayText(smoothPage);
            return /[\u4e00-\u9fff]{4,}/.test(ov.translated) ? ov : null;
          },
          { timeoutMs: 3000, intervalMs: 80, label: 'instant Chinese subtitle at 35.0s in Follow-Up Chunk #1' },
        );
        assert(
          chunk1Screen.translated.length >= 4,
          `Expected translated subtitle at 35.0s inside Chunk #1, got "${chunk1Screen.translated}"`,
        );

        // 3. 60fps Karaoke DOM Node Stability & Zero Intra-Word React Rerender Verification
        // Sentence 1 spans 3800ms..6080ms (7 words spaced 380ms apart: word #2 spans [4560..4940ms])
        await seekVideo(smoothPage, '#yt-video', 4.62);
        await smoothPage.waitForTimeout(120);

        const karaokeStability = await smoothPage.evaluate(async () => {
          const findOne = (root, sel) => {
            const d = root.querySelector(sel);
            if (d) return d;
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const inner = findOne(el.shadowRoot, sel);
                if (inner) return inner;
              }
            }
            return null;
          };
          const video = document.querySelector('#yt-video');
          const orig = findOne(document, '[data-testid="sf-subtitle-original"]');
          if (!video || !orig) return { ok: false, reason: 'missing video or sf-subtitle-original' };

          const initialWordNodes = [...orig.querySelectorAll('[data-testid="sf-karaoke-word"]')];
          if (initialWordNodes.length < 5) {
            return { ok: false, reason: `expected >=5 karaoke words, got ${initialWordNodes.length}` };
          }
          const activeIdx = initialWordNodes.findIndex(
            (n) => n.getAttribute('data-karaoke-state') === 'active',
          );
          if (activeIdx === -1) {
            return { ok: false, reason: 'no active karaoke word at t=4.62s' };
          }

          let childListMutations = 0;
          const observer = new MutationObserver((records) => {
            for (const rec of records) {
              if (rec.type === 'childList') childListMutations += rec.addedNodes.length + rec.removedNodes.length;
            }
          });
          observer.observe(orig, { childList: true, subtree: true });

          const readActiveSweepSignature = () => {
            const node = initialWordNodes[activeIdx];
            const pct = node.getAttribute('data-karaoke-pct') || '';
            const sweepChild = node.querySelector('[data-karaoke-sweep="1"]') || node.children[1];
            const bg = sweepChild ? sweepChild.style.backgroundImage || '' : '';
            return `${pct}|${bg}`;
          };

          const waitTwoFrames = () =>
            new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));

          const sig1 = readActiveSweepSignature();

          // Step 2 within the SAME active word (t = 4.74s)
          video.currentTime = 4.74;
          video.dispatchEvent(new Event('timeupdate'));
          await waitTwoFrames();
          const sig2 = readActiveSweepSignature();

          // Step 3 within the SAME active word (t = 4.86s)
          video.currentTime = 4.86;
          video.dispatchEvent(new Event('timeupdate'));
          await waitTwoFrames();
          const sig3 = readActiveSweepSignature();

          const afterIntraWordNodes = [...orig.querySelectorAll('[data-testid="sf-karaoke-word"]')];
          const intraWordSameRefs =
            afterIntraWordNodes.length === initialWordNodes.length &&
            afterIntraWordNodes.every((n, i) => n === initialWordNodes[i] && n.isConnected);
          const intraWordMutations = childListMutations;

          // Step 4 across word boundary into next word (t = 5.04s -> word activeIdx transitions active -> past)
          video.currentTime = 5.04;
          video.dispatchEvent(new Event('timeupdate'));
          await waitTwoFrames();
          observer.disconnect();

          const afterBoundaryNodes = [...orig.querySelectorAll('[data-testid="sf-karaoke-word"]')];
          const outerRefsPreservedAcrossWord =
            afterBoundaryNodes.length === initialWordNodes.length &&
            afterBoundaryNodes.every((n, i) => n === initialWordNodes[i] && n.isConnected);
          const prevWordState = initialWordNodes[activeIdx].getAttribute('data-karaoke-state');
          const prevWordTransition = initialWordNodes[activeIdx].style.transition || '';

          return {
            ok: true,
            wordCount: initialWordNodes.length,
            activeIdx,
            sig1,
            sig2,
            sig3,
            sweepAdvanced: sig1 !== sig3,
            intraWordSameRefs,
            intraWordMutations,
            outerRefsPreservedAcrossWord,
            prevWordState,
            hasColorTransitionRollback: /(?<![\w-])color\b/i.test(prevWordTransition),
          };
        });

        assert(
          karaokeStability.ok,
          `60fps karaoke DOM inspection failed: ${JSON.stringify(karaokeStability)}`,
        );
        assert(
          karaokeStability.sweepAdvanced,
          `Karaoke optical sweep did not advance across intra-word timestamps (4.62s -> 4.86s): ${JSON.stringify(karaokeStability)}`,
        );
        assert(
          karaokeStability.intraWordSameRefs && karaokeStability.intraWordMutations === 0,
          `Karaoke word spans recreated/mutated DOM nodes during intra-word sweep! ${JSON.stringify(karaokeStability)}`,
        );
        assert(
          karaokeStability.outerRefsPreservedAcrossWord &&
            karaokeStability.prevWordState === 'past' &&
            !karaokeStability.hasColorTransitionRollback,
          `Karaoke active->past transition unstable or has color rollback transition: ${JSON.stringify(karaokeStability)}`,
        );

        // Cleanly stop background job before closing tab
        await sendBgMessage(extHelperPage, {
          type: 'STOP_AI_SUBTITLE',
          tabId: smoothTabId,
          videoKey: 'youtube:long40m:main',
        }).catch(() => {});

        assert(
          smoothErrors.trustedTypeErrors.length === 0 && smoothErrors.pageErrors.length === 0,
          `Check 37 page/TT errors: ${[...smoothErrors.trustedTypeErrors, ...smoothErrors.pageErrors].join(' | ')}`,
        );

        return `sprint0=${sprint0Ms}ms, followUp1(>=36s)=${followUp1Ms}ms (>29s ahead of 1x!), intraWordMutations=${karaokeStability.intraWordMutations}, sameRefs=true, colorRollback=false`;
      } finally {
        await smoothPage.close().catch(() => {});
      }
    });

    // --------------------------------------------------------
    // Scenario 38: Native Subtitle Detection Resilience (No False "无字幕" / ASR_NOT_CONFIGURED)
    // --------------------------------------------------------
    await runCheck(
      '38. Native subtitle resilience (Bilibili SSR list, YouTube stale SPA async player, dynamic HTML5 <track>)',
      async () => {
        mock.resetChaos();
        mock.resetStats();

        const beforeSettings = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
        assert(beforeSettings?.ok, 'GET_SETTINGS failed before Check 38');
        const origAsrProfiles = beforeSettings.data.asr.profiles;
        // Clear all ASR API keys so any false "no subtitles" detection immediately fails with ASR_NOT_CONFIGURED!
        await sendBgMessage(extHelperPage, {
          type: 'UPDATE_SETTINGS',
          patch: {
            asr: {
              profiles: origAsrProfiles.map((p) => ({ ...p, apiKey: '' })),
            },
          },
        });
        await sendBgMessage(extHelperPage, { type: 'DELETE_CACHE_VIDEO', videoKey: 'bilibili:BV1ssrOnly:20001' });
        await sendBgMessage(extHelperPage, { type: 'DELETE_CACHE_VIDEO', videoKey: 'youtube:bluray:main' });

        try {
          // 38a. Bilibili SSR videoData.subtitle.list + /bfs/subtitle/ manual CC (zero /x/player/wbi/v2 calls)
          const biliSsrPage = await context.newPage();
          const biliSsrErrors = attachErrorCollector(biliSsrPage);
          try {
            await biliSsrPage.goto(`${mock.origin}/bilibili?bvid=BV1ssrOnly&p=1&ssr_list=1`, {
              waitUntil: 'domcontentloaded',
            });
            await biliSsrPage.waitForSelector('.bpx-player-container', { timeout: 10000 });
            const biliTabId = await extHelperPage.evaluate(async () => {
              const tabs = await chrome.tabs.query({});
              return tabs.find((t) => (t.url || '').includes('BV1ssrOnly'))?.id ?? null;
            });
            assert(biliTabId !== null, 'Could not resolve BV1ssrOnly tabId');

            const biliTabState = await waitForCondition(
              async () => {
                const st = await sendBgMessage(extHelperPage, {
                  type: 'GET_TAB_STATE',
                  tabId: biliTabId,
                });
                return st?.ok && st.data?.state?.hasNativeSubtitles ? st.data : null;
              },
              { timeoutMs: 8000, intervalMs: 120, label: 'Bilibili SSR subtitle.list hasNativeSubtitles=true' },
            );
            assert(
              (biliTabState.videoContext?.nativeTracks?.length ?? 0) >= 1,
              `Expected >= 1 track from SSR subtitle.list, got ${JSON.stringify(biliTabState.videoContext)}`,
            );

            // On Bilibili with manual CC (manual_sub) + inline control slot, TriggerPill intentionally hides itself
            // (instead of showing the no_sub "开启实时识别" pill) and surfaces generation via sf-control-btn -> QuickPopover!
            const biliPill = biliSsrPage.locator('[data-testid="sf-trigger-pill"]').first();
            if (await biliPill.isVisible().catch(() => false)) {
              const biliPillText = await biliPill.innerText();
              assert(
                !/实时识别|无字幕/.test(biliPillText),
                `Bilibili SSR manual CC falsely showed no-subtitle pill: "${biliPillText}"`,
              );
              await biliPill.click();
            } else {
              const ctrlBtn = biliSsrPage.locator('[data-testid="sf-control-btn"]').first();
              await ctrlBtn.waitFor({ state: 'visible', timeout: 8000 });
              await ctrlBtn.click();
              const popReqBtn = biliSsrPage
                .locator('[data-testid="sf-quick-popover"] button')
                .filter({ hasText: /生成|AI\s*字幕/ })
                .first();
              await popReqBtn.waitFor({ state: 'visible', timeout: 5000 });
              await popReqBtn.click();
              await closePopoverIfOpen(biliSsrPage);
            }

            const biliOv = await waitForCondition(
              async () => {
                await seekVideo(biliSsrPage, '#bili-video', 1.2);
                const ov = await getSubtitleOverlayText(biliSsrPage);
                return /[\u4e00-\u9fff]{4,}/.test(ov.translated) ? ov : null;
              },
              { timeoutMs: 10000, intervalMs: 150, label: 'Bilibili SSR manual CC bilingual subtitle rendered' },
            );
            assert(biliOv.translated.length >= 4, 'Bilibili SSR subtitle translation missing');
            assert(
              biliSsrErrors.pageErrors.length === 0,
              `38a pageerror(s): ${biliSsrErrors.pageErrors.join(' | ')}`,
            );
          } finally {
            await biliSsrPage.close().catch(() => {});
          }

          // 38b. YouTube SPA navigation where window.ytInitialPlayerResponse stays STALE on demo123,
          //      while #movie_player.getPlayerResponse() hydrates bluray 350ms after yt-navigate-finish on document
          const ytSpaPage = await context.newPage();
          const ytSpaErrors = attachErrorCollector(ytSpaPage);
          try {
            await ytSpaPage.goto(`${mock.origin}/youtube?v=demo123`, { waitUntil: 'domcontentloaded' });
            await ytSpaPage.waitForSelector('#movie_player', { timeout: 10000 });
            // demo123 is already cached (ready -> pill hidden), so wait for overlay host mount before SPA click
            await ytSpaPage.locator('[data-subflow-host="overlay"]').first().waitFor({ state: 'attached', timeout: 8000 });

            await ytSpaPage.locator('#btn-spa-stale-async').click();
            await waitForCondition(() => ytSpaPage.url().includes('v=bluray'), {
              timeoutMs: 5000,
              label: 'SPA URL change to bluray',
            });

            const ytTabId = await extHelperPage.evaluate(async () => {
              const tabs = await chrome.tabs.query({});
              return tabs.find((t) => (t.url || '').includes('v=bluray'))?.id ?? null;
            });
            assert(ytTabId !== null, 'Could not resolve bluray SPA tabId');

            await waitForCondition(
              async () => {
                const st = await sendBgMessage(extHelperPage, {
                  type: 'GET_TAB_STATE',
                  tabId: ytTabId,
                });
                return st?.ok &&
                  st.data?.state?.videoKey === 'youtube:bluray:main' &&
                  st.data?.state?.hasNativeSubtitles
                  ? st.data
                  : null;
              },
              { timeoutMs: 8000, intervalMs: 150, label: 'YouTube stale SPA async hydration detected native subtitles' },
            );

            const ytPill = ytSpaPage.locator('[data-testid="sf-trigger-pill"]').first();
            await ytPill.waitFor({ state: 'visible', timeout: 8000 });
            await ytPill.click();

            const ytOv = await waitForCondition(
              async () => {
                await seekVideo(ytSpaPage, '#yt-video', 2.0);
                const ov = await getSubtitleOverlayText(ytSpaPage);
                return /[\u4e00-\u9fff]{4,}/.test(ov.translated) ? ov : null;
              },
              { timeoutMs: 10000, intervalMs: 150, label: 'YouTube stale SPA bilingual subtitle rendered' },
            );
            assert(ytOv.translated.length >= 4, 'YouTube stale SPA subtitle translation missing');
            assert(
              ytSpaErrors.trustedTypeErrors.length === 0 && ytSpaErrors.pageErrors.length === 0,
              `38b errors: ${[...ytSpaErrors.trustedTypeErrors, ...ytSpaErrors.pageErrors].join(' | ')}`,
            );
          } finally {
            await ytSpaPage.close().catch(() => {});
          }

          // 38c. Dynamic HTML5 <track> inserted 450ms after page mount (MutationObserver)
          const dynPage = await context.newPage();
          const dynErrors = attachErrorCollector(dynPage);
          try {
            await dynPage.goto(`${mock.origin}/html5-dynamic-vtt`, { waitUntil: 'domcontentloaded' });
            await dynPage.waitForSelector('#dyn-video', { timeout: 10000 });
            const dynTabId = await extHelperPage.evaluate(async () => {
              const tabs = await chrome.tabs.query({});
              return tabs.find((t) => (t.url || '').includes('html5-dynamic-vtt'))?.id ?? null;
            });
            assert(dynTabId !== null, 'Could not resolve html5-dynamic-vtt tabId');

            await waitForCondition(
              async () => {
                const st = await sendBgMessage(extHelperPage, {
                  type: 'GET_TAB_STATE',
                  tabId: dynTabId,
                });
                return st?.ok && st.data?.state?.hasNativeSubtitles ? st.data : null;
              },
              { timeoutMs: 8000, intervalMs: 150, label: 'Dynamic HTML5 <track> detected hasNativeSubtitles=true' },
            );

            const dynPill = dynPage.locator('[data-testid="sf-trigger-pill"]').first();
            await dynPill.waitFor({ state: 'visible', timeout: 8000 });
            await dynPill.click();

            const dynOv = await waitForCondition(
              async () => {
                await seekVideo(dynPage, '#dyn-video', 1.5);
                const ov = await getSubtitleOverlayText(dynPage);
                return /[\u4e00-\u9fff]{4,}/.test(ov.translated) ? ov : null;
              },
              { timeoutMs: 10000, intervalMs: 150, label: 'Dynamic HTML5 <track> bilingual subtitle rendered' },
            );
            assert(dynOv.translated.length >= 4, 'Dynamic HTML5 <track> subtitle translation missing');
            assert(
              dynErrors.pageErrors.length === 0,
              `38c pageerror(s): ${dynErrors.pageErrors.join(' | ')}`,
            );
          } finally {
            await dynPage.close().catch(() => {});
          }

          return 'biliSsrList=ok, ytStaleSpaAsync=ok, html5DynamicTrack=ok (0 ASR keys needed)';
        } finally {
          await sendBgMessage(extHelperPage, {
            type: 'UPDATE_SETTINGS',
            patch: { asr: { profiles: origAsrProfiles } },
          });
        }
      },
    );

    // --------------------------------------------------------
    // Scenario 39: YouTube Radio Mix pre-roll ad (.ad-showing) suppresses main-video overlay & restores cleanly
    // --------------------------------------------------------
    await runCheck(
      '39. YouTube .ad-showing pre-roll ad hides main-video subtitle overlay & restores sync',
      async () => {
        const adPage = await context.newPage();
        const adErrors = attachErrorCollector(adPage);
        try {
          await adPage.goto(`${mock.origin}/youtube?v=demo123&list=RDdemo123&start_radio=1`, {
            waitUntil: 'domcontentloaded',
          });
          await adPage.waitForSelector('#movie_player', { timeout: 10000 });
          await adPage.waitForTimeout(700);

          const beforeAd = await waitForCondition(
            async () => {
              await seekVideo(adPage, '#yt-video', 2.0);
              const info = await getSubtitleOverlayText(adPage);
              return /[\u4e00-\u9fff]{3,}/.test(info.translated || info.full) ? info : null;
            },
            { timeoutMs: 10000, intervalMs: 150, label: 'cached bilingual subtitle before ad' },
          );
          assert(beforeAd.full.length > 0, 'Expected cached bilingual subtitle before ad starts');

          // Simulate YouTube pre-roll/mid-roll ad taking over #movie_player
          await adPage.evaluate(() => {
            const mp = document.getElementById('movie_player');
            mp?.classList.add('ad-showing');
          });
          await waitForCondition(
            async () => {
              await seekVideo(adPage, '#yt-video', 2.0);
              const info = await getSubtitleOverlayText(adPage);
              return info.full.trim() === '' ? info : null;
            },
            { timeoutMs: 5000, intervalMs: 120, label: 'subtitle hidden during .ad-showing' },
          );

          // Clear ad-showing and verify main-video subtitle sync restores immediately
          await adPage.evaluate(() => {
            const mp = document.getElementById('movie_player');
            mp?.classList.remove('ad-showing');
          });
          const afterAd = await waitForCondition(
            async () => {
              await seekVideo(adPage, '#yt-video', 2.0);
              const info = await getSubtitleOverlayText(adPage);
              return /[\u4e00-\u9fff]{3,}/.test(info.translated || info.full) ? info : null;
            },
            { timeoutMs: 5000, intervalMs: 120, label: 'subtitle restored after .ad-showing ends' },
          );
          assert(
            afterAd.translated.length >= 3,
            `Expected restored translation after ad ends, got: ${JSON.stringify(afterAd)}`,
          );
          assert(
            adErrors.pageErrors.length === 0,
            `Uncaught pageerror in Check 39: ${adErrors.pageErrors.join(' | ')}`,
          );
          return `before="${beforeAd.translated.slice(0, 12)}", duringAd=hidden, after="${afterAd.translated.slice(0, 12)}"`;
        } finally {
          await adPage.close().catch(() => {});
        }
      },
    );

    // --------------------------------------------------------
    // Scenario 40: YouTube Radio Mix (?v=...&list=RD...&index=1) with dormant Shorts + inline preview DOM -> Popup detects video
    // --------------------------------------------------------
    await runCheck(
      '40. YouTube Radio Mix (&list=RD...&index=1) ignores dormant Shorts/inline-preview & Popup never shows 未检测到视频',
      async () => {
        const mixPage = await context.newPage();
        const mixErrors = attachErrorCollector(mixPage);
        const popupPage = await context.newPage();
        const popErrors = attachErrorCollector(popupPage);
        try {
          const mixUrl = `${mock.origin}/youtube?v=demo123&list=RDdemo123&index=1`;
          await mixPage.goto(mixUrl, { waitUntil: 'domcontentloaded' });
          await mixPage.waitForSelector('#movie_player', { timeout: 10000 });

          // Inject dormant #shorts-player & #inline-preview-player BEFORE #movie_player and dispatch YouTube SPA lifecycle events
          await mixPage.evaluate(() => {
            const mp = document.getElementById('movie_player');
            const parent = mp?.parentElement || document.body;

            const shortsWrap = document.createElement('ytd-shorts');
            shortsWrap.style.display = 'none';
            const reel = document.createElement('ytd-reel-video-renderer');
            reel.setAttribute('is-active', '');
            const sp = document.createElement('div');
            sp.id = 'shorts-player';
            sp.className = 'html5-video-player';
            const sv = document.createElement('video');
            sv.className = 'html5-main-video';
            sp.appendChild(sv);
            reel.appendChild(sp);
            shortsWrap.appendChild(reel);

            const previewWrap = document.createElement('ytd-video-preview');
            const pp = document.createElement('div');
            pp.id = 'inline-preview-player';
            pp.className = 'html5-video-player';
            const pv = document.createElement('video');
            pv.className = 'html5-main-video';
            pv.style.width = '320px';
            pv.style.height = '180px';
            pp.appendChild(pv);
            previewWrap.appendChild(pp);

            parent.insertBefore(previewWrap, mp);
            parent.insertBefore(shortsWrap, previewWrap);

            document.dispatchEvent(new Event('yt-navigate-finish'));
            document.dispatchEvent(new Event('yt-page-data-updated'));
          });

          const domCheck = await waitForCondition(
            async () =>
              mixPage.evaluate(() => {
                const mp = document.getElementById('movie_player');
                const sp = document.getElementById('shorts-player');
                const pp = document.getElementById('inline-preview-player');
                const overlays = document.querySelectorAll('[data-subflow-host="overlay"]');
                const sidebars = document.querySelectorAll('[data-subflow-host="sidebar"]');
                const inMovie = Boolean(mp?.querySelector('[data-subflow-host="overlay"]'));
                const inShorts = Boolean(sp?.querySelector('[data-subflow-host="overlay"]'));
                const inPreview = Boolean(pp?.querySelector('[data-subflow-host="overlay"]'));
                if (!inMovie) return null;
                return {
                  overlayCount: overlays.length,
                  sidebarCount: sidebars.length,
                  inMovie,
                  inShorts,
                  inPreview,
                };
              }),
            { timeoutMs: 8000, intervalMs: 150, label: 'overlay anchored inside #movie_player' },
          );
          assert(domCheck.inMovie, 'Expected overlay inside #movie_player');
          assert(!domCheck.inShorts, 'Overlay leaked into dormant #shorts-player');
          assert(!domCheck.inPreview, 'Overlay leaked into #inline-preview-player');
          assert(
            domCheck.overlayCount === 1 && domCheck.sidebarCount === 1,
            `Expected single ShadowRoot hosts, got overlay=${domCheck.overlayCount}, sidebar=${domCheck.sidebarCount}`,
          );

          // Resolve real Chrome tab for mixPage and verify Popup status card detects the video (never 未检测到视频)
          const mixTab = await extHelperPage.evaluate(async (targetUrl) => {
            const tabs = await chrome.tabs.query({});
            return tabs.find((t) => t.url === targetUrl) ?? null;
          }, mixUrl);
          assert(mixTab && typeof mixTab.id === 'number', `Failed to locate Chrome tab for ${mixUrl}`);

          const bgState = await sendBgMessage(extHelperPage, {
            type: 'GET_TAB_STATE',
            tabId: mixTab.id,
          });
          assert(bgState?.ok, `GET_TAB_STATE failed for mixTab: ${JSON.stringify(bgState)}`);
          assert(
            bgState.data?.videoContext?.videoKey === 'youtube:demo123:main',
            `Expected youtube:demo123:main, got ${bgState.data?.videoContext?.videoKey}`,
          );

          await popupPage.addInitScript((tabObj) => {
            const origQuery = chrome.tabs.query.bind(chrome.tabs);
            chrome.tabs.query = ((queryInfo, cb) => {
              if (queryInfo && queryInfo.active && queryInfo.currentWindow) {
                if (typeof cb === 'function') {
                  cb([tabObj]);
                  return;
                }
                return Promise.resolve([tabObj]);
              }
              return origQuery(queryInfo, cb);
            });
          }, mixTab);

          await popupPage.goto(`chrome-extension://${extensionId}/popup.html`, {
            waitUntil: 'domcontentloaded',
          });
          const statusCard = popupPage.locator('[data-testid="sf-popup-status-card"]').first();
          await statusCard.waitFor({ state: 'visible', timeout: 6000 });
          const cardText = await waitForCondition(
            async () => {
              const t = (await statusCard.innerText()).trim();
              if (!t || /正在探测/.test(t)) return null;
              return t;
            },
            { timeoutMs: 6000, intervalMs: 120, label: 'Popup status card populated' },
          );
          assert(
            !cardText.includes('未检测到视频'),
            `Popup erroneously showed 未检测到视频 on Radio Mix tab: "${cardText}"`,
          );
          assert(
            /YouTube|原生字幕|自动字幕|已就绪|已缓存/i.test(cardText),
            `Popup status card missing expected video detection details: "${cardText}"`,
          );
          assert(
            mixErrors.pageErrors.length === 0,
            `Uncaught pageerror on mixPage in Check 40: ${mixErrors.pageErrors.join(' | ')}`,
          );
          assert(
            popErrors.pageErrors.length === 0,
            `Uncaught pageerror on popupPage in Check 40: ${popErrors.pageErrors.join(' | ')}`,
          );
          return `hosts=1/1, moviePlayer=true, popupCard="${cardText.replace(/\s+/g, ' ').slice(0, 64)}"`;
        } finally {
          await popupPage.close().catch(() => {});
          await mixPage.close().catch(() => {});
        }
      },
    );

    // --------------------------------------------------------
    // Scenario 9: Error state (sk-bad -> 401 -> Chinese error toast + fix button)
    // --------------------------------------------------------
    await runCheck('9. Error state: sk-bad 401 shows clear Chinese error & fix action', async () => {
      const cur = await sendBgMessage(extHelperPage, { type: 'GET_SETTINGS' });
      assert(cur?.ok, 'GET_SETTINGS failed');
      const activeId = cur.data.llm.activeProfileId;
      const badProfiles = cur.data.llm.profiles.map((p) =>
        p.id === activeId ? { ...p, apiKey: 'sk-bad' } : p,
      );
      await sendBgMessage(extHelperPage, {
        type: 'UPDATE_SETTINGS',
        patch: { llm: { fallbackProfileId: '', profiles: badProfiles } },
      });
      const clearRes = await sendBgMessage(extHelperPage, { type: 'CLEAR_ALL_CACHE', keepPinned: false });
      assert(clearRes?.ok, `CLEAR_ALL_CACHE failed: ${JSON.stringify(clearRes)}`);

      const errPage = await context.newPage();
      const errCollector = attachErrorCollector(errPage);
      const authBefore = mock.stats.llmAuthErrors;

      try {
        await errPage.goto(`${mock.origin}/youtube?v=demo123`, { waitUntil: 'domcontentloaded' });
        await errPage.waitForSelector('#movie_player', { timeout: 10000 });
        await errPage.waitForTimeout(600);

        const pill = errPage.locator('[data-testid="sf-trigger-pill"]').first();
        await pill.waitFor({ state: 'visible', timeout: 12000 });
        await pill.click();

        await waitForCondition(() => mock.stats.llmAuthErrors > authBefore, {
          timeoutMs: 12000,
          label: '401 auth error from mock LLM',
        });

        const errUi = await waitForCondition(
          async () => {
            const toast = errPage.locator('[data-testid="sf-error-toast"]').first();
            if (await toast.isVisible().catch(() => false)) {
              return { kind: 'toast', text: await toast.innerText() };
            }
            const pText = (await pill.isVisible().catch(() => false)) ? await pill.innerText() : '';
            if (/失败|错误|重试|无效/i.test(pText)) {
              await pill.click().catch(() => {});
              await errPage.waitForTimeout(250);
              if (await toast.isVisible().catch(() => false)) {
                return { kind: 'toast', text: await toast.innerText() };
              }
              return { kind: 'pill', text: pText };
            }
            return null;
          },
          { timeoutMs: 12000, intervalMs: 250, label: 'error UI feedback' },
        );

        assert(
          /[\u4e00-\u9fff]{2,}/.test(errUi.text) && /失败|无效|密钥|Key|401|错误|重试|设置/i.test(errUi.text),
          `Error UI text unclear: ${JSON.stringify(errUi)}`,
        );
        const fixBtn = await firstVisibleLocator(
          errPage,
          [
            '[data-testid="sf-error-primary"]',
            'button:has-text("设置")',
            'button:has-text("重试")',
            '[data-testid="sf-trigger-pill"]:has-text("重试")',
          ],
          3000,
        );
        assert(fixBtn, 'Expected actionable fix/retry button in error state');
        assert(errCollector.pageErrors.length === 0, `Uncaught pageerror in error state: ${errCollector.pageErrors.join(' | ')}`);

        await assertOverlayGeometry(errPage, '#movie_player', ['sf-error-toast']);
        await saveShot(errPage, '09-error-state.png', 'YouTube 401 API key error feedback');
        return `401s=+${mock.stats.llmAuthErrors - authBefore}, ui=${errUi.kind}, text="${errUi.text.slice(0, 34).replace(/\s+/g, ' ')}"`;
      } finally {
        await errPage.close().catch(() => {});
      }
    });
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    await mock.close().catch(() => {});
    for (const dir of [userDataDir, extCopyDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore Windows file lock
      }
    }
  }
}

// ============================================================
// Main
// ============================================================

async function main() {
  const started = Date.now();
  await runStaticAudit();
  if (!AUDIT_ONLY) {
    await runBrowserE2E();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);

  console.log('\n================ E2E SUMMARY ================');
  console.log(`Total: ${results.length} | PASS: ${passed} | FAIL: ${failed} | Time: ${elapsedSec}s`);
  for (const r of results) {
    console.log(`- [${r.passed ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? `: ${r.detail}` : ''}`);
  }
  if (screenshots.length > 0) {
    console.log('\nScreenshots:');
    for (const s of screenshots) {
      console.log(`Screenshot: ${s.path} | ${s.caption}`);
    }
  }
  console.log('=============================================\n');

  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[e2e] FATAL:', err);
  process.exit(1);
});
