#!/usr/bin/env node
const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { AI_TOOLS, getToolById } = require("./ai-tools.cjs");
const { t: ht, weatherCodeToLabel, getTimeSegment: getLangTimeSegment } = require("./i18n-host.cjs");

function resolveTemplatePath(inputPath, lang) {
  const provided = inputPath ? String(inputPath) : "";
  if (provided && fs.existsSync(provided)) return provided;
  const base = path.resolve(__dirname, "..", "docs", "superpowers", "specs");
  if (lang === "en") {
    const enPath = path.join(base, "music_user_memory.en.md");
    if (fs.existsSync(enPath)) return enPath;
  }
  const fallback = path.join(base, "music_user_memory.md");
  if (fs.existsSync(fallback)) return fallback;
  return "";
}

function getPlatformConfigName(platform = os.platform()) {
  if (platform === "darwin") return "install-macos.json";
  if (platform === "win32") return "install-windows.json";
  return "install-linux.json";
}

function readInstallConfig() {
  const candidates = [
    path.resolve(__dirname, "runtime-config.json"),
    path.resolve(__dirname, getPlatformConfigName()),
    path.resolve(__dirname, "install-macos.json"),
  ];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  return {};
}

function getDefaultClaudefmFolder(platform = os.platform()) {
  const home = os.homedir();
  if (platform === "darwin") return path.join(home, "Documents", "Claudefm");
  if (platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Claudefm");
  }
  const xdgDataHome = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(xdgDataHome, "Claudefm");
}

function getClaudefmFolder() {
  const envDir = process.env.CLAUDEFM_DATA_DIR ? String(process.env.CLAUDEFM_DATA_DIR).trim() : "";
  if (envDir && path.isAbsolute(envDir)) return envDir;
  const config = readInstallConfig();
  const configDir = config && config.dataDir ? String(config.dataDir).trim() : "";
  if (configDir && path.isAbsolute(configDir)) return configDir;
  return getDefaultClaudefmFolder();
}

function getMusicFilePath() {
  return path.join(getClaudefmFolder(), "music.md");
}

function getListFilePath() {
  return path.join(getClaudefmFolder(), "list.md");
}

function getLogFilePath() {
  const home = os.homedir();
  if (os.platform() === "darwin") {
    return path.join(home, "Library", "Logs", "ClaudefmHost.log");
  }
  if (os.platform() === "win32") {
    return path.join(process.env.TEMP || os.tmpdir(), "ClaudefmHost.log");
  }
  const stateHome = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.join(stateHome, "Claudefm", "ClaudefmHost.log");
}

function getMusicdlLogPath() {
  return path.join(path.dirname(getLogFilePath()), "ClaudefmMusicDL.log");
}

function probeMusicdlHealth(timeoutMs = 600) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port: 3001, path: "/health", timeout: timeoutMs },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve(false);
          const parsed = safeJsonParse(body);
          resolve(parsed ? parsed.service === "musicdl" : true);
        });
        res.on("error", () => resolve(false));
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

let musicdlStartPromise = null;

function getMusicdlLauncherPath() {
  const name = os.platform() === "win32" ? "start.cmd" : "start.sh";
  return path.resolve(__dirname, "..", "services", "musicdl", name);
}

async function ensureMusicdlRunning() {
  if (await probeMusicdlHealth(500)) return { ok: true, alreadyRunning: true };
  if (musicdlStartPromise) return musicdlStartPromise;
  musicdlStartPromise = (async () => {
    const launcher = getMusicdlLauncherPath();
    if (!fs.existsSync(launcher)) {
      return { ok: false, error: `MusicDL launcher not found: ${launcher}` };
    }
    const logPath = getMusicdlLogPath();
    let logFd = "ignore";
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      logFd = fs.openSync(logPath, "a");
    } catch {}
    const command = os.platform() === "win32" ? "cmd.exe" : "/bin/sh";
    const commandArgs = os.platform() === "win32" ? ["/c", launcher] : [launcher];
    let child;
    try {
      child = spawn(command, commandArgs, {
        cwd: path.dirname(launcher),
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: buildExecEnv(),
        windowsHide: true,
      });
      child.unref();
    } catch (error) {
      return { ok: false, error: `Failed to start MusicDL: ${error?.message || String(error)}`, logPath };
    } finally {
      if (typeof logFd === "number") {
        try { fs.closeSync(logFd); } catch {}
      }
    }
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (await probeMusicdlHealth(500)) return { ok: true, started: true, logPath };
    }
    return {
      ok: false,
      error: "MusicDL did not become healthy. Check that musicdl is installed (node host/install.mjs --with-musicdl).",
      logPath,
    };
  })().finally(() => {
    musicdlStartPromise = null;
  });
  return musicdlStartPromise;
}

function buildExecEnv() {
  const home = os.homedir();
  const sep = path.delimiter;
  const extras = [
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".cargo", "bin")
  ];
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppdata = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    extras.push(
      path.join(appdata, "npm"),
      path.join(localAppdata, "Microsoft", "WinGet", "Packages")
    );
  } else {
    extras.push(
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin"
    );
  }
  const current = String(process.env.PATH || "");
  const nextPath = Array.from(new Set([...extras, ...current.split(sep).filter(Boolean)])).join(sep);
  return { ...process.env, HOME: process.env.HOME || home, PATH: nextPath };
}

function findBinaryInDirs(dirs, binName, extensions = [""]) {
  for (const d of dirs) {
    try {
      if (!fs.statSync(d).isDirectory()) continue;
    } catch { continue; }
    for (const ext of extensions) {
      const p = path.join(d, binName + ext);
      try { if (fs.statSync(p).isFile()) return p; } catch {}
    }
    try {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          for (const ext of extensions) {
            const p = path.join(d, entry.name, binName + ext);
            try { if (fs.statSync(p).isFile()) return p; } catch {}
          }
        }
      }
    } catch {}
  }
  return "";
}

function findBundleBinary(toolDef, appPath, platform = os.platform()) {
  const configured = toolDef && toolDef.bundleBinaries;
  const relativePaths = configured && Array.isArray(configured[platform]) ? configured[platform] : [];
  for (const relativePath of relativePaths) {
    const candidate = path.join(appPath, relativePath);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return "";
}

function findClaudeBinary() {
  const envBin = process.env.CLAUDE_BIN || process.env.CLAUDE_PATH;
  if (envBin && fs.existsSync(envBin)) return String(envBin);
  if (process.platform !== "win32") {
    for (const shell of ["zsh", "bash"]) {
      try {
        const shellPath = spawnSync("which", [shell], { encoding: "utf8" }).stdout.trim();
        if (!shellPath) continue;
        const found = spawnSync(shellPath, ["-lc", "command -v claude 2>/dev/null || true"], {
          encoding: "utf8",
          env: buildExecEnv(),
        }).stdout.trim();
        if (found && fs.existsSync(found)) return found;
      } catch {}
    }
  }
  const home = os.homedir();
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppdata = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const winDirs = [
      path.join(appdata, "npm"),
      path.join(home, ".npm-global", "bin"),
      path.join(localAppdata, "Microsoft", "WinGet", "Packages")
    ];
    const found = findBinaryInDirs(winDirs, "claude", [".exe", ".cmd", ".bat", ""]);
    if (found) return found;
  } else {
    const candidates = [
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      path.join(home, ".npm-global", "bin", "claude"),
      path.join(home, "workspace", ".npm-global", "bin", "claude"),
      path.join(home, ".local", "bin", "claude"),
      path.join(home, ".bun", "bin", "claude"),
      path.join(home, ".cargo", "bin", "claude")
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) return p;
      } catch {}
    }
  }
  return "claude";
}

// ---------------------------------------------------------------------------
// Multi-tool detection & execution abstraction
// ---------------------------------------------------------------------------

function detectBinaryForTool(toolDef) {
  const envKeys = Array.isArray(toolDef.envKeys) ? toolDef.envKeys : [];
  for (const key of envKeys) {
    const val = process.env[key];
    if (val && fs.existsSync(val)) return { found: true, path: String(val) };
  }
  const candidates = Array.isArray(toolDef.binaryCandidates) ? toolDef.binaryCandidates : [];
  for (const bin of candidates) {
    if (process.platform !== "win32") {
      for (const shell of ["zsh", "bash"]) {
        try {
          const shellPath = spawnSync("which", [shell], { encoding: "utf8" }).stdout.trim();
          if (!shellPath) continue;
          const found = spawnSync(shellPath, ["-lc", `command -v ${bin} 2>/dev/null || true`], {
            encoding: "utf8",
            env: buildExecEnv(),
          }).stdout.trim();
          if (found && fs.existsSync(found)) return { found: true, path: found };
        } catch {}
      }
    }
  }
  const home = os.homedir();
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppdata = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const winDirs = [
      path.join(appdata, "npm"),
      path.join(home, ".npm-global", "bin"),
      path.join(localAppdata, "Microsoft", "WinGet", "Packages")
    ];
    for (const bin of candidates) {
      const found = findBinaryInDirs(winDirs, bin, [".exe", ".cmd", ".bat", ""]);
      if (found) return { found: true, path: found };
    }
  } else {
    const pathDirs = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(home, ".npm-global", "bin"),
      path.join(home, "workspace", ".npm-global", "bin"),
      path.join(home, ".local", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".cargo", "bin"),
    ];
    for (const bin of candidates) {
      for (const dir of pathDirs) {
        const p = path.join(dir, bin);
        try {
          if (fs.existsSync(p)) return { found: true, path: p };
        } catch {}
      }
    }
  }
  return { found: false, path: "" };
}

function detectAppForTool(toolDef) {
  const appCandidates = Array.isArray(toolDef.appCandidates) ? toolDef.appCandidates : [];
  const home = os.homedir();
  const platform = os.platform();
  for (const name of appCandidates) {
    const appName = platform === "darwin" ? (name.endsWith(".app") ? name : name + ".app") : name;
    if (platform === "darwin") {
      const dirs = ["/Applications", path.join(home, "Applications")];
      for (const dir of dirs) {
        const p = path.join(dir, appName);
        try {
          if (fs.existsSync(p)) {
            const bundleBinary = findBundleBinary(toolDef, p, platform);
            return { found: true, path: bundleBinary || p };
          }
        } catch {}
      }
    } else if (platform === "win32") {
      const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
      const programFiles = process.env.ProgramFiles || "C:\\Program Files";
      for (const dir of [path.join(localAppData, "Programs"), programFiles]) {
        const p = path.join(dir, appName);
        try {
          if (fs.existsSync(p)) {
            const bundleBinary = findBundleBinary(toolDef, p, platform);
            return { found: true, path: bundleBinary || p };
          }
        } catch {}
      }
    } else {
      const p = path.join("/usr", "share", "applications", name.toLowerCase() + ".desktop");
      try {
        if (fs.existsSync(p)) return { found: true, path: p };
      } catch {}
    }
  }
  // Also try binary detection for tools that have both app and binary candidates
  if (toolDef.binaryCandidates && toolDef.binaryCandidates.length) {
    const binResult = detectBinaryForTool(toolDef);
    if (binResult.found) return binResult;
  }
  return { found: false, path: "" };
}

function probeToolVersion(command, timeoutMs = 3000) {
  try {
    const result = spawnSync(command, ["--version"], {
      encoding: "utf8",
      timeout: timeoutMs,
      env: buildExecEnv(),
    });
    return parseAiToolVersion(`${result.stdout || ""}\n${result.stderr || ""}`);
  } catch {
    return "";
  }
}

let _detectionCache = null;
let _detectionCacheTs = 0;
const DETECTION_CACHE_TTL_MS = 30000;

function detectLocalAiTools(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _detectionCache && now - _detectionCacheTs < DETECTION_CACHE_TTL_MS) {
    return _detectionCache;
  }
  const tools = [];
  for (const def of AI_TOOLS) {
    let detected = { found: false, path: "" };
    if (def.detectionMode === "binary") {
      detected = detectBinaryForTool(def);
    } else if (def.detectionMode === "app_bundle") {
      detected = detectAppForTool(def);
    } else if (def.detectionMode === "path_probe") {
      detected = detectBinaryForTool(def);
    }
    const installed = detected.found;
    let detectedPathIsFile = false;
    try {
      detectedPathIsFile = Boolean(detected.path) && fs.statSync(detected.path).isFile();
    } catch {}
    const toolVersion = installed && detectedPathIsFile && def.minimumVersion ? probeToolVersion(detected.path) : "";
    const versionSupported = !def.minimumVersion || !toolVersion || isVersionAtLeast(toolVersion, def.minimumVersion);
    const callable = installed && detectedPathIsFile && def.executionMode === "cli" && Boolean(def.adapter) && versionSupported;
    let statusText = "未安装";
    if (installed && callable) statusText = def.freeTier ? "已安装，可直接调用（免费模型）" : "已安装，可直接调用";
    else if (installed && toolVersion && !versionSupported) statusText = `已安装，版本 ${toolVersion} 过旧`;
    else if (installed) statusText = "已安装，暂不支持直接调用";
    tools.push({
      id: def.id,
      label: def.label,
      category: def.category,
      installed,
      callable,
      executionMode: def.executionMode,
      adapter: def.adapter || "",
      defaultModel: def.defaultModel || "",
      minimumVersion: def.minimumVersion || "",
      freeTier: Boolean(def.freeTier),
      toolVersion,
      statusText,
      resolvedPath: detected.path || "",
      priority: def.priority,
      description: def.description || "",
      installHint: def.installHint || "",
    });
  }
  const callableTools = tools.filter((t) => t.callable).sort((a, b) => a.priority - b.priority);
  const recommendedToolId = callableTools.length ? callableTools[0].id : "";
  const result = { tools, recommendedToolId, resolvedToolId: recommendedToolId };
  _detectionCache = result;
  _detectionCacheTs = now;
  return result;
}

function resolveLocalAiTool(preferences, detectionResult) {
  const mode = preferences && preferences.localAiToolMode ? String(preferences.localAiToolMode) : "auto";
  if (mode === "manual") {
    const id = preferences && preferences.localAiToolId ? String(preferences.localAiToolId).trim() : "";
    if (id) {
      const tool = (detectionResult.tools || []).find((t) => t.id === id);
      if (tool) return { tool, mode: "manual", resolvedToolId: tool.id };
    }
    return { tool: null, mode: "manual", resolvedToolId: "" };
  }
  const recId = detectionResult.recommendedToolId || "";
  const tool = recId ? (detectionResult.tools || []).find((t) => t.id === recId) : null;
  return { tool, mode: "auto", resolvedToolId: recId };
}

const LOCAL_AI_TIMEOUT_MS = 120000;

function summarizeProcessOutput(text, maxLength = 600) {
  const compact = String(text || "").replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

function isLocalAiAuthError(text) {
  return /authentication required|please\s+(?:use\s+\/login|log\s*in|sign\s*in)|not\s+logged\s+in|sign-in has expired|unauthorized|invalid api key|api key.*(?:missing|invalid)|http\s*401|\b401\b/i.test(
    String(text || "")
  );
}

function isOpenCodeFreeLimitError(text) {
  return /free usage limit reached|free limit|subscribe to opencode go|free models work in opencode/i.test(String(text || ""));
}

function buildAuthRequiredError(tool, detail) {
  const suffix = summarizeProcessOutput(detail);
  return {
    ok: false,
    error: `工具 ${tool.label} 尚未登录或登录已过期，请先在对应工具中完成登录${suffix ? `（${suffix}）` : ""}`,
  };
}

function runAiCliProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : LOCAL_AI_TIMEOUT_MS;
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd || undefined,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...buildExecEnv(), ...(options.env || {}) },
      });
    } catch (error) {
      resolve({ ok: false, spawnError: error?.message || String(error), stdout: "", stderr: "" });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      finish({ ok: false, timedOut: true, code: null });
    }, timeoutMs);
    child.on("error", (error) => {
      finish({ ok: false, spawnError: error?.message || String(error), code: null });
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, code });
    });
  });
}

function processFailure(tool, outcome, extra = "") {
  const combined = [outcome?.stderr, outcome?.stdout, extra].filter(Boolean).join("\n");
  if (isLocalAiAuthError(combined)) return buildAuthRequiredError(tool, combined);
  if (outcome?.timedOut) return { ok: false, error: `${tool.label} 响应超时（${Math.round(LOCAL_AI_TIMEOUT_MS / 1000)}s）` };
  if (outcome?.spawnError) return { ok: false, error: `无法启动 ${tool.label}：${outcome.spawnError}` };
  const detail = summarizeProcessOutput(outcome?.stderr || outcome?.stdout || extra);
  return { ok: false, error: `${tool.label} 调用失败${outcome?.code != null ? `（退出码 ${outcome.code}）` : ""}${detail ? `：${detail}` : ""}` };
}

function parseAiToolVersion(text) {
  const match = String(text || "").match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : "";
}

function isVersionAtLeast(actual, minimum) {
  const parse = (value) => String(value || "").split(".").map((part) => Number(part) || 0);
  const a = parse(actual);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return true;
}

function buildOpenCodeArgs(tool, prompt) {
  const configuredModel = String(process.env.OPENCODE_MODEL || "").trim();
  const model = configuredModel || tool?.defaultModel || "opencode/big-pickle";
  const args = ["run", "--format", "json"];
  if (model) args.push("--model", model);
  args.push(prompt);
  return args;
}

function extractAiStructuredResult(payload) {
  if (!payload || typeof payload !== "object") return null;
  for (const key of ["structured_output", "structuredOutput", "structured_result"]) {
    if (payload[key] && typeof payload[key] === "object") return payload[key];
  }
  for (const key of ["result", "response", "text", "message"]) {
    const value = payload[key];
    if (typeof value === "string") {
      const parsed = extractJsonFromText(value);
      if (parsed) return parsed;
    } else if (value && typeof value === "object" && typeof value.say === "string") {
      return value;
    }
  }
  if (typeof payload.say === "string" && Array.isArray(payload.play)) return payload;
  return null;
}

