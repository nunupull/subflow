# 0004. 跨 Service Worker 休眠与 SPA 切换的原生字幕鲁棒探测

- **状态**：已采纳（v1.0.3，2026-12-23）
- **关联问题**：`BACKLOG.md` `SF-009`（页面明明存在原生或平台自带字幕，但弹窗或悬浮触发按钮偶发识别为「无字幕」，进而要求配置 ASR 密钥或开启实时语音识别）

## 背景与根因

实测排查发现「有字幕却误判为无字幕」并非单一接口改动，而是七条链路缺口叠加所致：

1. **MV3 Service Worker 空闲休眠丢失标签页上下文**：后台空闲保活端口仅在任务执行期间连接；用户停留在页面超过 30 秒未点生成，Chrome 回收 Service Worker 后内存 `sessions` 清空。再点弹窗或触发按钮时，`REQUEST_AI_SUBTITLE` 未随请求携带上下文，冷启动后台既无 `videoContext` 也无 `pendingNativeByKey`，直接落入无字幕实时 ASR 分支并报错 `ASR_NOT_CONFIGURED`。
2. **YouTube SPA 切集后的过期快照与异步水合**：站内切集后 `window.ytInitialPlayerResponse` 往往停留在上一集，而 `#movie_player.getPlayerResponse()` 异步水合晚于首轮 `PING`；同时桥接脚本此前仅监听 `window` 上的导航事件而未监听 `document`，且未兜底读取 `#movie_player.getOption('captions', 'tracklist')`。
3. **Bilibili 多种字幕来源与键细化漏接**：未解析服务端直出 `__INITIAL_STATE__.videoData.subtitle.list`、未拦截人工 CC 的 `/bfs/subtitle/` 路径、`BILI_PLAYER_INFO` 对 `av` / `ep` / `ss` 与大小写 `bv` 过严拒收、多分 P 页面误取第一 P 的 `cid`、`BILI_SUBTITLE_CAPTURED` 未置位 `hasNativeSubtitles`，且 `videoKey` 从 `p2` 细化为真实 `cid` 时清空了已捕获的 `pendingNativeByKey`。
4. **全网通用站点与嵌入式 iframe 覆盖盲区**：`main-bridge` 此前仅声明 4 个白名单域名，且内容脚本未开启 `allFrames: true`，导致 Vimeo、在线课程站、通用 HLS/Shaka/Video.js 站点及站外内嵌 YouTube/Bilibili `iframe` 无法捕获字幕网络请求或挂载播放器叠加层。
5. **动态挂载 `<track>` 与程序化 `TextTrack` 漏检**：仅在首帧扫描一次 `<track>`，未用 `MutationObserver` 监听后续动态插入的 `<track>` 元素；当存在无 `src` 或隐藏态轨道时亦跳过扫描 `video.textTracks`。
6. **环形缓存被分片字幕挤出**：主世界桥接共享 16 槽位 `ringBuffer`，多段 `.vtt` 分片会挤掉最早的 `YT_PLAYER_RESPONSE` 与 `BILI_PLAYER_INFO` 元数据。
7. **早于桥接注入加载的资源与 SRT/TTML 格式**：早于脚本执行完成的 `.vtt`/`.srt`/字幕接口未从 `PerformanceResourceTiming` 补采，且未统一解析常见于课程与流媒体播放器的 TTML/DFXP XML 与 SRT 字幕。

## 决策

1. **会话级持久化与按需实时探测**：
   - 后台在 `chrome.storage.session` 持久保存每个标签页的 `VideoContext`，冷启动处理消息前统一等待幂等 `hydrateSessionState()`。
   - 播放器按钮与弹窗发出 `REQUEST_AI_SUBTITLE` 时直接附带当前 `VideoContext`。
   - 当弹窗查询 `GET_TAB_STATE` 或执行 `REQUEST_AI_SUBTITLE` 尚未发现原生字幕源时，后台通过 `PROBE_NATIVE_SUBTITLES` 向标签页实时触发 `REQUEST_NATIVE_PROBE` 与 HTML5 轨道重扫，再决定是否进入 ASR 路径。
   - 若 YouTube 仅从 `#movie_player` 轨道表探测到语言代码而缺少直链，则合成标准 `timedtext` 地址走 `requestMainTimedtext` 页面上下文拉取，避免直接退回语音识别。
2. **主世界桥接与解析器加固**：
   - 将 `YT_PLAYER_RESPONSE` / `BILI_PLAYER_INFO` 独立存放在不淘汰的 `latestMetadata` 表中，`ringBuffer` 扩容至 48 槽。
   - YouTube 严格校验 `videoId` 与当前 URL 一致，同时监听 `document` 与 `window` 的 SPA 导航事件，并做分阶段延迟重采与 `captions.tracklist` 兜底。
   - Bilibili 同时兼容 `subtitle.subtitles` 与 `videoData.subtitle.list`，支持 `/bfs/subtitle/` 人工字幕、`player.bilibili.com` 嵌入页与 `?p=N` 分 P `cid` 解析，并在 `pN -> cid` 键细化时保留已捕获字幕载荷。
   - 扩展 `main-bridge` 与 `player.content` 至 `allFrames: true` 及全站只读网络监听（保持零 DOM 侵入与文章页静音背景 `<video>` 屏蔽不变），新增 `MutationObserver` 监听动态 `<track>`、扫描 `PerformanceResourceTiming` 早期字幕资源，并补齐 SRT 与 TTML/DFXP 解析。
   - 后台按 `sender.frameId` 保护顶层视频会话，防止广告或辅助子框覆盖已有顶层视频上下文。

## 后果与禁止破坏的边界

- 有原生字幕的视频（含空闲休眠后唤醒、YouTube SPA 切集、Bilibili SSR 列表与人工 CC、动态 `<track>` 及常见 `.vtt`/`.srt`/`.ttml` 流）不再误判为「无字幕」或弹出 `ASR_NOT_CONFIGURED`。
- **禁止破坏**：普通文章页的静音循环装饰 `<video>`（如 Check 24 的杂志页测试）仍须保持 100% 零注入；`SubFlow` 继续严格保持纯视频字幕职责边界，不引入任何网页正文翻译逻辑。
