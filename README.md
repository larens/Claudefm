# Claudefm Music Assistant

中文 · [English](./README.en.md)

Claudefm 是一个 Chromium Side Panel 扩展，把"DJ 对话 + 歌单推荐 + 自动播放"做成一个本地优先的音乐助手。

- 对话与推荐：通过 Native Messaging 调用本机 Claude Code CLI
- 本地数据：Host 落盘到本机目录，扩展状态保存在 `chrome.storage.local`

<img src="https://github.com/larens/Claudefm/blob/main/docs/superpowers/specs/demo.png?raw=true" alt="Demo">


## 仓库结构

- `extension/`：Chrome 扩展与 Side Panel UI
- `host/`：Native Messaging Host、安装脚本、平台配置模板
- `services/`：后端服务（NeteaseCloudMusicApi 等）
- `docs/`：模板与设计文档

## 功能概览

- **即时对话反馈**，支持按语义确认是否真的要推荐歌单
- **新歌单推荐卡片**只读展示，推送后自动播放（可配置自动播放或手动确认）
- **点赞/踩闭环**，影响后续推荐与过滤
- **历史歌单**读取与详情查看，本地缓存歌曲与封面
- **TTS 语音合成**：支持 MiMo TTS 与 Claude TTS 模型回退，推荐语在推送前预生成音频并缓存，通过本地 HTTP 服务快速播放
- **文档转播客**：发送网页链接或文档文本，AI 自动拆分为多章节播客并逐章 TTS 合成播放；章节标题按 `(1/3) 主题名` 格式展示，进度条实时联动，章节间自动连续播放
- **Soul** 读取本地音乐记忆文件
- **后台播放**：Side Panel 关闭后音乐继续播放

## 架构

```text
┌──────────────┐      Native Messaging      ┌─────────────────────────────┐
│ Side Panel UI│  ────────────────────────▶ │ Claudefm Host              │
│ extension/   │                            │ host.cjs / host.py         │
└──────┬───────┘                            └───────────┬────────────────┘
       │                                               │
       │ chrome.runtime.sendMessage / port             │ claude --bare
       │                                               │ + local files/cache
┌──────▼────────────────────┐         ┌────────────────▼────────────────┐
│ Background Service Worker │         │ TTS Local HTTP Server (lazy)   │
│ extension/background.js   │         │ 127.0.0.1:<random-port>/tts/   │
└──────────┬─────────────────┘         └────────────────────────────────┘
           │
           │ Fetch (cloudsearch + song/url)
           ▼
      http://localhost:3000/*             Claudefm data dir
      services/ncm-api/                  (music.md, list.md, cache/)
      (NeteaseCloudMusicApi)

  文档转播客 URL 抓取优先级：
  1. 直接 HTTP fetch（静默，无弹窗）
  2. WebBridge 浏览器渲染回退（localhost:10086）
```

## 快速开始

### 前置条件

- Chrome / Edge / Brave / Arc / Chromium 等 Chromium 浏览器
- Node.js `>=18`（推荐）
- Python 3（可选，Node.js 不可用时回退使用）
- Claude Code CLI 可执行，命令为 `claude`

### 1. 加载扩展

1. 打开 `chrome://extensions`
2. 开启开发者模式
3. 选择 `Load unpacked`
4. 选择仓库中的 `extension/`
5. 复制扩展 ID（形如 `abcdefghijklmnop`）

### 2. 安装 Native Host

在仓库根目录执行（将 `<ID>` 替换为上一步复制的扩展 ID）：

```bash
node host/install.mjs --extensionId <ID>
```

安装脚本会自动完成：

- 安装 Native Messaging manifest
- 写入运行期配置快照 `host/runtime-config.json`
- 创建本地数据目录
- 生成 `music.md`、`list.md`
- 创建 `cache/`、`cache/tracks/`、`cache/covers/`、`cache/tts/`

### 3. 启动音乐源（NeteaseCloudMusicApi）

