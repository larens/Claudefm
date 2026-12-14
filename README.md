# Claudefm Music Assistant

中文 · [English](./README.en.md)

Claudefm 是一个 Chromium Side Panel 扩展，把"DJ 对话 + 歌单推荐 + 自动播放"做成一个本地优先的音乐助手。

- 对话与推荐：通过 Native Messaging 调用本机已有的 AI 工具（Claude Code、Codex、OpenCode、WorkBuddy 等）
- 本地数据：Host 落盘到本机目录，扩展状态保存在 `chrome.storage.local`
- 音乐播放：由本地 MusicDL 服务提供搜索与完整音频代理

<img src="https://github.com/larens/Claudefm/blob/main/docs/superpowers/specs/demo.png?raw=true" alt="Demo">


> **如果这个项目对你有帮助，欢迎点个 ⭐ Star：** https://github.com/larens/Claudefm
>
> Star 能帮助项目被更多人发现，也方便你之后找到更新。

## 给 AI Agent 一键安装（推荐给不熟悉命令的用户）

适用条件：这个工具必须能执行本机终端命令、读写本地文件。如果只是纯聊天窗口，它无法真正安装，只能给你步骤。

把下面整段复制给豆包工作、WorkBuddy、Claude Code、Codex 等支持本机操作的 Agent：

```text
你是我的本地安装助手。请在我这台电脑上完成 Claudefm 的安装和初始化。不要删除我的文件，不要修改与 Claudefm 无关的配置；安装系统依赖前先征得我的同意。

仓库地址：https://github.com/larens/Claudefm.git
目标目录：~/Claudefm（Windows 使用 %USERPROFILE%\Claudefm）。目录已存在就先 git pull；不存在就 git clone。

按顺序完成：
1. 检查 node -v，要求 >= 18。没有 Node.js 就告诉我，并给出当前系统的安装命令，等我确认后再安装。
2. 进入目标目录，执行：node host/install.mjs --with-musicdl
   这一步会注册 Native Host、创建 .venv 并安装 musicdl。失败时先执行 node host/install.mjs，再把完整报错发给我。
3. 记录扩展目录的绝对路径（目标目录下的 extension），并记录安装脚本输出的 Extension IDs。
4. 加载扩展：
   - 如果你能控制浏览器：打开 chrome://extensions，开启“开发者模式”，点击“加载已解压的扩展程序”，选择上面的 extension 目录；然后把页面显示的扩展 ID 与安装脚本输出对比。不一致时执行 node host/install.mjs --extensionId <实际ID> --with-musicdl，并重启浏览器。
   - 如果你不能控制浏览器：停下来，把下面 4 步原样发给我，等我回复“已加载”后继续：
     1) 打开 chrome://extensions
     2) 打开右上角“开发者模式”
     3) 点击“加载已解压的扩展程序”
     4) 选择 <扩展目录绝对路径>
5. 验证：
   - 执行 curl -sS http://127.0.0.1:3001/health，应返回 {"ok":true,"service":"musicdl","port":3001}
   - 点击浏览器工具栏的 Claudefm 图标打开 Side Panel，首次会出现“快速开始”，应显示 Host 已连接、MusicDL 运行中。
   - 如果显示未连接，完全退出浏览器再重新打开。
6. 优先检查 OpenCode：执行 opencode --version。版本 >= 1.18 时可直接使用免费模型 opencode/big-pickle，无需登录；版本过旧就提示我执行 opencode upgrade。若没有 OpenCode，再检查 claude --version、codex --version 和 WorkBuddy 自带的 CodeBuddy CLI。不要自动登录或修改账号；如果都没有，只把可选安装方案和影响告诉我，等我确认。
7. 最后汇总：执行过的命令、仓库目录、扩展 ID、Host/MusicDL 验证结果、可用的本地 AI 工具，以及还需要我手动做什么。
```

其中“加载已解压的扩展程序”是 Chrome 的浏览器界面操作：支持电脑控制的 Agent 可以代做；只能跑终端的 Agent 会停下来引导你点这几下。