function extractOpenCodeEvents(raw) {
  const cleaned = String(raw || "").replace(/\u001b\[[0-9;]*m/g, "").trim();
  if (!cleaned) return { text: "", error: "" };
  const events = [];
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = safeJsonParse(trimmed);
    if (parsed) events.push(parsed);
  }
  if (!events.length) {
    const parsed = extractJsonFromText(cleaned);
    if (parsed) events.push(parsed);
  }
  const textParts = [];
  const errors = [];
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const part = event.part;
    if (part && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      textParts.push(part.text);
    } else if (event.type === "text" && typeof event.text === "string" && event.text.trim()) {
      textParts.push(event.text);
    } else if (event.type === "result" && typeof event.result === "string" && event.result.trim()) {
      textParts.push(event.result);
    }
    if (event.type === "error") {
      const error = event.error;
      const message = error?.data?.message || error?.message || (typeof error === "string" ? error : "");
      if (message) errors.push(String(message));
    }
  }
  return { text: textParts.join("\n").trim(), error: errors.join("\n").trim() };
}

async function runCodex(tool, prompt, schema) {
  let tempDir = "";
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "claudefm-codex-"));
    const schemaPath = path.join(tempDir, "schema.json");
    const outputPath = path.join(tempDir, "last-message.txt");
    fs.writeFileSync(schemaPath, JSON.stringify(schema), "utf8");
    const args = [
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--output-schema",
      schemaPath,
      "-o",
      outputPath,
      prompt,
    ];
    const outcome = await runAiCliProcess(tool.resolvedPath || "codex", args, { cwd: tempDir });
    let output = "";
    try {
      if (fs.existsSync(outputPath)) output = fs.readFileSync(outputPath, "utf8");
    } catch {}
    const parsed = extractJsonFromText(output);
    if (parsed) return { ok: true, result: parsed };
    return processFailure(tool, outcome, output);
  } catch (error) {
    return { ok: false, error: `${tool.label} 调用失败：${error?.message || error}` };
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

async function runOpenCode(tool, prompt) {
  const command = tool.resolvedPath || "opencode";
  const minimumVersion = tool.minimumVersion || "1.18.0";
  const versionOutcome = await runAiCliProcess(command, ["--version"], { timeoutMs: 3000 });
  const version = parseAiToolVersion(`${versionOutcome.stdout}\n${versionOutcome.stderr}`);
  if (version && !isVersionAtLeast(version, minimumVersion)) {
    return {
      ok: false,
      error: `${tool.label} 当前版本 ${version} 过旧，免费模型需要 ${minimumVersion} 或更高版本。请先执行 opencode upgrade 后重试`,
    };
  }
  const outcome = await runAiCliProcess(command, buildOpenCodeArgs(tool, prompt));
  const eventResult = extractOpenCodeEvents(outcome.stdout);
  const combined = [outcome.stderr, eventResult.error, outcome.stdout].filter(Boolean).join("\n");
  if (isLocalAiAuthError(combined)) return buildAuthRequiredError(tool, combined);
  if (isOpenCodeFreeLimitError(combined)) {
    return {
      ok: false,
      error: `${tool.label} 的免费额度已用完。可以稍后重试、切换 OPENCODE_MODEL 到另一个 opencode/*-free 模型，或配置自己的 OpenCode 提供商`,
    };
  }
  if (/update opencode|upgrade required|free models|statusCode["']?\s*:\s*426|\b426\b/i.test(combined)) {
    return {
      ok: false,
      error: `${tool.label} 需要更新后才能使用免费模型。请执行 opencode upgrade 后重试`,
    };
  }
  if (eventResult.error && !eventResult.text && outcome.code === 0) {
    return { ok: false, error: `${tool.label} 调用失败：${summarizeProcessOutput(eventResult.error)}` };
  }
  if (outcome.timedOut || outcome.spawnError || outcome.code !== 0) return processFailure(tool, outcome, eventResult.error);
  const parsed = extractJsonFromText(eventResult.text);
  if (parsed) return { ok: true, result: parsed };
  return { ok: false, error: `${tool.label} 未返回可解析的 JSON${eventResult.text ? `：${summarizeProcessOutput(eventResult.text)}` : ""}` };
}

async function runCodeBuddy(tool, prompt, schema) {
  const args = ["--print", "--output-format", "json", "--json-schema", JSON.stringify(schema), prompt];
  const env = {};
  if (String(tool.resolvedPath || "").includes("app.asar.unpacked")) {
    env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = "1";
  }
  const outcome = await runAiCliProcess(tool.resolvedPath || "codebuddy", args, { env });
  const payload = extractJsonFromText(outcome.stdout);
  const result = extractAiStructuredResult(payload);
  if (result) return { ok: true, result };
  const combined = [outcome.stderr, outcome.stdout].filter(Boolean).join("\n");
  if (isLocalAiAuthError(combined)) return buildAuthRequiredError(tool, combined);
  return processFailure(tool, outcome, payload ? "输出中缺少结构化结果" : "");
}

function runWithLocalAiTool(tool, prompt, schema) {
  if (!tool) return { ok: false, error: "未指定工具" };
  if (!tool.callable) {
    if (tool.executionMode === "unsupported") {
      return { ok: false, error: `工具 ${tool.label} 暂不支持直接调用，仅支持安装检测` };
    }
    return { ok: false, error: `工具 ${tool.label} 当前不可用` };
  }
  switch (tool.adapter) {
    case "claude":
      return runClaudeWithRetry(prompt, schema);
    case "codex":
      return runCodex(tool, prompt, schema);
    case "opencode":
      return runOpenCode(tool, prompt);
    case "codebuddy":
      return runCodeBuddy(tool, prompt, schema);
    default:
      return { ok: false, error: `工具 ${tool.label} 暂无适配器` };
  }
}

function sanitizeMarkdownOutput(text, requiredHeading) {
  let raw = String(text || "").trim();
  if (!raw) return "";

  const fenced = raw.match(/```(?:markdown|md)?\s*\n([\s\S]*?)\n```/i);
  if (fenced && fenced[1]) raw = String(fenced[1]).trim();

  const idx = raw.indexOf(requiredHeading);
  if (idx >= 0) raw = raw.slice(idx).trim();

  const lines = raw
    .split("\n")
    .filter((l) => !String(l).trim().startsWith("```"))
    .map((l) => String(l).replace(/\s+$/g, ""));

  return lines.join("\n").trim();
}

function readNativeMessageStream(onMessage) {
  let buffer = Buffer.alloc(0);
  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const len = buffer.readUInt32LE(0);
      if (buffer.length < 4 + len) return;
      const payload = buffer.slice(4, 4 + len);
      buffer = buffer.slice(4 + len);
      try {
        const obj = JSON.parse(payload.toString("utf8"));
        onMessage(obj);
      } catch {}
    }
  });
}

function sendNativeMessage(obj) {
  try {
    const json = Buffer.from(JSON.stringify(obj), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(json.length, 0);
    process.stdout.write(Buffer.concat([header, json]));
  } catch (e) {
    console.error(`[host] sendNativeMessage error: ${e.code || e.message || e}`);
    try { process.exit(0); } catch {}
  }
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractJsonFromText(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  // 1) Try raw parse
  try { return JSON.parse(trimmed); } catch {}
  // 2) Extract code-fenced JSON
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenced && fenced[1]) {
    try { return JSON.parse(fenced[1].trim()); } catch {}
  }
  // 3) Brace-matching scan
  const start = trimmed.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    for (let i = start; i < trimmed.length; i++) {
      if (trimmed[i] === "{") depth++;
      else if (trimmed[i] === "}") {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(trimmed.slice(start, i + 1)); } catch {}
          break;
        }
      }
    }
  }
  return null;
}

function validateMimoResult(obj, lang) {
  const defaultSay = ht("host.default.say", lang);
  if (!obj || typeof obj !== "object") {
    return { say: defaultSay, play: [], memory: [] };
  }
  const say = typeof obj.say === "string" && obj.say.trim() ? obj.say.trim() : defaultSay;
  let play = [];
  if (Array.isArray(obj.play)) {
    play = obj.play
      .filter((t) => t && typeof t.name === "string" && t.name.trim() && typeof t.artist === "string" && t.artist.trim())
      .map((t) => ({ name: String(t.name).trim(), artist: String(t.artist).trim(), ...(t.album ? { album: String(t.album).trim() } : {}), ...(t.query ? { query: String(t.query).trim() } : {}), ...(t.provider ? { provider: String(t.provider).trim() } : {}), ...(typeof t.role === "string" && ["familiar", "similar", "exploration", "closer"].includes(t.role) ? { role: t.role } : {}), ...(typeof t.reason === "string" && t.reason.trim() ? { reason: t.reason.trim() } : {}) }));
  }
  let memory = [];
  if (Array.isArray(obj.memory)) {
    memory = obj.memory
      .filter((m) => m && typeof m.text === "string" && m.text.trim())
      .map((m) => ({ type: typeof m.type === "string" && m.type.trim() ? m.type.trim() : "taste", text: m.text.trim() }));
  }
  const result = { say, play, memory };
  if (typeof obj.segue === "string" && obj.segue.trim()) {
    result.segue = obj.segue.trim();
  } else if (play.length > 0) {
    result.segue = lang === "en"
      ? "Here's a little something for you. Let the music carry you away."
      : "接下来，给你准备了几首歌。让音乐带你去一个好地方吧。";
  }
  if (typeof obj.confirmRecommend === "boolean") result.confirmRecommend = obj.confirmRecommend;
  if (typeof obj.confirmQuestion === "string" && obj.confirmQuestion.trim()) result.confirmQuestion = obj.confirmQuestion.trim();
  return result;
}

function buildSchema() {
  return {
    type: "object",
    properties: {
      say: { type: "string", minLength: 1 },
      reason: { type: "string" },
      confirmRecommend: { type: "boolean" },
      confirmQuestion: { type: "string" },
      play: {
        type: "array",
        minItems: 3,
        maxItems: 5,
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            artist: { type: "string" },
            album: { type: "string" },
            provider: { type: "string" },
            query: { type: "string" },
            streamUrl: { type: "string" },
            role: {
              type: "string",
              enum: ["familiar", "similar", "exploration", "closer"]
            },
            reason: { type: "string" }
          },
          required: ["name", "artist"]
        }
      },
      segue: { type: "string", description: "电台 DJ 口播推荐语，以情感氛围描写音乐，不提及歌名/歌手名，100-200字 / spoken DJ recommendation about emotion & atmosphere, no song/artist names, 100-200 words" },
      memory: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: { type: "string" },
            text: { type: "string" }
          },
          required: ["type", "text"]
        }
      }
    },
    required: ["say", "play", "segue", "memory"]
  };
}

function applyMemory(profileSummary, memory) {
  const lines = (profileSummary || "").split("\n").filter(Boolean);
  const existing = new Set(lines);
  for (const m of memory || []) {
    const type = m && m.type ? String(m.type) : "taste";
    const text = m && m.text ? String(m.text) : "";
    const line = `- [${type}] ${text}`.trim();
    if (!text) continue;
    if (!existing.has(line)) {
      existing.add(line);
      lines.push(line);
    }
  }
  return lines.slice(-200).join("\n");
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function buildBoundedProfileText(profile, lang) {
  const source = profile && typeof profile === "object" && !Array.isArray(profile) ? profile : null;
  if (!source) return "";

  const isEn = lang === "en";
  const fmtScore = (value) => clamp01(value).toFixed(2);
  const topEntries = (obj, limit) =>
    Object.entries(obj && typeof obj === "object" ? obj : {})
      .map(([key, value]) => [String(key).trim(), Number(value)])
      .filter(([key, value]) => key && Number.isFinite(value))
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key, value]) => `${key} ${fmtScore(value)}`);

  const artistLines = topEntries(source.artists, 8);
  const genreLines = topEntries(source.genres, 8);
  const tempo = source.tempo && typeof source.tempo === "object" ? source.tempo : {};

  const lines = [];
  lines.push(isEn ? `scene: ${source.scene || "relax"}` : `场景: ${source.scene || "relax"}`);
  if (artistLines.length) {
    lines.push((isEn ? "artists: " : "艺人: ") + artistLines.join(", "));
  }
  if (genreLines.length) {
    lines.push((isEn ? "genres: " : "风格: ") + genreLines.join(", "));
  }
  lines.push(
    (isEn ? "tempo: slow " : "节奏: slow ") + fmtScore(tempo.slow) +
      (isEn ? " / medium " : " / medium ") + fmtScore(tempo.medium) +
      (isEn ? " / fast " : " / fast ") + fmtScore(tempo.fast)
  );
  lines.push(
    (isEn ? "familiarity: " : "熟悉度: ") + fmtScore(source.familiarity) +
      (isEn ? ", discovery: " : ", 探索度: ") + fmtScore(source.discovery)
  );
  return lines.join("\n");
}

function buildProfileContextBlocks(profile, listMd, memMd, lang, empty) {
  const isEn = lang === "en";
  const bounded = buildBoundedProfileText(profile, lang);
  if (bounded) {
    return [
      isEn ? "[Music Profile (musicProfileV2)]" : "【音乐画像（musicProfileV2）】",
      bounded,
    ];
  }
  return [
    isEn ? "[Playlist History (list.md summary)]" : "【历史播放歌单（list.md 摘要）】",
    (listMd || "").trim() || empty,
    "",
    isEn ? "[Memory File (music.md summary)]" : "【历史记忆文件（music.md 摘要）】",
    (memMd || "").trim() || empty,
  ];
}

function playbackLearningLine(input, lang) {
  const profile = input && typeof input === "object" ? input.musicProfileV2 : null;
  if (profile && typeof profile === "object" && !Array.isArray(profile)) {
    const discovery = Math.min(0.5, clamp01(profile.discovery));
    const familiarPct = Math.round((1 - discovery) * 100);
    const explorePct = 100 - familiarPct;
    return lang === "en"
      ? `Playback feedback: upweight artists/styles from Completed Tracks. When several songs by the same artist were skipped quickly, downweight or avoid that artist. Keep roughly ${familiarPct}% familiar picks and ${explorePct}% exploration, guided by the bounded profile below.`
      : `播放反馈：参考【完整播放过的歌曲】为同艺人/同风格加权；同一艺人有多首歌被很快跳过时，降低或避开该艺人。整体保持约 ${familiarPct}% 贴合历史偏好、${explorePct}% 适度探索（以音乐画像为准）。`;
  }
  return ht("host.djPlaybackLearning", lang);
}

function buildPrompt(input) {
  const djRaw = input.djName ?? "Claudefm";
  let dj = String(djRaw).replace(/\r|\n/g, " ").trim().slice(0, 24);
  if (!dj) dj = "Claudefm";
  const provider = input.provider || "qq";
  const profile = input.profileSummary || "";
  const scene = input.scene || "";
  const force = Boolean(input.forceProfileRefresh);
  const forceRecommend = Boolean(input.forceRecommend);
  const likedTracks = Array.isArray(input.likedTracks) ? input.likedTracks : [];
  const dislikedTracks = Array.isArray(input.dislikedTracks) ? input.dislikedTracks : [];
  const recentTracks = Array.isArray(input.recentTracks) ? input.recentTracks : [];
  const recentCompletedTracks = Array.isArray(input.recentCompletedTracks) ? input.recentCompletedTracks : [];
  const recentSkippedTracks = Array.isArray(input.recentSkippedTracks) ? input.recentSkippedTracks : [];
  const feedbackSummary = String(input.feedbackSummary || "").trim();
  const lang = input.lang || "zh";
  const isEn = lang === "en";
  const listFile = readListFile();
  const listMd = listFile && listFile.ok ? String(listFile.content || "") : "";
  const memMd = readMusicMemoryFile();

  const fmtTracks = (items, limit = 20) =>
    items
      .slice(0, limit)
      .map((t) => {
        const name = t && t.name ? String(t.name).trim() : "";
        const artist = t && t.artist ? String(t.artist).trim() : "";
        if (!name || !artist) return "";
        return `- ${name} - ${artist}`;
      })
      .filter(Boolean)
      .join("\n");

  const instructions = [
    ht("host.djRole", lang, {0: dj}),
    ht("host.djTask", lang),
    ht("host.djProvider", lang, {0: provider}),
    ht("host.djJsonSchema", lang),
    ht("host.djSayRequired", lang),
    ht("host.djConfirmHint", lang),
    ht("host.djConfirmWay", lang),
    ht("host.djConfirmNoSay", lang),
    ht("host.djForceRecommend", lang),
    ht("host.djExplicitRecommend", lang),
    ht("host.djNoMusic", lang),
    ht("host.djDislikedConstraint", lang),
    ht("host.djLikedPreference", lang),
    playbackLearningLine(input, lang),
    ht("host.djOutputFormat", lang),
    ht("host.djRoleAssign", lang),
    ht("host.djNoFabricatedUrl", lang),
    ht("host.djMemoryHint", lang),
    force ? ht("host.djProfileRefresh", lang) : ""
  ].filter(Boolean);

  const empty = ht("host.empty", lang);

  return [
    instructions.join("\n"),
    "",
    isEn ? "[forceRecommend]" : "【forceRecommend】",
    forceRecommend ? "true" : "false",
    "",
    isEn ? "[likedTracks (liked)]" : "【likedTracks（赞）】",
    fmtTracks(likedTracks) || empty,
    "",
    isEn ? "[dislikedTracks (disliked)]" : "【dislikedTracks（踩）】",
    fmtTracks(dislikedTracks) || empty,
    "",
    isEn ? "[Recently Played Tracks]" : "【最近播放歌曲】",
    fmtTracks(recentTracks) || empty,
    "",
    isEn ? "[Completed Tracks]" : "【完整播放过的歌曲】",
    fmtTracks(recentCompletedTracks) || empty,
    "",
    isEn ? "[Skipped Tracks]" : "【很快跳过的歌曲】",
    fmtTracks(recentSkippedTracks) || empty,
    "",
    isEn ? "[Playback Feedback Summary]" : "【播放反馈摘要】",
    feedbackSummary || empty,
    "",
    ...buildProfileContextBlocks(input.musicProfileV2, listMd, memMd, lang, empty),
    "",
    isEn ? "[Profile Summary]" : "【画像摘要】",
    profile || empty,
    "",
    isEn ? "[Scene Info]" : "【场景信息】",
    scene || empty,
    "",
    isEn ? "[User Message]" : "【用户消息】",
    input.text || ""
  ].join("\n");
}

