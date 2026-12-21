# 安全策略 / Security Policy

## 支持的版本

我们为最新 `main` 分支与最新发布的版本提供安全修复。

## 报告安全漏洞

如果您发现与浏览器扩展权限、伴生服务鉴权、跨站请求（CORS / Private Network Access）、SSRF 防护或敏感信息处理相关的安全问题，请勿在公开 Issue 中直接披露利用细节。

请通过 GitHub Security Advisories（仓库页面 `Security -> Advisories -> Report a vulnerability`）私密提交报告，并尽量附带受影响版本、复现步骤与预期影响。

## 本机伴生服务安全基线

- `companion/server.py` 仅监听 `127.0.0.1`，默认自动生成高熵鉴权令牌并写入 `~/.subflow/companion.token`（权限 `0600`）。
- 仅放行受信任的浏览器扩展来源（`chrome-extension://`、`edge-extension://`、`moz-extension://`）与本地环回来源，直接拒绝未授权公网页面的跨域请求。
- 远端媒体抓取接口默认拦截环回、内网私有地址与云元数据地址，防止 SSRF 攻击；本地 Whisper 模型名称采用严格白名单校验。
