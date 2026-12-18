# AGENTS.md — SubFlow 开发与长期维护规范

本文件供后续接手维护的人类开发者与 AI 编程助手（Codex / Claude / Antigravity 等）阅读。开始任何修改前，请先读完本文件、`BACKLOG.md` 与 `RELEASE.md`。

## 1. 产品定位与禁止破坏的边界

SubFlow 是一个**只专注于网页视频与本地音视频双语字幕**的 Chrome / Edge 扩展。长期迭代必须守住以下边界：

1. **严守单一职责（视频与本地音视频字幕专用）。** 禁止混入普通图文网页整页正文翻译、PDF 阅读器或账号中转后台（网页正文阅读需求统一放在独立项目 `ContextFlow` 中）。普通文章页中的静音循环背景装饰 `<video>` 必须继续自动跳过，不得挂载字幕浮层或工具条。
2. **保护用户本地数据与缓存一致性。** 用户的 API Key、自定义领域提示词、快捷键与字幕外观配置保存在 `chrome.storage.local`；字幕基底轨道、译文层、单视频置顶术语表与导读摘要保存在 `IndexedDB`（`subflow_ai_subtitle_db`）。跨版本升级必须平滑迁移配置结构，不得清空已有密钥或用户手动置顶的术语记录；字幕缓存命中与断点续传复用必须同时校验来源类型、内容加时间轴指纹以及分段、翻译、精翻和领域专家参数。
3. **严格的音频采集权限与安全边界。** `tabCapture` 仅在用户主动触发当前标签页识别后启动；所有对外接口请求统一由扩展后台发出，导出配置文件时必须自动剔除密钥字段；不包含绕过数字版权保护（DRM）、登录限制或验证码的逻辑。
4. **播放器布局与渲染隔离。** 注入页面的字幕浮层与侧边栏必须隔离样式，所有样式表不得使用 `rem`（防止宿主视频网站修改根字号导致字幕变形），进入全屏或画中画时不得把字幕容器挂到超高滚动根节点上。
5. **平实克制的文档风格。** `README.md`、发布说明与代码文档一律使用自然、平实的人类开发者中文，不使用表情符号、不造新词、不使用夸张宣传语。

## 2. 核心目录与模块职责

- `entrypoints/`：MV3 扩展各运行入口，包含 `background`（调度与网络代理）、`offscreen`（标签页音频重采样）、内容脚本、`popup`、`options` 设置页及 `studio` 本地音视频工作台。
- `src/adapters/`：YouTube、Bilibili、X、在线课程站点及通用 HTML5 播放器的原生字幕探测、静音装饰视频过滤与全屏拓扑挂载。
- `src/core/parsers/`：YouTube `json3`/`srv3`、Bilibili JSON、WebVTT、SRT 与 HLS 字幕列表解析，以及字幕来源与时间轴内容指纹计算。
- `src/core/segmentation/` 与 `src/core/pipeline/`：规则与大模型语义重断句、词级时间轴差分对齐、混合词级/句级字幕回退补齐以及播放点优先的分片并发管线。
- `src/core/refine/` 与 `src/core/translation/`：16 类领域提示词路由、全片主题与专有名词预提取、固定系统提示词前缀构造与四级防漏行上下文翻译。
- `src/core/exporters/`：`SRT`、`VTT`、`ASS`、`TXT`、`Markdown` 与 `.aisub.json` 六种格式导出。
- `src/runtime/`：标签页会话状态机、自适应背景伴奏噪声底静音检测（VAD）及流式字幕同步。
- `src/storage/`：配置版本迁移、`IndexedDB` 双层字幕缓存（基底轨 + 多语种译文层）与本地 Token 用量统计。
- `companion/server.py`：可选的本机 `127.0.0.1` Python 3.12+ 离线预转写辅助脚本。
- `scripts/check-release.mjs`：发版前自动校验 `package.json`、`package-lock.json`、`wxt.config.ts`、构建产物 `manifest.json`、`CHANGELOG.md` 与 Git 标签版本一致性及敏感信息脱敏。

## 3. 长期迭代原则（防过度修改）

1. **允许巡检后得出「本周不需要修改任何代码」的结论，禁止为发版堆砌功能。** 如果当周没有已复现的真实缺陷或明确影响观看体验的用户反馈，直接记录无开发任务并跳过发布窗口，不做无收益重构或增加复杂开关。
2. **一轮只聚焦一件事。** 优先解决字幕漏句、缓存串用、时间轴漂移、长视频卡顿与播放器全屏兼容问题。
3. **先写失败测试，再做最小修改。** 修复缺陷前，先在 `tests/unit/` 或 `tests/e2e/` 中写出能稳定复现问题的回归测试，再提交最小必要改动。
4. **每次提交与发版必跑命令**（推荐环境 Node.js 24 LTS）：
   ```bash
   npm ci
   npm run typecheck
   npm test
   npm run build
   node tests/e2e/verify.mjs --audit-only
   npm run verify:release
   ```
   涉及播放器字幕层、全屏挂载、侧边栏或本地工作台界面交互改动时，需额外在配好本地 Chromium 的环境下运行完整 `node tests/e2e/verify.mjs`。

## 4. 可直接复用的每周维护提示词

- **每周巡检指令**：
  > 读取当前仓库的 `AGENTS.md`、`BACKLOG.md`、上次发布后的提交、能访问到的用户反馈及测试结果。区分真实反馈、已复现问题和推测。按对观看体验和数据准确性的影响推荐本周最值得解决的一件事，并写出验收标准。若资料不足，列出最小验证方法，允许得出“本周不需要修改任何代码”的结论。不要编造需求或为了发版而堆砌功能。

- **单任务开发指令**：
  > 本轮只处理我选定的这一项。先用最小样例复现问题并补回归测试，再完成最小修改，依次运行 `npm run typecheck`、`npm test`、`npm run build`、`node tests/e2e/verify.mjs --audit-only` 与 `npm run verify:release`，核对版本号与本地缓存升级兼容性。最后给出实际验证结果、未验证风险、三句话候选发布说明和回退办法。保留现有用户数据和无关修改。
