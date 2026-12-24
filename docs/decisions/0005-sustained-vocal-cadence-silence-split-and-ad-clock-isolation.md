# ADR 0005 — 歌唱长音节奏自适应、句内长间奏切分、贴片广告时钟隔离与 v3 缓存失效

- **状态**：已采纳并发布（`v1.0.4`）
- **日期**：2026-12-24

## 背景与根因

在真实 YouTube 现场演唱会与 Radio Mix 播放列表（如日语现场演唱视频自带 `a.ja` 自动词级字幕 `fmt=json3`）实测中，音画不同步同时来自六处底层机制叠加：

1. **口语发声时长硬截断与舞台标签粘连**：`youtube-json3.ts` 过去将单字 CJK token 一律截断为 `220ms`，且未剥离 `[拍手]` / `[音楽]` 等纯舞台事件。歌唱拖音在词间产生大量伪停顿标记（` / `）并提前 `2～3s` 熄灭，同时掌声与间奏标签把相邻人声字幕提前或拖长。
2. **日语黏着语素缺失语法锁与跨停顿提前合并**：`syntax-guard.ts` 仅覆蓋中文虚词，未保护日语助词、活用助动词及促音尾（`っ`/`ッ`），导致分片与规则断句把词干劈开；`rule-segmenter.ts` 的 `1800ms` 硬断阈值叠加短句惩罚会把前奏口号跨 `1.4s～1.7s` 静音粘到副歌句首，造成副歌字幕提前近 `2s～3s` 出现。
3. **句内多秒器乐间奏冻结**：当大模型或对齐器把跨越 `7s～16s` 器乐独奏的前后碎片合入同一行时，原有 `readability.ts` 仅检查 `lastWordEndMs < cue.endMs`，无法识别 `cue.words` 内部的巨型空白段，导致屏幕冻结长达 `10s～20s`。
4. **同音纠错误回退、贴片广告共用 `<video>` 与旧缓存继续命中**：开启同音纠错时严格 `0.80` 精确字面阈值易触发回退；YouTube 贴片/中插广告在同一个 `<video>` 上以 `.ad-showing` 播放，会触发主视频字幕误显与时钟错锚；`getBestTrackForVideo` 按 `videoKey` 读取 IndexedDB 时未校验 `segmentVersion`，升级后仍会返回旧版错位缓存或历史未完成的 `asr-stream` 碎片轨。

## 关键架构决策与状态不变量

1. **语系感知局部节奏自适应与 `d=0` 硬清屏边界（`src/core/parsers/youtube-json3.ts`）**：
   - 解析阶段剥离纯舞台/环境声标签，记录显式 `dDurationMs <= 20` 且 `aAppend = 1` 的清屏时间点并截断前序事件窗口；
   - 局部节奏滑窗严禁跨越 `d=0` 清屏边界，按有效正步长采集（前 5 / 后 4），以 `CJK >= 420ms/字`、`Latin >= 620ms/词` 区分歌唱拖音与常速口语：常速口语保持原有 `estimateSpokenTokenDurationMs` 零回归，歌唱拖音平滑延展至合理声学尾音。
2. **日语语法锁、跨停顿隔离与句内静音切分（`syntax-guard.ts`、`rule-segmenter.ts`、`silence-split.ts`、`readability.ts`）**：
   - 在 `< 1150ms` 连续语流内锁定日语促音尾与黏着助词/活用尾；`rule-segmenter.ts` 将跨停顿硬断收紧至 `max(1150, 1.45 * pauseSplitMs)` 并免除有明确尾停顿短句的短行惩罚；
   - 新增 `splitCuesOnInternalSilence` 在可读性后处理阶段检测 `>= 2400ms` 的句内静音空窗：可拆词句按原子对齐拆为独立字幕，孤立单字回声残尾直接收缩时间戳至主发声侧。
3. **YouTube 贴片广告隔离（`adapters/youtube.ts`、`SubtitleOverlay.tsx`、`usePlayerBridge.ts`）**：
   - 在 `PlayerAdapter` 定义可选 `isAdPlaying`，`YouTubeAdapter` 检测 `.ad-showing` / `.ad-interrupting` / `.ytp-ad-player-overlay`；
   - 广告期间覆盖层立即隐藏主视频字幕、时间轴同步不覆盖主视频进度（流式识别期间自动发送 `paused: true`），广告结束瞬间递增 `epochId` 重新锚定主视频时钟。
4. **缓存版本硬门禁（`constants.ts`、`storage/track-selector.ts`、`runtime/orchestrator.ts`）**：
   - 升级 `SEGMENT_VERSION = 3`；`selectBestTrackCandidate` 自动恢复时仅接受当前 `SEGMENT_VERSION` 的断句轨，且在视频存在原生字幕时屏蔽未完成的 `asr-stream` 碎片轨。

## 收益与权衡

- **收益**：消除现场演出/MV 中常见的提前抢跑、中段断字、尾音早灭、长间奏冻结与广告串台问题，并确保覆盖升级用户无需手动清缓存即可获取新版同步字幕；同时借本次拆分将 `diff-align.ts` 降至 `621` 行（低于 `800` 行红线）并永久收紧 6 个大文件的棘轮水位。
- **权衡**：升级 `SEGMENT_VERSION` 会使旧版 `v2` 自动断句缓存失效重算一次，但保留用户 API Key、样式设置、术语表与已置顶元数据；对完全缺乏词级偏移的纯句级时间轴仍以句边界为准。
