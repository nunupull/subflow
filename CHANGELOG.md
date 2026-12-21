# CHANGELOG.md

本项目遵循语义化版本规范：兼容问题修复递增修订号（如 `1.0.1`），向后兼容的体验或功能增强递增次版本号（如 `1.1.0`），涉及不兼容存储或架构调整递增主版本号（如 `2.0.0`）。

## [1.0.2] - 2026-12-22

### 修复
- **实时语音识别 1 秒心跳防误丢词与时间轴防挤压**：`DeepgramAsrProvider` 将拖动进度条纪元起点（`epochStartAudioMs`）与播放倍速同步锚点解耦，常规 1 秒 `TIMELINE_SYNC` 心跳不再盲目前推丢包阈值或用 `Math.max(0, ...)` 截断负偏移，修复实时流式字幕在云端正常往返延迟（`300ms～2.5s`）下偶发整句丢失或时间戳挤到同一时刻的问题。
- **流式断句提交窗口零空档**：`StreamSegmenter.flush()` 在等待大模型重断句返回期间保留 `1ms` 规则断句飞行态占位，解决句子说完了等待模型响应的 `1～3` 秒内画面字幕短暂消失的问题。
- **句间连续对白平滑桥接与临近播放点提前接力**：`applyReadabilityPostProcess` 对 `<= 620ms` 的自然换气间隙平滑衔接前后句离场时间，并在真实停顿前提供约 `320ms` 自然句尾阅读驻留（不影响长音乐间奏封顶）；本地工作台播放同步升级为 `requestAnimationFrame`，原生与批量分片管线在连续播放接近未派发分片时自动重排队列并收紧临近分片断句超时，减少分片交界处的接力断档。

### 界面与细节
- **模型服务商官方标准矢量徽标**：重写 `AiRefineControlCard` 中的 `ProviderBadgeIcon`，将 DeepSeek、OpenAI、Google Gemini、Anthropic Claude、SiliconFlow、Groq 与 Ollama 的图标全部替换为清晰准确的官方标准矢量图形。

### 工程与兼容性
- **伴生本地服务安全加固与任务断点恢复**：`companion/server.py` 默认自动生成高熵 Bearer Token（写入 `~/.subflow/companion.token`）并严格校验浏览器 `Origin`（拒绝未授权公网页面跨站访问与私有网络探测），为远端音视频抓取增加私网/元数据地址 SSRF 拦截，并对 Whisper 模型名执行白名单校验与双模型内存上限控制；任务缓存补齐 `loadJobSnapshot` / `loadLatestJobSnapshotByVideoKey` 以便服务工作线程回收后无损恢复最近状态；为弹窗、设置页与本地工作台补齐 React `ErrorBoundary`。
- **工程门禁与评测夹具**：将持续集成与发布工作流迁移至 `.github/workflows/` 使其原生生效，新增离线脏字幕评测夹具（`tests/unit/dirty-transcript-eval.test.ts`）、隐私说明（`PRIVACY.md`）、安全策略（`SECURITY.md`）与贡献指南（`CONTRIBUTING.md`），升级 `scripts/check-release.mjs` 扫描打包产物与常见密钥模式。
- **发版编码校验加固**：`scripts/check-release.mjs` 新增跟踪文档与 JSON 的 UTF-8 无 BOM 及乱码字符自动拦截检查，并补齐 `tests/unit/subtitle-sync-handoff.test.ts` 与 `tests/unit/companion-server.test.ts` 等回归测试。
- **数据兼容性**：从 `1.0.0` / `1.0.1` 覆盖升级后，保存在 `chrome.storage.local` 的 API Key、自定义领域专家与外观设置，以及 `IndexedDB` 中已置顶的视频术语表与历史字幕缓存均完整保留。

## [1.0.1] - 2026-12-19

### 修复
- **同视频替换字幕后的缓存强校验与即时重算**：`RUN_TEXT_PIPELINE`、`IMPORT_SUBTITLE` 与断点续传缓存复用现统一校验字幕来源类型、完整字幕内容加时间轴指纹（`sourceHash`）以及分段、翻译开关、目标语言、精翻开关与领域专家参数；给同一视频导入修改后的字幕（即使仅改动一个词）会自动清理旧同源缓存并重新生成处理轨与导出结果。
- **混合内联词级时间戳 WebVTT 防漏句**：`parseWebVtt` 仅在所有非空字幕条目均具备完整词级时间戳时才将整轨标为词级，否则按句级回退并保留单条已有的词级信息；同时加固 `chunk-runner` 与 `segmentTranscript`，遇到部分条目缺失词级时间戳的混合输入时自动在原句时间区间内补齐词元，不再跳过普通字幕句。

### 工程与发布
- **单源版本号与发版门禁**：统一 `package.json`、`package-lock.json`、`wxt.config.ts` 与设置页版本读取为 `1.0.1`，新增 `npm run verify:release` 自动校验版本号一致性、维护文档完整性与敏感路径脱敏。
- **构建环境说明修正与自动化工作流**：在 `package.json` 声明 `"node": ">=22.12.0"`，同步更新 `README.md` 源码构建环境要求为 Node.js 22.12+（推荐 Node.js 24 LTS）并补充免构建预打包安装与免密钥离线演示说明；新增持续集成与自动打包发布工作流配置（`.github/workflows/ci.yml`、`.github/workflows/release.yml`）。
- **数据兼容性**：从 `1.0.0` 覆盖升级后，保存在 `chrome.storage.local` 的 API Key、自定义领域专家和样式设置，以及 `IndexedDB` 中已置顶的视频术语表与历史字幕数据均保持兼容，无需手动迁移。

## [1.0.0] - 2026-12-18

### 初始公开版本
- 支持无自带字幕网页视频的标签页音频实时采集转写，以及基于背景音量动态调整阈值的静音切分。
- 支持读取 YouTube、Bilibili、X、在线课程平台及通用 HTML5 视频原有字幕，按完整句意重新断句并结合前后文双语翻译。
- 内置 16 类领域提示词路由与全片术语预提取，采用固定前缀系统提示词以复用主流大模型接口服务端缓存。
- 提供独立本地音视频处理工作台（支持免密钥离线交互演示）以及 `SRT`、`VTT`、`ASS`、`TXT`、`Markdown`、`.aisub.json` 六种格式导出。
