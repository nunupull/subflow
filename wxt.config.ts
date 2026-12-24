import { fileURLToPath } from 'node:url';
import { defineConfig } from 'wxt';
import pkg from './package.json';

const srcDir = fileURLToPath(new URL('./src', import.meta.url));

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  alias: {
    '@': srcDir,
  },
  hooks: {
    'config:resolved'(wxt) {
      // WXT 0.21 appends built-in "@": root after user alias; override so "@/*" resolves to "./src/*"
      wxt.config.alias['@'] = srcDir;
      wxt.config.alias['~'] = srcDir;
    },
  },
  manifest: {
    name: 'SubFlow AI 字幕',
    short_name: 'SubFlow',
    description: '无字幕视频识别、AI 智能断句与上下文双语字幕',
    version: pkg.version,
    permissions: [
      'storage',
      'tabs',
      'activeTab',
      'tabCapture',
      'offscreen',
      'scripting',
      'unlimitedStorage',
    ],
    host_permissions: [
      'https://www.youtube.com/*',
      'https://m.youtube.com/*',
      'https://music.youtube.com/*',
      'https://www.youtube-nocookie.com/*',
      'https://www.bilibili.com/*',
      'https://api.bilibili.com/*',
      'https://*.hdslb.com/*',
      'https://x.com/*',
      'https://twitter.com/*',
      'https://*.twimg.com/*',
      'http://127.0.0.1/*',
      'http://localhost/*',
      'https://api.groq.com/*',
      'https://api.deepgram.com/*',
      'https://api.siliconflow.cn/*',
      'https://api.deepseek.com/*',
      'https://api.openai.com/*',
      'https://generativelanguage.googleapis.com/*',
      'https://api.anthropic.com/*',
      'https://api.elevenlabs.io/*',
      'https://api.assemblyai.com/*',
      'https://dashscope.aliyuncs.com/*',
    ],
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    web_accessible_resources: [
      {
        resources: ['worklets/pcm-processor.js'],
        matches: ['http://*/*', 'https://*/*'],
        use_dynamic_url: true,
      },
    ],
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    action: {
      default_title: 'SubFlow AI 字幕',
      default_icon: {
        16: 'icon/16.png',
        32: 'icon/32.png',
        48: 'icon/48.png',
        128: 'icon/128.png',
      },
    },
    commands: {
      'toggle-capture': {
        suggested_key: {
          default: 'Alt+Shift+S',
        },
        description: '开始或停止当前标签页 AI 字幕实时识别',
      },
    },
  },
  vite: () => ({
    resolve: {
      alias: {
        '@': srcDir,
      },
    },
    build: {
      target: 'es2022',
    },
  }),
});
