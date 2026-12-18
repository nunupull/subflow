# SubFlow 本地转写辅助脚本

`companion/server.py` 是 SubFlow 扩展的可选本地转写脚本，基于 Python 3.12+ 标准库编写，无需额外安装第三方 Web 框架即可运行。

开启该脚本后，扩展遇到没有自带字幕的网页视频时，可向本机提交后台异步转写任务，预先生成整段带词级时间戳的基底字幕，便于在播放过程中自由拖动进度条。

## 启动方式

```bash
# 默认仅监听本机回环地址 127.0.0.1:8765
python companion/server.py

# 启用 Bearer Token 校验（需与扩展设置页中填写的访问密钥一致）
python companion/server.py --port 8765 --token your-secret-token

# 本机未安装离线识别模型时，可将提取的音频转发至远端 OpenAI 兼容语音识别接口
python companion/server.py \
  --token your-secret-token \
  --asr-base-url https://api.groq.com/openai/v1 \
  --asr-api-key gsk_xxx \
  --asr-model whisper-large-v3-turbo
```

启动成功后，标准输出会打印监听地址：

```text
SUBFLOW_COMPANION_LISTENING http://127.0.0.1:8765
```

## 可选本地工具

脚本启动及收到 `/health` 请求时会自动检查本机是否安装了以下工具（按需安装即可）：

| 工具 | 用途 | 安装参考 |
| --- | --- | --- |
| `faster-whisper` | 本机离线语音识别并输出词级时间戳（优先尝试 CUDA `float16`，不可用时回退至 CPU `int8`） | `pip install faster-whisper` |
| `ffmpeg` | 将输入音视频重采样为 `16kHz` 单声道 WAV | `winget install Gyan.FFmpeg` 或 `brew install ffmpeg` |
| `yt-dlp` | 提取公开网页视频的音频流（仅在本机已安装时调用，不包含绕过登录或 DRM 的逻辑） | `pip install yt-dlp` |

## 安全说明

- **回环地址限制。** 默认仅绑定 `127.0.0.1:8765`。若环境变量 `SUBFLOW_COMPANION_HOST` 被设为非回环地址，脚本会拒绝启动，除非在命令行显式传入 `--host`。
- **访问令牌校验。** 配置 `--token <secret>` 后，除浏览器 `OPTIONS` 预检请求外，所有接口均通过 `hmac.compare_digest` 校验 `Authorization: Bearer <secret>` 请求头。
- **本地网络访问响应头。** 响应附带 `Access-Control-Allow-Origin` 与 `Access-Control-Allow-Private-Network: true`，兼容新版 Chromium 浏览器的本地回环请求检查。

## HTTP 接口说明

对应扩展源码 `src/providers/asr/companion.ts` 中的客户端调用：

- `GET /health`：返回脚本版本、Python 版本，以及 `ffmpeg`、`ytDlp`、`fasterWhisper` 的本机可用状态。
- `POST /v1/jobs`：创建异步转写任务（支持传入 `audioBase64` 音频数据、`url` 媒体地址、`forwardAsr` 远端转发配置，或测试用的 `mock: true`），返回 `202 Accepted` 与 `jobId`。
- `GET /v1/jobs/{jobId}`：查询任务状态（`queued`、`downloading`、`extracting`、`transcribing`、`completed`、`failed`）、进度 `0..1`，以及完成后的词级时间戳 `words` 与字幕段 `cues`。
- `DELETE /v1/jobs/{jobId}`：取消正在执行的任务，终止关联子进程并清理临时文件目录。
