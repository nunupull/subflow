# ADR 0006 — 失活视频标签页自动自愈注入、YouTube SPA 选择器隔离与 URL 兜底探测

- **状态**：已采纳并发布（`v1.0.5`）
- **日期**：2026-12-24

## 背景与根因

在真实 Chrome 环境刷新或更新扩展后，直接打开或通过站内跳转进入 YouTube Radio Mix 播放页（例如 `/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1`，实测可正常播放且带 136 条 `a.ja` 自动词级字幕）时，弹窗会直接显示「未检测到视频」。排查确认存在四处叠加根因：

1. **扩展重载后已打开标签页脚本失活且无自愈注入**：Chrome 在重载/更新扩展时会立即使既有标签页的内容脚本上下文失效并清空 `chrome.storage.session`，但 YouTube 站内切集走 SPA `history.pushState` 而不重载文档，导致新版 `player.js` 始终未被注入；此前 manifest 缺少 `scripting` 权限，`onInstalled` 仅读取设置，弹窗发起 `GET_TAB_STATE` 后无接收端即回落为「未检测到视频」。
2. **YouTube 选择器被休眠 Shorts 与悬停预览误抢**：`YouTubeAdapter.findVideoElement` 过去无论路由一律先查 `#shorts-player video`，在 `/watch` 页面容易命中 `<ytd-app>` 内残留的隐藏 `<ytd-shorts>`；`.html5-video-player video` 也会误匹配首页/搜索页缩略图悬停播放器 `#inline-preview-player`。
3. **SPA 生命周期事件被同 URL 去重吞掉且挂载期竞态丢重扫**：YouTube 的 `pushState` 与 `yt-navigate-start` 往往比 `#movie_player` 挂载早 `400～1500ms`，`observeSpaNavigation` 的 `if (next === lastHref) return` 直接吞掉了随后到达的 `yt-navigate-finish` / `yt-page-data-updated`；`player.content/index.tsx` 在异步 `mounting === true` 期间丢弃并发重扫，且未挂载时缺少顶层 `PROBE_NATIVE_SUBTITLES` 响应。
4. **后台缺少帧优先隔离与 URL/Watch HTML 兜底**：`chrome.tabs.sendMessage` 未指定 `{ frameId: 0 }` 时易被空子帧抢答；当标签页 URL 已明确指向视频页而会话仍停留在旧 `videoKey` 或空上下文时，后台未基于 `tab.url` 重新校验并按需从 Watch 页 HTML 提取 `ytInitialPlayerResponse` 字幕轨。

## 关键架构决策与状态不变量

1. **受限站点按需自愈补注（`wxt.config.ts`、`src/runtime/tab-reinject.ts`、`entrypoints/background.ts`）**：
   - 增加 `scripting` 权限与 `https://music.youtube.com/*` 主机权限；`ensureTabContentScripts` 先对 frame 0 发送 `SUBFLOW_CONTENT_PING`（`300ms` 超时），仅在无存活响应且标签页属于受支持视频站点时注入 `content-scripts/main-bridge.js`（`MAIN` world）与 `content-scripts/player.js`，并用 `inFlightReinjections` 去重并发注入。
   - `chrome.runtime.onInstalled` 与 Service Worker 启动 `500ms` 后自动扫描已打开且非休眠的视频标签页完成自愈；通用文章页保持零主动注入。
2. **内容脚本幂等托管与分阶段补扫（`entrypoints/player.content/index.tsx`、`src/adapters/youtube.ts`）**：
   - 使用 `window.__subflowPlayerInstance__` 实现同实例复用、失效旧实例自动清理 `[data-subflow-host]` 宿主的单实例不变量；修复 `mounting` 期间的 `pendingRescanAfterMount` 补扫，并在 SPA 导航及已知站点首帧挂载分阶段定时器。
   - `YouTubeAdapter` 仅在 `/shorts/` 路由优先 `#shorts-player`，在 `/watch` 路由屏蔽 `#inline-preview-player` 与休眠 `<ytd-shorts>`，并将 `yt-navigate-finish`、`yt-page-data-updated`、`yt-player-updated` 设为无条件回调事件（借助 `WeakSet<Event>` 防止冒泡重复触发）。
3. **帧优先探测 + URL 推导 + Watch HTML 兜底（`src/runtime/tab-url-context.ts`）**：
   - `probeTabVideoContext` 严格先定向探测 `{ frameId: 0 }`，无结果再回退全帧探测（保留站外嵌入 iframe 能力）；对 YouTube / Bilibili 明确视频 URL 在 `GET_TAB_STATE`（非同标签自查）与 `REQUEST_AI_SUBTITLE` 前自动校验 `videoKey` 一致性，缺失原生字幕时以平衡括号 JSON 解析器从 Watch HTML 兜底补全 `ytInitialPlayerResponse` 轨道，并将失败严格收口为静默回退。

## 收益与权衡

- **收益**：消除扩展覆盖更新/重载及 YouTube Radio Mix / SPA 切集下的「未检测到视频」假死，且不破坏 Shorts 路由、站外嵌入 iframe 与文章页静音循环背景视频零注入边界；新增逻辑拆入 `tab-url-context.ts` 与 `tab-reinject.ts` 两个独立模块，全部受改动文件保持在 `800` 行以内，未增加任何历史大文件行数。
- **权衡**：新增 `scripting` 权限仅用于对已声明视频站点的失活标签页补注既有内容脚本，不扩大默认全站访问面；Watch HTML 兜底受限于真实网络超时（`1800ms`）且对单视频无字幕结果做了内存去重，避免重复拉取。