音乐播放依赖本地运行的 [NeteaseCloudMusicApi](https://github.com/Binaryify/NeteaseCloudMusicApi) 服务。项目已集成该服务，位于 `services/ncm-api/`。

```bash
# 首次使用需安装依赖
cd services/ncm-api && npm install

# 启动服务
npm start
```

服务默认运行在 `http://localhost:3000`。启动后无需额外配置，扩展会自动连接。

### 4. 配置 TTS（推荐语语音）

DJ 推荐语需要 TTS 服务转换为语音。配置好 MiMo TTS 后，推荐语才能以语音形式播放。

在本地数据目录下创建 `tts-config.json`：

- macOS：`~/Documents/Claudefm/tts-config.json`
- Linux：`~/.local/share/Claudefm/tts-config.json`
- Windows：`%APPDATA%\Claudefm\tts-config.json`

```json
{
  "provider": "mimo",
  "api_key": "your-api-key-here"
}
```

只需填写 `api_key`，其余字段使用默认值即可。配置完成后重启浏览器生效。

> `api_key` 为空时 MiMo TTS 不会启用，Host 将尝试 Claude TTS 模型回退。

### 5. 打开侧栏

点击扩展图标，打开 Side Panel → Claudefm。

## 设置

点击侧栏右上角齿轮图标打开设置面板：

| 设置项 | 说明 |
|--------|------|
| DJ 名称 | 自定义 DJ 角色名称（最多 8 字） |
| DJ 头像 | 更换 DJ 头像图片，显示在对话气泡旁 |
| 我的称呼 | 设置用户昵称（最多 8 字） |
| 我的头像 | 上传用户头像，显示在用户消息气泡旁 |
| 收起侧边栏保留会话 | 关闭侧栏后是否保留对话历史 |
| DJ 推荐自动播放 | 开启时 DJ 推荐直接播放；关闭时显示确认按钮，手动点击后才播放 |
| 网易云 API 地址 | NeteaseCloudMusicApi 服务地址，默认 `http://localhost:3000` |
| 本地 AI 工具 | 自动检测或手动选择本地 AI CLI 工具 |

## TTS 语音合成

DJ 推荐语通过 TTS（Text-to-Speech）转换为语音播放。Host 按以下优先级获取音频：

1. **本地缓存**：命中 `cache/tts/` 中已有的音频文件时直接播放（通过本地 HTTP 服务传输，避免 Native Messaging 大量限制）
2. **MiMo TTS API**：调用小米 MiMo TTS 接口生成语音
3. **Claude TTS 模型回退**：使用本地配置的 Claude TTS 模型生成

### MiMo TTS 完整配置

```json
{
  "provider": "mimo",
  "api_key": "your-api-key-here",
  "endpoint": "https://api.xiaomimimo.com/v1/chat/completions",
  "model": "mimo-v2.5-tts",
  "voice": "白桦",
  "style": "温柔亲切的电台DJ风格，语速适中，带有感染力"
}
```

| 字段 | 说明 | 默认值 |
|------|------|--------|
| `provider` | 固定为 `mimo` | `mimo` |
| `api_key` | MiMo API 密钥（必填） | — |
| `endpoint` | API 地址 | `https://api.xiaomimimo.com/v1/chat/completions` |
| `model` | 模型名称 | `mimo-v2.5-tts` |
| `voice` | 音色名称 | `白桦` |
| `style` | 语音风格提示词 | 空 |

### 音频缓存

生成的 TTS 音频自动缓存到 `cache/tts/` 目录，文件名为文本内容的 SHA-1 哈希值。相同文本不会重复请求 API。Host 启动时懒加载一个本地 HTTP 服务（`127.0.0.1:<随机端口>`）用于向扩展传输缓存音频，绕过 Native Messaging 的消息大小限制。

## 生成式音乐模式

除了默认的网易云推荐，Claudefm 支持「生成式音乐模式」：由 MiniMax Music API 生成原创歌曲并缓存到本地，按心情/时间/氛围复用缓存或生成新歌。DJ 不再从网易云挑歌，而是为你「创作」歌曲。

### 配置 MiniMax

在本地数据目录下创建 `minimax-config.json`（可参考仓库中的 `host/minimax-config.template.json`）：

- macOS：`~/Documents/Claudefm/minimax-config.json`
- Linux：`~/.local/share/Claudefm/minimax-config.json`
- Windows：`%APPDATA%\Claudefm\minimax-config.json`

```json
{
  "provider": "minimax",
  "api_key": "your-api-key-here",
  "group_id": "your-group-id",
  "endpoint": "https://api.minimax.cn/v1/music_generation",
  "model": "music-3.0",
  "audio_setting": { "sample_rate": 44100, "bitrate": 256000, "format": "mp3" }
}
```

| 字段 | 说明 | 默认值 |
|------|------|--------|
| `provider` | 固定为 `minimax` | `minimax` |
| `api_key` | MiniMax API 密钥（必填，为空则不启用生成式音乐） | — |
| `group_id` | MiniMax 账户 group id | — |
| `endpoint` | 音乐生成 API 地址 | `https://api.minimax.cn/v1/music_generation` |
| `model` | 音乐生成模型 | `music-3.0` |
| `audio_setting` | 音频参数（采样率、码率、格式） | `44100 / 256000 / mp3` |

### 开启开关

点击侧栏右上角齿轮打开设置面板，在「音乐模式」下打开「生成式音乐（AI 原创）」开关即可切换。关闭时回退为网易云推荐。偏好项保存为 `musicMode`（`generative` / `netease`）。

### 音频缓存

生成的歌曲自动缓存到 `cache/music/` 目录，文件名为生成参数的哈希值。命中缓存的歌曲直接复用，无需重复调用 API。Host 通过本地 HTTP 服务的 `/music/<hash>` 路由向扩展传输缓存音频。

### 注意事项

- MiniMax 音乐付费 API 自 2026-08-20 起对新用户关闭，仅历史付费用户可继续使用 `music-3.0` 模型。
- 音乐生成较慢，因此采用「缓存优先 + 后台预生成」策略：优先复用本地缓存，仅在缺额时生成新歌，并在播放当前批次时后台预生成下一批，尽量降低等待。

## 高级安装选项

默认情况下 `--extensionId` 即可完成安装。如需自定义数据目录或指定 Host 路径，可使用以下方式：

### CLI 参数

```bash
node host/install.mjs --extensionId <ID> --dataDir /absolute/path/to/data
node host/install.mjs --config host/install-linux.json
```

### 编辑平台配置文件

- macOS：`host/install-macos.json`
- Linux：`host/install-linux.json`
- Windows：`host/install-windows.json`

最小配置：

```json
{
  "extensionId": "YOUR_EXTENSION_ID"
}
```

完整配置：

```json
{
  "extensionId": "YOUR_EXTENSION_ID",
  "dataDir": "/absolute/path/to/Claudefm-data",
  "hostAbsolutePath": "/absolute/path/to/claudefm-host.sh"
}
```

## 默认本地数据目录

- macOS：`~/Documents/Claudefm`
- Linux：`${XDG_DATA_HOME:-~/.local/share}/Claudefm`
- Windows：`%APPDATA%\Claudefm`

目录内容通常包括：

- `music.md`：用户音乐记忆画像
- `list.md`：历史歌单记录
- `cache/`：歌曲与封面缓存、TTS 音频缓存（`cache/tts/`）

## 平台说明

### macOS

- 安装配置：`host/install-macos.json`
- 日志：`~/Library/Logs/ClaudefmHost.log`
- Native Messaging Hosts：位于各 Chromium 浏览器的 `Library/Application Support/.../NativeMessagingHosts`

### Linux

- 安装配置：`host/install-linux.json`
- 日志：`${XDG_STATE_HOME:-~/.local/state}/Claudefm/ClaudefmHost.log`
- Native Messaging Hosts：位于各浏览器的 `~/.config/.../NativeMessagingHosts`

### Windows

- 安装配置：`host/install-windows.json`
- 日志：`%TEMP%\ClaudefmHost.log`
- Native Messaging：安装脚本会写入当前用户注册表 `HKCU\Software\...\NativeMessagingHosts`

## Troubleshooting

- `forbidden` / `Not allowed`
- 确认配置文件中的 `extensionId` 与 `chrome://extensions` 中显示的一致
- 重新执行 `node host/install.mjs`
- 完全退出并重启浏览器

- 找不到 `claude`
- 确认 Claude Code CLI 已安装，且 `claude` 在 `PATH` 中
- 或设置环境变量 `CLAUDE_BIN` 指向可执行文件绝对路径

- 歌曲无法播放（音源问题）
- 确认 NeteaseCloudMusicApi 服务已启动，默认地址 `http://localhost:3000`
- 在设置面板中检查"网易云 API 地址"是否正确
- 部分付费歌曲需要登录网易云账号才能获取播放链接；未登录时大部分免费歌曲可正常播放

- 播放测试前的验证清单
- 运行以下命令确认本地 NCM 服务可访问，且核心测试与改动均通过：

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://localhost:3000/
node --test extension/recommendation-feedback.test.mjs
node --test host/host-prompt.test.cjs
git diff --check
```

- HTTP 返回 `200` 表示本地 NCM 服务可访问；返回非 200 时，先执行 `npm start` 再开始播放测试。

- DJ 推荐语没有声音
- 确认 `tts-config.json` 中的 `api_key` 已填写
- 确认文件路径正确（macOS 默认 `~/Documents/Claudefm/tts-config.json`）
- 重启浏览器使配置生效

- 文档转播客生成失败
- 网页内容抓取会先尝试直接 HTTP 请求，大部分 SSR 页面无需额外配置
- 若目标页面需要 JS 渲染，需启动 Kimi WebBridge（localhost:10086）作为回退
- 播客 TTS 合成依赖 TTS 配置，请确认 `tts-config.json` 已正确配置

- 想自定义数据目录
- 在安装配置里设置 `dataDir`
- 或执行安装命令时传 `--dataDir`

- 删除过本地文件后如何恢复
- 重新执行 `node host/install.mjs`
- Host 运行时也会对缺失的核心文件做兜底创建

## License

[MIT](./LICENSE)
