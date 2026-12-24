# CHANGELOG.md

本项目遵循语义化版本规范：兼容问题修复递增修订号（如 `1.0.1`），向后兼容的体验或功能增强递增次版本号（如 `1.1.0`），涉及不兼容存储或架构调整递增主版本号（如 `2.0.0`）。

## [1.0.5] - 2026-12-24

### 修复
- **扩展更新/重载后已打开视频标签页自动自愈注入**：在 `manifest.permissions` 补充 `scripting`（并补齐 `https://music.youtube.com/*` 主机权限），新增 `src/runtime/tab-reinject.ts`；当扩展完成安装、更新或 Service Worker 重启，或用户打开弹窗 / 发起字幕请求时，后台先向 frame 0 发送 `SUBFLOW_CONTENT_PING` 探活，若旧内容脚本已因扩展重载失活则自动按序补注 `main-bridge.js`（`MAIN` world）与 `player.js`（幂等清理失效宿主节点），已打开的 YouTube / Bilibili / X 标签页无需手动刷新即可恢复视频探测。
- **YouTube Watch / Radio Mix 播放器选择器隔离与 SPA 生命周期补扫**：`YouTubeAdapter.findVideoElement` 与 `findPlayerContainer` 仅在 `/shorts/` 路由优先匹配 `#shorts-player`，在 `/watch?v=...&list=RD...&index=1` 等常规播放页排除休眠的 `<ytd-shorts>` 与首页/搜索悬停 `#inline-preview-player`（`<ytd-video-preview>`），直接锁定主播放器 `#movie_player`；`observeSpaNavigation` 在 `yt-navigate-finish`、`yt-page-data-updated` 与 `yt-player-updated` 事件到达时即使 `location.href` 已提前变更也无条件触发重扫；`entrypoints/player.content/index.tsx` 修复挂载并发丢弃问题并新增分阶段重扫、顶层 `SUBFLOW_CONTENT_PING` 与未挂载态 `PROBE_NATIVE_SUBTITLES` 响应。
- **URL 推导视频上下文与 YouTube Watch HTML 字幕轨兜底**：新增 `src/runtime/tab-url-context.ts`，当弹窗或后台在内容脚本尚未水合或 SPA 切集滞后期间收到 `GET_TAB_STATE` / `REQUEST_AI_SUBTITLE` 时，主动校验当前标签页 URL 推导的 `videoKey`（优先定向探测 frame 0 再回退跨站嵌入 iframe），若 DOM 尚未吐出字幕轨则从 Watch 页 HTML 平衡括号解析 `ytInitialPlayerResponse` 补全标题、时长与原生字幕轨，彻底消除有效视频页误报「未检测到视频」的情况。

### 工程与兼容性
- **三层真实样本测试与端到端校验**：新增 `tests/unit/tab-detection-resilience.test.ts`（8 项测试，覆盖 YouTube Radio Mix 休眠 Shorts + 悬停预览干扰、SPA 同 URL 生命周期补扫、URL 推导与转义引号 Watch HTML 字幕轨解析、Shorts 路由优先与文章页静音循环背景视频零注入）及真实 Chromium Playwright 端到端 Check 40，共 25 个测试文件 170 项单元测试与 40 项端到端检查全部通过。
- **数据兼容性**：从 `1.0.0`～`1.0.4` 覆盖升级后，保存在 `chrome.storage.local` 的 API Key、自定义领域专家与样式设置，以及 `IndexedDB` 中的视频术语表与历史字幕缓存均完整保留。

## [1.0.4] - 2026-12-24

### 修复
- **歌唱与现场演出长拖音节奏自适应与舞台标签剥离**：`parseYoutubeJson3` 现剥离纯非语音舞台标记（如 `[拍手]`、`[音楽]`、`[Applause]`、`[Music]`、`♪`），并识别 YouTube 滚动字幕中的 `dDurationMs = 0` 硬清屏边界；在区分 CJK（`>= 420ms/字`）与拉丁语系（`>= 620ms/词`）局部节奏滑窗下，歌唱拖音不再被按常速口语强行截断为 `220ms`，消除句中伪停顿标记与尾音提前熄灭，同时保持常规演讲停顿切分零回归。
- **日语黏着语素语法锁、跨停顿防提前与句内长间奏切分**：`syntax-guard.ts` 补齐日语助词、活用助动词与促音尾（`っ`/`ッ`）锁定，防止分片与规则断句把完整词干（如 `りえ|た`、`仕方が|ない`）拦腰劈开；`rule-segmenter.ts` 收紧跨停顿合并阈值并取消停顿前独立短句惩罚，避免前奏口号或残字把下一句歌词提前 `1.9s～2.9s` 显示；新增 `silence-split.ts`，自动拆分或收缩跨越 `>= 2.4s` 器乐独奏/长静音空窗的粘连字幕，消除屏幕长时间冻结。
- **同音/假名纠错软对齐与 YouTube 贴片广告时钟隔离**：`diff-atoms.ts` 新增日语平/片假名等价软匹配，`llm-segmenter.ts` 与 `chunk-runner.ts` 在开启同音纠错或去口癖时适度放宽对齐阈值，避免高质量歌词纠错被误判降级为规则断句；`YouTubeAdapter.isAdPlaying` 检测 `.ad-showing` / `.ad-interrupting` 贴片与中插广告状态，在广告播放期隐藏主视频字幕并暂停时间轴覆盖，广告结束后自动递增纪元重新锚定主视频进度。
- **旧版错位缓存自动失效与未完成流式碎片隔离**：将 `SEGMENT_VERSION` 升级至 `3`，`selectBestTrackCandidate` 在自动恢复缓存时过滤旧版 `segmentVersion !== 3` 断句轨，并在视频具备原生字幕时忽略历史未完成的 `asr-stream` 碎片轨，确保覆盖升级后自动生成对齐后的新版字幕。

