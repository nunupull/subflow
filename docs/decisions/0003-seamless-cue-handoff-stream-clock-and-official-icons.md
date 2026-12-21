# 0003 — 字幕句间平滑衔接、流式时钟防误丢与服务商官方矢量徽标

- **日期**：2026-12-22
- **状态**：已采纳（v1.0.2）

## 背景与真实问题

在 `v1.0.1` 的日常视频观看中暴露出两项问题：

1. **上一句字幕结束后下一句偶尔没接上（句间断档或漏句）**：
   - **流式语音识别 1 秒心跳误推锚点**：播放器桥接层在实时识别模式下每秒发送一次 `TIMELINE_SYNC`。`DeepgramAsrProvider` 此前在每次心跳时无条件把 `anchorAudioMs` 更新为当前已发音频总长 `sentAudioMs`，而 Deepgram 云端返回的词级时间戳天然滞后已发音频 `300ms～2500ms`，导致 `lastWordSec * 1000 < anchorAudioMs - 200` 把刚识别完的句子误判为过期残包直接丢弃，未被丢弃的词也被 `Math.max(0, audioMs - anchorAudioMs)` 强行挤压到当前播放时刻。
   - **流式断句异步提交窗口空白**：`StreamSegmenter.flush()` 在等待大模型断句返回期间（最长 `3.8s`）先将词元从 `pendingTokens` 移除，导致 `getSnapshot()` 在该窗口内既读不到待定词也读不到已完成句，画面上的当前句短暂消失。
   - **正常语速句尾零驻留与连续换气间隙闪烁**：常规英语口语语速（约 `13～17` 字符/秒）低于 `targetCpsLatin = 20`，旧版可读性后处理因 `dur >= desiredDur` 不做任何句尾驻留，发音结束瞬间字幕即刻熄灭，在两句之间 `200ms～600ms` 的自然换气间隙产生频繁黑屏空档；同时本地工作台采用 `60ms` `setInterval` 轮询以及后台分片未随连续播放推进提前抢占，也会放大分片交界处的接力延迟。
2. **弹窗与设置页服务商图标绘制粗糙**：`AiRefineControlCard.tsx` 中 DeepSeek、OpenAI、Gemini、Claude 等服务徽标为手绘简化几何图形，比例失真。

## 决策内容

1. **流式音频纪元起点与播放倍速锚点解耦**：在 `DeepgramAsrProvider` 中独立维护 `epochStartAudioMs`（仅在用户拖动进度条导致 `epochId` 变化时更新），常规 1 秒心跳仅在播放倍速改变或音画时钟漂移超过 `650ms` 时重定标，映射公式改用带符号偏移并以 `epochStartAudioMs` 为唯一下界，彻底消除正常网络往返延迟下的误丢词与时间戳挤压。
2. **流式异步断句飞行态占位**：在 `StreamSegmenter` 中引入 `inFlightFlushes`，调用大模型断句前先以 `1ms` 规则断句生成临时占位并纳入同纪元 `getSnapshot().allCues`，待模型返回或超时降级后原子替换为 `finalized` 字幕，确保提交窗口内零空白。
3. **广播级连续对白桥接与句尾自然驻留**：在 `applyReadabilityPostProcess` 中对句间 `minGapMs < gap <= 620ms` 的连续对白换气间隙平滑延长前句离场时间至 `next.startMs - minGapMs`（受 `maxDurationMs` 约束），并对词级/重断句轨道在真实停顿前补充约 `320ms` 自然阅读余留（跳过已被长间奏封顶的歌词句）；同时将本地工作台时间轴同步升级为 `requestAnimationFrame`，并在播放点推进接近未派发分片 `14s` 内时允许 `chunk-runner` 提前拉起单槽抢占并收紧临近分片断句超时至 `6.8s`。
4. **统一替换为官方标准矢量徽标**：将 `AiRefineControlCard.tsx` 中的 7 个模型服务商图标替换为开源标准品牌矢量路径，与 `ContextFlow` 保持一致。

## 影响与验证

- 新增单元测试 `tests/unit/subtitle-sync-handoff.test.ts`（覆盖流式心跳滞后词保留、异步断句飞行态零断档、连续对白桥接与间奏防拖尾以及官方矢量图标校验），全量 20 个测试文件共 140 项单元测试及真实 Chromium Playwright 端到端验证全部通过。
