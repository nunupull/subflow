# 0002. 字幕缓存强校验内容与处理参数指纹，混合 WebVTT 按句安全回退

- **日期**：2026-12-19
- **状态**：已采纳

## 背景

在 `v1.0.0` 代码审查与隔离复现中发现了两处影响字幕数据准确性的边界缺陷：

1. **同一视频更换外挂字幕后的缓存误命中**：本地工作台在已加载视频的情况下拖入修订后的 `.srt` / `.vtt` 时会沿用当前视频的 `videoKey`。原先 `handleRunTextPipeline` 的首次缓存命中仅按 `videoKey` 和目标语言查找已完成轨道，未核对字幕来源（如自动识别轨 `asr-batch` 与手动导入轨 `imported`）、字幕原文与时间轴指纹（`sourceHash`）以及精翻开关、领域专家等处理参数，导致关闭翻译或已有完整译文时可能直接返回旧处理轨。
2. **混合词级时间戳 WebVTT 漏掉普通句**：`parseWebVtt` 只要检测到任意一条字幕含有 `<00:01.000>` 内联时间戳，就将整轨标为词级（`timingPrecision = 'word'`），而未含内联时间戳的普通字幕没有写入顶层 `words` 数组，致使后续 `chunk-runner` 按词分片时直接漏掉普通字幕句（如 `Goodbye.`）。

## 决策

1. **缓存命中与断点续传统一强校验**：
   - 使用 `computeTranscriptFingerprint` / `resolveTranscriptSourceHash` 对来源类型、源语言、时间精度、全部字幕起止时间与文本（含词级时间戳）生成确定性指纹并持久化到 `SubtitleTrack` 与 `TranslationLayer`。
   - 首次缓存命中与后续基底轨/译文层复用均必须同时匹配来源类型、`sourceHash`、分段参数签名（`segmentSignature`）以及翻译与精翻参数签名（`enableTranslation`、`targetLang`、模型、`refine.enabled`、`refine.expertId`、自定义提示词与用户置顶词表）；显式重新导入且指纹变化时立即清理同源旧缓存。
2. **混合 WebVTT 双重防漏句保护**：
   - 在 `parseWebVtt` 中，仅当所有非空字幕条目均包含覆盖整句文本的内联词级时间戳时，才将整轨标为 `timingPrecision = 'word'`；否则整轨回退为 `cue` 级，同时在单条 `RawCue.words` 上保留该条已有的词级时间戳。
   - 在 `resolveHybridWordTokens`（供 `chunk-runner` 与 `segmentTranscript` 共用）中增加兜底补齐：即便外部直接传入 `timingPrecision = 'word'` 的混合字幕输入，也会为缺少词级词元的条目在其 `[startMs, endMs]` 区间内按字符长度权重合成词元，确保任何路径下都不丢句。

## 影响

- 同一视频反复导入微调过一两个词或时间轴的外挂字幕时，原始轨、处理轨与导出的 `SRT`/`VTT` 均保证使用最新内容；未改动字幕与参数时二次加载依然直接命中本地 `IndexedDB` 缓存。
- 平台导出的半自动编辑混合 `.vtt` 文件可完整保留全部句子，不会因局部内联时间戳而静默丢失对白。
