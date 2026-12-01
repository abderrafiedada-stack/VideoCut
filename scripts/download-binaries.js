// Download yt-dlp and FFmpeg binaries for VideoCut
// Run with: node scripts/download-binaries.js

const fs = require("fs");
const path = require("path");
const https = require("https");
const { execFile } = require("child_process");

const BIN_DIR = path.join(__dirname, "..", "resources", "bin");
const YTDLP_DIR = path.join(BIN_DIR, "yt-dlp");
const FFMPEG_DIR = BIN_DIR;

const YTDLP_REPO = "https://github.com/yt-dlp/yt-dlp/releases";
const FFMPEG_URL = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-git-full.7z";

async function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function downloadFile(url, dest, progressLabel) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https.get(url, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlinkSync(dest);
        resolve(downloadFile(res.headers.location, dest, progressLabel));
        return;
      }
      if (res.statusCode !== 200) {
        file.close();
        fs.unlinkSync(dest);
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const total = parseInt(res.headers["content-length"] || "0", 10);
      let received = 0;
      res.on("data", chunk => { received += chunk.length; if (total) process.stdout.write(`\r${progressLabel}: ${(received / total * 100).toFixed(1)}%`); });
      res.pipe(file);
      file.on("finish", () => { file.close(); console.log(`\r${progressLabel}: done`); resolve(); });
    }).on("error", err => { file.close(); fs.unlinkSync(dest); reject(err); });
  });
}

async function extract7z(archive, dest) {
  // Try 7z, then 7za, then 7zr
  for (const cmd of ["7z", "7za", "7zr"]) {
    try {
      await new Promise((resolve, reject) => {
        execFile(cmd, ["x", archive, `-o${dest}`, "-y"], { windowsHide: true }, err => err ? reject(err) : resolve());
      });
      return;
    } catch {}
  }
  throw new Error("7-Zip not found. Install 7-Zip and add to PATH, or extract manually.");
}

async function extractZip(archive, dest) {
  // Use tar.exe (built into Windows 10+)
  await new Promise((resolve, reject) => {
    execFile("tar", ["-xf", archive, "-C", dest], { windowsHide: true }, err => err ? reject(err) : resolve());
  });
}

async function main() {
  console.log("VideoCut binary downloader");
  console.log("==========================");
  await ensureDir(BIN_DIR);
  await ensureDir(YTDLP_DIR);

  // --- yt-dlp ---
  console.log("\n[1/2] yt-dlp");
  try {
    // Get latest version tag
    const tag = await new Promise((resolve, reject) => {
      https.get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest", { headers: { "User-Agent": "videocut" } }, res => {
        let data = "";
        res.on("data", c => data += c);
        res.on("end", () => {
          try { resolve(JSON.parse(data).tag_name); } catch { reject(new Error("Failed to parse release info")); }
        });
      }).on("error", reject);
    });
    console.log(`Latest yt-dlp version: ${tag}`);

    // Download SHA256SUMS
    const sumsUrl = `${YTDLP_REPO}/download/${tag}/SHA2-256SUMS`;
    const sums = await new Promise((resolve, reject) => {
      https.get(sumsUrl, { headers: { "User-Agent": "videocut" } }, res => {
        let data = "";
        res.on("data", c => data += c);
        res.on("end", () => resolve(data));
      }).on("error", reject);
    });
    const line = sums.split(/\r?\n/).find(l => /\s\*?yt-dlp_win\.zip$/.test(l.trim()));
    const expectedHash = line && line.trim().split(/\s+/)[0].toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedHash || "")) throw new Error("SHA256 not found in SUMS file");

    // Download yt-dlp_win.zip
    const zipUrl = `${YTDLP_REPO}/download/${tag}/yt-dlp_win.zip`;
    const zipPath = path.join(BIN_DIR, "yt-dlp_win.zip");
    await downloadFile(zipUrl, zipPath, "Downloading yt-dlp");

    // Verify hash
    const crypto = require("crypto");
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");
    if (actualHash !== expectedHash) throw new Error("SHA256 mismatch!");

    // Extract
    console.log("Extracting yt-dlp...");
    await extractZip(zipPath, YTDLP_DIR);
    fs.unlinkSync(zipPath);

    // Verify
    const ytdlpExe = path.join(YTDLP_DIR, "yt-dlp.exe");
    if (!fs.existsSync(ytdlpExe)) throw new Error("yt-dlp.exe not found after extraction");
    console.log("yt-dlp ready at:", ytdlpExe);
  } catch (e) {
    console.error("yt-dlp download failed:", e.message);
    console.log("You can manually download from:", YTDLP_REPO);
  }

  // --- FFmpeg ---
  console.log("\n[2/2] FFmpeg");
  try {
    const ffmpegExe = path.join(FFMPEG_DIR, "ffmpeg.exe");
    const ffprobeExe = path.join(FFMPEG_DIR, "ffprobe.exe");
    if (fs.existsSync(ffmpegExe) && fs.existsSync(ffprobeExe)) {
      console.log("FFmpeg already present, skipping.");
    } else {
      console.log("Downloading FFmpeg (full build)...");
      const archivePath = path.join(BIN_DIR, "ffmpeg.7z");
      await downloadFile(FFMPEG_URL, archivePath, "Downloading FFmpeg");
      console.log("Extracting FFmpeg (this may take a minute)...");
      await extract7z(archivePath, BIN_DIR);
      fs.unlinkSync(archivePath);
      // The archive extracts to a folder like ffmpeg-<version>-full_build
      const extractedDirs = fs.readdirSync(BIN_DIR).filter(d => d.startsWith("ffmpeg-") && fs.statSync(path.join(BIN_DIR, d)).isDirectory());
      if (extractedDirs.length) {
        const extractedDir = path.join(BIN_DIR, extractedDirs[0], "bin");
        if (fs.existsSync(extractedDir)) {
          for (const file of fs.readdirSync(extractedDir)) {
            fs.copyFileSync(path.join(extractedDir, file), path.join(FFMPEG_DIR, file));
          }
        }
        fs.rmSync(path.join(BIN_DIR, extractedDirs[0]), { recursive: true, force: true });
      }
      if (!fs.existsSync(ffmpegExe) || !fs.existsSync(ffprobeExe)) throw new Error("FFmpeg extraction failed");
      console.log("FFmpeg ready at:", ffmpegExe);
    }
  } catch (e) {
    console.error("FFmpeg download failed:", e.message);
    console.log("You can manually download from: https://www.gyan.dev/ffmpeg/builds/");
  }

  console.log("\n==========================");
  console.log("Done. Binaries in:", BIN_DIR);
}

main().catch(e => { console.error("Fatal:", e.message); process.exit(1); });