# Claudefm Music Assistant

English · [中文](./README.md)

Claudefm is a Chromium Side Panel extension that turns DJ chat, playlist recommendations, and autoplay into a local-first music assistant.

- Chat and recommendations via Native Messaging to a local AI tool (Claude Code, Codex, OpenCode, WorkBuddy, etc.)
- Local data stored by the host on disk; extension state in `chrome.storage.local`
- Music playback via a local MusicDL search and full-audio proxy service

<img src="https://github.com/larens/Claudefm/blob/main/docs/superpowers/specs/demo.png?raw=true" alt="Demo">


> **If this project helps you, please give it a ⭐ Star:** https://github.com/larens/Claudefm
>
> Stars help more people discover the project and make it easier for you to find updates later.

## One-Click Install With An AI Agent (recommended for non-technical users)

Requirements: the tool must be able to run local terminal commands and read/write local files. A chat-only window cannot actually install it.

Copy the entire block below into WorkBuddy, Claude Code, Codex, or another agent that can operate your computer:

```text
You are my local installation assistant. Install and initialize Claudefm on this computer. Do not delete my files or change unrelated settings. Ask for my approval before installing system dependencies.

Repository: https://github.com/larens/Claudefm.git
Target directory: ~/Claudefm (%USERPROFILE%\Claudefm on Windows). If it exists, run git pull first; otherwise git clone it.

Do this in order:
1. Check node -v and require >= 18. If Node.js is missing, tell me the install command for my OS and wait for my approval.
2. In the target directory, run: node host/install.mjs --with-musicdl
   This registers the Native Host, creates .venv, and installs musicdl. If it fails, run node host/install.mjs first and send me the full error.
3. Record the absolute path of the extension directory (extension under the target directory) and the Extension IDs printed by the installer.
4. Load the extension:
   - If you can control the browser: open chrome://extensions, enable Developer mode, click "Load unpacked", and select the extension directory. Compare the ID shown there with the installer output. If they differ, run node host/install.mjs --extensionId <actual ID> --with-musicdl and restart the browser.
   - If you cannot control the browser: stop and send me these 4 steps exactly. Wait for me to reply "loaded" before continuing:
     1) Open chrome://extensions
     2) Enable Developer mode
     3) Click "Load unpacked"
     4) Select <absolute extension directory>
5. Verify:
   - Run curl -sS http://127.0.0.1:3001/health. It should return {"ok":true,"service":"musicdl","port":3001}
   - Click the Claudefm icon in the browser toolbar to open the Side Panel. The first-run Quick Start guide should show Host connected and MusicDL running.
   - If it shows not connected, fully quit the browser and reopen it.
6. Check OpenCode first: run opencode --version. Version >= 1.18 can use the free opencode/big-pickle model without signing in; if it is older, ask me to run opencode upgrade. If OpenCode is absent, check claude --version, codex --version, and the CodeBuddy CLI bundled with WorkBuddy. Do not log in or change my account; if none are available, only give me the available installation options and their impact, then wait for my approval.
7. Finally summarize: commands run, repository directory, extension ID, Host/MusicDL verification results, available local AI tools, and anything I still need to do manually.
```

"Load unpacked" is a Chrome UI action. An agent with computer control can do it; a terminal-only agent will stop and guide you through the clicks.

Verified: in a fresh directory, `node host/install.mjs --with-musicdl` generates an `allowed_origins` entry matching that path, and `curl -sS http://127.0.0.1:3001/health` returns a healthy MusicDL response. The only step an agent may not be able to do is the Chrome "Load unpacked" click.

If the agent reports `Missing extensionId` or `--with-musicdl` has no effect, the repository is out of date. Run `git pull` or clone it again.

## Local AI Engine

The host automatically detects installed local AI tools and prefers the free, no-login option:

- **OpenCode**: `opencode`, defaulting to the free `opencode/big-pickle` model with no login; requires OpenCode `>= 1.18`
- **Claude Code**: `claude`
- **Codex**: `codex`
- **WorkBuddy**: uses the bundled CodeBuddy CLI and requires signing in to WorkBuddy first

