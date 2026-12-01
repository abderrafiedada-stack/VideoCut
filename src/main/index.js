// VideoCut â€” Main Process
// Download precise clips from online videos using yt-dlp + FFmpeg

const { app, BrowserWindow, ipcMain, shell, session, protocol, dialog, Menu, net, clipboard, Notification, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn, execFile } = require("child_process");

// Development only: separate userData folder for testing
if (!app.isPackaged && process.env.VIDEOCUT_USERDATA) app.setPath("userData", process.env.VIDEOCUT_USERDATA);

// ---------------------------------------------------------------------------
// Constants and paths
// ---------------------------------------------------------------------------

const APP_ORIGIN = "app://videocut";
const RENDERER_DIR = path.join(__dirname, "..", "renderer");
const DEV_BIN = fs.existsSync(path.join(__dirname, "..", "..", "resources", "bin"))
  ? path.join(__dirname, "..", "..", "resources", "bin")
  : path.join(__dirname, "..", "..", "vendor");
const BUNDLED_BIN = app.isPackaged ? path.join(process.resourcesPath, "bin") : DEV_BIN;
const USER_BIN = path.join(app.getPath("userData"), "bin");
const YTDLP_DIR = path.join(USER_BIN, "yt-dlp");
const YTDLP = path.join(YTDLP_DIR, "yt-dlp.exe");
const BUNDLED_YTDLP_DIR = path.join(BUNDLED_BIN, "yt-dlp");
const TEMP_ROOT = path.join(app.getPath("temp"), "videocut");
const SETTINGS_FILE = path.join(app.getPath("userData"), "settings.json");
const CACHE_DIR = path.join(app.getPath("userData"), "cache");
const FFMPEG_DIR = BUNDLED_BIN;
const MAX_PARALLEL = 3;
const TERMS_VERSION = "1";
const DEV_LOG = !app.isPackaged && process.env.VIDEOCUT_DEBUG === "1";
const SYS32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const TAR = path.join(SYS32, "tar.exe");
const TASKKILL = path.join(SYS32, "taskkill.exe");
const UPDATE_EVERY_MS = 24 * 3600 * 1000;
const YTDLP_REPO = "https://github.com/yt-dlp/yt-dlp/releases";

const AUDIO_FORMATS = {
  mp3:  { codec: "mp3",    thumb: true },
  m4a:  { codec: "m4a",    thumb: true },
  wav:  { codec: "wav",    thumb: false },
  flac: { codec: "flac",   thumb: true },
  ogg:  { codec: "vorbis", thumb: true },
  opus: { codec: "opus",   thumb: true },
};
const VIDEO_FORMATS = new Set(["mp4", "mkv", "webm", "mov", "avi", "gif"]);
const AUDIO_QUALITIES = new Set(["0", "320", "256", "192", "128"]);

const BASE_ARGS = [
  "--ignore-config", "--no-plugin-dirs", "--no-update",
  "--no-js-runtimes",
  "--ffmpeg-location", FFMPEG_DIR,
  "--cache-dir", CACHE_DIR,
  "--no-playlist", "--no-colors", "--encoding", "utf-8",
];
const CHILD_ENV = {
  SystemRoot: process.env.SystemRoot, windir: process.env.windir,
  TEMP: TEMP_ROOT, TMP: TEMP_ROOT,
  PATH: [FFMPEG_DIR, SYS32].join(path.delimiter),
  ELECTRON_RUN_AS_NODE: "1",
  PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1",
};

// ---------------------------------------------------------------------------
// Settings and history
// ---------------------------------------------------------------------------

const HISTORY_FILE = path.join(app.getPath("userData"), "history.json");
const MAX_HISTORY = 100;
let history = null;
function loadHistory() {
  if (history) return history;
  try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")); if (!Array.isArray(history)) history = []; }
  catch { history = []; }
  return history;
}
function saveHistory() { try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(history)); } catch {} }
function addHistory(e) {
  loadHistory().unshift({ id: require("crypto").randomUUID(), date: new Date().toISOString(), ...e });
  history = history.slice(0, MAX_HISTORY);
  saveHistory();
  mainWindow?.webContents.send("history-changed");
}
function historyView() {
  return loadHistory().map(h => ({
    id: h.id, date: h.date, title: String(h.title || ""), site: String(h.site || ""), url: String(h.url || ""),
    format: String(h.format || ""), crop: h.crop || null, segments: h.segments || 1, merged: !!h.merged,
    count: (h.files || []).length, exists: (h.files || []).some(f => typeof f === "string" && fs.existsSync(f)),
  }));
}

const isDir = p => { try { return typeof p === "string" && path.isAbsolute(p) && fs.statSync(p).isDirectory(); } catch { return false; } };

function migrateOldData() {
  const oldDir = path.join(app.getPath("appData"), "VideoCutter");
  if (!fs.existsSync(oldDir) || path.resolve(oldDir) === path.resolve(app.getPath("userData"))) return;
  try {
    const oldSettings = path.join(oldDir, "settings.json");
    if (!fs.existsSync(SETTINGS_FILE) && fs.existsSync(oldSettings)) {
      fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
      fs.copyFileSync(oldSettings, SETTINGS_FILE);
    }
    fs.rmSync(oldDir, { recursive: true, force: true });
    if (DEV_LOG) console.log("[migration] old folder removed");
  } catch (e) { if (DEV_LOG) console.log("[migration] failed", e.code, e.path, e.message); }
  fs.rm(path.join(app.getPath("temp"), "videocutter"), { recursive: true, force: true }, () => {});
}

function sanitizePrefs(p) {
  if (!p || typeof p !== "object") return {};
  const out = {};
  if (p.mode === "video" || p.mode === "audio") out.mode = p.mode;
  if (["mp4", "mkv", "webm", "mov", "avi", "gif"].includes(p.vFormat)) out.vFormat = p.vFormat;
  if (["mp3", "wav", "flac", "m4a", "ogg", "opus"].includes(p.aFormat)) out.aFormat = p.aFormat;
  if (["", "9:16", "1:1", "4:5"].includes(p.crop)) out.crop = p.crop;
  if (p.fill === "crop" || p.fill === "blur") out.fill = p.fill;
  if ([0.5, 0.75, 1, 1.25, 1.5, 2].includes(p.speed)) out.speed = p.speed;
  if ([0, 10, 25, 50].includes(p.sizeMB)) out.sizeMB = p.sizeMB;
  if (AUDIO_QUALITIES.has(p.aQuality)) out.aQuality = p.aQuality;
  if (["", "tl", "tr", "bl", "br"].includes(p.logoPos)) out.logoPos = p.logoPos;
  if (p.textPos === "top" || p.textPos === "bottom") out.textPos = p.textPos;
  if (p.subsMode === "file" || p.subsMode === "burn") out.subsMode = p.subsMode;
  for (const k of ["merge", "mute", "cleanNames", "fade", "norm", "cutSilence", "sponsor"]) if (typeof p[k] === "boolean") out[k] = p[k];
  return out;
}

function sanitizePresets(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list.slice(0, 20)) {
    const name = String(p?.name ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 30);
    if (!name || out.some(o => o.name.toLowerCase() === name.toLowerCase())) continue;
    const opts = sanitizePrefs(p.opts);
    delete opts.merge; delete opts.cleanNames;
    if (typeof p.opts?.boomerang === "boolean") opts.boomerang = p.opts.boomerang;
    if (typeof p.opts?.text === "string") opts.text = p.opts.text.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 80);
    out.push({ name, opts });
  }
  return out;
}

function loadSettings() {
  const s = { downloadDir: app.getPath("downloads"), lastUpdateCheck: 0 };
  try {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    if (isDir(saved.downloadDir)) s.downloadDir = saved.downloadDir;
    if (Number.isFinite(saved.lastUpdateCheck)) s.lastUpdateCheck = saved.lastUpdateCheck;
    if (saved.terms && typeof saved.terms.version === "string") s.terms = { version: saved.terms.version, acceptedAt: String(saved.terms.acceptedAt || "") };
    s.prefs = sanitizePrefs(saved.prefs);
    s.presets = sanitizePresets(saved.presets);
    if (saved.lang === "en") s.lang = saved.lang;
    if (typeof saved.logo === "string" && /^logo\.(png|jpg|jpeg|webp)$/.test(saved.logo)) s.logo = saved.logo;
    if (typeof saved.logoName === "string") s.logoName = saved.logoName.slice(0, 120);
  } catch {}
  return s;
}
let settings;
function saveSettings() {
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch {}
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function isPrivateHost(host) {
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".") && !host.includes(":")) return true;
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [+v4[1], +v4[2]];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (host.includes(":")) return host === "::1" || host === "::" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith("::ffff:");
  return false;
}

function validateUrl(input) {
  if (typeof input !== "string" || input.length > 2048) return null;
  let s = input.trim();
  if (!s || /[\s\u0000-\u001f]/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || isPrivateHost(u.hostname)) return null;
  return u.toString();
}
const finite = (n, d = NaN) => (typeof n === "number" && Number.isFinite(n) ? n : d);

function trusted(event) {
  const frame = event.senderFrame;
  return !!frame && frame === mainWindow?.webContents.mainFrame && frame.url.startsWith(APP_ORIGIN + "/");
}
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(event)) throw new Error("Refused");
    return fn(...args);
  });
}

// ---------------------------------------------------------------------------
// yt-dlp: install + auto-update
// ---------------------------------------------------------------------------

function run(args, { timeout = 60000 } = {}) {
  const cmd = `${YTDLP} ${args.join(' ')}`;
  console.error(`[yt-dlp command]: ${cmd}`);
  return new Promise(resolve => {
    execFile(YTDLP, args, { env: CHILD_ENV, windowsHide: true, cwd: TEMP_ROOT, timeout, maxBuffer: 200 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        // Stream stderr to terminal too
        if (stderr) {
          stderr.split(/\r?\n/).forEach(l => console.error(`[yt-dlp stderr]: ${l}`));
        }
        console.error(`[yt-dlp exit]: code=${err?.code}, stdout=${stdout?.substring(0,200)}, stderr=${stderr?.substring(0,200)}`);
        resolve({ err, stdout: stdout || "", stderr: stderr || "" });
      });
  });
}

async function ytdlpVersion(file = YTDLP) {
  return new Promise(resolve => execFile(file, ["--version"], { env: CHILD_ENV, windowsHide: true, timeout: 20000 },
    (err, out) => resolve(err ? null : String(out).trim())));
}

function cleanTemp() {
  let entries = [];
  try { entries = fs.readdirSync(TEMP_ROOT); } catch {}
  const active = new Set([...jobs.values()].filter(j => j.status === "running").map(j => path.basename(j.tempDir)));
  for (const e of entries) if (!active.has(e)) fs.rm(path.join(TEMP_ROOT, e), { recursive: true, force: true }, () => {});
}

async function ensureYtdlp() {
  fs.mkdirSync(USER_BIN, { recursive: true });
  fs.mkdirSync(TEMP_ROOT, { recursive: true });
  for (const leftover of ["yt-dlp-new", "yt-dlp-old", "yt-dlp.exe"]) fs.rmSync(path.join(USER_BIN, leftover), { recursive: true, force: true });
  const [current, shipped] = await Promise.all([fs.existsSync(YTDLP) ? ytdlpVersion(YTDLP) : null, ytdlpVersion(path.join(BUNDLED_YTDLP_DIR, "yt-dlp.exe"))]);
  ytdlpVer = current;
  if (!current || (shipped && shipped > current)) {
    fs.rmSync(YTDLP_DIR, { recursive: true, force: true });
    fs.cpSync(BUNDLED_YTDLP_DIR, YTDLP_DIR, { recursive: true });
    ytdlpVer = shipped;
  }
}
let ytdlpVer = null;

