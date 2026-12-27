<div align="center">
  <img src="public/icon/128.png" width="72" height="72" alt="">
  <h1>SubFlow</h1>
  <p>为无字幕或外语视频生成双语字幕的 Chrome / Edge 扩展，支持实时语音转写、语义断句与本地音视频处理。</p>
  <p><a href="./README.en.md">English</a> · <a href="https://nunupull.github.io/subflow/">在线交互预览</a> · <a href="https://github.com/nunupull/subflow/releases">下载预构建包</a> · <a href="./llms.txt">llms.txt</a> · <a href="#为什么做这个项目">为什么做这个项目</a> · <a href="#快速安装">快速安装</a> · <a href="#接口配置">接口配置</a></p>
</div>

<table>
  <tr>
    <th width="50%">处理前 · 原平台碎轴自动字幕逐行直译</th>
    <th width="50%">处理后 · SubFlow 语义重断句与侧边栏双语对照</th>
  </tr>
  <tr>
    <td><a href="docs/images/before-raw-fragmented.png"><img src="docs/images/before-raw-fragmented.png" alt="处理前画面：原平台按固定时长切碎的自动字幕在从句中间截断，逐行直译难以连贯阅读"></a></td>
    <td><a href="docs/images/after-subflow-bilingual.png"><img src="docs/images/after-subflow-bilingual.png" alt="处理后画面：SubFlow 将零散字幕合并为完整自然句后再结合上下文翻译，右侧面板可对照原始轴与重组后的双语字幕"></a></td>
  </tr>
  <tr>
    <th width="50%">本地音视频处理页 · 浏览器本地生成与多格式导出</th>
    <th width="50%">字幕样式与高亮画面可读性实时预览</th>
  </tr>
  <tr>
    <td><a href="docs/images/local-video-studio.png"><img src="docs/images/local-video-studio.png" alt="本地音视频处理页面，展示音频波形、双语时间轴列表与六种字幕格式导出按钮"></a></td>
    <td><a href="docs/images/subtitle-style-preview.png"><img src="docs/images/subtitle-style-preview.png" alt="扩展设置页中的实时双语字幕样式与高亮背景可读性预览"></a></td>
  </tr>
</table>

上图来自扩展实际运行界面。未配置 API Key 时，也可直接在设置页或本地处理页打开内置的离线演示页面，体验双语字幕、词级高亮、点词释义与多格式导出。

## 为什么做这个项目

日常观看海外技术访谈、公开课、播客录像或现场演出视频时，现有的字幕工具通常卡在三个地方：

1. **传统双语字幕插件依赖平台现成字幕。** 只要原视频没有上传字幕、也没生成自动字幕，插件就完全无法工作；即便有自动生成字幕，也往往按两三秒一段把完整句子切得支离破碎，逐行直译出来的中文很难连贯阅读。
2. **带有「无字幕语音识别 + 上下文重断句 + 全片术语统一」能力的商业插件普遍设有月费订阅墙。** 即使你自己有 DeepSeek、OpenAI 或本地模型的 API Key，许多商业工具仍把「关联全片语境精翻」与「AI 字幕」绑定在付费会员服务上；同时不少综合翻译插件把网页翻译、PDF、视频按钮混装在一起，浏览普通图文网页时经常误识别背景装饰动效，弹窗与悬浮控件也比较杂乱。
3. **在线视频转写网站需要上传整段音视频文件。** 处理本地课程录像或体积较大的视频时，既耗时又有隐私顾虑。

SubFlow 存在的意义，是做一个**只专注于视频与本地音视频双语字幕**的纯前端开源扩展：不设账号体系与中间服务器，让你直接用自己的模型接口（或本机模型）跑通「无字幕实时识别 → 按完整句意重新断句 → 提取全片主题与专有名词表统一翻译」的完整流程，同时把长视频重复的系统提示词做成固定前缀以命中各家接口缓存，把单部视频的翻译成本控制在很低的水平。

### 与常见方案的对比