function runClaude(prompt, schema) {
  return new Promise((resolve) => {
    const claudePath = findClaudeBinary();
    const args = [
      "--bare",
      "-p",
      prompt,
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(schema)
    ];
    const env = buildExecEnv();
    const child = spawn(claudePath, args, { stdio: ["ignore", "pipe", "pipe"], env });
    let settled = false;
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGTERM"); } catch {}
      resolve({ ok: false, error: "Claude CLI 响应超时（30s）" });
    }, 30000);
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const message = e && e.message ? String(e.message) : String(e);
      resolve({
        ok: false,
        error: `Claude CLI not found or failed to start (${claudePath}): ${message}`
      });
    });
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      err += d.toString("utf8");
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ ok: false, error: err || `claude exited ${code}` });
        return;
      }
      const payload = safeJsonParse(out);
      const structured = payload && payload.structured_output ? payload.structured_output : null;
      if (!structured) {
        resolve({ ok: false, error: "claude output missing structured_output" });
        return;
      }
      resolve({ ok: true, result: structured });
    });
  });
}

const CLAUDE_MAX_RETRIES = 3;
const CLAUDE_RETRY_DELAY_MS = 5000;

async function runClaudeWithRetry(prompt, schema) {
  let lastErr;
  for (let attempt = 0; attempt <= CLAUDE_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      console.error(`[claude] retry attempt ${attempt}/${CLAUDE_MAX_RETRIES}`);
      await new Promise((r) => setTimeout(r, CLAUDE_RETRY_DELAY_MS));
    }
    const resp = await runClaude(prompt, schema);
    if (resp.ok) return resp;
    lastErr = resp;
    console.error(`[claude] attempt ${attempt + 1} failed: ${resp.error}`);
  }
  return lastErr;
}

let cachedClaudeModelFlag = undefined;
function getClaudeModelFlag() {
  if (cachedClaudeModelFlag !== undefined) return cachedClaudeModelFlag;
  const claudePath = findClaudeBinary();
  try {
    const env = buildExecEnv();
    const res = spawnSync(claudePath, ["--help"], { encoding: "utf8", env });
    const text = `${String(res.stdout || "")}\n${String(res.stderr || "")}`;
    if (text.includes("--model")) {
      cachedClaudeModelFlag = "--model";
      return cachedClaudeModelFlag;
    }
    if (/\s-m[, \t].*model/i.test(text)) {
      cachedClaudeModelFlag = "-m";
      return cachedClaudeModelFlag;
    }
  } catch {}
  cachedClaudeModelFlag = "";
  return cachedClaudeModelFlag;
}

function extractModelStrings(obj, out) {
  if (obj == null) return;
  if (typeof obj === "string") {
    const s = String(obj).trim();
    if (!s) return;
    if (/tts/i.test(s)) {
      out.add(s);
      return;
    }
    if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(s)) {
      out.add(s);
      return;
    }
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach((v) => extractModelStrings(v, out));
    return;
  }
  if (typeof obj === "object") {
    Object.entries(obj).forEach(([k, v]) => {
      const key = String(k || "").trim().toLowerCase();
      if (
        [
          "model",
          "models",
          "default_model",
          "defaultmodel",
          "tts_model",
          "ttsmodel",
          "speech_model",
          "speechmodel",
        ].includes(key)
      ) {
        extractModelStrings(v, out);
      } else {
        extractModelStrings(v, out);
      }
    });
  }
}

function listConfiguredModels() {
  const home = os.homedir();
  const paths = [
    path.join(home, ".config", "claude", "config.json"),
    path.join(home, ".config", "claude", "settings.json"),
    path.join(home, ".claude", "config.json"),
    path.join(home, ".claude.json"),
  ];
  const found = new Set();
  for (const p of paths) {
    try {
      if (!fs.existsSync(p)) continue;
      const data = JSON.parse(fs.readFileSync(p, "utf8"));
      extractModelStrings(data, found);
    } catch {}
  }
  const envModel = process.env.CLAUDEFM_TTS_MODEL || process.env.CLAUDE_TTS_MODEL || process.env.TTS_MODEL;
  if (envModel) found.add(String(envModel).trim());
  return Array.from(found).map((m) => String(m).trim()).filter(Boolean).sort();
}

function pickTtsModels() {
  const envModel = process.env.CLAUDEFM_TTS_MODEL || process.env.CLAUDE_TTS_MODEL || process.env.TTS_MODEL;
  const configured = listConfiguredModels();
  const preferred = [];
  if (envModel) preferred.push(String(envModel).trim());
  const exact = "xiaomi/mimo-v2.5-tts";
  if (configured.includes(exact) && !preferred.includes(exact)) preferred.push(exact);
  configured.forEach((m) => {
    if (preferred.includes(m)) return;
    if (/tts/i.test(m)) preferred.push(m);
  });
  configured.forEach((m) => {
    if (preferred.includes(m)) return;
    preferred.push(m);
  });
  return preferred.filter(Boolean);
}

function buildTtsSchema() {
  return {
    type: "object",
    properties: { mime: { type: "string" }, base64: { type: "string" } },
    required: ["mime", "base64"],
  };
}

function buildTtsPrompt(text) {
  let s = String(text || "").trim();
  if (s.length > 520) s = s.slice(0, 520).trimEnd();
  return [
    "你是一个文本转语音（TTS）模型。",
    "请将【输入文本】合成为音频，并只输出 JSON，字段严格遵循 schema：",
    "- mime: 音频 MIME 类型，优先使用 audio/wav（24kHz, mono, 16-bit PCM），也可用 audio/mpeg",
    "- base64: 音频二进制数据的 base64（不要加 data: 前缀，不要换行）",
    "要求：",
    "- 语音为中文普通话，语气自然，适合电台 DJ 口播。",
    "- 禁止输出任何额外说明文字。",
    "",
    "【输入文本】",
    s,
  ].join("\n");
}

function sniffAudioMime(buf) {
  if (!buf || buf.length < 16) return "";
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WAVE") return "audio/wav";
  if (buf.slice(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
  if (buf[0] === 0xff && buf[1] === 0xfb) return "audio/mpeg";
  if (buf.slice(0, 4).toString("ascii") === "OggS") return "audio/ogg";
  return "";
}

function decodeAudioBase64(b64) {
  const s = String(b64 || "").replace(/\s+/g, "").trim();
  if (!s) return null;
  try {
    const buf = Buffer.from(s, "base64");
    if (!buf || !buf.length) return null;
    return buf;
  } catch {
    return null;
  }
}

function runClaudeWithOptionalModel(prompt, schema, model) {
  return new Promise((resolve) => {
    const claudePath = findClaudeBinary();
    const args = ["--bare"];
    const modelFlag = getClaudeModelFlag();
    const modelStr = model ? String(model).trim() : "";
    if (modelFlag && modelStr) args.push(modelFlag, modelStr);
    args.push("-p", prompt, "--output-format", "json", "--json-schema", JSON.stringify(schema));
    const env = buildExecEnv();
    const child = spawn(claudePath, args, { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    let err = "";
    child.on("error", (e) => {
      const message = e && e.message ? String(e.message) : String(e);
      resolve({ ok: false, error: `Claude CLI not found or failed to start (${claudePath}): ${message}` });
    });
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      err += d.toString("utf8");
    });
    child.on("close", (code) => {
      if (code !== 0) {
        resolve({ ok: false, error: err || `claude exited ${code}` });
        return;
      }
      const payload = safeJsonParse(out);
      const structured = payload && payload.structured_output ? payload.structured_output : null;
      if (!structured) {
        resolve({ ok: false, error: "claude output missing structured_output" });
        return;
      }
      resolve({ ok: true, result: structured });
    });
  });
}

function getCacheFolder() {
  return path.join(getClaudefmFolder(), "cache");
}

function ensureCacheFolders() {
  const base = getCacheFolder();
  const tracks = path.join(base, "tracks");
  const covers = path.join(base, "covers");
  const tts = path.join(base, "tts");
  const music = path.join(base, "music");
  fs.mkdirSync(tracks, { recursive: true });
  fs.mkdirSync(covers, { recursive: true });
  fs.mkdirSync(tts, { recursive: true });
  fs.mkdirSync(music, { recursive: true });
  return { base, tracks, covers, tts, music };
}

// Direct HTTP fetch (no browser tab needed, works for most SSR pages)
async function fetchUrlDirect(url) {
  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    const html = await resp.text();
    let title = "";
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (titleMatch) title = titleMatch[1].trim();
    let text = html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<nav[\s\S]*?<\/nav>/gi, "")
      .replace(/<footer[\s\S]*?<\/footer>/gi, "")
      .replace(/<header[\s\S]*?<\/header>/gi, "")
      .replace(/<[^>]+>/g, "\n")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, "\n\n")
      .split("\n").map(l => l.trim()).filter(Boolean).join("\n")
      .trim();
    if (!text) return { ok: false, error: "no text in HTML" };
    return { ok: true, text, title };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

// Kimi WebBridge: fetch article content from a URL via the user's browser
async function fetchUrlViaWebBridge(url) {
  // Try direct HTTP fetch first (silent, no tab opening)
  const direct = await fetchUrlDirect(url);
  if (direct.ok && direct.text.length > 500) return direct;

  // WebBridge fallback for JS-heavy pages
  const WB_URL = "http://127.0.0.1:10086/command";
  const SESSION = "claudefm-" + Date.now();
  const TIMEOUT = 30000;

  async function wbCall(action, args) {
    const resp = await fetch(WB_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, args, session: SESSION }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!resp.ok) throw new Error(`WebBridge HTTP ${resp.status}`);
    return resp.json();
  }

  try {
    const nav = await wbCall("navigate", { url, newTab: false });
    if (!nav?.success) return direct.ok ? direct : { ok: false, error: `navigate failed: ${JSON.stringify(nav)}` };

    await new Promise(r => setTimeout(r, 3000));

    const extract = await wbCall("evaluate", {
      code: `(() => {
        const selectors = [
          '#js_content', '.rich_media_content', '.article-content',
          'article', '[role="main"]', '.post-content', '.entry-content',
          '.content', 'main'
        ];
        let el = null;
        for (const s of selectors) { el = document.querySelector(s); if (el) break; }
        if (!el) el = document.body;
        el.querySelectorAll('script,style,nav,footer,header,.comment,.sidebar').forEach(e => e.remove());
        const title = document.title || '';
        const text = el.innerText || el.textContent || '';
        return JSON.stringify({ title, text: text.trim() });
      })()`,
    });

    void wbCall("close_tab", {}).catch(() => {});

    const val = extract?.value;
    if (!val) return direct.ok ? direct : { ok: false, error: "empty extract" };

    let parsed;
    try { parsed = typeof val === "string" ? JSON.parse(val) : val; } catch { parsed = { text: String(val) }; }
    const text = String(parsed.text || "").trim();
    if (!text) return direct.ok ? direct : { ok: false, error: "no text extracted from page" };

    console.error(`[webbridge] fetched ${text.length} chars from ${url}`);
    return { ok: true, text, title: parsed.title || "" };
  } catch (e) {
    const msg = e.message || String(e);
    if (msg.includes("ECONNREFUSED") || msg.includes("fetch failed")) {
      return direct.ok ? direct : { ok: false, error: "WebBridge 服务未运行，请先启动 Kimi WebBridge（localhost:10086）" };
    }
    return direct.ok ? direct : { ok: false, error: `WebBridge error: ${msg}` };
  }
}

function sha1Hex(text) {
  return crypto.createHash("sha1").update(String(text || ""), "utf8").digest("hex");
}

function safeJsonLoad(p) {
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function safeJsonWrite(p, obj) {
  const folder = path.dirname(p);
  fs.mkdirSync(folder, { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, p);
}

// ---------------------------------------------------------------------------
// MiMo TTS
// ---------------------------------------------------------------------------

function getTtsConfigPath() {
  return path.join(getClaudefmFolder(), "tts-config.json");
}

function loadTtsConfig() {
  const p = getTtsConfigPath();
  const data = safeJsonLoad(p);
  if (!data || typeof data !== "object") return null;
  const apiKey = String(data.api_key || "").trim();
  if (!apiKey) return null;
  const configuredModel = String(data.tts_model || data.model || "").trim();
  const ttsModel = /^mimo-v2\.5-tts$/i.test(configuredModel) ? configuredModel : "mimo-v2.5-tts";
  return {
    provider: String(data.provider || "mimo").trim(),
    apiKey,
    endpoint: String(data.endpoint || "https://api.xiaomimimo.com/v1/chat/completions").trim(),
    model: ttsModel,
    voice: String(data.voice || "冰糖").trim(),
    style: String(data.style || "").trim(),
  };
}

function loadChatConfig() {
  const base = loadTtsConfig();
  if (!base) return null;
  const p = getClaudefmFolder();
  const chatPath = path.join(p, "chat-config.json");
  const data = safeJsonLoad(chatPath);
  return {
    apiKey: base.apiKey,
    endpoint: String((data && data.endpoint) || base.endpoint || "https://api.xiaomimimo.com/v1/chat/completions").trim(),
    model: String((data && data.model) || "mimo-v2.6-pro").trim(),
  };
}

// ---------------------------------------------------------------------------
// MiniMax Music：生成式音乐（学习偏好 -> 生成原创曲 -> 本地缓存 -> 按心情/时间/氛围复用）
// ---------------------------------------------------------------------------

function getMinimaxConfigPath() {
  return path.join(getClaudefmFolder(), "minimax-config.json");
}

// 读取 MiniMax 音乐生成配置。api_key 为空则返回 null（视为未启用生成式音乐）。
function loadMinimaxConfig() {
  const p = getMinimaxConfigPath();
  const data = safeJsonLoad(p);
  if (!data || typeof data !== "object") return null;
  const apiKey = String(data.api_key || "").trim();
  if (!apiKey) return null;
  const audio = data.audio_setting && typeof data.audio_setting === "object" ? data.audio_setting : {};
  return {
    provider: String(data.provider || "minimax").trim(),
    apiKey,
    groupId: String(data.group_id || "").trim(),
    endpoint: String(data.endpoint || "https://api.minimax.cn/v1/music_generation").trim(),
    model: String(data.model || "music-3.0").trim(),
    audioSetting: {
      sample_rate: Number(audio.sample_rate) || 44100,
      bitrate: Number(audio.bitrate) || 256000,
      format: String(audio.format || "mp3").trim() || "mp3",
    },
  };
}

// 归一化氛围标签，作为缓存桶的一部分（心情+时间段+天气）
function normalizeMoodTag(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s\-_–—·•、，,。.!！?？'"“”"‘’()（）【】[\]{}<>《》:：;；/\\|]+/g, "")
    .slice(0, 40);
}

// 生成音乐缓存 key：同一「心情|时间段|天气|风格」桶下，用歌词+风格 hash 做唯一标识
function buildMusicCacheKey(meta) {
  const mood = normalizeMoodTag(meta && meta.mood);
  const timeSeg = normalizeMoodTag(meta && meta.timeSeg);
  const weather = normalizeMoodTag(meta && meta.weather);
  const style = String((meta && meta.style) || "").trim();
  const lyrics = String((meta && meta.lyrics) || "").trim();
  const bucket = [mood, timeSeg, weather].filter(Boolean).join("|") || "default";
  const content = `${bucket}::${style}::${lyrics}`;
  return { bucket, id: sha1Hex(content) };
}

function getMusicIndexPath() {
  const folders = ensureCacheFolders();
  return path.join(folders.base, "music-index.json");
}

// 把生成好的音频（buffer）落盘到 cache/music/<id>.<ext>，并写入 music-index.json
function cacheMusicAudio(id, bucket, buf, meta, ext) {
  const folders = ensureCacheFolders();
  const useExt = ext === "wav" ? "wav" : "mp3";
  const filePath = path.join(folders.music, `${id}.${useExt}`);
  try {
    if (!buf || !buf.length) return { ok: false, error: "empty audio buffer" };
    if (buf.length > 40 * 1024 * 1024) return { ok: false, error: "music audio too large" };
    fs.writeFileSync(filePath, buf);
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
  const indexPath = getMusicIndexPath();
  const index = safeJsonLoad(indexPath) || {};
  if (!index.buckets || typeof index.buckets !== "object") index.buckets = {};
  const entry = {
    id,
    bucket,
    ext: useExt,
    title: String((meta && meta.title) || "").trim(),
    style: String((meta && meta.style) || "").trim(),
    mood: String((meta && meta.mood) || "").trim(),
    timeSeg: String((meta && meta.timeSeg) || "").trim(),
    weather: String((meta && meta.weather) || "").trim(),
    lyrics: String((meta && meta.lyrics) || "").trim(),
    durationMs: Number((meta && meta.durationMs)) || 0,
    createdAt: new Date().toISOString().slice(0, 19),
  };
  index.tracks = index.tracks && typeof index.tracks === "object" ? index.tracks : {};
  index.tracks[id] = entry;
  const list = Array.isArray(index.buckets[bucket]) ? index.buckets[bucket] : [];
  if (!list.includes(id)) list.push(id);
  index.buckets[bucket] = list;
  safeJsonWrite(indexPath, index);
  return { ok: true, id, bucket, path: filePath, entry };
}

// 从缓存桶中挑一首（未播过优先，否则随机），返回其元数据；无则返回 miss
function pickCachedMusic(bucket, excludeIds) {
  const indexPath = getMusicIndexPath();
  const index = safeJsonLoad(indexPath);
  if (!index || typeof index !== "object" || !index.buckets) return { ok: true, hit: false };
  const exclude = new Set(Array.isArray(excludeIds) ? excludeIds : []);
  const folders = ensureCacheFolders();
  const candidates = [];
  const bucketList = Array.isArray(index.buckets[bucket]) ? index.buckets[bucket] : [];
  // 优先当前桶，其次所有桶（保证缓存尽量被复用）
  const pools = [bucketList, Object.values(index.buckets).flat()];
  for (const pool of pools) {
    for (const id of pool) {
      if (exclude.has(id) || candidates.includes(id)) continue;
      const entry = index.tracks && index.tracks[id];
      if (!entry) continue;
      const ext = entry.ext === "wav" ? "wav" : "mp3";
      if (!fs.existsSync(path.join(folders.music, `${id}.${ext}`))) continue;
      candidates.push(id);
    }
    if (candidates.length) break;
  }
  if (!candidates.length) return { ok: true, hit: false };
  const chosen = candidates[Math.floor(Math.random() * candidates.length)];
  return { ok: true, hit: true, id: chosen, entry: index.tracks[chosen] };
}

function listCachedMusic() {
  const indexPath = getMusicIndexPath();
  const index = safeJsonLoad(indexPath);
  if (!index || typeof index !== "object" || !index.tracks) return [];
  return Object.values(index.tracks);
}

function isMusicApiUnavailable(error) {
  const message = String((error && error.message) || error || "");
  return /\b(?:410|2153|no longer available|unavailable)\b/i.test(message);
}

function musicProviderLabel(cfg) {
  return cfg && cfg.provider ? String(cfg.provider).trim() : "minimax";
}

// 调用 MiniMax 音乐生成 API：输入歌词+风格，返回音频 buffer
async function minimaxGenerateMusic(config, params) {
  const cfg = config || loadMinimaxConfig();
  if (!cfg || !cfg.apiKey) return { ok: false, error: "minimax config missing api_key" };

  const prompt = String((params && params.style) || "").trim();
  const lyrics = String((params && params.lyrics) || "").trim();
  const isInstrumental = Boolean(params && params.instrumental);
  if (!isInstrumental && !lyrics) return { ok: false, error: "lyrics required for vocal music" };
  if (isInstrumental && !prompt) return { ok: false, error: "prompt required for instrumental music" };

  const body = {
    model: cfg.model || "music-3.0",
    prompt: prompt.slice(0, 2000),
    output_format: "hex",
    audio_setting: cfg.audioSetting,
  };
  if (lyrics) body.lyrics = lyrics.slice(0, 3500);
  if (isInstrumental) body.is_instrumental = true;
  if (!lyrics && !isInstrumental) body.lyrics_optimizer = true;

  let endpoint = cfg.endpoint || "https://api.minimax.cn/v1/music_generation";
  if (cfg.groupId && !/[?&]GroupId=/.test(endpoint)) {
    endpoint += (endpoint.includes("?") ? "&" : "?") + `GroupId=${encodeURIComponent(cfg.groupId)}`;
  }

  console.error(`[minimax] music_generation request: model=${body.model}, style=${prompt.slice(0, 40)}, lyricsLen=${lyrics.length}`);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180000),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return { ok: false, error: `minimax http ${resp.status}: ${errText.slice(0, 200)}` };
    }
    const result = await resp.json();
    const baseResp = result && result.base_resp;
    if (baseResp && Number(baseResp.status_code) !== 0) {
      return { ok: false, error: `minimax status ${baseResp.status_code}: ${baseResp.status_msg || ""}` };
    }
    const data = result && result.data ? result.data : null;
    const audioField = data ? data.audio : "";
    if (!audioField) return { ok: false, error: "minimax returned no audio" };

    let buf = null;
    const format = (cfg.audioSetting && cfg.audioSetting.format) || "mp3";
    if (/^https?:\/\//i.test(String(audioField))) {
      // output_format=url 情况（保险处理）
      const audioResp = await fetch(String(audioField), { signal: AbortSignal.timeout(60000) });
      if (!audioResp.ok) return { ok: false, error: `minimax audio download http ${audioResp.status}` };
      buf = Buffer.from(await audioResp.arrayBuffer());
    } else {
      // hex 编码音频数据
      buf = Buffer.from(String(audioField), "hex");
    }
    if (!buf || !buf.length) return { ok: false, error: "minimax decoded empty audio" };
    const extra = result && result.extra_info ? result.extra_info : {};
    return {
      ok: true,
      buffer: buf,
      ext: format === "wav" ? "wav" : "mp3",
      durationMs: Number(extra.music_duration) || 0,
    };
  } catch (e) {
    return { ok: false, error: `minimax request failed: ${e.message || e}` };
  }
}