async function fetchBuf(url, maxBytes) {
  const r = await net.fetch(url, { redirect: "follow", headers: { "User-Agent": "videocut", Accept: "*/*" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const finalHost = new URL(r.url || url).hostname;
  if (!/(^|\.)github\.com$|(^|\.)githubusercontent\.com$/.test(finalHost)) throw new Error("Unexpected redirect");
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("File too large");
  return buf;
}

async function installYtdlpUpdate() {
  let tag;
  try { tag = JSON.parse((await fetchBuf("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest", 1e6)).toString("utf8")).tag_name; }
  catch (e) { throw new Error("Cannot reach GitHub (" + e.message + ")"); }
  if (typeof tag !== "string" || !/^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(tag)) throw new Error("Version not found");
  const current = ytdlpVer || await ytdlpVersion();
  const forceForTest = !app.isPackaged && process.env.VIDEOCUT_TEST_UPDATE === "1";
  if (current && current >= tag && !forceForTest) return { updated: false, version: current };

  const sums = (await fetchBuf(`${YTDLP_REPO}/download/${tag}/SHA2-256SUMS`, 1e6)).toString("utf8");
  const line = sums.split(/\r?\n/).find(l => /\s\*?yt-dlp_win\.zip$/.test(l.trim()));
  const expected = line && line.trim().split(/\s+/)[0].toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected || "")) throw new Error("Hash not found");
  const zip = await fetchBuf(`${YTDLP_REPO}/download/${tag}/yt-dlp_win.zip`, 200 * 1048576);
  if (require("crypto").createHash("sha256").update(zip).digest("hex") !== expected) throw new Error("Hash mismatch");

  const zipFile = path.join(USER_BIN, "yt-dlp_win.zip");
  const newDir = path.join(USER_BIN, "yt-dlp-new"), oldDir = path.join(USER_BIN, "yt-dlp-old");
  fs.rmSync(newDir, { recursive: true, force: true });
  fs.mkdirSync(newDir);
  fs.writeFileSync(zipFile, zip);
  try {
    await new Promise((res, rej) => execFile(TAR, ["-xf", zipFile, "-C", newDir], { windowsHide: true, timeout: 120000 }, e => (e ? rej(e) : res())));
  } finally { fs.rmSync(zipFile, { force: true }); }
  const v = await ytdlpVersion(path.join(newDir, "yt-dlp.exe"));
  if (v !== tag) { fs.rmSync(newDir, { recursive: true, force: true }); throw new Error("New version unusable"); }

  fs.rmSync(oldDir, { recursive: true, force: true });
  fs.renameSync(YTDLP_DIR, oldDir);
  try { fs.renameSync(newDir, YTDLP_DIR); } catch (e) { fs.renameSync(oldDir, YTDLP_DIR); throw e; }
  fs.rm(oldDir, { recursive: true, force: true }, () => {});
  return { updated: true, version: tag };
}

let ready = new Promise(() => {});
let updating = null;
async function updateYtdlp(force = false) {
  if (updating) return updating;
  if (!force && Date.now() - (settings.lastUpdateCheck || 0) < UPDATE_EVERY_MS) return { skipped: true };
  if ([...jobs.values()].some(j => j.status === "running")) return { busy: true };
  updating = (async () => {
    try {
      const r = await installYtdlpUpdate();
      settings.lastUpdateCheck = Date.now(); saveSettings();
      ytdlpVer = r.version;
      return { updated: r.updated, after: r.version };
    } catch (e) {
      return { error: "Update failed: " + e.message };
    }
  })().finally(() => { updating = null; });
  return updating;
}

// ---------------------------------------------------------------------------
// Video info extraction
// ---------------------------------------------------------------------------

function cleanError(stderr) {
  const lines = stderr.split(/\r?\n/).filter(l => l.includes("ERROR"))
    .map(l => l.replace(/^.*ERROR:\s*(\[[^\]]+\]\s*[\w-]+:\s*)?/, "").trim());
  const msg = lines.join("\n");
  if (/ip address is blocked|blocked from accessing|your ip/i.test(msg)) return "The site blocks downloads from your connection (IP address). Try again later or from another connection.";
  if (/unable to obtain file audio codec|does not contain any (audio )?stream|no audio/i.test(msg)) return "This video has no audio: cannot make an audio file.";
  if (/unsupported url|no video (could be |was )?found|no media found|there'?s no video|no video formats found|not a video/i.test(msg)) return "No video found at this link (page without video or unsupported site).";
  if (/sign in to confirm your age|age-restricted|age restricted/i.test(msg)) return "This video is age-restricted: cannot download without being signed in.";
  if (/login|log in|sign in|logged-in|authenticat|cookies|members only|subscriber|empty media response|rate-limit reached|requires an account/i.test(msg)) return "This content requires signing in to the site (private account, members only, or site blocks anonymous visitors).";
  if (/private/i.test(msg)) return "This video is private.";
  if (/429|too many requests/i.test(msg)) return "The site is rate-limiting downloads. Try again in a few minutes.";
  if (/geo|not available in your country|region/i.test(msg)) return "This video is not available in your country.";
  if (/unavailable|removed|not available|does not exist|404/i.test(msg)) return "This video is unavailable (deleted, private, or blocked).";
  if (/getaddrinfo|resolve|network|timed? ?out|connection|unable to download webpage/i.test(msg)) return "Cannot reach the site. Check the link and your internet connection.";
  return msg.slice(0, 400) || "Cannot read this video.";
}

const infos = new Map();
const MAX_INFOS = 300;
const httpUrl = s => { try { const u = new URL(s); return (u.protocol === "https:" || u.protocol === "http:") && !isPrivateHost(u.hostname) ? u.toString() : null; } catch { return null; } };

function safeHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (typeof v === "string" && /^[\w-]+$/.test(k) && /^[\x20-\xff]*$/.test(v) && !/^(host|content-length|connection)$/i.test(k)) out[k] = v;
  }
  return out;
}

const has = (codec) => codec !== "none";
function pickPreview(formats, hasVideo) {
  const direct = (formats || []).filter(f => /^https?$/.test(f.protocol || "") && httpUrl(f.url));
  let ok;
  if (hasVideo) {
    const vids = direct.filter(f => has(f.vcodec) && /^(mp4|webm)$/.test(f.ext) && !(f.vcodec === undefined && f.acodec !== "none" && !f.height && f.format_note === "audio only"));
    ok = vids.filter(f => has(f.acodec));
    if (!ok.length) ok = vids;
  } else {
    ok = direct.filter(f => has(f.acodec) && /^(m4a|mp3|mp4|webm|ogg|opus)$/.test(f.ext));
  }
  if (!ok.length) return null;
  const h = f => f.height || 360;
  const score = f => (hasVideo ? (h(f) <= 720 ? h(f) : -h(f)) + (has(f.acodec) && f.acodec ? 0.5 : 0) : (f.abr || f.tbr || 0));
  return formatSource(ok.sort((a, b) => score(b) - score(a))[0]);
}

function formatSource(f) {
  const headers = safeHeaders(f.http_headers);
  if (typeof f.cookies === "string" && /^[\x20-\xff]*$/.test(f.cookies)) {
    headers.Cookie = f.cookies.split(";").map(c => c.trim()).filter(c => /^[^=]+=/.test(c)).map(c => c.replace(/;?\s*(Domain|Path|Expires|Max-Age|Secure|HttpOnly)=?[^;]*/gi, "")).join("; ");
  }
  return { url: httpUrl(f.url), headers };
}

function pickFrameSource(formats) {
  const vids = (formats || []).filter(f => (f.vcodec ? f.vcodec !== "none" : /^(mp4|webm|mov|flv)$/.test(f.ext || "")) && httpUrl(f.url)
    && /^(https?|m3u8|m3u8_native)$/.test(f.protocol || ""));
  if (!vids.length) return null;
  const h = f => f.height || 360;
  const score = f => (/^https?$/.test(f.protocol) ? 10000 : 0) + (h(f) >= 144 && h(f) <= 360 ? 5000 - h(f) : -h(f));
  return formatSource(vids.sort((a, b) => score(b) - score(a))[0]);
}

function pickStillSource(formats) {
  const vids = (formats || []).filter(f => (f.vcodec ? f.vcodec !== "none" : /^(mp4|webm|mov|flv)$/.test(f.ext || "")) && httpUrl(f.url)
    && /^(https?|m3u8|m3u8_native)$/.test(f.protocol || ""));
  if (!vids.length) return null;
  const h = f => f.height || 360;
  const score = f => (/^https?$/.test(f.protocol) ? 10000 : 0) + (h(f) <= 1080 ? h(f) : -h(f));
  return formatSource(vids.sort((a, b) => score(b) - score(a))[0]);
}

function subtitleLangs(j) {
  const out = [];
  const nameOf = list => (Array.isArray(list) ? list.find(x => typeof x?.name === "string")?.name : "") || "";
  const okCode = c => /^[A-Za-z0-9][\w-]{0,19}$/.test(c);
  for (const [code, list] of Object.entries(j.subtitles || {})) {
    if (code === "live_chat" || !okCode(code)) continue;
    out.push({ code, auto: false, label: String(nameOf(list) || code).slice(0, 60) });
  }
  for (const [code, list] of Object.entries(j.automatic_captions || {})) {
    if (!okCode(code) || out.some(o => o.code === code)) continue;
    if (!code.endsWith("-orig") && code !== "fr" && code !== "en") continue;
    out.push({ code, auto: true, label: String(nameOf(list) || code).slice(0, 60) });
  }
  return out.slice(0, 40);
}