### 工程与兼容性
- **结构拆薄与棘轮收紧**：将 `diff-atoms.ts`、`chunk-partition.ts`、`track-selector.ts`、`karaoke-dom.ts`、`html5-tracks.ts`、`youtube-xml.ts` 与 `silence-split.ts` 拆出为独立纯函数模块，`diff-align.ts` 降至 `621` 行（低于 `800` 行红线），另 6 个存量大文件体积棘轮水位同步下调。
- **三层真实样本回归与端到端校验**：新增 `tests/unit/lyric-and-sync-alignment.test.ts`（覆盖日语演唱会实录边缘样本、YouTube 广告段与 `v3` 缓存隔离、标准英文演讲基线）、`tests/unit/extracted-helpers.test.ts` 以及 Chromium E2E Check 39（`&list=RD...&start_radio=1` 广告切换校验）。
- **数据兼容性**：从 `1.0.0`～`1.0.3` 覆盖升级后，保存在 `chrome.storage.local` 的 API Key、自定义领域专家与样式设置，以及 `IndexedDB` 中的视频术语表与原位编辑记录均完整保留；旧版 `SEGMENT_VERSION = 2` 自动断句缓存会在再次打开视频时按新版算法自动重新生成。

## [1.0.3] - 2026-12-23

### 修复
- **跨 Service Worker 休眠的原生字幕状态保留与按需实时探测**：在 `chrome.storage.session` 持久化各标签页 `VideoContext`，播放器与弹窗发起 `REQUEST_AI_SUBTITLE` 时随请求附带当前上下文；若后台刚被 Chrome 回收唤醒或尚未同步到原生轨道，自动向页面发送 `PROBE_NATIVE_SUBTITLES` 触发实时探测与 HTML5 轨道重扫，避免原本有字幕的视频被误判为「无字幕」并要求配置 ASR 密钥。
- **YouTube SPA 切集与异步水合防过期快照**：校验 `ytInitialPlayerResponse` 与当前 URL 的 `videoId` 一致性，同时监听 `document` 与 `window` 上的 `yt-navigate-finish` / `yt-page-data-updated` / `yt-player-updated` 并分阶段补拉快照；当响应暂缺字幕直链时自动读取 `#movie_player` 的 `captions.tracklist` 轨道表并交由页面上下文拉取。
- **Bilibili SSR 字幕列表、人工 CC、分 P 与内嵌页兼容**：支持解析 `__INITIAL_STATE__.videoData.subtitle.list` 与人工字幕 `/bfs/subtitle/` 路径，放宽 `av`/`ep`/`ss` 与大小写 `bv` 校验，修正多 P 视频读取对应分 P `cid` 的逻辑，并在 `pN` 细化为真实 `cid` 时保留已捕获字幕载荷；补充 `player.bilibili.com` 嵌入页适配与按需接口探测。
- **全站字幕网络捕获、动态 `<track>`、iframe 与多格式解析**：主世界桥接分离元数据存储（防止被 VTT 分片挤出环形缓存），放宽至全站只读网络监听与 `allFrames: true` 以覆盖课程站、HLS/Shaka/Video.js 站点及站外内嵌视频框，同时新增动态 `<track>` 的 `MutationObserver`、早期资源 `PerformanceResourceTiming` 补采，以及 `SRT` 与 `TTML`/`DFXP` XML 原生字幕解析；普通文章页静音循环装饰 `<video>` 继续保持零注入。

### 工程与兼容性
- **回归测试与端到端校验**：新增 `tests/unit/native-subtitle-detection.test.ts` 与 Chromium 端到端 Check 38，覆盖 Bilibili SSR 列表、YouTube 过期快照 SPA 切集、冷启动后台探测、分 P 键细化与动态 `<track>` 注入场景。
- **数据兼容性**：从 `1.0.0`～`1.0.2` 覆盖升级后，保存在 `chrome.storage.local` 的 API Key、自定义领域专家与样式设置，以及 `IndexedDB` 中已置顶的视频术语表与历史字幕缓存均完整保留。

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
