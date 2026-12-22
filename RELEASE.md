# RELEASE.md — SubFlow 发版检查与两周迭代流程

## 1. 两周迭代窗口节奏

| 时间 | 工作内容 | 负责人 |
| --- | --- | --- |
| 第 1 天 | 回顾过去两周真实观看视频记录、GitHub Issues 与测试结果，只选定 1 个最影响字幕准确度或稳定性的目标放入 `BACKLOG.md` 的「进行中」 | 维护者 + AI |
| 第 2～7 天 | 先编写能稳定复现问题的回归测试，再完成最小必要代码修改并通过本地自动化检查 | AI |
| 第 8～10 天 | 在日常观看长视频、技术访谈与本地音视频处理中实际使用候选版，记录断句、时间轴或交互问题 | 维护者 |
| 第 11～12 天 | 针对日常实测暴露的边界问题补充测试与修正，核查长视频耗时与本地缓存兼容性 | AI |
| 第 13 天 | 更新 `CHANGELOG.md` 与 `BACKLOG.md`，核对单源版本号并构建候选扩展压缩包 | AI |
| 第 14 天 | 人工完成新装与覆盖升级两项核验；若本轮无值得用户升级的改进或核验未过，直接跳过本次发布窗口 | 维护者 |

## 2. 发版前必须通过的检查清单

在干净工作区（Node.js 24 LTS）依次执行：

```bash
npm ci
npm run typecheck
npm test
npm run build
node tests/e2e/verify.mjs --audit-only
npm run verify:release
```

在配好本地 Chromium 的测试环境同时运行完整端到端验证：

```bash
node tests/e2e/verify.mjs
```

人工核验两项（约 10 分钟）：

1. **全新安装验证**：将候选 `subflow-vX.Y.Z-chrome-mv3.zip` 解压到空目录并在 `chrome://extensions` 加载，首先在不填 API Key 的情况下打开离线演示页面确认双语字幕、词级高亮、点词释义与导出正常，再打开真实视频验证原生字幕重断句与全屏显示。
2. **旧版覆盖升级验证**：在已有接口配置、置顶术语表与本地缓存的扩展目录上直接覆盖新版文件并刷新扩展，确认原有 API Key、自定义领域规则及置顶视频缓存完整保留。

## 3. 发布说明与标签推送规范

1. 确认 `package.json` 版本号、`package-lock.json` 与 `CHANGELOG.md` 顶部版本一致（`wxt.config.ts` 与设置页会自动同步该版本号）。
2. 推送代码与版本标签（启用 `docs/workflows/release.yml` 到 `.github/workflows/release.yml` 后，推送 `v*` 标签会自动复跑校验并上传 `subflow-vX.Y.Z-chrome-mv3.zip` 与 `.sha256` 校验文件；也可在本地通过校验后手动上传同名产物）：
   ```bash
   git tag vX.Y.Z
   git push origin main --tags
   ```
3. **三句话发布说明原则**：每次 GitHub Release 说明用简明文字写清三件事——**谁会受益、怎样升级、还有什么已知限制**（如涉及缓存策略变化，说明旧配置与置顶数据的保留情况及回退到上一版 ZIP 的方法）。

## 4. 每轮发布结束留存四行记录

- **本轮版本与发布链接**：`v1.0.3`（`https://github.com/nunupull/subflow/releases/tag/v1.0.3`）
- **这次解决了哪一个实际观看或处理字幕的问题**：修复原本带有原生或平台字幕的视频在 MV3 后台休眠、YouTube SPA 切集、Bilibili SSR 列表/人工 CC、动态 `<track>` 及跨站内嵌播放器下偶发被误识别为「无字幕」并索要 ASR 密钥的问题，同时补齐 `SRT` 与 `TTML`/`DFXP` 原生字幕解析。
- **哪项验证已通过，哪项尚未验证**：22 个测试文件共 151 项单元测试、真实 Chromium Playwright 全量端到端测试（含 Check 24 文章页零注入与新增 Check 38 原生字幕鲁棒探测）及 `npm run verify:release` 全部通过；超长视频在高频 `429` 限流叠加连续拖动进度条下的极端压力场景留待下一轮专项验证。
- **下一轮日常观看视频要重点观察的一个现象**：观察在真实 Chrome 中页面停留超过 1 分钟后点开弹窗、YouTube 连续切集、Bilibili 多分 P 及第三方外链课程站内嵌视频时，原生字幕识别是否持续零误报。