| 对比维度 | 传统双语字幕扩展 | 综合类商业翻译插件（会员制） | 云端视频转写网站 | SubFlow |
| --- | --- | --- | --- | --- |
| 完全无自带字幕的网页视频 | 无法使用 | 通常需开通付费会员或按时长扣费 | 需下载视频后再上传网页 | 直接采集当前标签页音频边播边转写 |
| 原平台时间轴切碎的自动字幕 | 按原碎轴逐行硬翻，经常半句截断 | 付费版支持 AI 断句 | 重新转写整段音频 | 先合并重组成自然句再翻译，并保留词级时间轴 |
| 全片语境关联与专有名词统一 | 无上下文记忆，前后译名易不一致 | 多数仅对订阅会员开放，自有密钥亦受限 | 视平台而定，难以自定义领域规则 | 自有 API Key 直接可用，内置 16 类领域规则并复用接口前缀缓存省费 |
| 现场演唱或带持续伴奏的视频 | 依赖原字幕 | 固定静音阈值下易憋长段不出字 | 离线整段处理，无法边看边出 | 根据背景音量动态调整切句阈值，减少伴奏干扰卡顿 |
| 本地音视频文件处理 | 不支持 | 多数需跳转云端服务 | 必须上传文件到第三方服务器 | 浏览器本地直接解码切分并生成字幕，支持 6 种格式导出 |
| 功能边界与页面打扰 | 仅视频网站生效 | 常与网页翻译混装，图文页背景视频易误报 | 独立网站 | 仅处理真实播放视频与本地文件，自动过滤文章页静音循环背景视频 |

## 可以做什么

- **无字幕视频实时转写。** 对没有自带字幕的网页视频，采集当前标签页音频并送往语音识别接口，边播放边生成双语字幕。遇到带背景伴奏的现场演唱或音乐视频时，会根据背景音量动态调整静音切分阈值，减少长段不切句的情况。
- **按语义重新断句与翻译。** 读取 YouTube、Bilibili、X、Coursera、Udemy、TED、Vimeo 及常见 HTML5 视频的原有字幕时，先将按固定时长切碎的自动字幕合并为完整句子，再结合前后文分段翻译，并保留原有的时间轴。
- **领域提示词与全片术语统一。** 内置影视口语、编程技术、学术论文、音乐歌词等 16 类领域提示词，支持按页面标题与域名自动选择，也可手动新增规则。开启精翻后，翻译前先根据标题和抽样字幕整理全片主题与专有名词表，后续分段请求复用同一份系统提示词前缀，便于命中 DeepSeek、OpenAI、Claude、Gemini 等接口的提示词缓存。
- **多语种与播放界面控制。** 支持中文、粤语、英语、日语、韩语、法语、德语、阿拉伯语等 34 种目标语言。字幕可在画面内叠加或停靠在播放器下方，支持全屏与画中画显示、词级进度高亮、点击单词查看当前语境释义、单句循环（`Alt + L`）及侧边栏双语对照修改。普通文章页中的静音循环背景视频会自动跳过，不挂载字幕控件。
- **本地音视频页面与字幕导出。** 扩展内置独立的本地处理页面，可拖入本地音视频（`.mp4`、`.mkv`、`.webm`、`.mp3`、`.wav`、`.m4a`）或外挂字幕（`.srt`、`.vtt`）生成双语字幕，无需上传到第三方网站。结果保存在浏览器本地 IndexedDB 中，可导出为 `SRT`、`VTT`、`ASS`、`TXT`、`Markdown` 或 `.aisub.json`。

## 快速安装

适用于 **Chrome 116+** 或 **Microsoft Edge 116+**。

### 方式一：直接下载预构建包（无需安装 Node.js）