// 生成音乐创意的 JSON schema：AI 产出可直接喂给 MiniMax 的字段
function buildMusicIdeaSchema() {
  return {
    type: "object",
    properties: {
      say: { type: "string", description: "简短的 DJ 问候/串场，1-2 句" },
      segue: { type: "string", description: "100-200字电台口播推荐语，描写情绪与氛围，不出现歌名" },
      mood: { type: "string", description: "从对话与场景推断出的核心心情标签，如 平静/雀跃/思念/专注" },
      ideas: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "原创歌曲名" },
            style: { type: "string", description: "风格/情绪/场景描述，逗号分隔，喂给音乐生成模型，<=200字" },
            lyrics: { type: "string", description: "歌词，用 \\n 分行，可用 [verse]/[chorus] 等结构标签；纯音乐留空" },
            instrumental: { type: "boolean", description: "是否纯音乐（无人声）" },
          },
          required: ["title", "style"],
        },
      },
      memory: {
        type: "array",
        items: {
          type: "object",
          properties: { type: { type: "string" }, text: { type: "string" } },
          required: ["type", "text"],
        },
      },
    },
    required: ["say", "segue", "mood", "ideas"],
  };
}

// 构造"生成原创音乐创意"的 prompt：融合心情/时间/氛围 + 用户偏好画像
function buildMusicIdeaPrompt(input) {
  const dj = String((input && input.djName) || "Claudefm").replace(/\r|\n/g, " ").trim().slice(0, 24) || "Claudefm";
  const lang = (input && input.lang) || "zh";
  const isEn = lang === "en";
  const scene = String((input && input.scene) || "").trim();
  const mood = String((input && input.mood) || "").trim();
  const count = Math.max(1, Math.min(4, Number((input && input.count)) || 2));
  const profile = String((input && input.profileSummary) || "").trim();
  const likedTracks = Array.isArray(input && input.likedTracks) ? input.likedTracks : [];
  const dislikedTracks = Array.isArray(input && input.dislikedTracks) ? input.dislikedTracks : [];
  const recentTracks = Array.isArray(input && input.recentTracks) ? input.recentTracks : [];
  const recentCompletedTracks = Array.isArray(input && input.recentCompletedTracks) ? input.recentCompletedTracks : [];
  const recentSkippedTracks = Array.isArray(input && input.recentSkippedTracks) ? input.recentSkippedTracks : [];
  const feedbackSummary = String((input && input.feedbackSummary) || "").trim();
  const memMd = readMusicMemoryFile();
  const empty = ht("host.empty", lang);

  const fmtTracks = (items, limit = 20) =>
    items
      .slice(0, limit)
      .map((t) => {
        const name = t && t.name ? String(t.name).trim() : "";
        const artist = t && t.artist ? String(t.artist).trim() : "";
        if (!name || !artist) return "";
        return `- ${name} - ${artist}`;
      })
      .filter(Boolean)
      .join("\n");

  const instructions = isEn
    ? [
        `You are ${dj}, a personal music DJ who CREATES original songs for the user instead of recommending existing ones.`,
        `Based on the user's taste profile, mood, time of day and atmosphere, design ${count} original song idea(s).`,
        "For each idea provide: a title, a style description (comma-separated moods/genres/scenes, fed to a music model), and lyrics (use \\n between lines, structure tags like [verse]/[chorus] are supported). For instrumental pieces set instrumental=true and leave lyrics empty.",
        "Match the songs to the user's liked styles, avoid what they disliked, and fit the current mood/time/weather.",
        "Upweight artists/styles from completed tracks; downweight or avoid an artist whose songs were repeatedly skipped. Keep roughly 70% familiar picks and 30% light exploration.",
        "segue is a 100-200 word spoken radio intro about emotion & atmosphere, never mention titles.",
        "mood is a single core mood tag you infer from the conversation and scene.",
        "Output strict JSON per the schema.",
      ]
    : [
        `你是 ${dj}，一位为用户「原创创作」歌曲的私人 DJ——不是推荐已有歌曲，而是为 TA 量身生成新歌。`,
        `请结合用户的音乐偏好画像、当前心情、时间段与氛围，设计 ${count} 个原创歌曲创意。`,
        "每个创意包含：title（歌曲名）、style（风格/情绪/场景的逗号分隔描述，会喂给音乐生成模型，<=200字）、lyrics（歌词，用 \\n 分行，可用 [verse]/[chorus] 等结构标签）。若做纯音乐则 instrumental=true 且 lyrics 留空。",
        "创作要贴合用户喜欢的风格、规避其踩过的风格，并契合当前心情/时间/天气氛围。",
        "参考【完整播放过的歌曲】为同艺人/同风格加权；同一艺人有多首歌被很快跳过时，降低或避开该艺人。整体保持约 70% 贴合历史偏好、30% 适度探索。",
        "segue 是 100-200 字电台口播推荐语，描写情绪与氛围，绝不出现歌名。",
        "mood 是你从对话和场景中推断出的一个核心心情标签。",
        "严格按 schema 输出 JSON。",
      ];

  return [
    instructions.join("\n"),
    "",
    isEn ? "[Current Mood Hint]" : "【当前心情提示】",
    mood || (isEn ? "(infer from conversation and scene)" : "（请从对话与场景推断）"),
    "",
    isEn ? "[likedTracks (liked)]" : "【likedTracks（赞）】",
    fmtTracks(likedTracks) || empty,
    "",
    isEn ? "[dislikedTracks (disliked)]" : "【dislikedTracks（踩）】",
    fmtTracks(dislikedTracks) || empty,
    "",
    isEn ? "[Recently Played Tracks]" : "【最近播放歌曲】",
    fmtTracks(recentTracks) || empty,
    "",
    isEn ? "[Completed Tracks]" : "【完整播放过的歌曲】",
    fmtTracks(recentCompletedTracks) || empty,
    "",
    isEn ? "[Skipped Tracks]" : "【很快跳过的歌曲】",
    fmtTracks(recentSkippedTracks) || empty,
    "",
    isEn ? "[Playback Feedback Summary]" : "【播放反馈摘要】",
    feedbackSummary || empty,
    "",
    isEn ? "[Memory File (music.md summary)]" : "【历史记忆文件（music.md 摘要）】",
    (memMd || "").trim() || empty,
    "",
    isEn ? "[Profile Summary]" : "【画像摘要】",
    profile || empty,
    "",
    isEn ? "[Scene Info]" : "【场景信息】",
    scene || empty,
    "",
    isEn ? "[User Message]" : "【用户消息】",
    String((input && input.text) || "") || empty,
  ].join("\n");
}

// 通过 local CLI 或 cloud MiMo 生成音乐创意（复用现有 AI 通道）
async function runMusicIdea(prompt, schema, lang, preferences) {
  const aiProvider = (preferences && preferences.aiProvider) || "local";
  if (aiProvider === "cloud") {
    // 复用 MiMo 云端 chat，但走通用 JSON 解析（非 DJ 校验）
    const config = loadTtsConfig();
    if (!config || !config.apiKey) return { ok: false, error: ht("host.error.cloudUnavailable", lang) };
    const endpoint = config.endpoint || "https://api.xiaomimimo.com/v1/chat/completions";
    const sys = lang === "en"
      ? "You are a creative music producer. Always output valid JSON per the requested schema."
      : "你是一位富有创意的音乐制作人。请严格按要求的 JSON schema 输出。";
    const messages = [
      { role: "system", content: sys + "\nJSON schema: " + JSON.stringify(schema) },
      { role: "user", content: prompt },
    ];
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-key": config.apiKey },
        body: JSON.stringify({ model: "mimo-v2.5-pro", messages, temperature: 0.85 }),
        signal: AbortSignal.timeout(60000),
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        return { ok: false, error: `MiMo API error ${resp.status}: ${errText.slice(0, 200)}` };
      }
      const result = await resp.json();
      const raw = result && result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content;
      const parsed = extractJsonFromText(String(raw || ""));
      if (!parsed) return { ok: false, error: "music idea response was not valid JSON" };
      return { ok: true, result: parsed };
    } catch (e) {
      return { ok: false, error: `music idea request failed: ${e.message || e}` };
    }
  }
  // local：走 Claude CLI（复用 runClaudeWithRetry）
  const detection = detectLocalAiTools();
  const resolved = resolveLocalAiTool(preferences || {}, detection);
  if (!resolved.tool) return { ok: false, error: ht("host.error.noLocalAiTool", lang) };
  return await runWithLocalAiTool(resolved.tool, prompt, schema);
}

async function mimoTtsSynthesize(text, config, format = "mp3") {
  let s = String(text || "").trim();
  if (!s) return { ok: false, error: "empty text" };
  if (s.length > 2000) s = s.slice(0, 2000);

  const endpoint = config.endpoint || "https://api.xiaomimimo.com/v1/chat/completions";
  const style = config.style || "温柔亲切的电台DJ风格，语速适中，带有感染力";

  const messages = [
    { role: "user", content: style },
    { role: "assistant", content: s },
  ];

  const body = JSON.stringify({
    model: config.model || "mimo-v2.5-tts",
    messages,
    audio: {
      format,
      voice: config.voice || "冰糖",
    },
  });

  console.error(`[mimo] tts request: endpoint=${endpoint}, voice=${config.voice}, text=${s.slice(0, 40)}...`);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": config.apiKey,
      },
      body,
      signal: AbortSignal.timeout(30000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return { ok: false, error: `mimo http ${resp.status}: ${errText.slice(0, 200)}` };
    }

    const result = await resp.json();
    const audioData = result?.choices?.[0]?.message?.audio?.data;
    if (!audioData) {
      return { ok: false, error: "mimo returned no audio data" };
    }

    console.error(`[mimo] tts success: audio base64 length=${audioData.length}`);
    return { ok: true, audio: { mime: format === "wav" ? "audio/wav" : "audio/mpeg", base64: audioData } };
  } catch (e) {
    return { ok: false, error: `mimo request failed: ${e.message || e}` };
  }
}

// Podcast-specific script generation (bypasses DJ system prompt and validateMimoResult)
async function runPodcastScript(prompt, lang) {
  const config = loadTtsConfig();
  if (!config || !config.apiKey) {
    return { ok: false, error: "cloud unavailable" };
  }

  const endpoint = config.endpoint || "https://api.xiaomimimo.com/v1/chat/completions";
  const isEn = lang === "en";
  const systemPrompt = isEn
    ? "You are a professional podcast script editor. Extract core viewpoints from documents and rewrite them into engaging solo monologue scripts. Always output valid JSON as requested."
    : "你是一个专业的播客脚本编辑，擅长提炼技术文档的核心观点并改编成适合语音播报的口语化独白脚本。请严格按照用户要求输出JSON格式。";

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: prompt },
  ];

  const body = JSON.stringify({ model: "mimo-v2.5-pro", messages, temperature: 0.7 });

  console.error(`[podcast] script request: endpoint=${endpoint}, text=${prompt.slice(0, 60)}...`);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": config.apiKey },
      body,
      signal: AbortSignal.timeout(120000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return { ok: false, error: `MiMo API error ${resp.status}: ${errText.slice(0, 200)}` };
    }

    const result = await resp.json();
    const raw = result?.choices?.[0]?.message?.content;
    if (!raw) return { ok: false, error: "MiMo returned empty response" };

    console.error(`[podcast] script response: ${raw.length} chars`);

    // Extract JSON from response
    let parsed = null;
    try { parsed = JSON.parse(raw.trim()); } catch {}
    if (!parsed) {
      const fenced = raw.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
      if (fenced?.[1]) { try { parsed = JSON.parse(fenced[1].trim()); } catch {} }
    }
    if (!parsed) {
      const start = raw.indexOf("{");
      if (start >= 0) {
        let depth = 0;
        for (let i = start; i < raw.length; i++) {
          if (raw[i] === "{") depth++;
          else if (raw[i] === "}") {
            depth--;
            if (depth === 0) { try { parsed = JSON.parse(raw.slice(start, i + 1)); } catch {} break; }
          }
        }
      }
    }

    if (!parsed) return { ok: false, error: "failed to parse podcast script JSON" };
    return { ok: true, result: parsed };
  } catch (e) {
    return { ok: false, error: `podcast script request failed: ${e.message || e}` };
  }
}

async function runMiMoChat(prompt, schema, lang) {
  const config = loadChatConfig();
  if (!config || !config.apiKey) {
    return { ok: false, error: ht("host.error.cloudUnavailable", lang) };
  }

  const model = config.model;
  const endpoint = config.endpoint || "https://api.xiaomimimo.com/v1/chat/completions";

  const isEn = lang === "en";
  const systemPrompt = [
    ht("host.mimo.systemPrompt", lang),
    "JSON schema: {",
    '  "say": "' + (isEn ? "string (required, brief DJ greeting, 1-2 sentences max, do NOT put recommendation text here)" : "string（必须，简短DJ问候语，最多1-2句，不要在这里写推荐内容）") + '",',
    '  "confirmRecommend": "boolean (' + (isEn ? "optional" : "可选") + ')",',
    '  "confirmQuestion": "' + (isEn ? "string (optional, confirmation question)" : "string（可选，确认提问）") + '",',
    '  "play": [{"name":"string","artist":"string","album":"string?","query":"string?","provider":"string?"}] (' + (isEn ? "3-5 songs" : "3-5首歌") + '),',
    '  "segue": "string (' + (isEn ? "required, 100-200 word spoken DJ recommendation, describe music through emotion & atmosphere, NO song/artist names, this is the ONLY place for recommendation content" : "必须，100-200字电台主播口播推荐语，以情感氛围描写音乐，不提及歌名/歌手名，推荐内容只写在这里") + ')",',
    '  "memory": [{"type":"string","text":"string"}] (' + (isEn ? "1-3 preference memories" : "1-3条偏好记忆") + ')',
    "}",
    ht("host.mimo.requiredFields", lang),
  ].join("\n");

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: prompt },
  ];

  const body = JSON.stringify({ model, messages, temperature: 0.7 });

  console.error(`[mimo] chat request: endpoint=${endpoint}, model=${model}, text=${prompt.slice(0, 60)}...`);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": config.apiKey,
      },
      body,
      signal: AbortSignal.timeout(60000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return { ok: false, error: `MiMo API error ${resp.status}: ${errText.slice(0, 200)}` };
    }

    const result = await resp.json();
    const raw = result?.choices?.[0]?.message?.content;
    if (!raw) {
      return { ok: false, error: "MiMo returned empty response" };
    }

    console.error(`[mimo] chat raw response: ${raw.slice(0, 200)}...`);
    const parsed = extractJsonFromText(raw);
    if (!parsed) {
      return { ok: false, error: "MiMo response was not valid JSON", rawResponse: raw.slice(0, 500) };
    }

    const structured = validateMimoResult(parsed, lang);
    console.error(`[mimo] chat success: say=${structured.say.slice(0, 40)}, play=${structured.play.length}`);
    return { ok: true, result: structured };
  } catch (e) {
    return { ok: false, error: `MiMo chat request failed: ${e.message || e}` };
  }
}

function getTtsCachePath(text) {
  const folders = ensureCacheFolders();
  return path.join(folders.tts, `${sha1Hex(text)}.mp3`);
}

