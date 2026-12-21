# 贡献指南 / Contributing

感谢您对 SubFlow 的关注与贡献。提交变更前请先阅读 [AGENTS.md](./AGENTS.md) 与 [BACKLOG.md](./BACKLOG.md)，了解模块边界与迭代纪律。

## 本地开发环境

- Node.js `>=22.12.0`（推荐 Node.js 24 LTS）
- 可选（仅调试本机伴生转写服务时）：Python 3.10+
- 安装依赖：`npm ci`

## 提交前必跑检查

所有代码修改应附带可复现的单元测试或评测夹具，并在本地通过以下全部门禁：

```bash
npm run typecheck
npm test
npm run build
npm run verify:release
```

涉及真实视频页面注入、叠层同步或离线工作台交互的改动，请同步运行 Chromium 端到端验证：

```bash
node tests/e2e/verify.mjs
```

## 提交规范

- 每次 PR 聚焦单个清晰问题，不顺带做无关改动。
- 严禁提交真实 API Key、个人用户名或本机绝对路径。
- 请保持文档与界面文案平实自然，不使用表情符号或夸大宣传词。