If multiple tools are installed, choose Auto Detect or a specific tool in Side Panel Settings → AI Engine; Auto mode prefers OpenCode. Tools that require login report a clear error instead of failing silently.

OpenCode's free model needs no login; if it reports an old version, run `opencode upgrade`. For WorkBuddy, sign in to the desktop app first.

OpenCode free models share a public quota. If the quota is exhausted, retry later or set `OPENCODE_MODEL` to another `opencode/*-free` model.

## Repo Layout

- `extension/`: Chrome extension and Side Panel UI
- `host/`: Native Messaging host, installer, and platform config templates
- `services/`: backend services (MusicDL search and audio proxy, etc.)
- `docs/`: templates and design notes

## Features

- Instant chat feedback with semantic confirmation before recommending playlists
- Read-only recommendation card with push-to-play (configurable autoplay or manual confirmation)
- Like/Dislike loop that affects future recommendations and filtering
- History playlist with detail view, local track and cover cache
- **TTS synthesis**: supports MiMo TTS and Claude TTS model fallback; DJ segue audio is pre-generated and cached, served via a local HTTP server for fast playback
- **Document-to-Podcast**: send a URL or document text and the AI auto-splits it into multi-chapter podcast segments with TTS playback; chapter titles display as `(1/3) Topic Name`, progress bar syncs in real time, and chapters play continuously
- **Silent URL fetching**: web page content is fetched via direct HTTP request first (no visible tab); falls back to WebBridge browser rendering when content is insufficient
- **Playback mutex**: music recommendations do not interrupt an active podcast — recommendations are display-only during podcast playback; the podcast automatically takes over the play queue when started
- **Optimized DJ segue**: recommendation text focuses on emotion and atmosphere, no song or artist names embedded; split into multiple message bubbles by sentence segments, with per-character karaoke-style highlight synced to TTS playback progress
- **Persistent chat history**: recommendation text stays in the conversation until a new session is started
- **Chat avatars**: DJ avatar on the left side of assistant messages, user avatar on the right side of user messages, creating a radio-host conversation feel
- **Personal settings**: set "My name" and "My avatar"; DJ avatar and name are also customizable from the settings panel
- **Overlay masking**: settings, Soul, and history panels use a dark overlay that fully covers chat content, preventing text bleed-through
- Soul panel backed by a local music memory file
- Local AI tool auto-detection and invocation (Claude Code, etc.)
- Background playback: music continues playing after Side Panel is closed

## Architecture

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

  Podcast URL fetch priority:
  1. Direct HTTP fetch (silent, no visible tab)
  2. WebBridge browser rendering fallback (localhost:10086)
```

## Quick Start

### Prerequisites

- Chrome / Edge / Brave / Arc / Chromium
- Node.js `>=18` (recommended)
- Python 3 (optional, fallback when Node.js is unavailable)
- Recommended: OpenCode `>= 1.18` for the free model; Claude Code, Codex, or WorkBuddy also work

### 1. Load The Extension

1. Open `chrome://extensions`
2. Enable Developer mode
3. Click `Load unpacked`
4. Select the `extension/` directory

### 2. Install The Native Host

Run from the repo root:

```bash
node host/install.mjs
```

The installer derives the extension ID from the absolute path of `extension/`. If you loaded the extension from another directory, or the derived ID does not match the one shown in `chrome://extensions`, pass it explicitly:

```bash
node host/install.mjs --extensionId <ID>
```

The installer will automatically:

- Install the Native Messaging manifest
- Write `host/runtime-config.json`
- Create the local data directory
- Create `music.md` and `list.md`
- Create `cache/`, `cache/tracks/`, `cache/covers/`, and `cache/tts/`

The first time the Side Panel opens, it shows a Quick Start guide that checks Host and MusicDL status and lets you copy the registration command. You can reopen it from Settings → Setup guide.

### 3. Start Music Source (MusicDL)