当前方式已验证：在全新目录执行 `node host/install.mjs --with-musicdl` 会生成与该目录匹配的 `allowed_origins`，`curl -sS http://127.0.0.1:3001/health` 能返回 MusicDL 健康状态。Agent 唯一可能无法代做的是 Chrome 的“加载已解压的扩展程序”点击。

如果 Agent 报 `Missing extensionId` 或 `--with-musicdl` 不生效，说明仓库不是最新版本，先执行 `git pull` 或重新克隆。

## 本地 AI 引擎

Host 会自动检测本机已安装的 AI 工具，优先使用免费且无需登录的方案：

- **OpenCode**：命令 `opencode`，默认模型 `opencode/big-pickle`，无需登录；需要 OpenCode `>= 1.18`
- **Claude Code**：命令 `claude`
- **Codex**：命令 `codex`
- **WorkBuddy**：调用应用内置的 CodeBuddy CLI，需先在 WorkBuddy 中登录

如果同时安装了多个工具，可以在 Side Panel 设置 → AI 引擎中选择“自动检测”或手动指定；自动模式会优先选 OpenCode。使用需要登录的工具时，聊天会提示先完成登录，不会静默失败。

OpenCode 免费模型无需登录；如果提示版本过旧，先执行 `opencode upgrade`。WorkBuddy 请先在桌面应用中登录。

OpenCode 免费模型有公共额度限制；额度用完后可以稍后重试，或设置环境变量 `OPENCODE_MODEL` 改用其他 `opencode/*-free` 模型。

## 仓库结构

- `extension/`：Chrome 扩展与 Side Panel UI
- `host/`：Native Messaging Host、安装脚本、平台配置模板
- `services/`：后端服务（MusicDL 搜索与音频代理等）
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
       │ chrome.runtime.sendMessage / port             │ local AI CLI
       │                                               │ + local files/cache
┌──────▼────────────────────┐         ┌────────────────▼────────────────┐
│ Background Service Worker │         │ TTS Local HTTP Server (lazy)   │
│ extension/background.js   │         │ 127.0.0.1:<random-port>/tts/   │
└──────────┬─────────────────┘         └────────────────────────────────┘
           │
           │ Fetch (MusicDL search + audio proxy)
           ▼
      http://localhost:3001/*             Claudefm data dir
      services/musicdl/                 (musicdl_server.py)
      (MusicDL)

  文档转播客 URL 抓取优先级：
  1. 直接 HTTP fetch（静默，无弹窗）
  2. WebBridge 浏览器渲染回退（localhost:10086）
```

## 快速开始

### 前置条件

- Chrome / Edge / Brave / Arc / Chromium 等 Chromium 浏览器
- Node.js `>=18`（推荐）
- Python 3（可选，Node.js 不可用时回退使用）
- 推荐安装 OpenCode `>= 1.18`，可直接使用免费模型；也可以改用 Claude Code、Codex 或 WorkBuddy

### 1. 加载扩展

1. 打开 `chrome://extensions`
2. 开启开发者模式
3. 选择 `Load unpacked`
4. 选择仓库中的 `extension/`

### 2. 安装 Native Host

在仓库根目录执行：

```bash
node host/install.mjs
```

安装脚本会根据 `extension/` 的绝对路径自动推导扩展 ID。如果把扩展加载到了其他目录，或者自动推导的 ID 与 `chrome://extensions` 中显示的不一致，再显式传入：

```bash
node host/install.mjs --extensionId <ID>
```

安装脚本会自动完成：

- 安装 Native Messaging manifest
- 写入运行期配置快照 `host/runtime-config.json`
- 创建本地数据目录
- 生成 `music.md`、`list.md`
- 创建 `cache/`、`cache/tracks/`、`cache/covers/`、`cache/tts/`

首次打开 Side Panel 时会自动显示“快速开始”引导，检测 Host 和 MusicDL 状态，并可直接复制注册命令。之后也可以在“设置 → 初始化引导”中重新打开。

### 3. 启动音乐源（MusicDL）