function startFromLink(link) {
  let u; try { u = new URL(link); } catch { return 0; }
  const raw = u.searchParams.get("t") || u.searchParams.get("start") || (u.hash.match(/[#&]t=([^&]+)/) || [])[1] || "";
  const m = String(raw).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/);
  if (!raw || !m) return 0;
  return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
}

function formatRates(formats, heights) {
  const kbps = f => finite(f.vbr, 0) || finite(f.tbr, 0) || (finite(f.filesize || f.filesize_approx, 0) && finite(f.duration, 0) ? (f.filesize || f.filesize_approx) * 8 / f.duration / 1000 : 0);
  const audio = Math.max(0, ...formats.filter(f => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none")).map(f => finite(f.abr, 0) || finite(f.tbr, 0)));
  const video = {};
  for (const hh of heights) {
    const k = Math.max(0, ...formats.filter(f => f.vcodec !== "none" && Math.round(f.height) === hh).map(kbps));
    if (k > 0) video[hh] = Math.round(k);
  }
  return { audio: Math.round(audio) || 128, video };
}

function probeDuration(src) {
  if (!src) return Promise.resolve(null);
  const hdr = Object.entries(src.headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  const args = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "-rw_timeout", "10000000",
    "-protocol_whitelist", "https,http,tls,tcp,crypto"];
  if (hdr) args.push("-headers", hdr);
  args.push(src.url);
  return new Promise(resolve => execFile(path.join(FFMPEG_DIR, "ffprobe.exe"), args, { env: CHILD_ENV, windowsHide: true, timeout: 15000 },
    (err, out) => { const d = parseFloat(String(out).trim()); resolve(!err && d > 0 && Number.isFinite(d) ? d : null); }));
}

// ---------------------------------------------------------------------------
// Login sessions (cookies)
// ---------------------------------------------------------------------------

const LOGIN_PARTITION = "persist:connections";
let loginSession = null;
const LOGIN_PRESETS = {
  instagram: "https://www.instagram.com/accounts/login/",
  x: "https://x.com/i/flow/login",
  vimeo: "https://vimeo.com/log_in",
  tiktok: "https://www.tiktok.com/login",
  facebook: "https://www.facebook.com/login",
  reddit: "https://www.reddit.com/login/",
  youtube: "https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/",
};
const DOMAIN_ALIASES = { "x.com": ["twitter.com"], "twitter.com": ["x.com"], "youtube.com": ["google.com"], "youtu.be": ["youtube.com", "google.com"] };

function baseDomain(host) {
  const p = String(host).toLowerCase().replace(/^\.+/, "").split(".");
  if (p.length >= 3 && /^(co|com|net|org|gov|ac|edu)\.[a-z]{2}$/.test(p.slice(-2).join("."))) return p.slice(-3).join(".");
  return p.slice(-2).join(".");
}
const isLoginError = msg => /login|log in|sign in|logged-in|authenticat|cookies|members only|subscriber|empty media response|rate-limit reached|requires an account|age/i.test(msg);

async function cookieFileFor(url) {
  if (!loginSession) return null;
  let host; try { host = new URL(url).hostname; } catch { return null; }
  const base = baseDomain(host);
  const bases = [base, ...(DOMAIN_ALIASES[base] || [])];
  const all = await loginSession.cookies.get({});
  const mine = all.filter(c => { const d = c.domain.replace(/^\./, "").toLowerCase(); return bases.some(b => d === b || d.endsWith("." + b)); })
    .filter(c => !/[\t\r\n]/.test(c.name + c.value + c.path + c.domain));
  if (!mine.length) return null;
  const lines = mine.map(c => {
    const dom = c.hostOnly ? c.domain.replace(/^\./, "") : "." + c.domain.replace(/^\./, "");
    return [dom, c.hostOnly ? "FALSE" : "TRUE", c.path || "/", c.secure ? "TRUE" : "FALSE", Math.floor(c.expirationDate || 0), c.name, c.value].join("\t");
  });
  const file = path.join(TEMP_ROOT, `c-${require("crypto").randomUUID()}.txt`);
  fs.writeFileSync(file, "# Netscape HTTP Cookie File\n" + lines.join("\n") + "\n", { mode: 0o600 });
  return file;
}
const dropFile = f => f && fs.rm(f, { force: true }, () => {});

async function loginList() {
  if (!loginSession) return [];
  const groups = new Map();
  for (const c of await loginSession.cookies.get({})) {
    const b = baseDomain(c.domain);
    groups.set(b, (groups.get(b) || 0) + 1);
  }
  return [...groups.entries()].map(([domain, count]) => ({ domain, count })).sort((a, b) => a.domain.localeCompare(b.domain));
}

async function loginForget(domain) {
  if (!loginSession || typeof domain !== "string") return;
  for (const c of await loginSession.cookies.get({})) {
    if (baseDomain(c.domain) !== domain) continue;
    const host = c.domain.replace(/^\./, "");
    await loginSession.cookies.remove(`http${c.secure ? "s" : ""}://${host}${c.path || "/"}`, c.name).catch(() => {});
  }
  await loginSession.cookies.flushStore().catch(() => {});
}

function openLoginWindow(target) {
  const url = LOGIN_PRESETS[target] || validateUrl(target);
  if (!url || !mainWindow) return false;
  const win = new BrowserWindow({
    parent: mainWindow, width: 1000, height: 820, autoHideMenuBar: true,
    title: "Sign in â€” " + new URL(url).hostname, backgroundColor: "#ffffff",
    webPreferences: { partition: LOGIN_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: !app.isPackaged },
  });
  win.on("page-title-updated", e => e.preventDefault());
  win.on("closed", async () => { await loginSession?.cookies.flushStore().catch(() => {}); mainWindow?.webContents.send("login-changed"); });
  win.loadURL(url);
  return true;
}

const SITE_NAMES = { Youtube: "YouTube", Twitter: "X (Twitter)", Instagram: "Instagram", TikTok: "TikTok", Dailymotion: "Dailymotion", Vimeo: "Vimeo", Facebook: "Facebook", Reddit: "Reddit", TwitchClips: "Twitch", TwitchVod: "Twitch", Soundcloud: "SoundCloud", Generic: "Web page" };

// ---------------------------------------------------------------------------
// getInfo IPC
// ---------------------------------------------------------------------------

const termsAccepted = () => settings?.terms?.version === TERMS_VERSION;
const TERMS_ERROR = { error: "Accept the terms of use to use VideoCut." };

async function getInfo(url) {
  try {
    if (!termsAccepted()) return TERMS_ERROR;
    const link = validateUrl(url);
    if (!link) return { error: "Not a valid link.\nPaste the full address of a video (starts with https://...)." };
    await ready;
    if (updating) await updating;
    const infoArgs = extra => [...BASE_ARGS, "--no-warnings", "--socket-timeout", "15", "--playlist-items", "1", "-J", ...extra, "--", link];
    let r = await run(infoArgs([]), { timeout: 60000 });
    let useCookies = false;
    if (r.err && !r.err.killed && isLoginError(r.stderr)) {
      const cf = await cookieFileFor(link);
      if (!cf) return { error: cleanError(r.stderr) + "\nSign in to this site in the app, then try again.", loginUrl: link };
      try { r = await run(infoArgs(["--cookies", cf]), { timeout: 60000 }); } finally { dropFile(cf); }
      useCookies = true;
      if (r.err && !r.err.killed && isLoginError(r.stderr)) return { error: cleanError(r.stderr) + "\nYour sign-in to this site is not sufficient (or expired): sign in again.", loginUrl: link };
    }
    if (r.err?.killed) return { error: "The site is taking too long to respond. Try again." };
    if (r.err) return { error: cleanError(r.stderr) };
    let j;
    try { j = JSON.parse(r.stdout); } catch (e) {
      console.error("[getInfo] JSON parse error from yt-dlp stdout:", e);
      return { error: "Unreadable response from yt-dlp." };
    }
    let isPlaylist = /[?&]list=/.test(link) || /\/(playlist|sets|album)\b/i.test(new URL(link).pathname);
    if (j._type === "playlist") { isPlaylist = true; j = (j.entries || []).find(Boolean); }
    if (!j || j._type === "url" || (!j.formats?.length && !j.url)) return { error: "No video found at this link (page without video or unsupported site)." };

    const formats = j.formats || [j];
    const hasVideo = formats.some(f => f.vcodec && f.vcodec !== "none") || (!!j.vcodec && j.vcodec !== "none") || (j.width > 0)
      || formats.some(f => f.vcodec === undefined && /^(mp4|webm|mov|flv)$/.test(f.ext));
    const hasAudio = formats.some(f => f.acodec !== "none");
    const isYouTube = j.extractor_key === "Youtube" && /^[A-Za-z0-9_-]{11}$/.test(j.id || "");
    const preview = isYouTube ? null : pickPreview(formats, hasVideo);
    let duration = finite(j.duration) > 0 ? j.duration : Math.max(0, ...formats.map(f => finite(f.duration, 0))) || null;
    if (!duration && !j.is_live) duration = await probeDuration(preview);
    const heights = [...new Set(formats.filter(f => f.vcodec !== "none" && f.height > 0).map(f => Math.round(f.height)))].sort((a, b) => b - a);
    const token = require("crypto").randomUUID();
    const title = String(j.title || j.id || "Video").slice(0, 300);
    const site = SITE_NAMES[j.extractor_key] || String(j.extractor_key || j.extractor || "").replace(/[^\w .-]/g, "");
    const entry = {
      title, site,
      url: httpUrl(j.webpage_url) || link, duration, hasVideo, hasAudio, preview, heights, useCookies,
      thumb: httpUrl(j.thumbnail) ? { url: httpUrl(j.thumbnail), headers: {} } : null,
      frameSrc: hasVideo && duration ? pickFrameSource(formats) : null,
      stillSrc: hasVideo ? pickStillSource(formats) : null,
      ytId: isYouTube ? j.id : null,
      subs: hasVideo && duration ? subtitleLangs(j) : [],
    };
    infos.set(token, entry);
    while (infos.size > MAX_INFOS) infos.delete(infos.keys().next().value);

    const chapters = duration ? (Array.isArray(j.chapters) ? j.chapters : [])
      .map(c => ({ start: finite(c?.start_time, NaN), end: finite(c?.end_time, NaN), title: String(c?.title || "").slice(0, 120) }))
      .filter(c => c.start >= 0 && c.end > c.start && c.start < duration).slice(0, 100) : [];
    const startAt = duration ? Math.min(Math.max(0, finite(j.start_time, 0) || startFromLink(link)), Math.max(0, duration - 1)) : 0;

    return {
      token, title, channel: String(j.channel || j.uploader || ""), site, url: entry.url,
      width: finite(j.width, 0) || null, height: finite(j.height, 0) || null,
      duration, isLive: !!j.is_live, hasVideo, hasAudio, heights, loggedIn: useCookies,
      youtubeId: isYouTube ? j.id : null, preview: !!entry.preview, thumb: !!entry.thumb,
      frames: !!entry.frameSrc, still: !!entry.stillSrc, rates: formatRates(formats, heights),
      chapters, startAt, subs: entry.subs.map(s => ({ code: s.code, label: s.label, auto: s.auto })), isPlaylist,
    };
  } catch (err) {
    console.error("[getInfo Error]:", err);
    return { error: `Failed to load video info: ${err.message || String(err)}` };
  }
}

// ---------------------------------------------------------------------------
// Frame extraction
// ---------------------------------------------------------------------------

const frameCache = new Map();
async function frameAt(token, t) {
  const entry = infos.get(String(token));
  if (!entry?.frameSrc || !entry.duration) return null;
  t = Math.min(Math.max(0, finite(Number(t), 0)), Math.max(0, entry.duration - 0.05));
  const key = token + "@" + t.toFixed(1);
  if (frameCache.has(key)) return frameCache.get(key);
  const src = entry.frameSrc;
  const hdr = Object.entries(src.headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  const grab = at => {
    const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-rw_timeout", "10000000",
      "-protocol_whitelist", "https,http,tls,tcp,crypto,hls", "-ss", at.toFixed(2)];
    if (hdr) args.push("-headers", hdr);
    args.push("-i", src.url, "-frames:v", "1", "-vf", "scale=-2:180", "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "5", "pipe:1");
    return new Promise(resolve => execFile(path.join(FFMPEG_DIR, "ffmpeg.exe"), args,
      { env: CHILD_ENV, windowsHide: true, timeout: 20000, encoding: "buffer", maxBuffer: 4 * 1024 * 1024 },
      (err, out) => resolve(!err && out?.length > 100 && out[0] === 0xff && out[1] === 0xd8 ? "data:image/jpeg;base64," + out.toString("base64") : null)));
  };
  let img = await grab(t);
  if (!img && t > 0.5) img = await grab(Math.max(0, t - (entry.duration - t < 2 ? 1.5 : 0.5)));
  if (img) {
    frameCache.set(key, img);
    while (frameCache.size > 60) frameCache.delete(frameCache.keys().next().value);
  }
  return img;
}

function ffWebInput(src, seek) {
  const hdr = Object.entries(src.headers || {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-rw_timeout", "15000000",
    "-protocol_whitelist", "https,http,tls,tcp,crypto,hls"];
  if (seek !== undefined) args.push("-ss", seek.toFixed(2));
  if (hdr) args.push("-headers", hdr);
  args.push("-i", src.url);
  return args;
}

async function saveImage(src, fileName, extra) {
  if (!isDir(settings.downloadDir)) return { error: "Destination folder no longer exists. Choose another." };
  const dir = path.join(TEMP_ROOT, "img-" + require("crypto").randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, fileName);
  try {
    const ok = await new Promise(resolve => execFile(path.join(FFMPEG_DIR, "ffmpeg.exe"), [...src, ...extra, "-frames:v", "1", out],
      { env: CHILD_ENV, windowsHide: true, timeout: 45000 }, err => resolve(!err && fs.existsSync(out))));
    if (!ok) return { error: "Cannot retrieve this image." };
    const dest = await finalizeFile(out, settings.downloadDir);
    const id = String(++jobCounter);
    jobs.set(id, { id, status: "done", files: [dest] });
    return { id, file: path.basename(dest) };
  } catch (e) {
    return { error: "Cannot save image (" + (e.code || e.message) + ")." };
  } finally { fs.rm(dir, { recursive: true, force: true }, () => {}); }
}

async function snapshot(o) {
  const entry = infos.get(String(o?.token));
  if (!entry?.stillSrc || !entry.duration) return { error: "Snapshot not possible for this video." };
  const t = Math.min(Math.max(0, finite(Number(o.t), 0)), Math.max(0, entry.duration - 0.05));
  const crop = CROPS[o.crop] && o.fill !== "blur" ? o.crop : null;
  const extra = crop ? ["-vf", cropFilter(crop, Math.min(1, Math.max(0, finite(Number(o.cropPos), 0.5))))] : [];
  const base = safeName(o.name) || safeName(entry.title) || "image";
  return saveImage(ffWebInput(entry.stillSrc, t), `${base} [${stamp(t)}].png`, extra);
}

async function saveThumb(o) {
  const entry = infos.get(String(o?.token));
  if (!entry?.thumb) return { error: "This video has no thumbnail." };
  const base = safeName(o.name) || safeName(entry.title) || "thumbnail";
  return saveImage(ffWebInput(entry.thumb), `${base} [thumbnail].jpg`, ["-q:v", "2"]);
}

// ---------------------------------------------------------------------------
// Playlist entries
// ---------------------------------------------------------------------------

async function playlistEntries(url) {
  if (!termsAccepted()) return TERMS_ERROR;
  const link = validateUrl(url);
  if (!link) return { error: "Not a valid link." };
  await ready;
  const r = await run([...BASE_ARGS, "--yes-playlist", "--flat-playlist", "--no-warnings", "--socket-timeout", "15",
    "--playlist-end", "200", "-J", "--", link], { timeout: 120000 });
  if (r.err) return { error: r.err.killed ? "The site is taking too long to respond. Try again." : cleanError(r.stderr) };
  let j;
  try { j = JSON.parse(r.stdout); } catch { return { error: "Unreadable response from yt-dlp." }; }
  const list = j._type === "playlist" ? (j.entries || []) : [j];
  const entries = list.filter(Boolean)
    .map(e => ({ url: validateUrl(String(e.url || e.webpage_url || "")), title: String(e.title || e.id || "").slice(0, 300) }))
    .filter(e => e.url && !/^\[(private|deleted)/i.test(e.title));
  return { title: String(j.title || "").slice(0, 300), entries: entries.slice(0, 200) };
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

const jobs = new Map();
let jobCounter = 0;

const stamp = sec => {
  const s = Math.floor(sec), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? h + "h" : "") + String(m).padStart(2, "0") + "m" + String(r).padStart(2, "0") + "s";
};

const CROPS = { "9:16": 9 / 16, "1:1": 1, "4:5": 4 / 5 };
const CROP_TAGS = { "9:16": "9x16", "1:1": "1x1", "4:5": "4x5" };
const LOGO_CORNERS = new Set(["tl", "tr", "bl", "br"]);
const MAX_SEGMENTS = 20;

const SPEEDS = new Set([0.5, 0.75, 1, 1.25, 1.5, 2]);
const SIZE_TARGETS = new Set([0, 10, 25, 50]);

function safeName(name) {
  if (typeof name !== "string") return "";
  let s = name.normalize("NFC").replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ").replace(/\s+/g, " ").trim();
  s = s.replace(/[. ]+$/, "").slice(0, 150).trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = "_" + s;
  return s;
}

function buildArgs({ url, start, end, duration, mode, format, quality, aQuality, cookieFile, name, ownName }, tempDir) {
  const cut = start > 0.05 || end < duration - 0.05;
  const suffix = cut && !ownName ? ` [${stamp(start)}-${stamp(end)}]` : "";
  const base = name ? name.replace(/%/g, "%%") : "%(title)s";
  const args = [
    ...BASE_ARGS,
    "--newline", "--progress", "--no-mtime", "--windows-filenames", "--trim-filenames", "180",
    "--concurrent-fragments", "4", "--playlist-items", "1",
    "--print", "after_move:filepath", "--no-simulate",
    "-P", tempDir, "-P", `temp:${path.join(tempDir, "parts")}`,
    "-o", `${base}${suffix}.%(ext)s`,
  ];
  if (cut) args.push("--download-sections", `*${start.toFixed(2)}-${end.toFixed(2)}`, "--force-keyframes-at-cuts");

  if (mode === "audio") {
    const a = AUDIO_FORMATS[format];
    args.push("-f", "ba/b", "-x", "--audio-format", a.codec, "--audio-quality", aQuality && aQuality !== "0" ? aQuality + "K" : "0", "--embed-metadata");
    if (a.thumb) args.push("--embed-thumbnail");
  } else {
    const res = quality === "auto" ? "res" : `res:${quality}`;
    if (format === "webm") args.push("-S", `${res},vcodec:vp9,acodec:opus`, "--merge-output-format", "webm/mkv", "--recode-video", "webm");
    else if (format === "avi") args.push("-S", `${res},vcodec:h264,acodec:aac`, "--merge-output-format", "mp4", "--recode-video", "avi");
    else if (format === "mkv") args.push("-S", res, "--merge-output-format", "mkv");
    else if (format === "gif") args.push("-f", "bv*/b", "-S", "res:720,vcodec:h264", "--merge-output-format", "mp4");
    else args.push("-S", `${res},vcodec:h264,acodec:aac`, "--merge-output-format", format);
  }
  if (cookieFile) args.push("--cookies", cookieFile);
  args.push("--", url);
  return { args, cut };
}

async function finalizeFile(src, destDir) {
  const ext = path.extname(src), base = path.basename(src, ext);
  let dest = path.join(destDir, base + ext);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(destDir, `${base} (${i})${ext}`);
  try { await fs.promises.rename(src, dest); }
  catch (e) {
    if (e.code !== "EXDEV") throw e;
    await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    await fs.promises.unlink(src);
  }
  return dest;
}

function sendProgress(job, force) {
  const now = Date.now();
  if (!force && now - job.lastSent < 100) return;
  job.lastSent = now;
  const { id, status, percent, line, error } = job;
  mainWindow?.webContents.send("progress", { id, status, percent, line, error, files: (job.files || []).map(f => path.basename(f)) });
  updateTaskbar();
}

function runTool(job, exe, args, cwd, onLine) {
  const cmd = `${exe} ${args.join(" ")}`;
  console.error(`[runTool command]: ${cmd}`);
  return new Promise(resolve => {
    const proc = spawn(exe, args, { env: CHILD_ENV, windowsHide: true, cwd });
    job.proc = proc;
    const splitter = () => {
      let buf = "";
      return d => {
        buf += d.toString("utf8");
        const ls = buf.split(/\r?\n|\r/);
        buf = ls.pop();
        ls.forEach(l => {
          const t = l.trim();
          if (t) {
            console.error(`[yt-dlp output] ${t}`);
            onLine(t);
          }
        });
      };
    };
    proc.stdout.on("data", splitter());
    proc.stderr.on("data", splitter());
    // Timeout: if no output for 60 seconds, kill the process
    const timeoutMs = 3600000;
    let lastOutputTime = Date.now();
    let killed = false;
    const timeoutId = setInterval(() => {
      if (Date.now() - lastOutputTime > timeoutMs && !killed) {
        console.error("[yt-dlp] No output for 60s, killing process");
        proc.kill();
        killed = true;
        clearInterval(timeoutId);
        onLine("ERROR: Timeout - process killed after 60 seconds of inactivity.");
        resolve(-1);
      }
    }, 1000);
    proc.stdout.on("data", () => { lastOutputTime = Date.now(); });
    proc.stderr.on("data", () => { lastOutputTime = Date.now(); });
    proc.on("error", e => { console.error(`[yt-dlp error]: ${e.message}`); onLine("ERROR: " + e.message); });
    proc.on("close", code => {
      clearInterval(timeoutId);
      job.proc = null;
      resolve(code);
    });
  });
}
const ffTime = line => { const m = line.match(/time=(\d+):(\d+):([\d.]+)/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null; };

function videoCodecArgs(ext) {
  if (ext === ".webm") return ["-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1"];
  if (ext === ".avi") return ["-c:v", "mpeg4", "-q:v", "3"];
  return ["-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p"];
}
function audioCodecArgs(ext, kbps) {
  const b = kbps && kbps !== "0" ? ["-b:a", kbps + "k"] : null;
  return {
    ".mp3": ["-c:a", "libmp3lame", ...(b || ["-q:a", "2"])], ".wav": ["-c:a", "pcm_s16le"], ".flac": ["-c:a", "flac"],
    ".m4a": ["-c:a", "aac", ...(b || ["-b:a", "256k"])], ".ogg": ["-c:a", "libvorbis", ...(b || ["-q:a", "6"])], ".opus": ["-c:a", "libopus", ...(b || ["-b:a", "160k"])],
    ".webm": ["-c:a", "libopus", "-b:a", "160k"], ".avi": ["-c:a", "libmp3lame", "-q:a", "2"],
  }[ext] || ["-c:a", "aac", "-b:a", "192k"];
}
const FFMPEG = () => path.join(FFMPEG_DIR, "ffmpeg.exe");

const AUDIO_EXTS = new Set([".mp3", ".wav", ".flac", ".m4a", ".ogg", ".opus"]);
const needsPost = p => !!(p.gif || p.crop || p.speed !== 1 || p.mute || p.sizeMB || p.fade || p.norm || p.boomerang || p.text || p.logo || p.burnSubs || p.keep);

// ---------------------------------------------------------------------------
// Silence detection & SponsorBlock
// ---------------------------------------------------------------------------

const SILENCE_PAD = 0.15;
async function detectSilences(job, file) {
  const found = [];
  let start = null;
  await runTool(job, FFMPEG(), ["-hide_banner", "-nostdin", "-i", file, "-vn", "-af", "silencedetect=noise=-35dB:d=0.7", "-f", "null", "-"], path.dirname(file), line => {
    let m;
    if ((m = line.match(/silence_start: (-?[\d.]+)/))) start = Math.max(0, +m[1]);
    else if ((m = line.match(/silence_end: ([\d.]+)/)) && start !== null) { found.push([start, +m[1]]); start = null; }
  });
  if (start !== null) found.push([start, Infinity]);
  return found.map(([s, e]) => [s === 0 ? 0 : s + SILENCE_PAD, e - SILENCE_PAD]).filter(([s, e]) => e - s >= 0.3);
}

const SB_CATEGORIES = ["sponsor", "selfpromo", "interaction"];
async function sponsorSegments(videoId) {
  const prefix = require("crypto").createHash("sha256").update(videoId).digest("hex").slice(0, 4);
  const url = `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${encodeURIComponent(JSON.stringify(SB_CATEGORIES))}&actionTypes=${encodeURIComponent('["skip"]')}`;
  const r = await Promise.race([net.fetch(url, { headers: { "User-Agent": "videocut", Accept: "application/json" } }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 12000))]);
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const list = JSON.parse((await r.text()).slice(0, 2e6));
  const v = Array.isArray(list) ? list.find(x => x?.videoID === videoId) : null;
  return (v?.segments || []).map(s => [Number(s?.segment?.[0]), Number(s?.segment?.[1])]).filter(([s, e]) => s >= 0 && e > s).slice(0, 100);
}

function toFileTime(ranges, parts) {
  const out = [];
  let offset = 0;
  for (const part of parts) {
    for (const [s, e] of ranges) {
      const a = Math.max(s, part.start), b = Math.min(e, part.end);
      if (b > a) out.push([a - part.start + offset, b - part.start + offset]);
    }
    offset += part.end - part.start;
  }
  return out;
}

function keepFrom(removed, duration) {
  const sorted = removed.map(([s, e]) => [Math.max(0, s), Math.min(duration, e)]).filter(([s, e]) => e - s > 0.05).sort((x, y) => x[0] - y[0]);
  if (!sorted.length) return null;
  const keep = [];
  let t = 0;
  for (const [s, e] of sorted) { if (s - t > 0.05) keep.push([t, s]); t = Math.max(t, e); }
  if (duration - t > 0.05) keep.push([t, duration]);
  const total = keep.reduce((a, [s, e]) => a + e - s, 0);
  return total >= 0.5 && total < duration - 0.05 ? keep.slice(0, 400) : null;
}
const keptDuration = keep => keep.reduce((a, [s, e]) => a + e - s, 0);
const keepExpr = keep => keep.map(([s, e]) => `between(t\\,${s.toFixed(3)}\\${e.toFixed(3)})`).join("+");

const cropFilter = (crop, cropPos) => {
  const r = CROPS[crop], pos = cropPos.toFixed(4);
  return `crop=w=trunc(min(iw\\,ih*${r})/2)*2:h=trunc(min(ih\\,iw/${r})/2)*2:x=(iw-ow)*${pos}:y=(ih-oh)*${pos}`;
};
const even = n => Math.max(2, Math.floor(n / 2) * 2);

const FONT_CANDIDATES = ["arialbd.ttf", "segoeuib.ttf", "arial.ttf"].map(f => path.join(process.env.SystemRoot || "C:\\Windows", "Fonts", f));
function ensureFont(dir) {
  const f = FONT_CANDIDATES.find(p => fs.existsSync(p));
  if (!f) return false;
  fs.mkdirSync(path.join(dir, "fonts"), { recursive: true });
  const dest = path.join(dir, "fonts", "font.ttf");
  if (!fs.existsSync(dest)) fs.copyFileSync(f, dest);
  return true;
}

function probeMedia(file) {
  return new Promise(resolve => execFile(path.join(FFMPEG_DIR, "ffprobe.exe"),
    ["-v", "error", "-show_entries", "stream=codec_type,width,height:stream_disposition=attached_pic:format=duration", "-of", "json", file],
    { env: CHILD_ENV, windowsHide: true, timeout: 15000 }, (err, out) => {
      try {
        const j = JSON.parse(String(out));
        const v = (j.streams || []).find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
        const d = parseFloat(j.format?.duration);
        resolve({ duration: d > 0 ? d : null, width: v?.width || 0, height: v?.height || 0, audio: (j.streams || []).some(s => s.codec_type === "audio") });
      } catch { resolve({ duration: null, width: 0, height: 0, audio: true }); }
    }));
}

// ---------------------------------------------------------------------------
// Post-processing
// ---------------------------------------------------------------------------

async function postProcess(job, src, p, m, report) {
  const ext = path.extname(src), audioOnly = AUDIO_EXTS.has(ext), dir = path.dirname(src);
  const speed = p.speed, boomerang = p.boomerang && !audioOnly;
  const outDur = Math.max(0.1, (p.keep ? keptDuration(p.keep) : m.duration || p.duration) / speed * (boomerang ? 2 : 1));
  const FADE = Math.min(0.6, outDur / 4).toFixed(2), fadeOutAt = Math.max(0, outDur - FADE).toFixed(2);
  const graph = [];
  let n = 0;
  const label = k => `${k}${++n}`;

  let a = "0:a", aChanged = false;
  const aStep = f => { const o = label("a"); graph.push(`[${a}]${f}[${o}]`); a = o; aChanged = true; };
  const withAudio = m.audio && !(p.mute && !audioOnly) && !p.gif;
  if (withAudio) {
    if (p.keep) aStep(`aselect='${keepExpr(p.keep)}',asetpts=N/SR/TB`);
    if (speed !== 1) aStep(`atempo=${speed}`);
    if (boomerang) { const x = label("a"), y = label("a"), r = label("a"), o = label("a");
      graph.push(`[${a}]asplit=2[${x}][${y}]`, `[${y}]areverse[${r}]`, `[${x}][${r}]concat=n=2:v=0:a=1[${o}]`); a = o; aChanged = true; }
    if (p.norm) aStep("loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000");
    if (p.fade) aStep(`afade=t=in:st=0:d=${FADE},afade=t=out:st=${fadeOutAt}:d=${FADE}`);
  }

  const tags = [p.crop && CROP_TAGS[p.crop] + (p.fill === "blur" ? " blur" : ""), speed !== 1 && `x${speed}`,
    boomerang && "boomerang", p.mute && !audioOnly && !p.gif && "noaudio"].filter(Boolean);
  const out = src.slice(0, -ext.length) + (tags.length ? " " + tags.join(" ") : p.gif ? "" : " final") + (p.gif ? ".gif" : ext);
  const args = ["-hide_banner", "-nostdin", "-y", "-i", src];

  if (audioOnly) {
    if (aChanged) args.push("-filter_complex", graph.join(";"), "-map", `[${a}]`);
    else args.push("-map", "0:a");
    args.push("-vn", ...audioCodecArgs(ext, p.aQuality));
  } else {
    let v = "0:v", vChanged = false, W = m.width || 1280, H = m.height || 720;
    const vStep = f => { const o = label("v"); graph.push(`[${v}]${f}[${o}]`); v = o; vChanged = true; };
    if (p.keep) vStep(`select='${keepExpr(p.keep)}',setpts=N/FRAME_RATE/TB`);
    if (p.crop && p.fill === "blur") {
      const r = CROPS[p.crop];
      let OW = W / H >= r ? H : W, OH = OW / r;
      const k = Math.min(1, 1920 / Math.max(OW, OH));
      OW = even(OW * k); OH = even(OH * k);
      const bw = even(OW / 4), bh = even(OH / 4);
      const blurRadius = Math.max(1, Math.min(bw, bh) / 4);
      const s1 = label("v"), s2 = label("v"), bg = label("v"), fg = label("v"), o = label("v");
      graph.push(`[${v}]split=2[${s1}][${s2}]`,
        `[${s1}]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=${blurRadius}:2,scale=${OW}:${OH},setsar=1[${bg}]`,
        `[${s2}]scale=${OW}:${OH}:force_original_aspect_ratio=decrease,setsar=1[${fg}]`,
        `[${bg}][${fg}]overlay=(W-w)/2:(H-h)/2[${o}]`);
      v = o; vChanged = true; W = OW; H = OH;
    } else if (p.crop) {
      const r = CROPS[p.crop];
      vStep(cropFilter(p.crop, p.cropPos));
      [W, H] = [even(Math.min(W, H * r)), even(Math.min(H, W / r))];
    }
    if (speed !== 1) vStep(`setpts=PTS/${speed}`);
    if (p.burnSubs && ensureFont(dir)) {
      fs.writeFileSync(path.join(dir, "st.srt"), p.burnSubs);
      vStep("subtitles=st.srt:fontsdir=fonts:force_style='FontName=Arial,Bold=1,FontSize=17,Outline=1.6,Shadow=0,MarginV=16'");
    }
    if (boomerang) { const x = label("v"), y = label("v"), r = label("v"), o = label("v");
      graph.push(`[${v}]split=2[${x}][${y}]`, `[${y}]reverse[${r}]`, `[${x}][${r}]concat=n=2:v=1:a=0[${o}]`); v = o; vChanged = true; }
    if (p.text && ensureFont(dir)) {
      fs.writeFileSync(path.join(dir, "text.txt"), p.text);
      const fsz = Math.round(Math.max(14, Math.min(W / 13, (1.6 * W) / Math.max(10, [...p.text].length))));
      const margin = Math.round(H * 0.06);
      vStep(`drawtext=fontfile=fonts/font.ttf:textfile=text.txt:expansion=none:fontcolor=white:fontsize=${fsz}`
        + `:borderw=${Math.max(2, Math.round(fsz / 12))}:bordercolor=black@0.85:x=(w-text_w)/2:y=${p.textPos === "bottom" ? `h-text_h-${margin}` : margin}`);
    }
    if (p.logo) {
      args.push("-i", p.logo);
      const lw = even(Math.min(W, H) * 0.2), mg = Math.round(Math.min(W, H) * 0.04);
      const x = p.logoPos[1] === "l" ? mg : `W-w-${mg}`, y = p.logoPos[0] === "t" ? mg : `H-h-${mg}`;
      const lg = label("l"), o = label("v");
      graph.push(`[1:v]scale=${lw}:-1,format=rgba,colorchannelmixer=aa=0.9[${lg}]`, `[${v}][${lg}]overlay=${x}:${y}:format=auto[${o}]`);
      v = o; vChanged = true;
    }
    if (p.fade) vStep(`fade=t=in:st=0:d=${FADE},fade=t=out:st=${fadeOutAt}:d=${FADE}`);

    if (p.gif) {
      const x = label("v"), y = label("v"), pal = label("v"), o = label("v");
      graph.push(`[${v}]fps=12,scale='if(gte(iw,ih),min(iw,480),-2)':'if(gte(iw,ih),-2,min(ih,480))':flags=lanczos,split=2[${x}][${y}]`,
        `[${x}]palettegen=max_colors=192:stats_mode=diff[${pal}]`, `[${y}][${pal}]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle[${o}]`);
      args.push("-filter_complex", graph.join(";"), "-map", `[${o}]`, "-loop", "0", out);
    } else if (p.sizeMB) {
      // Two-pass encoding for target file size (works with or without audio)
      const aK = withAudio ? 96 : 0; // audio bitrate in kbps (0 if no audio)
      const targetBytes = p.sizeMB * 1024 * 1024;
      const overheadFactor = 0.93; // container overhead ~7%
      const totalBits = targetBytes * 8 * overheadFactor;
      const vK = Math.max(80, Math.floor(totalBits / 1000 / outDur - aK));

      if (vK < 80) {
        // Target too small - warn but continue with minimum bitrate
        const minMB = Math.ceil((80 + aK) * outDur / 8 / 1024 / overheadFactor);
        job.note = (job.note ? job.note + "; " : "") + `Target ${p.sizeMB} MB too small for ${outDur.toFixed(1)}s video (min ~${minMB} MB)`;
      }

      if (vK < 400) vStep("scale=-2:'min(ih,480)'");
      else if (vK < 1000) vStep("scale=-2:'min(ih,720)'");
      if (vChanged || p.sizeMB) vStep("scale=trunc(iw/2)*2:trunc(ih/2)*2");
      if (graph.length) args.push("-filter_complex", graph.join(";"));

      const acodec = ext === ".webm" ? "libopus" : ext === ".avi" ? "libmp3lame" : "aac";

      // Build pass 1 and pass 2 codec args based on container format
      const passLog = path.join(dir, "ffmpeg2pass");
      let vcodec1, vcodec2, passFormat;
      if (ext === ".webm") {
        // VP9 two-pass
        passFormat = "webm";
        vcodec1 = ["-c:v", "libvpx-vp9", "-b:v", `${vK}k`, "-deadline", "good", "-cpu-used", "2", "-row-mt", "1", "-pass", "1", "-passlogfile", passLog, "-f", "webm", "-y", "NUL"];
        vcodec2 = ["-c:v", "libvpx-vp9", "-b:v", `${vK}k`, "-deadline", "good", "-cpu-used", "2", "-row-mt", "1", "-pass", "2", "-passlogfile", passLog];
      } else if (ext === ".avi") {
        // MPEG-4 two-pass
        passFormat = "avi";
        vcodec1 = ["-c:v", "mpeg4", "-q:v", "3", "-maxrate", `${vK}k`, "-bufsize", `${vK * 2}k`, "-pass", "1", "-passlogfile", passLog, "-f", "avi", "-y", "NUL"];
        vcodec2 = ["-c:v", "mpeg4", "-q:v", "3", "-maxrate", `${vK}k`, "-bufsize", `${vK * 2}k`, "-pass", "2", "-passlogfile", passLog];
      } else {
        // H.264/HEVC two-pass (mp4, mkv, mov)
        passFormat = "mp4";
        vcodec1 = ["-c:v", "libx264", "-b:v", `${vK}k`, "-maxrate", `${vK}k`, "-bufsize", `${vK * 2}k`, "-preset", "medium", "-pix_fmt", "yuv420p", "-pass", "1", "-passlogfile", passLog, "-f", "mp4", "-y", "NUL"];
        vcodec2 = ["-c:v", "libx264", "-b:v", `${vK}k`, "-maxrate", `${vK}k`, "-bufsize", `${vK * 2}k`, "-preset", "medium", "-pix_fmt", "yuv420p", "-pass", "2", "-passlogfile", passLog];
      }

      // Build pass 1 args
      args.push(...(vChanged ? ["-map", `[${v}]`] : ["-map", "0:v:0"]), ...vcodec1);
      if (withAudio) {
        if (aChanged) args.push("-map", `[${a}]`, "-c:a", acodec, "-b:a", `${aK}k`);
        else args.push("-map", "0:a:0", "-c:a", acodec, "-b:a", `${aK}k`);
      } else {
        args.push("-an");
      }
      if (ext === ".mp4" || ext === ".mov") args.push("-movflags", "+faststart");
      args.push("-f", passFormat, "-y", "NUL");

      const code1 = await runTool(job, FFMPEG(), args, dir, line => { const t = ffTime(line); if (t !== null) report(Math.min(0.5, t / outDur / 2)); });
      if (code1 !== 0) throw new Error("Two-pass encoding failed (pass 1)");

      // Pass 2
      args = ["-hide_banner", "-nostdin", "-y", "-i", src];
      if (graph.length) args.push("-filter_complex", graph.join(";"));
      args.push(...(vChanged ? ["-map", `[${v}]`] : ["-map", "0:v:0"]), ...vcodec2);
      if (withAudio) {
        if (aChanged) args.push("-map", `[${a}]`, "-c:a", acodec, "-b:a", `${aK}k`);
        else args.push("-map", "0:a:0", "-c:a", acodec, "-b:a", `${aK}k`);
      } else {
        args.push("-an");
      }
      if (ext === ".mp4" || ext === ".mov") args.push("-movflags", "+faststart");
      args.push(out);

      const code2 = await runTool(job, FFMPEG(), args, dir, line => { const t = ffTime(line); if (t !== null) report(0.5 + Math.min(0.5, t / outDur / 2)); });
      if (code2 !== 0 || !fs.existsSync(out)) throw new Error("Two-pass encoding failed (pass 2)");

      // Verify output size
      const stats = fs.statSync(out);
      const actualMB = (stats.size / 1024 / 1024).toFixed(2);
      const targetMB = p.sizeMB;
      const pct = ((stats.size - targetBytes) / targetBytes * 100).toFixed(1);
      job.note = (job.note ? job.note + "; " : "") + `Output: ${actualMB} MB (target: ${targetMB} MB, ${pct > 0 ? '+' : ''}${pct}%)`;

      // Verify with ffprobe
      try {
        const probe = await probeMedia(out);
        job.note += ` | Verified: ${probe.duration?.toFixed(1)}s, ${probe.video ? 'video' : 'no video'}, ${probe.audio ? 'audio' : 'no audio'}`;
      } catch (e) {
        job.note += " | Verification failed";
      }

      fs.rmSync(src, { force: true });
      return out;
    } else {
      // Single-pass encoding (CRF or bitrate-limited)
      let vcodec = videoCodecArgs(ext);
      const aK = withAudio ? 96 : 0;
      if (p.sizeMB) {
        const vK = Math.max(80, Math.floor((p.sizeMB * 8 * 1024 * 0.93) / outDur - aK));
        if (vK < 400) vStep("scale=-2:'min(ih,480)'");
        else if (vK < 1000) vStep("scale=-2:'min(ih,720)'");
        if (ext === ".webm") vcodec = ["-c:v", "libvpx-vp9", "-crf", "32", "-b:v", `${vK}k`, "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1"];
        else if (ext === ".avi") vcodec = ["-c:v", "mpeg4", "-q:v", "3", "-maxrate", `${vK}k`, "-bufsize", `${vK * 2}k`];
        else vcodec = ["-c:v", "libx264", "-crf", "20", "-maxrate", `${vK}k`, "-bufsize", `${vK * 2}k`, "-preset", "veryfast", "-pix_fmt", "yuv420p"];
      }
      if (vChanged || p.sizeMB) vStep("scale=trunc(iw/2)*2:trunc(ih/2)*2");
      if (graph.length) args.push("-filter_complex", graph.join(";"));
      args.push("-map", vChanged ? `[${v}]` : "0:v:0", ...(vChanged ? vcodec : ["-c:v", "copy"]));
      if (withAudio) {
        const acodec = ext === ".webm" ? "libopus" : ext === ".avi" ? "libmp3lame" : "aac";
        if (aChanged) args.push("-map", `[${a}]`, "-c:a", acodec, "-b:a", p.sizeMB ? `${aK}k` : "192k");
        else if (p.sizeMB) args.push("-map", "0:a:0", "-c:a", acodec, "-b:a", `${aK}k`);
        else args.push("-map", "0:a:0", "-c:a", "copy");
      }
      if (ext === ".mp4" || ext === ".mov") args.push("-movflags", "+faststart");
    }
  }
  if (!p.gif) args.push("-map_metadata", "0", out);
  const code = await runTool(job, FFMPEG(), args, dir, line => { const t = ffTime(line); if (t !== null) report(Math.min(1, t / outDur)); });
  if (code !== 0 || !fs.existsSync(out)) throw new Error(p.gif ? "GIF conversion failed" : "Post-processing failed");
  fs.rmSync(src, { force: true });
  return out;
}

async function concatFiles(job, files, out, report) {
  const list = path.join(path.dirname(out), "list.txt");
  fs.writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"));
  const ext = path.extname(out);
  const base = ["-hide_banner", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", list];
  const onLine = line => { const t = ffTime(line); if (t !== null) report(t); };
  let code = await runTool(job, FFMPEG(), [...base, "-c", "copy", out], path.dirname(out), onLine);
  if ((code !== 0 || !fs.existsSync(out)) && job.status === "running") {
    fs.rmSync(out, { force: true });
    const audioOnly = [".mp3", ".wav", ".flac", ".m4a", ".ogg", ".opus"].includes(ext);
    code = await runTool(job, FFMPEG(), [...base, ...(audioOnly ? [] : videoCodecArgs(ext)), ...audioCodecArgs(ext), out], path.dirname(out), onLine);
  }
  if (code !== 0 || !fs.existsSync(out)) throw new Error("Concatenation failed");
  for (const f of files) fs.rmSync(f, { force: true });
  return out;
}

async function startDownload(opts) {
  if (!termsAccepted()) return TERMS_ERROR;
  const info = infos.get(String(opts?.token));
  if (!info) return { error: "Reload the link before downloading." };
  const known = info.duration;
  const duration = known || 1;
  const raw = known && Array.isArray(opts.segments) && opts.segments.length ? opts.segments : [{ start: opts.start, end: opts.end }];
  if (raw.length > MAX_SEGMENTS) return { error: `${MAX_SEGMENTS} segments max at once.` };
  const segments = raw.map(s => ({
    start: known ? Math.max(0, finite(s?.start, 0)) : 0,
    end: known ? Math.min(duration, finite(s?.end, duration)) : duration,
    name: known ? safeName(s?.name) : "",
  }));
  if (segments.some(s => !(s.end > s.start))) return { error: "For each segment, end must be after start." };
  const mode = opts.mode === "audio" ? "audio" : "video";
  const merge = !!opts.merge && segments.length > 1;
  const crop = mode === "video" && CROPS[opts.crop] ? opts.crop : null;
  const cropPos = Math.min(1, Math.max(0, finite(opts.cropPos, 0.5)));
  if (mode === "video" && !info.hasVideo) return { error: "This link contains only audio: choose Audio." };
  if (mode === "audio" && !info.hasAudio) return { error: "This video has no audio: cannot make an audio file." };
  const format = mode === "audio" ? (AUDIO_FORMATS[opts.format] ? opts.format : "mp3") : (VIDEO_FORMATS.has(opts.format) ? opts.format : "mp4");
  // Prefer standard formats (height <= 1080, not Premium/DASH) for segment downloads.
  // If quality is a number that maps to a Premium/DASH format, use the highest standard height instead.
  let quality = info.heights.includes(Number(opts.quality)) ? Number(opts.quality) : "auto";
  if (quality && Number.isInteger(quality) && quality > 1080) {
    // User selected a high format (e.g. 616 Premium); fall back to highest standard height <= 1080
    const stdHeights = info.heights.filter(h => h <= 1080).sort((a, b) => b - a);
    quality = stdHeights[0] || "auto";
  }
  const speed = SPEEDS.has(Number(opts.speed)) ? Number(opts.speed) : 1;
  const gif = mode === "video" && format === "gif";
  const mute = mode === "video" && !gif && !!opts.mute;
  const sizeMB = mode === "video" && !gif && SIZE_TARGETS.has(Number(opts.sizeMB)) ? Number(opts.sizeMB) : 0;
  const name = safeName(opts.name);
  const video = mode === "video";
  const aQuality = mode === "audio" && AUDIO_QUALITIES.has(String(opts.aQuality)) ? String(opts.aQuality) : "0";
  const text = video ? String(opts.text || "").replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}â€ï¸âƒ£]/gu, "").replace(/\s+/g, " ").trim().slice(0, 80) : "";
  const logoFile = settings.logo ? path.join(app.getPath("userData"), settings.logo) : null;
  const logoPos = video && LOGO_CORNERS.has(opts.logoPos) && logoFile && fs.existsSync(logoFile) ? opts.logoPos : "";
  const sub = video && known ? info.subs.find(s => s.code === opts.subsLang) || null : null;
  const fx = {
    fill: crop && opts.fill === "blur" ? "blur" : "crop",
    fade: !!opts.fade, norm: !!opts.norm && !(video && (mute || gif)),
    boomerang: video && !!opts.boomerang,
    text, textPos: opts.textPos === "bottom" ? "bottom" : "top",
    logo: logoPos ? logoFile : null, logoPos,
    sub, subsMode: opts.subsMode === "burn" ? "burn" : "file", aQuality,
    cutSilence: !!opts.cutSilence && !gif, sponsor: !!opts.sponsor && !!info.ytId,
  };
  const longest = merge ? segments.reduce((t, s) => t + s.end - s.start, 0) : Math.max(...segments.map(s => s.end - s.start));
  if (fx.boomerang && (!known || longest / speed > 30)) return { error: "Boomerang limited to 30 second segments max." };
  if (!isDir(settings.downloadDir)) return { error: "Destination folder no longer exists. Choose another." };
  if ([...jobs.values()].filter(j => j.status === "running").length >= MAX_PARALLEL) return { error: "Too many downloads running. Wait for one to finish." };

  await ready;
  if (updating) await updating;
  const jobId = String(++jobCounter);
  const tempDir = path.join(TEMP_ROOT, "job-" + jobId + "-" + Date.now());
  fs.mkdirSync(tempDir, { recursive: true });
  const job = { id: jobId, status: "running", percent: null, line: "Preparing...", files: [], error: null, lastSent: 0, tempDir, proc: null };
  jobs.set(jobId, job);
  runJob(job, { info, segments, duration, mode, format, quality, merge, crop, cropPos, speed, mute, sizeMB, name, fx }).catch(() => {});
  return { id: jobId };
}

function parseSrt(text) {
  const sec = s => { const m = String(s).match(/(\d+):(\d+):(\d+)[,.](\d+)/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, "0").slice(0, 3) / 1000 : NaN; };
  return text.replace(/^ï»¿/, "").replace(/\r/g, "").split(/\n{2,}/).map(b => {
    const ls = b.split("\n"), i = ls.findIndex(l => l.includes("-->"));
    if (i < 0) return null;
    const [s, e] = ls[i].split("-->");
    return { s: sec(s), e: sec(e), t: ls.slice(i + 1).join("\n").trim() };
  }).filter(c => c && c.t && c.e > c.s);
}
function cuesFor(cues, parts) {
  const out = [];
  let offset = 0;
  for (const part of parts) {
    for (const c of cues) {
      if (c.e <= part.start || c.s >= part.end) continue;
      out.push({ s: Math.max(c.s, part.start) - part.start + offset, e: Math.min(c.e, part.end) - part.start + offset, t: c.t });
    }
    offset += part.end - part.start;
  }
  return out;
}
function srtText(cues, speed) {
  const ts = x => { const ms = Math.max(0, Math.round(x * 1000)); const p = (v, n = 2) => String(v).padStart(n, "0");
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
  return cues.map((c, i) => `${i + 1}\n${ts(c.s / speed)} --> ${ts(c.e / speed)}\n${c.t}\n`).join("\n");
}
async function fetchSubs(job, info, sub, cookieFile) {
  const dir = path.join(job.tempDir, "subs");
  fs.mkdirSync(dir, { recursive: true });
  const args = [...BASE_ARGS, "--skip-download", sub.auto ? "--write-auto-subs" : "--write-subs", "--sub-langs", sub.code,
    "--convert-subs", "srt", "-P", dir, "-o", "st.%(ext)s", ...(cookieFile ? ["--cookies", cookieFile] : []), "--", info.url];
  await runTool(job, YTDLP, args, dir, () => {});
  const f = fs.readdirSync(dir).find(n => n.endsWith(".srt"));
  return f ? parseSrt(fs.readFileSync(path.join(dir, f), "utf8")) : null;
}

function updateTaskbar() {
  if (!mainWindow) return;
  const running = [...jobs.values()].filter(j => j.status === "running");
  if (running.length) mainWindow.setProgressBar(Math.min(1, Math.max(0.01, (running.at(-1).percent ?? 1) / 100)));
  else mainWindow.setProgressBar(-1);
}
function notifyEnd(job) {
  updateTaskbar();
  if (job.status === "error" && mainWindow) {
    mainWindow.setProgressBar(1, { mode: "error" });
    setTimeout(updateTaskbar, 4000);
  }
  if (!mainWindow || mainWindow.isFocused() || !Notification.isSupported() || job.status === "cancelled") return;
  const n = new Notification(job.status === "done"
    ? { title: job.files.length > 1 ? `âœ“ ${job.files.length} files downloaded` : "âœ“ Download complete", body: job.files.map(f => path.basename(f)).join("\n").slice(0, 200), icon: path.join(__dirname, "..", "renderer", "icon.png") }
    : { title: "Download failed", body: String(job.error || "").slice(0, 200), icon: path.join(__dirname, "..", "renderer", "icon.png") });
  n.on("click", () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
  n.show();
}

async function runJob(job, { info, segments, duration, mode, format, quality, merge, crop, cropPos, speed, mute, sizeMB, name, fx }) {
  const n = segments.length, tempDir = job.tempDir;
  const post = { gif: format === "gif", crop, cropPos, speed, mute, sizeMB, fill: fx.fill, fade: fx.fade, norm: fx.norm,
    boomerang: fx.boomerang, text: fx.text, textPos: fx.textPos, logo: fx.logo, logoPos: fx.logoPos, aQuality: fx.aQuality,
    burnSubs: fx.sub && fx.subsMode === "burn" ? "..." : null };
  const wCrop = needsPost(post) || fx.cutSilence || fx.sponsor ? 0.3 : 0, wMerge = merge ? 0.05 : 0, wDl = 1 - wCrop - wMerge;
  const setP = (frac, line) => { job.percent = Math.min(99.5, Math.max(0, frac * 100)); if (line) job.line = line; sendProgress(job); };
  const prefix = i => (n > 1 ? `Segment ${i + 1}/${n} â€” ` : "");
  let cookieFile = null, cues = null;
  const produced = [];
  try {
    cookieFile = info.useCookies ? await cookieFileFor(info.url) : null;
    if (fx.sub) {
      setP(0, "Fetching subtitles...");
      cues = await fetchSubs(job, info, fx.sub, cookieFile).catch(() => null);
      if (!cues?.length) { cues = null; post.burnSubs = null; job.note = "subtitles unavailable for this language"; }
    }
    for (let i = 0; i < n && job.status === "running"; i++) {
      const seg = segments[i], segLen = seg.end - seg.start;
      const segDir = path.join(tempDir, "seg-" + i);
      fs.mkdirSync(segDir, { recursive: true });
      const { args, cut } = buildArgs({ url: info.url, start: seg.start, end: seg.end, duration, mode, format, quality, aQuality: fx.aQuality,
        cookieFile, name: seg.name && !merge ? seg.name : name, ownName: !!seg.name && !merge }, segDir);
      const errLines = [];
      let file = null;
      const base = i / n;
      setP(base, prefix(i) + "Preparing...");
      const code = await runTool(job, YTDLP, args, segDir, line => {
        let m;
        if ((m = line.match(/^\[download\]\s+([\d.]+)%/))) setP((base + parseFloat(m[1]) / 100 / n) * wDl, prefix(i) + "Downloading...");
        else if (/^[A-Za-z]:\\/.test(line)) file = line;
        else if (/^\[(ExtractAudio|Merger|VideoConvertor|VideoRemuxer|FixupM\w+|EmbedThumbnail|Metadata)\]/.test(line)) setP(((i + 1) / n) * wDl, prefix(i) + "Finalizing...");
        else if (ffTime(line) !== null && cut) setP((base + Math.min(1, ffTime(line) / segLen) / n) * wDl, prefix(i) + "Cutting and downloading...");
        else if (line.includes("ERROR")) errLines.push(line);
      });
      if (job.status !== "running") break;
      const ok = code === 0 && file && path.dirname(path.resolve(file)) === path.resolve(segDir) && fs.existsSync(file);
      if (!ok) throw Object.assign(new Error(cleanError(errLines.join("\n")) || `Failed (code ${code}).`), { user: true });
      produced.push(file);
    }
    if (job.status !== "running") throw Object.assign(new Error("cancelled"), { cancelled: true });

    let results = produced;
    if (merge) {
      setP(wDl, "Merging segments...");
      const ext = path.extname(produced[0]);
      const title = path.basename(produced[0], ext).replace(/ \[[^\]]*\]$/, "");
      const total = segments.reduce((a, s) => a + (s.end - s.start), 0);
      const out = path.join(tempDir, `${title} [${n} segments]${ext}`);
      results = [await concatFiles(job, produced, out, t => setP(wDl + Math.min(1, t / total) * wMerge))];
    }
    if (job.status !== "running") throw Object.assign(new Error("cancelled"), { cancelled: true });

    const partsOf = i => (merge ? segments : [segments[i]]);
    let sponsor = null;
    if (fx.sponsor && info.ytId) {
      setP(wDl + wMerge, "Finding sponsor segments...");
      sponsor = await sponsorSegments(info.ytId).catch(() => null);
      if (!sponsor) job.note = "sponsor segment list unavailable";
    }

    const label = [post.gif && "GIF conversion", crop && (fx.fill === "blur" ? "blur bg " : "crop ") + crop, speed !== 1 && "speed x" + String(speed).replace(".", ","),
      fx.boomerang && "boomerang", post.burnSubs && "subtitles", (fx.text || fx.logo) && "overlay", (fx.fade || fx.norm) && "audio",
      mute && "remove audio", sizeMB && `size < ${sizeMB} MB`].filter(Boolean).join(", ");
    const srts = [];
    let removedTotal = 0;
    for (let i = 0; i < results.length && job.status === "running"; i++) {
      const pBase = wDl + wMerge + (i / results.length) * wCrop;
      const fileTag = results.length > 1 ? `File ${i + 1}/${results.length} â€” ` : "";
      const m = await probeMedia(results[i]);
      const d = m.duration || partsOf(i).reduce((a, s) => a + (s.end - s.start), 0);
      const removed = sponsor?.length ? toFileTime(sponsor, partsOf(i)) : [];
      if (fx.cutSilence && m.audio) {
        setP(pBase, fileTag + "Detecting silences...");
        removed.push(...await detectSilences(job, results[i]));
        if (job.status !== "running") break;
      }
      const keep = removed.length ? keepFrom(removed, d) : null;
      if (keep) removedTotal += d - keptDuration(keep);
      let list = cues ? cuesFor(cues, partsOf(i)) : null;
      if (list && keep) list = cuesFor(list, keep.map(([s, e]) => ({ start: s, end: e })));
      srts[i] = list?.length ? srtText(list, speed) : null;

      const p = { ...post, duration: d, keep, burnSubs: post.burnSubs && srts[i] };
      if (!needsPost(p)) continue;
      const cutLabel = keep && [fx.cutSilence && "silences", sponsor?.length && "sponsors"].filter(Boolean).join(" and ");
      setP(pBase, fileTag + "Post-processing: " + [cutLabel, label].filter(Boolean).join(", ") + "...");
      results[i] = await postProcess(job, results[i], p, m, f => setP(pBase + f * wCrop / results.length));
    }
    if (removedTotal >= 0.5 && !job.note) job.note = `${Math.round(removedTotal)}s removed`;
    if (job.status !== "running") throw Object.assign(new Error("cancelled"), { cancelled: true });

    try {
      for (let i = 0; i < results.length; i++) {
        const dest = await finalizeFile(results[i], settings.downloadDir);
        job.files.push(dest);
        if (srts[i] && fx.subsMode === "file") {
          const srt = path.join(path.dirname(dest), path.basename(dest, path.extname(dest)) + "." + fx.sub.code + ".srt");
          if (!fs.existsSync(srt)) { fs.writeFileSync(srt, "\uFEFF" + srts[i]); job.files.push(srt); }
        }
      }
    } catch (e) { throw Object.assign(new Error("Cannot save file to destination folder (" + e.code + ")."), { user: true }); }
    job.status = "done"; job.percent = 100; job.line = "Done!" + (job.note ? ` (${job.note})` : "");
    addHistory({ title: info.title, site: info.site, url: info.url, files: job.files, mode, format, crop, segments: segments.length, merged: merge, speed, mute, sizeMB });
  } catch (e) {
    if (job.status === "cancelled" || e.cancelled) { job.status = "cancelled"; job.line = "Cancelled."; }
    else { job.status = "error"; job.error = e.user ? e.message : "Unexpected error: " + e.message; }
    job.files = job.files.filter(f => fs.existsSync(f));
  } finally {
    dropFile(cookieFile);
    fs.rm(tempDir, { recursive: true, force: true }, () => {});
    sendProgress(job, true);
    notifyEnd(job);
  }
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  execFile(TASKKILL, ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true }, () => {});
}

function cancelDownload(jobId) {
  const job = jobs.get(String(jobId));
  if (!job || job.status !== "running") return false;
  job.status = "cancelled";
  killTree(job.proc);
  return true;
}

// ---------------------------------------------------------------------------
// Window setup
// ---------------------------------------------------------------------------

app.userAgentFallback = app.userAgentFallback
  .replace(/\(KHTML, like Gecko\).*?Chrome\//, "(KHTML, like Gecko) Chrome/")
  .replace(/ Electron\/\S+/, "")
  .replace(/[^\x20-\x7E]/g, "");

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: "media", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

async function serveMedia(request) {
  let kind, token;
  try { const u = new URL(request.url); kind = u.hostname; token = u.pathname.slice(1); } catch { return new Response("", { status: 400 }); }
  const entry = infos.get(token);
  const src = kind === "preview" ? entry?.preview : kind === "thumb" ? entry?.thumb : null;
  if (!src) return new Response("", { status: 404 });
  const headers = { ...src.headers };
  const range = request.headers.get("range");
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  let r;
  try { r = await net.fetch(src.url, { headers, bypassCustomProtocolHandlers: true }); }
  catch (e) { if (DEV_LOG) console.log("[media]", kind, "failed", e.message); return new Response("", { status: 502 }); }
  const type = r.headers.get("content-type") || "";
  if (DEV_LOG) console.log("[media]", kind, range || "-", r.status, type, r.headers.get("content-length"), new URL(src.url).hostname);
  if (!/^(video|audio|image)\/|^application\/octet-stream|^binary\//i.test(type)) return new Response("", { status: 415 });
  const out = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  for (const h of ["content-length", "content-range"]) { const v = r.headers.get(h); if (v) out[h] = v; }
  return new Response(r.body, { status: r.status, headers: out });
}

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: media: https://i.ytimg.com https://yt3.ggpht.com",
  "media-src media:",
  "frame-src https://www.youtube-nocookie.com",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".png": "image/png" };
const fileCache = new Map();

async function serveApp(request) {
  let rel;
  try { rel = decodeURIComponent(new URL(request.url).pathname); } catch { return new Response("", { status: 400 }); }
  if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(RENDERER_DIR, rel));
  const type = MIME[path.extname(file)];
  if (!file.startsWith(RENDERER_DIR + path.sep) || !type) return new Response("", { status: 404 });
  let body = fileCache.get(file);
  if (!body) {
    try { body = await fs.promises.readFile(file); } catch { return new Response("", { status: 404 }); }
    fileCache.set(file, body);
  }
  return new Response(body, { status: 200, headers: {
    "Content-Type": type,
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin",
    "Cache-Control": "no-store",
  } });
}

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980, height: 940, minWidth: 440, minHeight: 600,
    title: "VideoCut",
    backgroundColor: "#131118",
    show: false,
    autoHideMenuBar: true,
    icon: path.join(__dirname, "..", "renderer", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());

  // Auto-open DevTools when VIDEOCUT_DEBUG=1
  if (process.env.VIDEOCUT_DEBUG === "1") {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }

  mainWindow.webContents.on("context-menu", (_e, p) => {
    const f = p.editFlags, items = [];
    if (p.isEditable) {
      items.push(
        { role: "undo", label: "Undo", enabled: f.canUndo },
        { role: "redo", label: "Redo", enabled: f.canRedo },
        { type: "separator" },
        { role: "cut", label: "Cut", enabled: f.canCut },
        { role: "copy", label: "Copy", enabled: f.canCopy },
        { role: "paste", label: "Paste", enabled: f.canPaste },
        { role: "delete", label: "Delete", enabled: f.canDelete },
        { type: "separator" },
        { role: "selectAll", label: "Select all", enabled: f.canSelectAll },
      );
    } else if (p.selectionText.trim()) {
      items.push({ role: "copy", label: "Copy" }, { role: "selectAll", label: "Select all" });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });
  mainWindow.loadURL(APP_ORIGIN + "/index.html");
  mainWindow.on("closed", () => { mainWindow = null; });
}

app.on("web-contents-created", (_e, contents) => {
  if (loginSession && contents.session === loginSession) {
    const webOnly = (e, url) => { if (!/^https?:\/\//i.test(url)) e.preventDefault(); };
    contents.on("will-navigate", webOnly);
    contents.on("will-redirect", webOnly);
    contents.on("will-attach-webview", e => e.preventDefault());
    contents.setWindowOpenHandler(({ url }) => (/^https?:\/\//i.test(url)
      ? { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition: LOGIN_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } } }
      : { action: "deny" }));
    return;
  }
  contents.on("will-navigate", (e, url) => { if (!url.startsWith(APP_ORIGIN + "/")) e.preventDefault(); });
  contents.on("will-redirect", (e, url) => { if (e.isMainFrame && !url.startsWith(APP_ORIGIN + "/")) e.preventDefault(); });
  contents.on("will-attach-webview", e => e.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (u.protocol === "https:" && /(^|\.)youtube\.com$|^youtu\.be$/.test(u.hostname)) shell.openExternal(u.toString());
    } catch {}
    return { action: "deny" };
  });

  // Forward console messages and uncaught errors to the main terminal
  contents.on("console-message", (event, message, line, sourceId, level) => {
    console.log(`[Renderer Console] ${message} (line ${line}, ${sourceId}, ${level})`);
  });
  // Also forward any unhandled errors from the renderer process
  contents.on("page-crash", (event, crashed, error) => {
    console.error(`[Renderer Crash] ${crashed ? 'crashed' : 'did not crash'}: ${error || 'unknown error'}`);
  });
  contents.on("render-process-gone", (event, details) => {
    console.error(`[Renderer Process Gone] instanceId: ${details.instanceId}, exitCode: ${details.exitCode}`);
  });
});

let appUpdater = null;

function releaseNotesText(notes) {
  let s = Array.isArray(notes) ? notes.map(n => n?.note || "").join("\n") : String(notes || "");
  s = s.replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\/(p|div|h\d|ul|ol)>/gi, "\n").replace(/<li[^>]*>/gi, "â€¢ ").replace(/<\/li>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ").replace(/</g, "<").replace(/>/g, ">").replace(/"/g, '"').replace(/'|&apos;/g, "'").replace(/&/g, "&")
    .replace(/^\s*[-*]\s+/gm, "â€¢ ").replace(/\*\*|__|`/g, "").replace(/^#+\s*/gm, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s.slice(0, 1500);
}
const sendUpdate = s => mainWindow?.webContents.send("app-update", s);
function setupAppUpdater() {
  if (!app.isPackaged) return;
  try { appUpdater = require("electron-updater").autoUpdater; } catch { return; }
  appUpdater.autoDownload = false;
  appUpdater.autoInstallOnAppQuit = true;
  appUpdater.allowPrerelease = false;
  appUpdater.allowDowngrade = false;
  appUpdater.logger = null;
  appUpdater.on("update-available", i => sendUpdate({ state: "available", version: String(i.version), notes: releaseNotesText(i.releaseNotes) }));
  appUpdater.on("download-progress", p => sendUpdate({ state: "downloading", percent: Math.round(p.percent || 0) }));
  appUpdater.on("update-downloaded", i => sendUpdate({ state: "ready", version: String(i.version) }));
  appUpdater.on("error", () => sendUpdate({ state: "error" }));
  setTimeout(() => appUpdater.checkForUpdates().catch(() => {}), 8000);
}

const DEBUG_SWITCHES = ["remote-debugging-port", "remote-debugging-pipe", "inspect", "inspect-brk", "js-flags"];
if (app.isPackaged && DEBUG_SWITCHES.some(s => app.commandLine.hasSwitch(s))) {
  app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });

  app.enableSandbox();

  app.setAppUserModelId("com.videocut.app");
  app.whenReady().then(async () => {
    migrateOldData();
    settings = loadSettings();
    Menu.setApplicationMenu(null);

    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === "fullscreen"));
    ses.setPermissionCheckHandler((_wc, permission) => permission === "fullscreen");
    ses.setDevicePermissionHandler(() => false);
    ses.on("will-download", e => e.preventDefault());
    ses.webRequest.onBeforeSendHeaders({ urls: ["https://www.youtube-nocookie.com/*"] }, (details, cb) => {
      if (details.resourceType === "subFrame") details.requestHeaders.Referer = "https://videocut.app/";
      cb({ requestHeaders: details.requestHeaders });
    });
    protocol.handle("app", serveApp);
    protocol.handle("media", serveMedia);

    loginSession = session.fromPartition(LOGIN_PARTITION);
    loginSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    loginSession.setPermissionCheckHandler(() => false);
    loginSession.setDevicePermissionHandler(() => false);
    loginSession.on("will-download", e => e.preventDefault());

    ready = ensureYtdlp().catch(e => dialog.showErrorBox("VideoCut", "yt-dlp not found: " + e.message));
    createWindow();
    setupAppUpdater();
    await ready;
    cleanTemp();
    setTimeout(() => updateYtdlp(false).then(r => r.updated && mainWindow?.webContents.send("ytdlp-updated", r.after)), 3000);
  });

  handle("info", url => getInfo(url));
  handle("download", opts => startDownload(opts));
  handle("cancel", id => cancelDownload(id));
  handle("reveal", id => {
    const job = jobs.get(String(id));
    const f = job?.status === "done" && job.files.find(p => fs.existsSync(p));
    if (f) shell.showItemInFolder(f);
    return true;
  });
  handle("clipboard-link", async () => {
    const t = String((await clipboard.readText()) ?? "").trim();
    return t.length <= 2048 && /^https?:\/\//i.test(t) ? validateUrl(t) : null;
  });
  handle("history-list", () => historyView());
  handle("history-reveal", id => {
    const h = loadHistory().find(x => x.id === String(id));
    const f = h && (h.files || []).find(p => typeof p === "string" && fs.existsSync(p));
    if (f) shell.showItemInFolder(f);
    return !!f;
  });
  handle("history-remove", id => { history = loadHistory().filter(x => x.id !== String(id)); saveHistory(); return true; });
  handle("history-clear", () => { history = []; saveHistory(); return true; });
  handle("app-update-download", () => { appUpdater?.downloadUpdate().catch(() => sendUpdate({ state: "error" })); return !!appUpdater; });
  handle("app-update-install", () => {
    for (const j of jobs.values()) if (j.status === "running") { j.status = "cancelled"; killTree(j.proc); }
    setImmediate(() => appUpdater?.quitAndInstall(false, true));
    return true;
  });
  handle("get-settings", async () => {
    await ready;
    const logo = settings.logo && fs.existsSync(path.join(app.getPath("userData"), settings.logo)) ? settings.logoName || settings.logo : "";
    return { downloadDir: settings.downloadDir, ytdlp: ytdlpVer || (ytdlpVer = await ytdlpVersion()), version: app.getVersion(), termsAccepted: termsAccepted(), prefs: settings.prefs || {}, logo, presets: settings.presets || [] };
  });
  handle("save-presets", list => { settings.presets = sanitizePresets(list); saveSettings(); return settings.presets; });
  handle("save-prefs", p => { settings.prefs = { ...(settings.prefs || {}), ...sanitizePrefs(p) }; saveSettings(); return true; });
  handle("frame-at", (token, t) => frameAt(token, t));
  handle("snapshot", o => snapshot(o));
  handle("save-thumb", o => saveThumb(o));
  handle("playlist-entries", url => playlistEntries(url));
  handle("choose-logo", async () => {
    const r = await dialog.showOpenDialog(mainWindow, { title: "Choose your logo", properties: ["openFile"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }] });
    const f = !r.canceled && r.filePaths[0];
    if (!f) return null;
    const ext = path.extname(f).toLowerCase().slice(1);
    if (!["png", "jpg", "jpeg", "webp"].includes(ext) || fs.statSync(f).size > 20 * 1048576) return null;
    for (const old of fs.readdirSync(app.getPath("userData")).filter(n => /^logo\.(png|jpg|jpeg|webp)$/.test(n))) fs.rmSync(path.join(app.getPath("userData"), old), { force: true });
    fs.copyFileSync(f, path.join(app.getPath("userData"), "logo." + ext));
    settings.logo = "logo." + ext; settings.logoName = path.basename(f).slice(0, 120); saveSettings();
    return settings.logoName;
  });
  ipcMain.on("get-lang", event => { event.returnValue = trusted(event) ? "en" : "en"; });
  handle("set-lang", lang => {
    if (lang !== "en") return false;
    settings.lang = lang; saveSettings();
    return true;
  });
  ipcMain.on("start-drag", (event, id, index) => {
    if (!trusted(event)) return;
    const job = jobs.get(String(id));
    const f = job?.status === "done" && job.files[Number(index) || 0];
    if (!f || !fs.existsSync(f)) return;
    const icon = nativeImage.createFromPath(path.join(__dirname, "..", "renderer", "icon.png")).resize({ width: 48, height: 48 });
    event.sender.startDrag({ file: f, icon });
  });
  handle("open-file", id => {
    const job = jobs.get(String(id));
    const f = job?.status === "done" && job.files.find(p => fs.existsSync(p));
    if (f) shell.openPath(f);
    return !!f;
  });
  handle("terms-state", () => termsAccepted());
  handle("accept-terms", () => { settings.terms = { version: TERMS_VERSION, acceptedAt: new Date().toISOString() }; saveSettings(); return true; });
  handle("refuse-terms", () => { app.quit(); return true; });
  handle("open-licenses", () => {
    const file = app.isPackaged ? path.join(process.resourcesPath, "LICENSE.txt") : path.join(__dirname, "..", "..", "LICENSE");
    if (fs.existsSync(file)) shell.showItemInFolder(file);
    return true;
  });
  handle("choose-folder", async () => {
    const r = await dialog.showOpenDialog(mainWindow, { title: "Where should files be saved?", defaultPath: settings.downloadDir, properties: ["openDirectory", "createDirectory"] });
    if (!r.canceled && r.filePaths[0]) { settings.downloadDir = r.filePaths[0]; saveSettings(); }
    return settings.downloadDir;
  });
  handle("open-folder", () => isDir(settings.downloadDir) && shell.openPath(settings.downloadDir));
  handle("update-ytdlp", () => updateYtdlp(true));
  handle("login-open", target => openLoginWindow(String(target)));
  handle("login-list", () => loginList());
  handle("login-forget", domain => loginForget(String(domain)));
  handle("login-forget-all", async () => { await loginSession?.clearStorageData(); await loginSession?.clearCache(); return true; });

  // Handle process termination signals gracefully
  const shutdown = () => {
    for (const j of jobs.values()) if (j.status === "running") { j.status = "cancelled"; killTree(j.proc); }
  };
  app.on("before-quit", shutdown);
  app.on("window-all-closed", () => app.quit());
  // Windows SIGINT (Ctrl+C in console) and SIGTERM handling
  process.on("SIGINT", () => { shutdown(); app.quit(); });
  process.on("SIGTERM", () => { shutdown(); app.quit(); });
  // Log unhandled errors to help diagnose unexpected shutdowns
  process.on("uncaughtException", (err) => { console.error("[Uncaught Exception]", err); });
  process.on("unhandledRejection", (reason) => { console.error("[Unhandled Rejection]", reason); });
}