Music playback depends on a locally running [MusicDL](https://github.com/larens/musicdl) service. The project includes the search and audio proxy service at `services/musicdl/musicdl_server.py`. The legacy NeteaseCloudMusicApi service has been removed.

Let the installer create `.venv` and install dependencies:

```bash
node host/install.mjs --with-musicdl
```

Or set up the Python environment manually:

```bash
# Recommended: use a repo-local virtualenv; start.sh prefers .venv
python3 -m venv .venv
.venv/bin/pip install musicdl

# Start search and audio proxy
./services/musicdl/start.sh
```

If musicdl is already installed in another Python environment, set `MUSICDL_PYTHON=/absolute/path/to/python`.

The service runs on `http://localhost:3001` by default. When the extension connects to the Native Host, it checks MusicDL and starts it automatically if needed.

On macOS, the LaunchAgent is still useful for keeping the service running or warming it before the extension opens:

```bash
./services/musicdl/install-launch-agent.sh
```

Verify the service:

```bash
curl -sS http://127.0.0.1:3001/health
```

A response of `{"ok":true,"service":"musicdl","port":3001}` means the service is healthy.

### 4. Configure TTS (DJ Voice)

DJ recommendation speech requires a TTS service. Configure MiMo TTS to enable voice playback.

Create `tts-config.json` in your local data directory:

- macOS: `~/Documents/Claudefm/tts-config.json`
- Linux: `~/.local/share/Claudefm/tts-config.json`
- Windows: `%APPDATA%\Claudefm\tts-config.json`

```json
{
  "provider": "mimo",
  "api_key": "your-api-key-here"
}
```

Only `api_key` is required; all other fields use sensible defaults. Restart the browser after configuration.

> When `api_key` is empty, MiMo TTS is skipped and the host falls back to Claude TTS models.

### 5. Open The Side Panel

Click the extension icon and open Side Panel → Claudefm.

## Settings

Click the gear icon in the top-right corner of the side panel to open settings:

| Setting | Description |
|---------|-------------|
| DJ Name | Customize the DJ persona name (max 8 chars) |
| DJ Avatar | Change the DJ avatar image, shown beside assistant messages |
| My Name | Set your display nickname (max 8 chars) |
| My Avatar | Upload your avatar, shown beside your messages |
| Keep session on close | Preserve chat history when side panel is closed |
| DJ auto-play | When ON, DJ recommendations play immediately; when OFF, shows confirm buttons before playing |
| MusicDL Source URL | MusicDL service address, defaults to `http://localhost:3001` |
| Local AI Tool | Auto-detect or manually select a local AI CLI tool |

## TTS Voice Synthesis

DJ segue text is converted to speech via TTS (Text-to-Speech). The host retrieves audio in the following priority:

1. **Local cache**: served directly from `cache/tts/` via a local HTTP server (bypasses Native Messaging size limits)
2. **MiMo TTS API**: calls the Xiaomi MiMo TTS endpoint to generate speech
3. **Claude TTS model fallback**: uses a locally configured Claude TTS model

### MiMo TTS Full Configuration

```json
{
  "provider": "mimo",
  "api_key": "your-api-key-here",
  "endpoint": "https://api.xiaomimimo.com/v1/chat/completions",
  "model": "mimo-v2.5-tts",
  "voice": "Milo",
  "style": "Voice style prompt"
}
```

| Field | Description | Default |
|-------|-------------|---------|
| `provider` | Fixed to `mimo` | `mimo` |
| `api_key` | MiMo API key (required) | — |
| `endpoint` | API URL | `https://api.xiaomimimo.com/v1/chat/completions` |
| `model` | Model name | `mimo-v2.5-tts` |
| `voice` | Voice name | `Milo` |
| `style` | Voice style prompt | empty |

### Audio Cache

Generated TTS audio is automatically cached in `cache/tts/` with SHA-1 hashed filenames. Identical text will not re-trigger an API request. On startup the host lazily boots a local HTTP server (`127.0.0.1:<random port>`) to serve cached audio to the extension, bypassing Native Messaging message size limits.

## Advanced Install Options

By default `node host/install.mjs` is all you need; the extension ID is derived from `extension/`. For a different extension directory, custom data directory, or host path:

### CLI Arguments

```bash
node host/install.mjs --extensionId <ID> --dataDir /absolute/path/to/data
node host/install.mjs --config host/install-linux.json
node host/install.mjs --with-musicdl
```

### Platform Config Files

- macOS: `host/install-macos.json`
- Linux: `host/install-linux.json`
- Windows: `host/install-windows.json`

Minimal config:

```json
{
  "dataDir": "/absolute/path/to/Claudefm-data"
}
```

Full config:

```json
{
  "extensionId": "abcdefghijklmnopabcdefghijklmnop",
  "dataDir": "/absolute/path/to/Claudefm-data",
  "hostAbsolutePath": "/absolute/path/to/claudefm-host.sh"
}
```

## Default Local Data Directories

- macOS: `~/Documents/Claudefm`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/Claudefm`
- Windows: `%APPDATA%\Claudefm`

Typical contents:

- `music.md`: user music memory profile
- `list.md`: playlist history
- `cache/`: cached tracks, covers, and TTS audio (`cache/tts/`)

## Platform Notes

### macOS

- Config file: `host/install-macos.json`
- Log file: `~/Library/Logs/ClaudefmHost.log`
- Native Messaging manifests: under Chromium browser `Library/Application Support/.../NativeMessagingHosts`

### Linux

- Config file: `host/install-linux.json`
- Log file: `${XDG_STATE_HOME:-~/.local/state}/Claudefm/ClaudefmHost.log`
- Native Messaging manifests: under browser-specific `~/.config/.../NativeMessagingHosts`

### Windows

- Config file: `host/install-windows.json`
- Log file: `%TEMP%\ClaudefmHost.log`
- Native Messaging registration: installer writes current-user registry keys under `HKCU\Software\...\NativeMessagingHosts`

## Troubleshooting

- `forbidden` or `Not allowed`
- Make sure the ID in `allowed_origins` matches `chrome://extensions`
- Re-run `node host/install.mjs`; pass `--extensionId <ID>` if the extension is not loaded from the repo's `extension/`
- Fully quit and restart the browser

- No callable local AI tool found
- Install OpenCode `>= 1.18` first; the free model needs no login. If it is old, run `opencode upgrade`
- Alternatively, install and sign in to Claude Code, Codex, or WorkBuddy
- The command must be in `PATH`; you can also set `CLAUDE_BIN`, `CODEX_BIN`, or `OPENCODE_BIN` to an absolute path
- WorkBuddy requires the desktop app and a completed sign-in
- Open Side Panel Settings → AI Engine and click Refresh Detection to check the tool status

- Songs won't play (music source issue)
- Run `./services/musicdl/start.sh` to start MusicDL at `http://localhost:3001`
- If musicdl is missing, run `python3 -m venv .venv && .venv/bin/pip install musicdl`, or set `MUSICDL_PYTHON`
- If auto-start fails, check `~/Library/Logs/ClaudefmMusicDL.log` on macOS, or re-run `node host/install.mjs --with-musicdl`
- Run `curl -sS http://127.0.0.1:3001/health` to confirm the service is healthy
- Check "MusicDL Source URL" in settings
- MusicDL only serves complete audio allowed by its sources; unavailable candidates are skipped

- DJ recommendation speech has no sound
- Confirm `api_key` is set in `tts-config.json`
- Confirm the file is in the correct directory (macOS default: `~/Documents/Claudefm/tts-config.json`)
- Restart the browser to apply the configuration

- Document-to-Podcast generation fails
- URL content fetching tries direct HTTP first; most SSR pages work without extra setup
- For JS-heavy pages, start Kimi WebBridge (localhost:10086) as a fallback renderer
- Podcast TTS synthesis depends on the TTS config — confirm `tts-config.json` is set up

- Need a custom data directory
- Set `dataDir` in the install config
- Or pass `--dataDir` to the installer

- Core files were deleted
- Re-run `node host/install.mjs`
- The host also keeps lightweight runtime safeguards for missing core files

## License

[MIT](./LICENSE)
