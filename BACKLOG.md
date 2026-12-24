# BACKLOG.md — SubFlow 维护与待办清单

所有问题与改进候选统一在此文件（或关联的 GitHub Issues）登记，仅保留单一记录来源。每项任务只使用四个状态之一：`待验证`、`进行中`、`待发布`、`已发布`。每轮迭代只将一项放入 `进行中`。

## 当前任务台账

| 编号 | 状态 | 类别 | 问题描述与目标 | 验收标准 | 关联版本 |
| --- | --- | --- | --- | --- | --- |
| SF-001 | 已发布 | 数据正确性 | 本地工作台给已有缓存的同一视频换入修订后的字幕文件时，处理轨与导出结果可能复用旧缓存 | 先导入字幕 A，再仅改一个词导入字幕 B（含关闭翻译与开启翻译两种状态），原始轨、处理轨与导出的 SRT/VTT 均反映字幕 B（`tests/unit/audit-regressions.test.ts`） | [v1.0.1](https://github.com/nunupull/subflow/releases/tag/v1.0.1) |
| SF-002 | 已发布 | 字幕解析与分片 | 混合内联词级时间戳与普通句的 WebVTT 被整轨标为词级，导致分片阶段漏掉无内联时间戳的普通句 | 使用 `Hello <00:01.000>world!` + `Goodbye.` 最小 `mixed.vtt` 样例同时验证 `parseWebVtt` 与 `chunk-runner` 输出，两句均完整保留（`tests/unit/audit-regressions.test.ts`） | [v1.0.1](https://github.com/nunupull/subflow/releases/tag/v1.0.1) |
| SF-003 | 已发布 | 构建与发布 | 修正 Node.js `>=22.12.0` 环境声明与免构建 ZIP 安装说明，建立单源版本号校验及 GitHub Actions CI / Release 工作流 | Node 24 环境下 `npm ci`、`typecheck`、`test`、`build`、`verify.mjs --audit-only` 与 `verify:release` 全部通过，产物附 SHA-256 校验文件 | [v1.0.1](https://github.com/nunupull/subflow/releases/tag/v1.0.1) |
| SF-007 | 已发布 | 字幕同步与衔接 | 观看视频时偶发上一句字幕结束后下一句未及时接上（含实时转写 1 秒心跳误丢滞后词、流式异步断句窗口空白、正常语速句间换气闪烁及分片交界接力延迟） | 流式心跳 `300ms～2.5s` 往返词零丢包、异步 `flush` 期间快照持续可见、连续对白 `<= 620ms` 换气间隙平滑桥接且间奏不拖尾（`tests/unit/subtitle-sync-handoff.test.ts`） | [v1.0.2](https://github.com/nunupull/subflow/releases/tag/v1.0.2) |
| SF-008 | 已发布 | 界面细节 | 弹窗与设置页中 DeepSeek 等模型服务商徽标手绘图形粗糙失真 | 7 个预设模型服务商图标全部替换为官方标准矢量路径并通过渲染校验（`tests/unit/subtitle-sync-handoff.test.ts`） | [v1.0.2](https://github.com/nunupull/subflow/releases/tag/v1.0.2) |
| SF-009 | 已发布 | 原生字幕探测 | 原本自带字幕的视频在后台空闲休眠、YouTube SPA 切集、Bilibili SSR 列表/人工 CC、动态 `<track>` 或跨站播放器下偶发被误识别为「无字幕」并要求配置 ASR 密钥 | 单元测试覆盖 Bilibili SSR `subtitle.list`、TTML 解析、SW 冷启动恢复与分 P 键细化（`tests/unit/native-subtitle-detection.test.ts`），Chromium E2E Check 38 在清空全部 ASR 密钥下验证零误报，且 Check 24 文章页装饰视频保持零注入 | [v1.0.3](https://github.com/nunupull/subflow/releases/tag/v1.0.3) |
| SF-010 | 已发布 | 歌唱/现场音画同步与广告隔离 | YouTube 现场演唱会/音乐视频及 Radio Mix 播放列表下，因舞台标签粘连、歌唱长拖音被按口语截断、跨停顿提前合并、句内多秒间奏冻结、贴片广告占用同一 `<video>` 时钟及旧版缓存继续命中，导致字幕明显音画不同步 | 三层真实样本测试（`tests/unit/lyric-and-sync-alignment.test.ts`）验证无 `[拍手]`/`[音楽]` 残留、副歌与下句不提前抢跑、无跨 7s/15s 间奏冻结、同音纠错零回退、`SEGMENT_VERSION=3` 屏蔽旧版缓存；Chromium E2E Check 39 验证 `.ad-showing` 期间隐藏主视频字幕并在广告结束后自动恢复对齐 | [v1.0.4](https://github.com/nunupull/subflow/releases/tag/v1.0.4) |
| SF-011 | 已发布 | 视频探测与标签页自愈 | 扩展重载/更新后已打开的 YouTube Radio Mix（`&list=RD...&index=1`）等标签页直接显示「未检测到视频」，且 SPA 切集时易受休眠 `#shorts-player`、悬停 `#inline-preview-player` 及 `yt-navigate-finish` 同 href 丢弃影响 | 单元测试（`tests/unit/tab-detection-resilience.test.ts`）覆盖 Watch 排重选择器、SPA 生命周期补扫、URL 推导及 Watch HTML `ytInitialPlayerResponse` 字幕兜底与 NOEMA 背景视频零注入；Chromium E2E Check 40 验证 Radio Mix 页挂载至 `#movie_player` 且弹窗准确识别视频而非显示「未检测到视频」 | [v1.0.5](https://github.com/nunupull/subflow/releases/tag/v1.0.5) |
| SF-004 | 待验证 | 长视频稳定性 | 观看 60 分钟以上视频并连续快速拖动进度条时，观察抢占并发池在模型接口偶发 `429` 限流下的分片补齐表现 | 构造长视频多次 Seek + 注入间歇性 `429` 响应的测试场景，确认当前播放位置优先恢复且无永久停留在未译状态的分片 | 候选 v1.0.6 |
| SF-005 | 待验证 | 断句质量 | 收集双人或多人技术播客在快速接话且无 `<v Speaker>` 标签时的跨人合句样本 | 基于真实字幕片段建立最小测试夹具，在不拆碎常规单人从句的前提下降低问答连句比例 | 候选 v1.1.0 |
| SF-006 | 待验证 | 升级保护 | 为 `IndexedDB`（`subflow_ai_subtitle_db`）补充跨版本覆盖升级的旧记录读取、LRU 淘汰与置顶保留专项测试 | 预置旧版结构轨道与置顶术语后执行读写和 LRU 清理，置顶轨道与用户自定义术语零丢失 | 候选 v1.0.6 |

## 新增用户反馈记录模板

记录新问题时，按以下五项填写（先剔除 API Key、私人音视频文件名或敏感链接）：

- **使用的版本与浏览器**：
- **视频平台或本地文件格式**：
- **当时开启的字幕来源与翻译设置（原生字幕 / 实时转写 / 外挂字幕）**：
- **卡在哪一步（预期字幕表现 vs 实际表现）**：
- **最小复现字幕片段或测试方法**：