1. 前往 [GitHub Releases](https://github.com/nunupull/subflow/releases) 下载预构建扩展压缩包（如 `subflow-v1.0.1-chrome-mv3.zip`），解压到本地任意目录（解压后的目录内直接包含 `manifest.json`）。
2. 在 Chrome 地址栏打开 `chrome://extensions`（Edge 打开 `edge://extensions`），开启右上角的「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择解压出来的目录即可完成安装。
4. 打开扩展设置页填入翻译或语音识别接口密钥；未配置 API Key 时，也可直接打开内置离线演示页体验双语字幕与交互功能。

### 方式二：从源码构建

从源码构建需要本机安装 **Node.js 22.12+**（推荐 **Node.js 24 LTS**）。

1. 克隆仓库并构建扩展目录：
   ```bash
   git clone https://github.com/nunupull/subflow.git
   cd subflow
   npm ci && npm run build
   ```
2. 在 Chrome 地址栏打开 `chrome://extensions`（Edge 打开 `edge://extensions`），开启右上角的「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择仓库下生成的 **`.output/chrome-mv3`** 文件夹。
4. 打开扩展设置页填入翻译或语音识别接口密钥；若暂时没有密钥，也可在设置页打开内置的离线演示页面查看字幕与交互效果。

## 接口配置

扩展本身不附带中转服务端，请求直接从浏览器发往你配置的接口地址。API Key 仅保存在本机浏览器的 `chrome.storage.local` 中，导出配置文件时会自动剔除密钥字段。可以在设置页同时配置一个备用语言模型，主接口返回 `429` 或 `5xx` 时自动切换。

语言模型（用于字幕重断句、上下文翻译、全片术语提取与单词释义）：

| 服务商 | 默认模型 | 说明 |
| --- | --- | --- |
| DeepSeek | `deepseek-chat` | OpenAI 兼容接口，支持服务端自动前缀缓存 |
| OpenAI | `gpt-4.1-mini` | OpenAI 兼容接口，支持服务端自动前缀缓存 |
| Anthropic Claude | `claude-haiku-4-5` | 原生 `/v1/messages` 接口，请求自动附带 `cache_control` 字段 |
| Google Gemini | `gemini-2.5-flash-lite` | 原生接口，默认关闭思考链以减少翻译延迟与 Token 消耗 |
| SiliconFlow（硅基流动） | `deepseek-ai/DeepSeek-V3` | OpenAI 兼容接口，可切换为 Qwen 系列模型 |
| Groq | `llama-3.3-70b-versatile` | OpenAI 兼容接口 |
| Ollama（本地） | `qwen2.5:7b` | 默认连接 `http://127.0.0.1:11434/v1`，无需填写密钥 |
| 自定义 OpenAI 兼容 | 自定义 | 任意兼容 `/v1/chat/completions` 的接口地址 |

语音识别接口（仅在无原生字幕视频实时转写或处理本地音视频时使用）：

| 服务商 | 默认模型 | 调用方式 | 说明 |
| --- | --- | --- | --- |
| Deepgram | `nova-3` | WebSocket 流式 | 支持词级时间戳与多语种实时转写 |
| Groq Whisper | `whisper-large-v3-turbo` | HTTP 分段 / 批处理 | 支持多语种自动检测与词级时间戳 |
| ElevenLabs Scribe | `scribe_v1` | HTTP 批处理 / WebSocket | 支持词级时间戳与说话人区分 |
| AssemblyAI | `universal-2` | HTTP 批处理 / 流式 | 支持词级时间戳与说话人标记 |
| 阿里云百炼 DashScope | `paraformer-v2` | HTTP 批处理 | 适用于中文及中英混合语音 |
| SiliconFlow SenseVoice | `FunAudioLLM/SenseVoiceSmall` | HTTP 分段 / 批处理 | 按静音切分后的语音段对齐时间轴 |
| 自定义 OpenAI 兼容 | `Systran/faster-whisper-small` | HTTP 分段 / 批处理 | 可连接本机运行的 `speaches` 或 `whisper.cpp` 服务 |

## 本地辅助脚本（可选）

浏览器端直接采集标签页音频时，只能按播放进度实时识别。如果希望在网页上对没有自带字幕的视频预先转写整段音频、以便自由拖动进度条，可以在本机运行 `companion/server.py`。

该脚本基于 Python 3.12+ 标准库编写，默认仅监听回环地址 `127.0.0.1:8765`。本机安装了 `faster-whisper`、`ffmpeg` 或 `yt-dlp` 时可直接调用本地离线识别；未安装本地模型时，也可将提取的音频转发到远端 Whisper 兼容接口。

```bash
# 仅监听 127.0.0.1:8765，并启用访问令牌校验
python companion/server.py --port 8765 --token your-secret-token

# 将音频转发至远端 OpenAI 兼容语音识别接口
python companion/server.py \
  --token your-secret-token \
  --asr-base-url https://api.groq.com/openai/v1 \
  --asr-api-key your-asr-api-key \
  --asr-model whisper-large-v3-turbo
```

启动后在扩展设置页开启对应开关，填入端口和相同的访问令牌即可。详细参数与接口说明见 [companion/README.md](companion/README.md)。

## 常见问题

| 情况 | 处理方式 |
| --- | --- |
| 无字幕视频点击开始后无法采集音频 | Chrome 的 `tabCapture` 权限要求从扩展图标触发一次当前标签页授权。点击浏览器工具栏中的 SubFlow 图标，或按 `Alt + Shift + S` 重新启动采集。 |
| 视频已有平台字幕但未显示双语字幕 | 刷新页面后先打开一次播放器自带的 CC 字幕开关，或在播放器右下角的 SubFlow 菜单中点击重新生成（`Alt + R`）。 |
| 实时转写外语视频时语种识别有误 | 自动检测会参考视频标题和页面语言标记。若标题为英文但实际音频是其他语言，可在工具栏弹窗中手动指定源语言。 |
| 字幕时间轴与人声有轻微偏差 | 在播放器页面按 `Alt + [` 或 `Alt + ]` 可按 `0.25` 秒步进调整偏移；按 `Alt + S` 显示或隐藏字幕，按 `Alt + B` 切换双语、仅译文或仅原文。 |
| 翻译接口返回 `400` 或 `429` | 部分第三方中转接口不支持 `response_format` 等扩展字段，遇到 `400` 时扩展会自动去掉扩展字段重试；遇到 `429` 限流时可在设置页配置备用模型。 |

## 数据如何处理

接口密钥、自定义提示词、视频术语表、字幕缓存和 Token 用量统计均保存在本机浏览器的 `chrome.storage.local` 与扩展专属的 `IndexedDB` 中，不会上传到项目方服务器。读取平台原有字幕时，仅将字幕文本发送至你配置的语言模型接口；开启无字幕视频实时转写或处理本地音视频时，音频在浏览器内重采样为 `16 kHz` 单声道音频片段后，直接发送至你配置的语音识别接口或本机 `127.0.0.1` 辅助脚本。扩展仅读取页面正常加载的播放器数据或经用户授权的标签页音频，不包含绕过数字版权保护（DRM）、登录限制或验证码的逻辑。

## 从源码构建

仓库主要目录如下：

```text
entrypoints/       MV3 扩展入口（background、offscreen 音频处理、内容脚本、popup、options、studio 本地页面）
src/adapters/      各视频网站字幕读取、非播放类背景视频过滤与全屏容器挂载
src/core/          字幕解析、语义断句、领域提示词与上下文翻译、术语提取、多格式导出
src/providers/     语言模型与语音识别接口适配
src/runtime/       播放时间轴同步、流式字幕调度与静音检测切分
src/storage/       本地配置迁移、IndexedDB 字幕缓存与用量统计
src/components/    播放器字幕层、侧边栏、本地处理页面与设置页组件
companion/         可选的 Python 3.12+ 本地转写辅助脚本
tests/             Vitest 单元测试与基于本地 Mock 服务的 Playwright 端到端测试
```

在仓库根目录使用 Node.js 22.12+（推荐 Node.js 24 LTS）运行以下命令：

```bash
npm install
npm run typecheck          # TypeScript 类型检查
npm test                   # 运行 Vitest 单元测试
npm run build              # 构建 Chrome / Edge MV3 扩展产物至 .output/chrome-mv3
node tests/e2e/verify.mjs  # 运行静态检查与 Playwright 浏览器端到端测试
```

## 协同工作流工具

本项目属于一套职责单一、本地优先、基于开放明文格式（`.md`、`.tsv`、`.srt`、`.pdf`、`.canvas`）衔接的个人阅读与写作工具链（完整总索引见 [nunupull.github.io](https://nunupull.github.io/)）：

| 使用场景 | 项目 | 衔接方式 |
| --- | --- | --- |
| 在线外文网页精读 | [ContextFlow](https://github.com/nunupull/contextflow) | 全文语境双语翻译、公式保留、单击原位留痕与本地生词本 |
| 观看外语公开课与访谈 | **SubFlow**（本仓库） | 无字幕视频实时转写、碎轴自动字幕按句意重断句与本地音视频多格式字幕导出 |
| 打印或平板批注外刊 | [Foreign Press PDF](https://github.com/nunupull/foreign-press-pdf) | 将英文长文排成带当页对齐词汇栏、结构图与长难句解析的双语 LaTeX 精读讲义 |
| 纸质文献与板书离线光学扫描 | [OrthoScan](https://github.com/nunupull/ortho-scan) | 零依赖物理光学三维透视寻边、曲面书脊展平、泊松消影与光谱分墨，直出 `~34 KB/页` 可检索 MRC PDF |
| 文献摘录、白板理结构与长文成稿 | [Cure](https://github.com/nunupull/cure) | 基于本机 `node:sqlite` 与 Yjs 的二维白板与连续长文双向同步写作应用 |
| 桌面耳机声学调音与盲测 | [Meteor Studio](https://github.com/nunupull/meteor-studio) | 32 段双精度 PEQ、响度对齐盲测与 Equalizer APO 全局桥接工具 |

## 许可证

项目源码采用 [MIT 许可证](LICENSE)。