function cacheTtsAudio(text, audioB64) {
  const p = getTtsCachePath(text);
  try {
    const buf = Buffer.from(audioB64, "base64");
    if (buf.length > 4 * 1024 * 1024) return { ok: false, error: "audio too large" };
    fs.writeFileSync(p, buf);
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function getCachedTts(text) {
  const p = getTtsCachePath(text);
  if (!fs.existsSync(p)) return { ok: true, hit: false };
  try {
    const size = fs.statSync(p).size;
    if (size <= 0 || size > 700 * 1024) return { ok: true, hit: false };
    const buf = fs.readFileSync(p);
    const b64 = buf.toString("base64");
    // Detect format: WAV starts with "RIFF", MP3 starts with "ID3" or sync word 0xFF
    const isWav = buf.length > 4 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46;
    const mime = isWav ? "audio/wav" : "audio/mpeg";
    return { ok: true, hit: true, audio: { mime, base64: b64 }, path: p };
  } catch {
    return { ok: true, hit: false };
  }
}

function audioToDataUrl(audio) {
  const b64 = audio && audio.base64 ? String(audio.base64) : "";
  if (!b64) return "";
  const mime = audio?.mime || "audio/mpeg";
  return `data:${mime};base64,${b64}`;
}

let mediaServerPort = 0;
let mediaServerStarting = null;

function ensureMediaServer() {
  if (mediaServerPort) return Promise.resolve(mediaServerPort);
  if (mediaServerStarting) return mediaServerStarting;
  mediaServerStarting = new Promise((resolve) => {
    try {
      const server = http.createServer((req, res) => {
        const url = new URL(req.url, `http://127.0.0.1`);
        const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };
        if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders); res.end(); return; }

        if (url.pathname.startsWith("/tts/")) {
          const rawId = url.pathname.replace(/^\/tts\//, "");
          const hash = rawId.replace(/[^a-z0-9_]/gi, "");
          if (!hash) { res.writeHead(404); res.end(); return; }
          const folders = ensureCacheFolders();
          let filePath = path.join(folders.tts, `${hash}.mp3`);
          if (!fs.existsSync(filePath)) filePath = path.join(folders.tts, `${hash}.wav`);
          if (!fs.existsSync(filePath)) { res.writeHead(404); res.end(); return; }
          try {
            const buf = fs.readFileSync(filePath);
            const isWav = buf.length > 4 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46;
            res.writeHead(200, { ...corsHeaders, "Content-Type": isWav ? "audio/wav" : "audio/mpeg", "Content-Length": buf.length });
            res.end(buf);
          } catch { res.writeHead(500); res.end(); }
          return;
        }

        if (url.pathname.startsWith("/music/")) {
          const rawId = url.pathname.replace(/^\/music\//, "");
          const hash = rawId.replace(/[^a-z0-9_]/gi, "");
          if (!hash) { res.writeHead(404); res.end(); return; }
          const folders = ensureCacheFolders();
          let filePath = path.join(folders.music, `${hash}.mp3`);
          if (!fs.existsSync(filePath)) filePath = path.join(folders.music, `${hash}.wav`);
          if (!fs.existsSync(filePath)) { res.writeHead(404); res.end(); return; }
          try {
            const stat = fs.statSync(filePath);
            const buf = fs.readFileSync(filePath);
            const isWav = buf.length > 4 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46;
            // Support HTTP Range so <audio> can seek in generated tracks
            const range = req.headers.range;
            const contentType = isWav ? "audio/wav" : "audio/mpeg";
            if (range) {
              const m = /bytes=(\d*)-(\d*)/.exec(range);
              const start = m && m[1] ? parseInt(m[1], 10) : 0;
              const end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
              if (start >= stat.size || end >= stat.size) { res.writeHead(416, { ...corsHeaders, "Content-Range": `bytes */${stat.size}` }); res.end(); return; }
              const chunk = buf.slice(start, end + 1);
              res.writeHead(206, { ...corsHeaders, "Content-Type": contentType, "Content-Length": chunk.length, "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Accept-Ranges": "bytes" });
              res.end(chunk);
            } else {
              res.writeHead(200, { ...corsHeaders, "Content-Type": contentType, "Content-Length": buf.length, "Accept-Ranges": "bytes" });
              res.end(buf);
            }
          } catch { res.writeHead(500); res.end(); }
          return;
        }

        if (url.pathname.startsWith("/cover/")) {
          const id = url.pathname.replace(/^\/cover\//, "").replace(/[^a-f0-9]/gi, "");
          if (!id) { res.writeHead(404); res.end(); return; }
          const folders = ensureCacheFolders();
          const files = fs.readdirSync(folders.covers).filter((f) => f.startsWith(id));
          const coverFile = files[0];
          if (!coverFile) { res.writeHead(404); res.end(); return; }
          const filePath = path.join(folders.covers, coverFile);
          try {
            const buf = fs.readFileSync(filePath);
            const ext = coverFile.split(".").pop().toLowerCase();
            const ct = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
            res.writeHead(200, { ...corsHeaders, "Content-Type": ct, "Content-Length": buf.length, "Cache-Control": "public, max-age=86400" });
            res.end(buf);
          } catch { res.writeHead(500); res.end(); }
          return;
        }

        res.writeHead(404); res.end();
      });
      server.listen(0, "127.0.0.1", () => {
        mediaServerPort = server.address().port;
        console.error(`[media] server listening on 127.0.0.1:${mediaServerPort}`);
        resolve(mediaServerPort);
      });
    } catch (e) {
      console.error(`[media] failed to start server: ${e.message}`);
      mediaServerStarting = null;
      resolve(0);
    }
  });
  return mediaServerStarting;
}

async function getMediaServerUrl(path) {
  const port = await ensureMediaServer();
  if (!port) return "";
  return `http://127.0.0.1:${port}${path}`;
}

function normalizeTrackKey(name, artist) {
  const strip = (v) =>
    String(v || "")
      .toLowerCase()
      .trim()
      .replace(/[\s\-_–—·•、，,。.!！?？'"“”"‘’()（）【】[\]{}<>《》:：;；/\\|]+/g, "");
  return `${strip(name)}|${strip(artist)}`;
}

function guessCoverExt(contentType, url) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("png")) return ".png";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  const u = String(url || "").toLowerCase();
  for (const ext of [".jpg", ".jpeg", ".png", ".webp", ".gif"]) {
    if (u.endsWith(ext)) return ext === ".jpeg" ? ".jpg" : ext;
  }
  return ".jpg";
}

async function downloadCoverToPath(url, outPath, timeoutMs = 8000) {
  const u = String(url || "").trim();
  if (!u || !(u.startsWith("http://") || u.startsWith("https://"))) return { ok: false, error: "invalid cover url" };
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    const resp = await fetch(u, { headers: { "user-agent": "ClaudefmHost/1.0" }, signal: controller.signal });
    clearTimeout(t);
    if (!resp.ok) return { ok: false, error: `http ${resp.status}` };
    const buf = Buffer.from(await resp.arrayBuffer());
    if (!buf.length) return { ok: false, error: "empty cover data" };
    if (buf.length > 900 * 1024) return { ok: false, error: "cover too large" };
    const ct = resp.headers.get("content-type") || "";
    const ext = guessCoverExt(ct, u);
    const finalPath = outPath.endsWith(ext) ? outPath : `${path.parse(outPath).name}${ext}`;
    const finalAbs = path.isAbsolute(finalPath) ? finalPath : path.join(path.dirname(outPath), finalPath);
    fs.writeFileSync(finalAbs, buf);
    return { ok: true, path: finalAbs, contentType: ct };
  } catch (e) {
    const message = e && e.message ? String(e.message) : String(e);
    return { ok: false, error: message };
  }
}

function fileToDataUrl(p, contentTypeHint = "") {
  try {
    if (!fs.existsSync(p)) return "";
    const stat = fs.statSync(p);
    if (!stat.isFile()) return "";
    if (stat.size <= 0 || stat.size > 700 * 1024) return "";
    const buf = fs.readFileSync(p);
    const b64 = buf.toString("base64");
    let ct = String(contentTypeHint || "").trim().toLowerCase();
    if (!ct) {
      const lower = String(p).toLowerCase();
      if (lower.endsWith(".png")) ct = "image/png";
      else if (lower.endsWith(".webp")) ct = "image/webp";
      else if (lower.endsWith(".gif")) ct = "image/gif";
      else ct = "image/jpeg";
    }
    return `data:${ct};base64,${b64}`;
  } catch {
    return "";
  }
}

async function cacheTrackEntry(track, resolved) {
  const name = track && track.name ? String(track.name).trim() : "";
  const artist = track && track.artist ? String(track.artist).trim() : "";
  if (!name || !artist) return { ok: false, error: "missing name/artist" };
  const streamUrl = resolved && resolved.streamUrl ? String(resolved.streamUrl).trim() : "";
  if (!streamUrl) return { ok: false, error: "missing streamUrl" };
  if (!streamUrl.startsWith("http://localhost:3001/audio/proxy?")) {
    return { ok: false, error: "only MusicDL stream URLs can be cached" };
  }

  const cover = resolved && resolved.cover ? String(resolved.cover).trim() : "";
  const durationMs = resolved && resolved.durationMs ? Number(resolved.durationMs) : 0;
  const folders = ensureCacheFolders();
  const key = normalizeTrackKey(name, artist);
  const id = sha1Hex(key);
  const indexPath = path.join(folders.base, "index.json");
  const metaPath = path.join(folders.tracks, `${id}.json`);

  const index = safeJsonLoad(indexPath);
  const nextIndex = index && typeof index === "object" ? index : {};
  const existing = safeJsonLoad(metaPath);

  const entry = {
    name,
    artist,
    key,
    id,
    provider: "musicdl",
    streamUrl,
    cover,
    durationMs: Number.isFinite(durationMs) ? Math.floor(durationMs) : 0,
    updatedAt: new Date().toISOString().slice(0, 19),
    coverPath: existing && existing.coverPath ? String(existing.coverPath) : "",
    coverContentType: existing && existing.coverContentType ? String(existing.coverContentType) : "",
  };

  if (cover && !entry.coverPath) {
    const coverOut = path.join(folders.covers, `${id}.img`);
    const dl = await downloadCoverToPath(cover, coverOut, 6000);
    if (dl.ok) {
      entry.coverPath = dl.path || "";
      entry.coverContentType = dl.contentType || "";
    }
  }

  safeJsonWrite(metaPath, entry);
  nextIndex[key] = { id, metaPath, updatedAt: entry.updatedAt };
  safeJsonWrite(indexPath, nextIndex);
  return { ok: true, key, id, metaPath, coverPath: entry.coverPath || "" };
}

function getCachedTrackEntry(track) {
  const name = track && track.name ? String(track.name).trim() : "";
  const artist = track && track.artist ? String(track.artist).trim() : "";
  if (!name || !artist) return { ok: true, hit: false };
  const key = normalizeTrackKey(name, artist);
  const folders = ensureCacheFolders();
  const indexPath = path.join(folders.base, "index.json");
  const index = safeJsonLoad(indexPath);
  if (!index || typeof index !== "object") return { ok: true, hit: false };
  const ref = index[key];
  if (!ref || typeof ref !== "object") return { ok: true, hit: false };
  const meta = safeJsonLoad(ref.metaPath || "");
  if (!meta || typeof meta !== "object") return { ok: true, hit: false };
  const coverDataUrl = meta.coverPath ? fileToDataUrl(String(meta.coverPath), String(meta.coverContentType || "")) : "";
  return {
    ok: true,
    hit: true,
    resolved: {
      provider: meta.provider || "musicdl",
      track: { name: meta.name || "", artist: meta.artist || "" },
      streamUrl: meta.streamUrl || "",
      cover: coverDataUrl || meta.cover || "",
      durationMs: meta.durationMs || 0,
      cacheHit: true,
    },
  };
}

function invalidateCacheEntry(track) {
  const name = track && track.name ? String(track.name).trim() : "";
  const artist = track && track.artist ? String(track.artist).trim() : "";
  if (!name || !artist) return { ok: false, error: "missing name/artist" };
  const key = normalizeTrackKey(name, artist);
  const folders = ensureCacheFolders();
  const indexPath = path.join(folders.base, "index.json");
  const index = safeJsonLoad(indexPath);
  if (!index || typeof index !== "object") return { ok: true, removed: false };
  const ref = index[key];
  if (!ref) return { ok: true, removed: false };
  try {
    const metaPath = ref.metaPath || path.join(folders.tracks, `${ref.id}.json`);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
  } catch {}
  delete index[key];
  safeJsonWrite(indexPath, index);
  return { ok: true, removed: true };
}

async function getCachedCoverUrls(tracks) {
  const folders = ensureCacheFolders();
  const result = {};
  const port = mediaServerPort || (await ensureMediaServer());
  if (!port) return { ok: false, error: "media server not running" };

  const indexPath = path.join(folders.base, "index.json");
  const index = safeJsonLoad(indexPath);
  const coverFiles = new Set(fs.readdirSync(folders.covers));

  for (const t of tracks) {
    const name = t?.name ? String(t.name).trim() : "";
    const artist = t?.artist ? String(t.artist).trim() : "";
    if (!name || !artist) continue;
    const key = normalizeTrackKey(name, artist);
    const id = sha1Hex(key);

    if (index && typeof index === "object" && index[key]) {
      const ref = index[key];
      const meta = ref.metaPath ? safeJsonLoad(ref.metaPath) : null;
      if (meta?.coverPath && fs.existsSync(String(meta.coverPath))) {
        result[key] = `http://127.0.0.1:${port}/cover/${id}`;
        continue;
      }
    }

    const match = [...coverFiles].find((f) => f.startsWith(id));
    if (match) {
      result[key] = `http://127.0.0.1:${port}/cover/${id}`;
    }
  }
  return { ok: true, covers: result };
}

async function runLimited(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  let cursor = 0;
  async function run() {
    while (cursor < list.length) {
      const index = cursor++;
      results[index] = await worker(list[index], index);
    }
  }
  const workers = Math.min(Math.max(1, limit), list.length);
  await Promise.all(Array.from({ length: workers }, run));
  return results;
}

async function cleanupExpiredCache() {
  const folders = ensureCacheFolders();
  const indexPath = path.join(folders.base, "index.json");
  const index = safeJsonLoad(indexPath);
  const entries = index && typeof index === "object" ? Object.entries(index) : [];
  const validIds = new Set();
  let cleaned = 0;

  for (const [key, ref] of entries) {
    const metaPath = ref?.metaPath || path.join(folders.tracks, `${ref?.id}.json`);
    const meta = safeJsonLoad(metaPath);
    const streamUrl = String(meta?.streamUrl || "").trim();
    const valid = meta
      && String(meta.provider || "") === "musicdl"
      && streamUrl.startsWith("http://localhost:3001/audio/proxy?");
    if (!valid) {
      try { if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath); } catch {}
      delete index[key];
      cleaned++;
      continue;
    }
    validIds.add(String(ref.id || ""));
  }

  try {
    for (const file of fs.readdirSync(folders.tracks)) {
      if (!file.endsWith(".json")) continue;
      const id = file.replace(/\.json$/, "");
      if (validIds.has(id)) continue;
      try { fs.unlinkSync(path.join(folders.tracks, file)); } catch {}
      cleaned++;
    }
    for (const file of fs.readdirSync(folders.covers)) {
      const id = file.replace(/\.[^.]+$/, "");
      if (validIds.has(id)) continue;
      try { fs.unlinkSync(path.join(folders.covers, file)); } catch {}
      cleaned++;
    }
    safeJsonWrite(indexPath, index);
  } catch {}
  return { ok: true, cleaned };
}

