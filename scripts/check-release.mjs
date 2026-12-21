#!/usr/bin/env node
// Automated Release & Studio Governance Consistency Check for SubFlow
// Verifies:
// 1. Single-source version alignment across package.json, package-lock.json, wxt.config.ts, built manifest.json, CHANGELOG.md, and git tag (when on tag).
// 2. Presence of required long-term studio maintenance documents (AGENTS.md, ROADMAP.md, CHANGELOG.md, BACKLOG.md, RELEASE.md, docs/decisions/*.md).
// 3. Zero leaked API keys or machine-specific personal paths in tracked source or built .output/chrome-mv3 bundle.

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const errors = [];
function check(cond, msg) {
  if (!cond) errors.push(msg);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const version = pkg.version;

check(/^\d+\.\d+\.\d+$/.test(version), `Invalid semver in package.json: "${version}"`);
check(
  lock.version === version,
  `package-lock.json root version (${lock.version}) !== package.json (${version})`,
);
check(
  lock.packages?.['']?.version === version,
  `package-lock.json packages[""].version (${lock.packages?.['']?.version}) !== package.json (${version})`,
);

const wxtConfigPath = path.join(ROOT, 'wxt.config.ts');
if (fs.existsSync(wxtConfigPath)) {
  const wxtText = fs.readFileSync(wxtConfigPath, 'utf8');
  check(
    wxtText.includes('pkg.version'),
    'wxt.config.ts must read manifest.version dynamically from pkg.version (single source of truth).',
  );
}

const manifestPath = path.join(ROOT, '.output', 'chrome-mv3', 'manifest.json');
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  check(
    manifest.version === version,
    `Built manifest.json version (${manifest.version}) !== package.json (${version}). Run npm run build.`,
  );
} else {
  errors.push(
    'Missing .output/chrome-mv3/manifest.json — run `npm run build` before `npm run verify:release`.',
  );
}

const requiredDocs = ['AGENTS.md', 'ROADMAP.md', 'CHANGELOG.md', 'BACKLOG.md', 'RELEASE.md', 'docs/ENGINEERING_CONSTITUTION.md'];
for (const doc of requiredDocs) {
  const p = path.join(ROOT, doc);
  check(
    fs.existsSync(p) && fs.statSync(p).size > 80,
    `Missing or empty required governance file: ${doc}`,
  );
}

const decisionsDir = path.join(ROOT, 'docs', 'decisions');
check(
  fs.existsSync(decisionsDir) &&
    fs.readdirSync(decisionsDir).some((f) => f.endsWith('.md')),
  'Missing ADR files under docs/decisions/*.md',
);

for (const wf of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
  const wfPath = path.join(ROOT, wf);
  check(
    fs.existsSync(wfPath) && fs.statSync(wfPath).size > 80,
    `Missing or empty workflow file: ${wf}`,
  );
}

const changelogPath = path.join(ROOT, 'CHANGELOG.md');
if (fs.existsSync(changelogPath)) {
  const changelog = fs.readFileSync(changelogPath, 'utf8');
  const firstHeading = /^##\s+\[?v?(\d+\.\d+\.\d+)\]?/m.exec(changelog);
  check(
    Boolean(firstHeading && firstHeading[1] === version),
    `Latest CHANGELOG.md version (${firstHeading?.[1] ?? 'none'}) !== package.json (${version})`,
  );
}

if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME) {
  const expectedTag = `v${version}`;
  check(
    process.env.GITHUB_REF_NAME === expectedTag,
    `Git tag (${process.env.GITHUB_REF_NAME}) !== expected tag (${expectedTag})`,
  );
}

const secretPatterns = [
  { name: 'OpenAI/Anthropic/DeepSeek key', re: /\b(?:sk-proj-|sk-svcacct-|sk-ant-|sk-)[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Groq key', re: /\bgsk_[A-Za-z0-9]{20,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'GitHub token', re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: 'Personal OS home path',
    re: /(?:[A-Za-z]:[\\/]Users[\\/](?!Public\b|Default\b|All Users\b|runneradmin\b|YourName\b|username\b|user\b)[A-Za-z0-9._-]+|\/Users\/(?!Shared\b|runner\b|username\b|user\b)[A-Za-z0-9._-]+)/i,
  },
];

function walkOutputFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkOutputFiles(full, out);
    else if (/\.(js|css|html|json)$/i.test(ent.name)) out.push(full);
  }
  return out;
}

try {
  const tracked = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(
      (f) =>
        f &&
        f !== 'scripts/check-release.mjs' &&
        /\.(ts|tsx|js|mjs|py|json|md|yml|yaml|html|css)$/i.test(f),
    );
  for (const rel of tracked) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const buf = fs.readFileSync(abs);
    if (/\.(md|json)$/i.test(rel) && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      errors.push(`UTF-8 BOM detected in ${rel} — save as clean UTF-8 without BOM`);
    }
    const text = buf.toString('utf8');
    if (/\.md$/i.test(rel) && /[\ue000-\uf8ff\ufffd]/.test(text)) {
      errors.push(`Mojibake / corrupted UTF-8 characters detected in Markdown file: ${rel}`);
    }
    for (const pat of secretPatterns) {
      if (pat.re.test(text)) {
        errors.push(`Potential ${pat.name} detected in tracked file: ${rel}`);
      }
    }
  }
  for (const abs of walkOutputFiles(path.join(ROOT, '.output', 'chrome-mv3'))) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
    const text = fs.readFileSync(abs, 'utf8');
    for (const pat of secretPatterns) {
      if (pat.re.test(text)) {
        errors.push(`Potential ${pat.name} detected in built bundle: ${rel}`);
      }
    }
  }
} catch {
  // git ls-files optional when executed outside git checkout
}

if (errors.length > 0) {
  console.error('[verify:release] FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `[verify:release] OK — version v${version} aligned across package.json, lockfile, wxt.config.ts, manifest.json, and CHANGELOG.md.`,
);