音乐播放依赖本地运行的 [MusicDL](https://github.com/larens/musicdl) 服务。项目已集成搜索与音频代理服务，位于 `services/musicdl/musicdl_server.py`。旧网易云 API 工程已移除。

可以让安装脚本自动创建 `.venv` 并安装依赖：

```bash
node host/install.mjs --with-musicdl
```

也可以手动准备 Python 环境：

```bash
# 建议使用仓库内虚拟环境，`start.sh` 会自动优先使用 `.venv`
python3 -m venv .venv
.venv/bin/pip install musicdl

# 启动搜索与音频代理服务
./services/musicdl/start.sh
```

如果已经用其他 Python 安装了 musicdl，可通过 `MUSICDL_PYTHON=/absolute/path/to/python` 指定解释器。

服务默认运行在 `http://localhost:3001`。扩展连接 Native Host 时会检查 MusicDL，未运行则自动拉起。

macOS 仍可安装 LaunchAgent，让服务常驻或在扩展打开前预热：

```bash
./services/musicdl/install-launch-agent.sh
```

验证服务：

```bash
curl -sS http://127.0.0.1:3001/health
```

返回 `{"ok":true,"service":"musicdl","port":3001}` 表示服务正常。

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
| MusicDL 音源地址 | MusicDL 服务地址，默认 `http://localhost:3001` |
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

## 高级安装选项

默认情况下执行 `node host/install.mjs` 即可完成安装，扩展 ID 会自动从 `extension/` 推导。如需使用其他扩展目录、自定义数据目录或指定 Host 路径，可使用以下方式：

### CLI 参数

```bash
node host/install.mjs --extensionId <ID> --dataDir /absolute/path/to/data
node host/install.mjs --config host/install-linux.json
node host/install.mjs --with-musicdl
```

### 编辑平台配置文件

- macOS：`host/install-macos.json`
- Linux：`host/install-linux.json`
- Windows：`host/install-windows.json`

最小配置：

```json
{
  "dataDir": "/absolute/path/to/Claudefm-data"
}
```

完整配置：

```json
{
  "extensionId": "abcdefghijklmnopabcdefghijklmnop",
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
- 确认 `allowed_origins` 中的扩展 ID 与 `chrome://extensions` 中显示的一致
- 重新执行 `node host/install.mjs`；如果扩展不是从仓库的 `extension/` 加载的，传入 `--extensionId <ID>`
- 完全退出并重启浏览器

- 找不到可用的本地 AI 工具
- 优先安装 OpenCode `>= 1.18`，免费模型无需登录；若版本过旧，执行 `opencode upgrade`
- 也可以安装并登录 Claude Code、Codex 或 WorkBuddy
- 对应命令需要在 `PATH` 中；也可以用 `CLAUDE_BIN`、`CODEX_BIN`、`OPENCODE_BIN` 指定绝对路径
- WorkBuddy 需要先安装桌面应用并完成登录
- 可在 Side Panel 设置 → AI 引擎中点击“刷新检测”，确认工具状态

- 歌曲无法播放（音源问题）
- 运行 `./services/musicdl/start.sh` 启动 MusicDL，默认地址 `http://localhost:3001`
- 如果提示找不到 musicdl，执行 `python3 -m venv .venv && .venv/bin/pip install musicdl`，或设置 `MUSICDL_PYTHON`
- 扩展未能自动拉起服务时，查看 `~/Library/Logs/ClaudefmMusicDL.log`（macOS），或重新执行 `node host/install.mjs --with-musicdl`
- 使用 `curl -sS http://127.0.0.1:3001/health` 确认服务健康
- 在设置面板中检查“MusicDL 音源地址”是否正确
- MusicDL 仅提供其来源允许访问的完整音频；无法获取完整音频时会跳过该候选

- 播放测试前的验证清单
- 运行以下命令确认本地 MusicDL 服务可访问，且核心测试与改动均通过：

```bash
curl -sS 'http://127.0.0.1:3001/health'
node --test extension/recommendation-feedback.test.mjs
node --test host/host-prompt.test.cjs
git diff --check
```

- HTTP 返回 `200` 且响应为 `{"ok":true,"service":"musicdl","port":3001}` 表示本地 MusicDL 服务可访问。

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