async function cleanupExpiredCacheLegacy() {
  const folders = ensureCacheFolders();
  const indexPath = path.join(folders.base, "index.json");
  const index = safeJsonLoad(indexPath);
  if (!index || typeof index !== "object") return { ok: true, cleaned: 0 };

  const entries = Object.entries(index);
  const port = mediaServerPort || (await ensureMediaServer());

  const invalidFlags = await runLimited(entries, 6, async ([key, ref]) => {
    if (!ref || typeof ref !== "object") return true;
    const metaPath = ref.metaPath || path.join(folders.tracks, `${ref.id}.json`);
    const meta = safeJsonLoad(metaPath);
    if (!meta) return true;
    const streamUrl = String(meta.streamUrl || "").trim();
    if (!streamUrl) return true;
    if (String(meta.provider || "") !== "musicdl") return true;
    if (!streamUrl.startsWith("http://localhost:3001/audio/proxy?")) return true;

    try {
      const url = new URL(streamUrl);
      if (url.pathname.startsWith("/tts/")) {
        const hash = path.basename(url.pathname);
        return !fs.existsSync(path.join(folders.tts, `${hash}.mp3`)) && !fs.existsSync(path.join(folders.tts, `${hash}.wav`));
      }
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
        if (url.pathname.startsWith("/music/")) {
          const id = path.basename(url.pathname);
          const localPath = path.join(folders.music, id);
          return !port || !fs.existsSync(localPath) || fs.statSync(localPath).size <= 0;
        }
        if (!url.pathname.startsWith("/audio/proxy")) return true;
      }
    } catch {
      return true;
    }

    if (!/^https?:\/\//i.test(streamUrl)) return true;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const resp = await fetch(streamUrl, { headers: { Range: "bytes=0-31" }, signal: controller.signal });
      clearTimeout(timer);
      const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
      const invalid = !resp.ok || (!contentType.includes("audio") && !contentType.includes("octet-stream"));
      await resp.body?.cancel();
      return invalid;
    } catch {
      return true;
    }
  });

  let cleaned = 0;
  entries.forEach(([key, ref], entryIndex) => {
    if (!invalidFlags[entryIndex]) return;
    const metaPath = ref?.metaPath || path.join(folders.tracks, `${ref?.id}.json`);
    try {
      if (metaPath && fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {}
    delete index[key];
    cleaned++;
  });
  if (cleaned > 0) safeJsonWrite(indexPath, index);
  return { ok: true, cleaned };
}

async function fetchJson(url, options) {
  const resp = await fetch(url, options);
  if (!resp.ok) throw new Error(`http ${resp.status}`);
  return await resp.json();
}

function normalizeLyricsText(text, maxChars = 2200) {
  let s = String(text || "").trim();
  if (!s) return "";
  s = s.replace(/\r\n|\r/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  if (maxChars && s.length > maxChars) s = s.slice(0, maxChars).trimEnd();
  return s;
}

async function fetchLyricsLrclib(trackName, artistName) {
  const name = String(trackName || "").trim();
  const artist = String(artistName || "").trim();
  if (!name || !artist) return "";
  const url = `https://lrclib.net/api/get?track_name=${encodeURIComponent(name)}&artist_name=${encodeURIComponent(artist)}`;
  try {
    const payload = await fetchJson(url, { headers: { accept: "application/json", "User-Agent": "ClaudefmHost/1.0" } });
    if (!payload || typeof payload !== "object") return "";
    const lyrics = payload.plainLyrics || payload.syncedLyrics || "";
    return normalizeLyricsText(lyrics, 2200);
  } catch {
    return "";
  }
}

async function fetchLyricsLyricsOvh(trackName, artistName) {
  const name = String(trackName || "").trim();
  const artist = String(artistName || "").trim();
  if (!name || !artist) return "";
  const url = `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(name)}`;
  try {
    const payload = await fetchJson(url, { headers: { accept: "application/json", "User-Agent": "ClaudefmHost/1.0" } });
    if (!payload || typeof payload !== "object") return "";
    return normalizeLyricsText(payload.lyrics || "", 2200);
  } catch {
    return "";
  }
}

async function fetchLyricsForTrack(track) {
  const name = track && typeof track === "object" ? String(track.name || "").trim() : "";
  const artist = track && typeof track === "object" ? String(track.artist || "").trim() : "";
  if (!name || !artist) return "";
  const a = await fetchLyricsLrclib(name, artist);
  if (a) return a;
  return await fetchLyricsLyricsOvh(name, artist);
}

function buildLyricInterludePrompt(input, tracksWithLyrics) {
  const djRaw = input && typeof input === "object" ? input.djName ?? "Claudefm" : "Claudefm";
  const dj = String(djRaw).replace(/\r|\n/g, " ").trim().slice(0, 24) || "Claudefm";
  const profile = input && typeof input === "object" ? String(input.profileSummary || "") : "";
  const lang = input && typeof input === "object" ? (input.lang || "zh") : "zh";
  const isEn = lang === "en";

  const blocks = [];
  tracksWithLyrics.forEach((t, i) => {
    const name = String(t?.name || "").trim();
    const artist = String(t?.artist || "").trim();
    const lyrics = normalizeLyricsText(t?.lyrics || "", 1200);
    if (!name || !artist || !lyrics) return;
    blocks.push(`### ${i + 1}. ${name} - ${artist}\n${lyrics}`);
  });

  const instructions = [
    ht("host.interlude.role", lang, {0: dj}),
    ht("host.interlude.task", lang),
    isEn ? "Requirements:" : "要求：",
    `- ${ht("host.interlude.req1", lang)}`,
    `- ${ht("host.interlude.req2", lang)}`,
    `- ${ht("host.interlude.req3", lang)}`,
    `- ${ht("host.interlude.req4", lang)}`,
    `- ${ht("host.interlude.req5", lang)}`
  ];

  const empty = ht("host.empty", lang);

  return [
    instructions.join("\n"),
    "",
    isEn ? "[Profile Summary]" : "【画像摘要】",
    profile || empty,
    "",
    isEn ? "[Lyrics This Segment]" : "【本段歌词】",
    blocks.length ? blocks.join("\n\n") : empty
  ].join("\n");
}

function weatherCodeToZh(code) {
  return weatherCodeToLabel(code, "zh");
}

function getTimeSegment(date = new Date()) {
  return getLangTimeSegment(date, "zh");
}

function readMusicMemoryFile(maxChars = 6000) {
  try {
    const filePath = getMusicFilePath();
    if (!fs.existsSync(filePath)) return "";
    const content = String(fs.readFileSync(filePath, "utf8") || "").trim();
    if (!content) return "";
    return content.slice(-maxChars);
  } catch {
    return "";
  }
}

async function getLocationName(latitude, longitude) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(String(latitude))}&lon=${encodeURIComponent(String(longitude))}`;
    const data = await fetchJson(url, { headers: { "User-Agent": "Claudefm/0.0.1" } });
    const address = data && data.address ? data.address : null;
    if (address && typeof address === "object") {
      for (const key of ["city", "town", "village", "municipality", "county", "state"]) {
        const v = address[key];
        if (v) return String(v);
      }
    }
    return data && data.name ? String(data.name) : "";
  } catch {
    return "";
  }
}

async function getWeather(latitude, longitude) {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(latitude))}&longitude=${encodeURIComponent(String(longitude))}&current_weather=true&timezone=auto`;
    const data = await fetchJson(url, { headers: { "User-Agent": "Claudefm/0.0.1" } });
    const cw = data && data.current_weather ? data.current_weather : null;
    if (!cw || typeof cw !== "object") return null;
    return { temperature: cw.temperature, windspeed: cw.windspeed, weathercode: cw.weathercode };
  } catch {
    return null;
  }
}

async function buildWelcomeScene(latitude, longitude, profileSummary, lang) {
  const isEn = lang === "en";
  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, "0");
  const dateStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const timeSeg = getLangTimeSegment(now, lang);
  const pieces = [ht("host.scene.date", lang, {0: dateStr, 1: timeSeg})];

  const lat = Number(latitude);
  const lon = Number(longitude);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);

  let location = "";
  let weather = null;
  if (hasCoords) {
    location = await getLocationName(lat, lon);
    weather = await getWeather(lat, lon);
  }

  const empty = ht("host.empty", lang);

  if (location) pieces.push(ht("host.scene.location", lang, {0: location}));
  if (weather) {
    const desc = weatherCodeToLabel(weather.weathercode, lang);
    const t = weather.temperature;
    const w = weather.windspeed;
    let wx = isEn ? "weather info" : "天气信息";
    if (desc && Number.isFinite(Number(t))) wx = `${desc}, ${t}℃`;
    else if (desc) wx = desc;
    else if (Number.isFinite(Number(t))) wx = `${t}℃`;
    if (Number.isFinite(Number(w))) wx = isEn ? ht("host.weather.wind", lang, {0: wx, 1: w}) : `${wx}，风速 ${w}`;
    pieces.push(ht("host.scene.weather", lang, {0: wx}));
  }

  const memFile = readMusicMemoryFile();
  const lines = [];
  lines.push(pieces.join(isEn ? "; " : "；"));
  lines.push("");
  lines.push(isEn ? "[History Memory (profileSummary)]" : "【历史记忆（profileSummary）】");
  lines.push(String(profileSummary || "").trim() || empty);
  if (memFile) {
    lines.push("");
    lines.push(isEn ? "[History Memory File (music.md summary)]" : "【历史记忆文件（music.md 摘要）】");
    lines.push(memFile);
  }
  return lines.join("\n").trim();
}

function appendDailyConversation(input) {
  const folder = getClaudefmFolder();
  fs.mkdirSync(folder, { recursive: true });
  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, "0");
  const dateKey = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const timeStr = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
  const filePath = path.join(folder, `${dateKey}_music_memory.md`);

  const kind = input && input.kind ? String(input.kind) : "chat";
  const userText = input && input.userText ? String(input.userText).trim() : "";
  const result = input && input.result && typeof input.result === "object" ? input.result : {};
  const say = result.say ? String(result.say).trim() : "";
  const reason = result.reason ? String(result.reason).trim() : "";
  const assistantText = [say, reason].filter(Boolean).join("\n\n") || "(空)";

  const tracks = [];
  if (Array.isArray(result.play)) {
    for (const t of result.play) {
      if (!t || typeof t !== "object") continue;
      const name = t.name ? String(t.name).trim() : "";
      const artist = t.artist ? String(t.artist).trim() : "";
      const title = [name, artist].filter(Boolean).join(" - ").trim();
      tracks.push(title || "未知歌曲");
    }
  }

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `# ${dateKey} Music Memory\n\n`, "utf8");
  }

  const lines = [];
  lines.push(`## ${timeStr}`);
  lines.push(`- type: ${kind}`);
  if (userText) {
    lines.push("", "### user", userText);
  }
  lines.push("", "### assistant", assistantText);
  if (tracks.length) {
    lines.push("", "### playlist");
    tracks.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
  }
  lines.push("");

  fs.appendFileSync(filePath, lines.join("\n"), "utf8");
  return { ok: true, path: filePath };
}

function readMemoryFile() {
  const filePath = getMusicFilePath();
  if (!fs.existsSync(filePath)) {
    return { ok: false, error: `file not found: ${filePath}` };
  }
  const content = String(fs.readFileSync(filePath, "utf8") || "");
  const maxChars = 20000;
  const sliced = content.length > maxChars ? content.slice(-maxChars) : content;
  return { ok: true, path: filePath, content: sliced };
}

function ensureListFile(lang) {
  const folder = getClaudefmFolder();
  const filePath = getListFilePath();
  if (fs.existsSync(filePath)) return { ok: true, path: filePath, created: false };
  fs.mkdirSync(folder, { recursive: true });
  const header = ht("host.list.header", lang) + "\n\n";
  fs.writeFileSync(filePath, header, "utf8");
  return { ok: true, path: filePath, created: true };
}

function readListFile() {
  const ensured = ensureListFile();
  if (!ensured.ok) return ensured;
  const filePath = ensured.path;
  const content = String(fs.readFileSync(filePath, "utf8") || "");
  const maxChars = 20000;
  const sliced = content.length > maxChars ? content.slice(0, maxChars) : content;
  return { ok: true, path: filePath, content: sliced, created: Boolean(ensured.created) };
}

function normalizeTrackKey(name, artist) {
  const n = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[\s\-_–—·•、，,。.!！?？'"“”"‘’()（）【】[\]{}<>《》:：;；/\\|]+/g, "");
  const a = String(artist || "")
    .trim()
    .toLowerCase()
    .replace(/[\s\-_–—·•、，,。.!！?？'"“”"‘’()（）【】[\]{}<>《》:：;；/\\|]+/g, "");
  return `${n}|${a}`;
}

function parseTracksLoose(text, maxTracks = 8000) {
  const tracks = [];
  const raw = String(text || "");
  if (!raw.trim()) return tracks;
  const lines = raw.split(/\r?\n/g);
  const patterns = [
    /^\s*-\s*(.+?)\s*[-–—]\s*(.+?)\s*$/u,
    /^\s*\d+[.、】【、)]\s*(.+?)\s*[-–—]\s*(.+?)\s*$/u,
    /^\s*[“”"](.+?)[“”"]\s*[-–—]\s*[“”"](.+?)[“”"]\s*$/u,
    /^\|\s*\d+\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/u,
    /^\s*([^,\t|]+?)\s*[,|\t]\s*([^,\t|]+?)\s*$/u
  ];
  for (const rawLine of lines) {
    const line = String(rawLine || "").trim();
    if (!line) continue;
    if (line.startsWith("#")) continue;
    let hit = null;
    for (const re of patterns) {
      const m = line.match(re);
      if (!m) continue;
      const name = String(m[1] || "").trim();
      const artist = String(m[2] || "").trim();
      if (!name || !artist) continue;
      if (["歌曲", "歌手", "name", "artist", "title"].includes(name)) continue;
      hit = { name, artist };
      break;
    }
    if (!hit) {
      const parts = line
        .split(/[,\t|]+/g)
        .map((p) => String(p || "").trim())
        .filter(Boolean);
      if (parts.length >= 2 && !["歌曲", "歌手", "name", "artist", "title"].includes(parts[0])) {
        hit = { name: parts[0], artist: parts[1] };
      }
    }
    if (hit) tracks.push(hit);
    if (tracks.length >= maxTracks) break;
  }
  return tracks;
}

function importListTracks(input) {
  const ensured = ensureListFile();
  if (!ensured.ok) return ensured;
  const filePath = ensured.path;
  let existing = "";
  try {
    existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  } catch {
    existing = "";
  }

  const existingTracks = parseTracksLoose(existing, 8000);
  const seen = new Set(existingTracks.map((t) => normalizeTrackKey(t.name, t.artist)));
  const incoming = Array.isArray(input && input.tracks ? input.tracks : null) ? input.tracks : [];

  const toAdd = [];
  let skipped = 0;
  for (const t of incoming) {
    if (!t || typeof t !== "object") {
      skipped += 1;
      continue;
    }
    const name = String(t.name || "").trim();
    const artist = String(t.artist || "").trim();
    if (!name || !artist) {
      skipped += 1;
      continue;
    }
    const key = normalizeTrackKey(name, artist);
    if (!key || seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    toAdd.push({ name, artist });
  }

  let added = 0;
  if (toAdd.length) {
    const parts = [];
    if (existing && !existing.endsWith("\n")) parts.push("\n");
    toAdd.forEach((t) => {
      parts.push(`- ${t.name} - ${t.artist}\n`);
      added += 1;
    });
    fs.appendFileSync(filePath, parts.join(""), "utf8");
  }

  return { ok: true, path: filePath, added, skipped, total: existingTracks.length + added };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function buildListSection(tracks, stamp, kind, globalSeen) {
  const rows = [];
  const seen = new Set();
  const global = globalSeen instanceof Set ? globalSeen : new Set();
  const incoming = Array.isArray(tracks) ? tracks : [];
  for (const t of incoming) {
    if (!t || typeof t !== "object") continue;
    const name = String(t.name || "").trim();
    const artist = String(t.artist || "").trim();
    if (!name || !artist) continue;
    const key = normalizeTrackKey(name, artist);
    if (!key || seen.has(key) || global.has(key)) continue;
    seen.add(key);
    global.add(key);
    rows.push(`- ${name} - ${artist}`);
  }
  if (!rows.length) return "";
  const k = String(kind || "").trim().toLowerCase();
  const parts = [`## ${stamp}`];
  if (k) parts.push(`> kind: ${k}`);
  parts.push("", ...rows, "", "");
  return parts.join("\n");
}

function prependListSection(input) {
  const ensured = ensureListFile();
  if (!ensured.ok) return ensured;
  const filePath = ensured.path;
  const stamp = formatTimestamp(new Date());

  let existing = "";
  try {
    existing = fs.existsSync(filePath) ? String(fs.readFileSync(filePath, "utf8") || "") : "";
  } catch {
    existing = "";
  }

  const existingTracks = parseTracksLoose(existing, 50000);
  const globalSeen = new Set(existingTracks.map((t) => normalizeTrackKey(t.name, t.artist)));

  const kind = input && input.kind ? String(input.kind) : "";
  const section = buildListSection(input && input.tracks ? input.tracks : [], stamp, kind, globalSeen);
  if (!section) return { ok: true, path: filePath, skipped: true };

  let headerEnd = 0;
  if (existing.startsWith("#")) {
    const firstNewline = existing.indexOf("\n");
    headerEnd = firstNewline === -1 ? existing.length : firstNewline + 1;
    while (headerEnd < existing.length && (existing[headerEnd] === "\n" || existing[headerEnd] === "\r")) headerEnd += 1;
  }

  const nextContent = existing.slice(0, headerEnd) + section + existing.slice(headerEnd);
  try {
    fs.writeFileSync(filePath, nextContent, "utf8");
  } catch (e) {
    const message = e && e.message ? String(e.message) : String(e);
    return { ok: false, error: `write failed: ${message}` };
  }

  return { ok: true, path: filePath, inserted: true, stamp, kind };
}

// 生成式音乐编排：先用缓存，缺额才调 MiniMax 生成。
// mode="pickOrGenerate"：返回可播放的 play 列表（带本地 streamUrl）；
// mode="prefill"：后台预生成，只填充缓存不返回播放列表。
async function orchestrateGeneratedMusic(msg) {
  const lang = msg && msg.lang ? String(msg.lang) : "zh";
  const cfg = loadMinimaxConfig();
  const mode = msg && msg.mode === "prefill" ? "prefill" : "pickOrGenerate";
  const want = Math.max(1, Math.min(4, Number(msg && msg.count) || (mode === "prefill" ? 2 : 3)));
  const maxGenerate = Math.max(0, Math.min(4, Number(msg && msg.maxGenerate) != null ? Number(msg.maxGenerate) : (mode === "prefill" ? want : 2)));

  const now = new Date();
  const timeSeg = getTimeSegment(now);
  const weather = String((msg && msg.weather) || "").trim();
  const mood = String((msg && msg.mood) || "").trim();

  const preferences = msg && msg.preferences ? msg.preferences : {};
  const profileSummary = msg && msg.profileSummary ? String(msg.profileSummary) : "";

  // 1) AI 产出创意（含 mood 推断），失败也不阻断——可退回纯缓存
  let ideas = [];
  let say = "";
  let segue = "";
  let inferredMood = mood;
  let memory = [];
  const ideaPrompt = buildMusicIdeaPrompt({
    djName: (msg && msg.djName) || "Claudefm",
    lang,
    scene: (msg && msg.scene) || "",
    mood,
    count: want,
    profileSummary,
    likedTracks: (msg && msg.likedTracks) || [],
    dislikedTracks: (msg && msg.dislikedTracks) || [],
    recentTracks: (msg && msg.recentTracks) || [],
    recentCompletedTracks: (msg && msg.recentCompletedTracks) || [],
    recentSkippedTracks: (msg && msg.recentSkippedTracks) || [],
    feedbackSummary: (msg && msg.feedbackSummary) || "",
    text: (msg && msg.text) || "",
  });
  const ideaResp = await runMusicIdea(ideaPrompt, buildMusicIdeaSchema(), lang, preferences);
  if (ideaResp && ideaResp.ok && ideaResp.result) {
    const r = ideaResp.result;
    say = String(r.say || "").trim();
    segue = String(r.segue || "").trim();
    if (r.mood) inferredMood = String(r.mood).trim();
    if (Array.isArray(r.ideas)) {
      ideas = r.ideas
        .filter((it) => it && typeof it === "object" && String(it.title || "").trim() && String(it.style || "").trim())
        .map((it) => ({
          title: String(it.title).trim(),
          style: String(it.style).trim(),
          lyrics: String(it.lyrics || "").trim(),
          instrumental: Boolean(it.instrumental),
        }));
    }
    if (Array.isArray(r.memory)) {
      memory = r.memory
        .filter((m) => m && typeof m.text === "string" && m.text.trim())
        .map((m) => ({ type: m.type ? String(m.type).trim() : "taste", text: String(m.text).trim() }));
    }
  }

  const bucketMeta = { mood: inferredMood, timeSeg, weather };
  const usedIds = [];
  const play = [];
  let lastGenerationError = "";

  // 2) 先尽量用缓存填充（pickOrGenerate 模式）
  if (mode === "pickOrGenerate") {
    const port = await ensureMediaServer();
    while (play.length < want) {
      const picked = pickCachedMusic(buildMusicCacheKey({ ...bucketMeta, style: "", lyrics: "" }).bucket, usedIds);
      if (!picked.hit) break;
      usedIds.push(picked.id);
      const e = picked.entry || {};
      play.push({
        name: e.title || "Generated",
        artist: (msg && msg.djName) || "Claudefm",
        provider: musicProviderLabel(cfg),
        streamUrl: port ? `http://127.0.0.1:${port}/music/${picked.id}` : "",
        durationMs: e.durationMs || 0,
        generated: true,
        cacheHit: true,
      });
    }
  }

  // 3) 缺额用 AI 创意逐条生成（受 maxGenerate 限制）
  let generatedCount = 0;
  const generatedMeta = [];
  for (const idea of ideas) {
    if (mode === "pickOrGenerate" && play.length >= want) break;
    if (generatedCount >= maxGenerate) break;
    const keyMeta = { ...bucketMeta, style: idea.style, lyrics: idea.lyrics };
    const { bucket, id } = buildMusicCacheKey(keyMeta);
    const folders = ensureCacheFolders();
    let existsExt = "";
    if (fs.existsSync(path.join(folders.music, `${id}.mp3`))) existsExt = "mp3";
    else if (fs.existsSync(path.join(folders.music, `${id}.wav`))) existsExt = "wav";

    if (!existsExt) {
      if (!cfg) {
        lastGenerationError = "minimax-config.json 未配置或缺少 api_key";
        break;
      }
      const gen = await minimaxGenerateMusic(cfg, { style: idea.style, lyrics: idea.lyrics, instrumental: idea.instrumental });
      if (!gen.ok) {
        lastGenerationError = gen.error || "";
        console.error(`[${musicProviderLabel(cfg)}] generate failed for "${idea.title}": ${gen.error}`);
        if (isMusicApiUnavailable(lastGenerationError)) break;
        continue;
      }
      const cached = cacheMusicAudio(id, bucket, gen.buffer, {
        title: idea.title, style: idea.style, lyrics: idea.lyrics,
        mood: inferredMood, timeSeg, weather, durationMs: gen.durationMs,
      }, gen.ext);
      if (!cached.ok) {
        console.error(`[${musicProviderLabel(cfg)}] cache write failed for "${idea.title}": ${cached.error}`);
        lastGenerationError = cached.error || "";
        continue;
      }
      existsExt = gen.ext;
      generatedCount += 1;
    }
    usedIds.push(id);
    generatedMeta.push({ id, title: idea.title });
    if (mode === "pickOrGenerate") {
      play.push({
        name: idea.title,
        artist: (msg && msg.djName) || "Claudefm",
        provider: musicProviderLabel(cfg),
        streamUrl: port ? `http://127.0.0.1:${port}/music/${id}` : "",
        durationMs: 0,
        generated: true,
        cacheHit: false,
      });
    }
  }

  const port = await ensureMediaServer();
  const result = {
    say: say || (lang === "en" ? "Let me compose something just for you." : "让我为你现场创作几首歌。"),
    segue: segue || (lang === "en" ? "Music made for this very moment." : "为此刻量身创作的旋律。"),
    play,
    memory,
    mood: inferredMood,
    generationUnavailable: play.length === 0,
    generationError: play.length === 0 ? lastGenerationError : "",
  };

  return {
    ok: true,
    mode,
    result,
    generatedCount,
    generated: generatedMeta,
    cachedTotal: listCachedMusic().length,
    generationUnavailable: play.length === 0,
    generationError: play.length === 0 ? lastGenerationError : "",
    profileSummary: applyMemory(profileSummary, memory),
  };
}

function ensureMusicFile(input) {
  const lang = input && input.lang ? String(input.lang) : "zh";
  const templatePath = resolveTemplatePath(input && input.templatePath ? String(input.templatePath) : "", lang);
  const folder = getClaudefmFolder();
  const filePath = getMusicFilePath();
  if (fs.existsSync(filePath)) return { ok: true, path: filePath, created: false };
  if (!templatePath || !fs.existsSync(templatePath)) {
    return { ok: false, error: `template not found: ${templatePath}` };
  }
  fs.mkdirSync(folder, { recursive: true });
  const template = String(fs.readFileSync(templatePath, "utf8") || "").trimEnd();
  fs.writeFileSync(filePath, template + "\n", "utf8");
  return { ok: true, path: filePath, created: true };
}

function exportMemoryMd(input) {
  const djRaw = input && input.djName ? String(input.djName) : "Claudefm";
  const dj = djRaw.replace(/\r|\n/g, " ").trim().slice(0, 24) || "Claudefm";
  const summary = input && input.profileSummary ? String(input.profileSummary).trim() : "";
  const folder = getClaudefmFolder();
  const filePath = getMusicFilePath();
  fs.mkdirSync(folder, { recursive: true });

  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;

  const lines = [];
  lines.push("# Claudefm Memory", "", `- DJ: ${dj}`, `- Exported: ${stamp}`, "", "## Profile Summary", "");
  if (summary) {
    for (const line of summary.split("\n")) lines.push(`> ${line}`);
  } else {
    lines.push("> (空)");
  }
  lines.push("");
  fs.writeFileSync(filePath, lines.join("\n"), "utf8");
  return { ok: true, path: filePath };
}

function optimizeMemoryFile(input) {
  const djRaw = input && input.djName ? String(input.djName) : "Claudefm";
  const dj = djRaw.replace(/\r|\n/g, " ").trim().slice(0, 24) || "Claudefm";
  const summary = input && input.profileSummary ? String(input.profileSummary).trim() : "";
  const lang = input && input.lang ? String(input.lang) : "zh";
  const isEn = lang === "en";
  const templatePath = resolveTemplatePath(input && input.templatePath ? String(input.templatePath) : "", lang);
  if (!templatePath || !fs.existsSync(templatePath)) {
    return Promise.resolve({ ok: false, error: ht("host.error.templateNotFound", lang, {0: templatePath}) });
  }

  const folder = getClaudefmFolder();
  const filePath = getMusicFilePath();
  fs.mkdirSync(folder, { recursive: true });

  let template = "";
  try {
    template = fs.readFileSync(templatePath, "utf8");
  } catch (e) {
    const message = e && e.message ? String(e.message) : String(e);
    return Promise.resolve({ ok: false, error: `read template failed: ${message}` });
  }

  let existing = "";
  try {
    if (fs.existsSync(filePath)) existing = fs.readFileSync(filePath, "utf8");
  } catch {
    existing = "";
  }

  const empty = ht("host.empty", lang);
  const prompt = [
    ht("host.memory.role", lang),
    ht("host.memory.req1", lang),
    ht("host.memory.req2", lang),
    ht("host.memory.req3", lang),
    ht("host.memory.req4", lang),
    ht("host.memory.dj", lang, {0: dj}),
    "",
    ht("host.memory.section.template", lang),
    template,
    "",
    ht("host.memory.section.existing", lang),
    (existing || "").trim() || empty,
    "",
    ht("host.memory.section.profile", lang),
    summary || empty,
    "",
    ht("host.memory.start", lang),
  ].join("\n");

  const claudePath = findClaudeBinary();
  const args = ["--bare", "-p", prompt];
  const env = buildExecEnv();

  const zhHeading = ht("host.heading.zh", lang);
  const enHeading = ht("host.heading.en", lang);

  return new Promise((resolve) => {
    const child = spawn(claudePath, args, { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    let err = "";
    child.on("error", (e) => {
      const message = e && e.message ? String(e.message) : String(e);
      resolve({ ok: false, error: ht("host.error.claudeNotFound", lang, {0: claudePath, 1: message}) });
    });
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      err += d.toString("utf8");
    });
    child.on("close", (code) => {
      if (code !== 0) {
        resolve({ ok: false, error: err || `claude exited ${code}` });
        return;
      }
      const mdZh = sanitizeMarkdownOutput(out || "", zhHeading);
      const mdEn = sanitizeMarkdownOutput(out || "", enHeading);
      const md = mdZh || mdEn;
      if (!md) {
        resolve({ ok: false, error: "empty output from claude" });
        return;
      }
      if (!md.startsWith(zhHeading) && !md.startsWith(enHeading)) {
        resolve({ ok: false, error: "output does not follow template heading" });
        return;
      }
      try {
        fs.writeFileSync(filePath, md + "\n", "utf8");
        resolve({ ok: true, path: filePath });
      } catch (e) {
        const message = e && e.message ? String(e.message) : String(e);
        resolve({ ok: false, error: `write failed: ${message}` });
      }
    });
  });
}

// Prevent EPIPE crashes when extension disconnects mid-response
process.stdout.on("error", (e) => {
  if (e?.code === "EPIPE") {
    console.error("[host] stdout EPIPE, exiting gracefully");
    try { process.exit(0); } catch {}
  }
});

readNativeMessageStream(async (msg) => {
  try {
    if (!msg || typeof msg !== "object") return;
    const msgLang = msg.lang || "zh";
    if (msg.type === "cacheTrack") {
      const track = msg.track && typeof msg.track === "object" ? msg.track : {};
      const resolved = msg.resolved && typeof msg.resolved === "object" ? msg.resolved : {};
      const res = await cacheTrackEntry(track, resolved);
      sendNativeMessage(res);
      return;
    }
    if (msg.type === "generateMusic") {
      const res = await orchestrateGeneratedMusic(msg);
      sendNativeMessage(res);
      return;
    }
    if (msg.type === "checkMusicGenStatus") {
      const cfg = loadMinimaxConfig();
      if (!cfg) {
        sendNativeMessage({ ok: false, error: ht("host.error.noApiKey", msgLang) });
        return;
      }
      sendNativeMessage({
        ok: true,
        model: cfg.model,
        endpoint: cfg.endpoint,
        hasApiKey: true,
        cachedTotal: listCachedMusic().length,
      });
      return;
    }
    if (msg.type === "getCachedTrack") {
      const track = msg.track && typeof msg.track === "object" ? msg.track : {};
      const res = getCachedTrackEntry(track);
      sendNativeMessage(res);
      return;
    }
    if (msg.type === "invalidateCache") {
      const track = msg.track && typeof msg.track === "object" ? msg.track : {};
      const res = invalidateCacheEntry(track);
      sendNativeMessage(res);
      return;
    }
    if (msg.type === "getCachedCoverUrls") {
      const tracks = Array.isArray(msg.tracks) ? msg.tracks : [];
      const res = await getCachedCoverUrls(tracks);
      sendNativeMessage(res);
      return;
    }
    if (msg.type === "cleanupExpiredCache") {
      const res = await cleanupExpiredCache();
      sendNativeMessage(res);
      return;
    }
    if (msg.type === "exportMemoryMd") {
      sendNativeMessage(exportMemoryMd(msg));
      return;
    }
    if (msg.type === "optimizeMemoryFile") {
      const res = await optimizeMemoryFile(msg);
      sendNativeMessage(res);
      return;
    }
    if (msg.type === "appendDailyConversation") {
      sendNativeMessage(appendDailyConversation(msg));
      return;
    }
    if (msg.type === "readMemoryFile") {
      sendNativeMessage(readMemoryFile());
      return;
    }
    if (msg.type === "readListFile") {
      sendNativeMessage(readListFile());
      return;
    }
    if (msg.type === "importListTracks") {
      sendNativeMessage(importListTracks(msg));
      return;
    }
    if (msg.type === "prependListSection") {
      sendNativeMessage(prependListSection(msg));
      return;
    }
    if (msg.type === "ensureMusicFile") {
      sendNativeMessage(ensureMusicFile(msg));
      return;
    }
    if (msg.type === "startMusicdl") {
      sendNativeMessage(await ensureMusicdlRunning());
      return;
    }
    if (msg.type === "getRuntimeStatus") {
      const musicdlOk = await probeMusicdlHealth(800);
      sendNativeMessage({
        ok: true,
        dataDir: getClaudefmFolder(),
        platform: os.platform(),
        node: process.version,
        musicdl: {
          ok: musicdlOk,
          error: musicdlOk ? undefined : msgLang === "en" ? "MusicDL is not running" : "MusicDL 未运行",
          logPath: getMusicdlLogPath(),
        },
      });
      return;
    }
    if (msg.type === "lyricInterlude") {
      const tracks = Array.isArray(msg.tracks) ? msg.tracks : [];
      const cleaned = [];
      for (const t of tracks) {
        if (!t || typeof t !== "object") continue;
        const name = String(t.name || "").trim();
        const artist = String(t.artist || "").trim();
        if (!name || !artist) continue;
        cleaned.push({ name, artist });
        if (cleaned.length >= 5) break;
      }

      if (cleaned.length < 3) {
        sendNativeMessage({ ok: true, skipped: true, error: "insufficient tracks" });
        return;
      }

      const tracksWithLyrics = [];
      for (const t of cleaned) {
        const lyrics = await fetchLyricsForTrack(t);
        if (lyrics) tracksWithLyrics.push({ ...t, lyrics });
      }

      if (!tracksWithLyrics.length) {
        sendNativeMessage({ ok: true, skipped: true, error: "lyrics not found" });
        return;
      }

      const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
      const prompt = buildLyricInterludePrompt(msg, tracksWithLyrics);
      const resp = await runClaude(prompt, schema);
      if (!resp.ok) {
        sendNativeMessage(resp);
        return;
      }
      const text = resp?.result?.text ? String(resp.result.text).trim() : "";
      if (!text) {
        sendNativeMessage({ ok: true, skipped: true, error: "empty interlude" });
        return;
      }
      sendNativeMessage({ ok: true, result: { text } });
      return;
    }
    if (msg.type === "tts") {
      const text = msg.text ? String(msg.text).trim() : "";
      if (!text) {
        sendNativeMessage({ ok: false, error: ht("host.error.emptyTtsText", msgLang) });
        return;
      }

      // 1) 缓存命中 — 短音频直接返回，避免一次性宿主退出后 URL 失效
      const cached = getCachedTts(text);
      if (cached.ok && cached.hit) {
        console.error(`[tts] cache hit for text=${text.slice(0, 40)}`);
        sendNativeMessage({ ok: true, audioUrl: audioToDataUrl(cached.audio), provider: "cache", path: cached.path || "" });
        return;
      }

      // 2) MiMo TTS
      const mimoCfg = loadTtsConfig();
      console.error(`[tts] mimoCfg loaded: ${mimoCfg ? "yes" : "no"}`);
      if (mimoCfg) {
        console.error(`[tts] calling mimo API, voice=${mimoCfg.voice}, text=${text.slice(0, 40)}`);
        const resp = await mimoTtsSynthesize(text, mimoCfg);
        console.error(`[tts] mimo response: ok=${resp.ok}, error=${resp.error || ""}`);
        if (resp.ok) {
          cacheTtsAudio(text, resp.audio.base64);
          sendNativeMessage({ ok: true, audioUrl: audioToDataUrl(resp.audio), provider: "mimo" });
          return;
        }
      }

      // 3) Claude TTS model fallback
      const schema = buildTtsSchema();
      const prompt = buildTtsPrompt(text);
      const models = pickTtsModels();
      const tried = [];
      let lastError = "";
      if (models.length) {
        for (const m of models.slice(0, 4)) {
          tried.push(m);
          const resp = await runClaudeWithOptionalModel(prompt, schema, m);
          if (!resp.ok) {
            lastError = resp.error ? String(resp.error) : "";
            continue;
          }
          const mime = resp?.result?.mime ? String(resp.result.mime).trim() : "";
          const b64 = resp?.result?.base64 ? String(resp.result.base64).trim() : "";
          const buf = decodeAudioBase64(b64);
          const guessed = sniffAudioMime(buf);
          if (!buf || !guessed) {
            lastError = "invalid audio base64";
            continue;
          }
          if (b64.length > 700 * 1024) {
            lastError = "audio too large for native response";
            continue;
          }
          cacheTtsAudio(text, b64);
          sendNativeMessage({ ok: true, audioUrl: audioToDataUrl({ mime: guessed, base64: b64 }), provider: "claude_tts", model: m });
          return;
        }
        sendNativeMessage({ ok: false, error: lastError || "tts synthesis failed", modelsTried: tried });
        return;
      }
      sendNativeMessage({ ok: false, error: "no tts provider available (set tts-config.json or configure a TTS model)" });
      return;
    }
    if (msg.type === "detectLocalAiTools") {
      const forceRefresh = Boolean(msg.forceRefresh);
      const result = detectLocalAiTools(forceRefresh);
      sendNativeMessage({ ok: true, ...result });
      return;
    }
    if (msg.type === "getResolvedLocalAiTool") {
      const detection = detectLocalAiTools();
      const resolved = resolveLocalAiTool(msg.preferences || {}, detection);
      sendNativeMessage({
        ok: true,
        tool: resolved.tool,
        mode: resolved.mode,
        resolvedToolId: resolved.resolvedToolId,
        detectionResult: detection,
      });
      return;
    }
    if (msg.type === "checkCloudAiStatus") {
      const config = loadTtsConfig();
      if (!config || !config.apiKey) {
        sendNativeMessage({ ok: false, error: ht("host.error.noApiKey", msgLang) });
        return;
      }
      const chatConfig = loadChatConfig();
      sendNativeMessage({
        ok: true,
        model: chatConfig?.model || "mimo-v2.6-pro",
        endpoint: chatConfig?.endpoint || "https://api.xiaomimimo.com/v1/chat/completions",
        hasApiKey: true,
      });
      return;
    }
    if (msg.type === "welcome") {
      const schema = buildSchema();
      const profileSummary = msg.profileSummary ? String(msg.profileSummary) : "";
      const djRaw = msg.djName ?? "Claudefm";
      const dj = String(djRaw).replace(/\r|\n/g, " ").trim().slice(0, 24) || "Claudefm";
      const provider = msg.provider || "musicdl";

      const scene = await buildWelcomeScene(msg.latitude, msg.longitude, profileSummary, msgLang);
      const prompt = buildPrompt({
        provider,
        profileSummary,
        scene,
        djName: dj,
        musicProfileV2: msg.musicProfileV2,
        forceProfileRefresh: false,
        forceRecommend: true,
        lang: msgLang,
        text: ht("host.welcome.text", msgLang)
      });

      const aiProvider = (msg.preferences && msg.preferences.aiProvider) || "local";
      let resp, toolContext;
      if (aiProvider === "cloud") {
        resp = await runMiMoChat(prompt, schema, msgLang);
        toolContext = { toolLabel: "MiMo 云端", mode: "cloud" };
      } else {
        const detection = detectLocalAiTools();
        const resolved = resolveLocalAiTool(msg.preferences || {}, detection);
        if (!resolved.tool) {
          sendNativeMessage({ ok: false, error: ht("host.error.noLocalAiTool", msgLang), toolContext: { mode: resolved.mode } });
          return;
        }
        resp = await runWithLocalAiTool(resolved.tool, prompt, schema);
        toolContext = { toolId: resolved.tool.id, toolLabel: resolved.tool.label, mode: resolved.mode };
      }
      if (!resp.ok) {
        sendNativeMessage({ ...resp, toolContext });
        return;
      }
      const nextProfile = applyMemory(profileSummary, resp.result.memory || []);
      sendNativeMessage({ ok: true, result: resp.result, profileSummary: nextProfile, toolContext });
      return;
    }
    if (msg.type === "nextBatch") {
      const schema = buildSchema();
      const profileSummary = msg.profileSummary ? String(msg.profileSummary) : "";
      const djRaw = msg.djName ?? "Claudefm";
      const dj = String(djRaw).replace(/\r|\n/g, " ").trim().slice(0, 24) || "Claudefm";
      const provider = msg.provider || "musicdl";
      const likedTracks = Array.isArray(msg.likedTracks) ? msg.likedTracks : [];
      const dislikedTracks = Array.isArray(msg.dislikedTracks) ? msg.dislikedTracks : [];
      const recentTracks = Array.isArray(msg.recentTracks) ? msg.recentTracks : [];
      const recentCompletedTracks = Array.isArray(msg.recentCompletedTracks) ? msg.recentCompletedTracks : [];
      const recentSkippedTracks = Array.isArray(msg.recentSkippedTracks) ? msg.recentSkippedTracks : [];
      const feedbackSummary = String(msg.feedbackSummary || "").trim();

      const listFile = readListFile();
      const listMd = listFile && listFile.ok ? String(listFile.content || "") : "";
      const memMd = readMusicMemoryFile();

      const fmtTracks = (items, limit = 20) =>
        items
          .slice(0, limit)
          .map((t) => {
            const name = t && t.name ? String(t.name).trim() : "";
            const artist = t && t.artist ? String(t.artist).trim() : "";
            if (!name || !artist) return "";
            return `- ${name} - ${artist}`;
          })
          .filter(Boolean)
          .join("\n");

      const lang = msg.lang || "zh";
      const isEn = lang === "en";
      const empty = ht("host.empty", lang);
      const recentTracksText = fmtTracks(recentTracks, 20) || empty;

      const prompt = [
        ht("host.nextBatch.role", lang, {0: dj}),
        ht("host.nextBatch.task", lang),
        ht("host.djProvider", lang, {0: provider}),
        ht("host.djJsonSchema", lang),
        ht("host.nextBatch.sayHint", lang),
        ht("host.nextBatch.recommendHint", lang),
        ht("host.djDislikedConstraint", lang),
        ht("host.djLikedPreference", lang),
        playbackLearningLine(msg, lang),
        ht("host.djOutputFormat", lang),
        ht("host.djRoleAssign", lang),
        ht("host.djNoFabricatedUrl", lang),
        ht("host.nextBatch.roleExplain", lang),
        ht("host.djMemoryHint", lang),
        "",
        isEn ? "[likedTracks (liked)]" : "【likedTracks（赞）】",
        fmtTracks(likedTracks) || empty,
        "",
        isEn ? "[dislikedTracks (disliked)]" : "【dislikedTracks（踩）】",
        fmtTracks(dislikedTracks) || empty,
        "",
        isEn ? "[Recently Played Tracks]" : "【刚才已播放的歌曲】",
        recentTracksText,
        "",
        isEn ? "[Completed Tracks]" : "【完整播放过的歌曲】",
        fmtTracks(recentCompletedTracks) || empty,
        "",
        isEn ? "[Skipped Tracks]" : "【很快跳过的歌曲】",
        fmtTracks(recentSkippedTracks) || empty,
        "",
        isEn ? "[Playback Feedback Summary]" : "【播放反馈摘要】",
        feedbackSummary || empty,
        "",
        ...buildProfileContextBlocks(msg.musicProfileV2, listMd, memMd, lang, empty),
        "",
        isEn ? "[Profile Summary]" : "【画像摘要】",
        profileSummary || empty,
      ].join("\n");

      const aiProvider = (msg.preferences && msg.preferences.aiProvider) || "local";
      let resp, toolContext;
      if (aiProvider === "cloud") {
        resp = await runMiMoChat(prompt, schema, msgLang);
        toolContext = { toolLabel: "MiMo 云端", mode: "cloud" };
      } else {
        const detection = detectLocalAiTools();
        const resolved = resolveLocalAiTool(msg.preferences || {}, detection);
        if (!resolved.tool) {
          sendNativeMessage({ ok: false, error: ht("host.error.noLocalAiTool", msgLang), toolContext: { mode: resolved.mode } });
          return;
        }
        resp = await runWithLocalAiTool(resolved.tool, prompt, schema);
        toolContext = { toolId: resolved.tool.id, toolLabel: resolved.tool.label, mode: resolved.mode };
      }
      if (!resp.ok) {
        sendNativeMessage({ ...resp, toolContext });
        return;
      }
      const nextProfile = applyMemory(profileSummary, resp.result.memory || []);
      sendNativeMessage({ ok: true, result: resp.result, profileSummary: nextProfile, toolContext });
      return;
    }
    if (msg.type === "docToPodcast") {
      let docText = String(msg.text || "").trim();
      if (!docText) {
        sendNativeMessage({ ok: false, error: "empty document" });
        return;
      }

      // If input is a URL, fetch content via Kimi WebBridge
      if (/^https?:\/\/\S+$/i.test(docText)) {
        sendNativeMessage({ type: "podcastProgress", step: "fetching", url: docText });
        const fetched = await fetchUrlViaWebBridge(docText);
        if (fetched.ok && fetched.text) {
          docText = fetched.text;
        } else {
          sendNativeMessage({ ok: false, error: fetched.error || "failed to fetch URL content" });
          return;
        }
      }

      const lang = msg.lang || "zh";
      const isEn = lang === "en";

      // Auto-adaptive: chapter count based on content length
      const len = docText.length;
      let chapterCount, chapterHint;
      if (len < 3000) { chapterCount = 2; chapterHint = isEn ? "2 chapters" : "2个章节"; }
      else if (len < 8000) { chapterCount = 3; chapterHint = isEn ? "3 chapters" : "3个章节"; }
      else if (len < 15000) { chapterCount = 4; chapterHint = isEn ? "4-5 chapters" : "4-5个章节"; }
      else if (len < 25000) { chapterCount = 5; chapterHint = isEn ? "5-6 chapters" : "5-6个章节"; }
      else { chapterCount = 6; chapterHint = isEn ? "6-8 chapters" : "6-8个章节"; }

      const truncLen = 30000;
      const truncated = docText.length > truncLen ? docText.slice(0, truncLen) : docText;

      const scriptSchema = {
        type: "object",
        properties: {
          title: { type: "string", description: "podcast title, 5-15 words" },
          segments: {
            type: "array",
            items: {
              type: "object",
              properties: {
                heading: { type: "string", description: "chapter title, short" },
                script: { type: "string", description: "full monologue text for this chapter" },
              },
              required: ["heading", "script"],
            },
          },
        },
        required: ["title", "segments"],
      };

      const styleHint = isEn
        ? "Natural, friendly, conversational. Like chatting with a friend — use casual expressions, add natural pauses."
        : '语气自然亲切，像和朋友聊天一样，不生硬、不机械。加入"其实""咱们""大家""说白了"等日常表达，句间预留短停顿。';

      const scriptPrompt = isEn
        ? [
            `Extract the core viewpoints from the following document and rewrite into a concise solo monologue podcast script. The goal is information distillation — make complex ideas easy to understand through spoken explanation.`,
            `1. Persona: Single host, ${styleHint}`,
            `2. Content: Extract ONLY the most important viewpoints and key insights. Use your own words — do NOT copy the original. Cut all redundancy, keep only what a listener needs to understand the core ideas.`,
            `3. Structure: Generate exactly ${chapterHint}. Each chapter = ONE core viewpoint. Merge related sub-topics. Natural transitions between chapters.`,
            `4. Flow: Brief intro → key viewpoints → short summary.`,
            `5. Format: Pure monologue text, no labels, conversational, suitable for AI voice synthesis.`,
            `6. IMPORTANT: Be concise. Each chapter should be as short as possible while still being informative. Aim for ~${Math.floor(300 / chapterCount)} seconds of speech per chapter.`,
            ``,
            `Output JSON: { "title": "short title", "segments": [{ "heading": "chapter title", "script": "monologue" }] }`,
            ``,
            `--- DOCUMENT ---`,
            truncated,
          ].join("\n")
        : [
            `请将以下文档提炼核心观点，改编成精炼的单人独白式AI播客脚本。目标是信息提炼——让复杂概念通过口语化讲解变得易于理解。`,
            `1. 人设：单人主播，${styleHint}`,
            `2. 内容：只提炼最核心的观点和关键洞察，用自己的话重新组织——不要复述原文。删掉所有冗余，只保留听众理解核心观点所需的最少信息。`,
            `3. 结构：严格生成${chapterHint}。每个章节 = 一个核心观点，合并关联子话题，章节间自然过渡。`,
            `4. 节奏：简短引入→核心观点拆解→简要总结。`,
            `5. 格式：纯独白文本，无标注，口语化，适配AI语音合成。`,
            `6. 重点：精简。每章尽量短小但信息完整，目标每章约${Math.floor(300 / chapterCount)}秒语音。`,
            ``,
            `输出JSON：{ "title": "简短标题", "segments": [{ "heading": "章节标题", "script": "独白文本" }] }`,
            ``,
            `--- 文档内容 ---`,
            truncated,
          ].join("\n");

      sendNativeMessage({ type: "podcastProgress", step: "script" });

      const aiProvider = (msg.preferences && msg.preferences.aiProvider) || "local";
      let scriptResp;
      if (aiProvider === "cloud") {
        scriptResp = await runPodcastScript(scriptPrompt, lang);
      } else {
        const detection = detectLocalAiTools();
        const resolved = resolveLocalAiTool(msg.preferences || {}, detection);
        if (!resolved.tool) {
          sendNativeMessage({ ok: false, error: ht("host.error.noLocalAiTool", lang) });
          return;
        }
        scriptResp = await runWithLocalAiTool(resolved.tool, scriptPrompt, scriptSchema);
      }

      if (!scriptResp.ok) {
        sendNativeMessage({ ok: false, error: scriptResp.error || "script generation failed" });
        return;
      }

      const title = scriptResp.result?.title ? String(scriptResp.result.title).trim() : "";

      // Parse segments (new format) or fallback to single script (legacy)
      let segments = [];
      if (Array.isArray(scriptResp.result?.segments) && scriptResp.result.segments.length > 0) {
        segments = scriptResp.result.segments
          .filter(s => s && typeof s.script === "string" && s.script.trim())
          .map(s => ({ heading: String(s.heading || "").trim(), script: String(s.script).trim() }));
      } else if (typeof scriptResp.result?.script === "string" && scriptResp.result.script.trim()) {
        segments = [{ heading: title, script: scriptResp.result.script.trim() }];
      }
      if (!segments.length) {
        sendNativeMessage({ ok: false, error: "empty script" });
        return;
      }

      const fullScript = segments.map(s => s.script).join("\n\n");

      // Multi-segment TTS synthesis — progressive: send each segment as it completes
      const TTS_CHUNK = 1800;
      const folders = ensureCacheFolders();
      let firstSegmentSent = false;
      let okCount = 0;

      for (let si = 0; si < segments.length; si++) {
        const seg = segments[si];
        sendNativeMessage({ type: "podcastProgress", step: "tts", current: si + 1, total: segments.length, heading: seg.heading });

        const chunks = [];
        for (let i = 0; i < seg.script.length; i += TTS_CHUNK) {
          chunks.push(seg.script.slice(i, i + TTS_CHUNK));
        }

        const audioBuffers = [];
        let ttsOk = true;
        let ttsError = "";
        for (const chunk of chunks) {
          const cached = getCachedTts(chunk);
          if (cached.ok && cached.hit && cached.audio?.base64) {
            audioBuffers.push(Buffer.from(cached.audio.base64, "base64"));
            continue;
          }
          const mimoCfg = loadTtsConfig();
          if (mimoCfg) {
            const resp = await mimoTtsSynthesize(chunk, mimoCfg, "wav");
            if (resp.ok && resp.audio?.base64) {
              const buf = Buffer.from(resp.audio.base64, "base64");
              cacheTtsAudio(chunk, resp.audio.base64);
              audioBuffers.push(buf);
              continue;
            }
            ttsError = resp.error || "tts failed";
          } else {
            ttsError = "no tts provider";
          }
          ttsOk = false;
          break;
        }

        if (!ttsOk || !audioBuffers.length) {
          console.error(`[podcast] segment ${si + 1} TTS failed: ${ttsError}`);
          continue;
        }

        // WAV concatenation for this segment
        const isWav = audioBuffers[0].length > 4 &&
          audioBuffers[0][0] === 0x52 && audioBuffers[0][1] === 0x49 &&
          audioBuffers[0][2] === 0x46 && audioBuffers[0][3] === 0x46;

        let combined;
        if (isWav && audioBuffers.length > 1) {
          const dataParts = [];
          let sampleRate = 0;
          let bitsPerSample = 0;
          let numChannels = 0;
          for (const buf of audioBuffers) {
            if (buf.length < 44) { dataParts.push(buf); continue; }
            if (!sampleRate) {
              sampleRate = buf.readUInt32LE(24);
              numChannels = buf.readUInt16LE(22);
              bitsPerSample = buf.readUInt16LE(34);
            }
            dataParts.push(buf.subarray(44));
          }
          const totalDataLen = dataParts.reduce((s, b) => s + b.length, 0);
          const header = Buffer.alloc(44);
          header.write("RIFF", 0);
          header.writeUInt32LE(36 + totalDataLen, 4);
          header.write("WAVE", 8);
          header.write("fmt ", 12);
          header.writeUInt32LE(16, 16);
          header.writeUInt16LE(1, 20);
          header.writeUInt16LE(numChannels || 1, 22);
          header.writeUInt32LE(sampleRate || 24000, 24);
          header.writeUInt32LE((sampleRate || 24000) * (numChannels || 1) * ((bitsPerSample || 16) / 8), 28);
          header.writeUInt16LE((numChannels || 1) * ((bitsPerSample || 16) / 8), 32);
          header.writeUInt16LE(bitsPerSample || 16, 34);
          header.write("data", 36);
          header.writeUInt32LE(totalDataLen, 40);
          combined = Buffer.concat([header, ...dataParts]);
        } else {
          combined = Buffer.concat(audioBuffers);
        }

        if (combined.length > 50 * 1024 * 1024) {
          console.error(`[podcast] segment ${si + 1} too large`);
          continue;
        }

        const segHash = sha1Hex(seg.script);
        const podcastPath = path.join(folders.tts, `podcast_${segHash}_seg${si}.wav`);
        try {
          fs.writeFileSync(podcastPath, combined);
        } catch (e) {
          console.error(`[podcast] segment ${si + 1} write failed: ${e.message}`);
          continue;
        }

        const serverUrl = await getMediaServerUrl(`/tts/podcast_${segHash}_seg${si}`);
        okCount++;

        // Send segment immediately — background will play first, append rest
        sendNativeMessage({
          type: "podcastSegment",
          index: si,
          total: segments.length,
          heading: seg.heading,
          audioUrl: serverUrl,
          isFirst: !firstSegmentSent,
          title,
        });
        firstSegmentSent = true;
      }

      // Final completion message
      sendNativeMessage({
        type: "podcastDone",
        ok: okCount > 0,
        title,
        script: fullScript,
        totalSegments: segments.length,
        okSegments: okCount,
        error: okCount === 0 ? "all segments failed" : undefined,
      });
      return;
    }
    if (msg.type !== "chat") {
      sendNativeMessage({ ok: false, error: ht("host.error.unknownType", msgLang) });
      return;
    }

    const schema = buildSchema();
    const prompt = buildPrompt(msg);

    const aiProvider = (msg.preferences && msg.preferences.aiProvider) || "local";
    let resp, toolContext;
    if (aiProvider === "cloud") {
      resp = await runMiMoChat(prompt, schema, msgLang);
      toolContext = { toolLabel: "MiMo 云端", mode: "cloud" };
    } else {
      const detection = detectLocalAiTools();
      const resolved = resolveLocalAiTool(msg.preferences || {}, detection);
      if (!resolved.tool) {
        sendNativeMessage({ ok: false, error: ht("host.error.noLocalAiTool", msgLang), toolContext: { mode: resolved.mode } });
        return;
      }
      resp = await runWithLocalAiTool(resolved.tool, prompt, schema);
      toolContext = { toolId: resolved.tool.id, toolLabel: resolved.tool.label, mode: resolved.mode };
    }
    if (!resp.ok) {
      sendNativeMessage({ ...resp, toolContext });
      return;
    }

    const nextProfile = applyMemory(msg.profileSummary || "", resp.result.memory || []);
    sendNativeMessage({ ok: true, result: resp.result, profileSummary: nextProfile, toolContext });
  } catch (err) {
    sendNativeMessage({ ok: false, error: String(err) });
  }
});

module.exports = {
  buildBoundedProfileText,
  buildProfileContextBlocks,
  playbackLearningLine,
  cacheTrackEntry,
  cleanupExpiredCache,
  ensureMusicdlRunning,
  getMusicdlLauncherPath,
  probeMusicdlHealth,
  detectLocalAiTools,
  buildOpenCodeArgs,
  extractAiStructuredResult,
  extractOpenCodeEvents,
  isLocalAiAuthError,
  isOpenCodeFreeLimitError,
  isVersionAtLeast,
  parseAiToolVersion,
  runWithLocalAiTool,
};
