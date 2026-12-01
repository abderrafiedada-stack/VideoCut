"use strict";
const $ = id => document.getElementById(id);
const api = window.videoCut;
const YT_ORIGIN = "https://www.youtube-nocookie.com";

let info = null, mode = "video", currentJob = null, doneJob = null, previewStop = null;

// ---------------------------------------------------------------------------
// Time formatting
// ---------------------------------------------------------------------------
function fmt(s) {
  s = Math.max(0, s);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  const ss = sec.toFixed(1).padStart(4, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
function parseTime(t) {
  t = String(t).trim().replace(",", ".");
  if (!t || !/^[\d:.]+$/.test(t)) return NaN;
  const parts = t.split(":").map(Number);
  if (parts.length > 3 || parts.some(isNaN)) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

// ---------------------------------------------------------------------------
// YouTube player in iframe
// ---------------------------------------------------------------------------
const yt = {
  frame: null, time: 0, stamp: 0, playing: false,
  load(id) {
    const f = document.createElement("iframe");
    f.src = `${YT_ORIGIN}/embed/${encodeURIComponent(id)}?enablejsapi=1&rel=0&playsinline=1&modestbranding=1&cc_load_policy=0&iv_load_policy=3&hl=en`;
    f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    f.referrerPolicy = "strict-origin";
    f.title = "Video preview";
    f.addEventListener("load", () => this.post({ event: "listening", id: 1, channel: "widget" }));
    $("player").replaceChildren(f);
    this.frame = f; this.time = 0; this.stamp = performance.now(); this.playing = false;
  },
  post(msg) { this.frame?.contentWindow?.postMessage(JSON.stringify(msg), YT_ORIGIN); },
  cmd(func, args = []) { this.post({ event: "command", func, args, id: 1, channel: "widget" }); },
  seek(t) { this.cmd("seekTo", [t, true]); this.time = t; this.stamp = performance.now(); },
  play() { this.cmd("playVideo"); },
  pause() { this.cmd("pauseVideo"); },
  now() { return this.playing ? this.time + (performance.now() - this.stamp) / 1000 : this.time; },
};
window.addEventListener("message", e => {
  if (e.origin !== YT_ORIGIN || e.source !== yt.frame?.contentWindow || typeof e.data !== "string") return;
  let d; try { d = JSON.parse(e.data); } catch { return; }
  const i = d.event === "infoDelivery" ? d.info : d.event === "initialDelivery" ? d.info : null;
  if (!i || typeof i !== "object") return;
  if (typeof i.currentTime === "number") { yt.time = i.currentTime; yt.stamp = performance.now(); }
  if (typeof i.playerState === "number") yt.playing = i.playerState === 1;
});

// ---------------------------------------------------------------------------
// Unified player: YouTube (iframe), other sites (proxied preview), or thumbnail only
// ---------------------------------------------------------------------------
let media = null;
const player = {
  kind: "none",
  now() { return this.kind === "youtube" ? yt.now() : this.kind === "media" ? media.currentTime : 0; },
  seek(t) { if (this.kind === "youtube") yt.seek(t); else if (this.kind === "media") media.currentTime = t; },
  play() { if (this.kind === "youtube") yt.play(); else if (this.kind === "media") media.play().catch(() => {}); },
  pause() { if (this.kind === "youtube") yt.pause(); else if (this.kind === "media") media.pause(); },
  playing() { return this.kind === "youtube" ? yt.playing : this.kind === "media" ? !media.paused : false; },
  toggle() { this.playing() ? this.pause() : this.play(); },
};

function showStill(j, message) {
  const nodes = [];
  if (j.thumb) {
    const img = document.createElement("img");
    img.src = `media://thumb/${j.token}`; img.alt = "";
    img.onerror = () => img.remove();
    nodes.push(img);
  }
  const p = document.createElement("div");
  p.className = "placeholder"; p.textContent = message;
  nodes.push(p);
  $("player").replaceChildren(...nodes);
  player.kind = "none"; media = null; yt.frame = null;
}

function loadPlayer(j) {
  if (j.youtubeId) { player.kind = "youtube"; media = null; yt.load(j.youtubeId); return; }
  yt.frame = null;
  if (!j.preview) return showStill(j, "Preview unavailable for this site — set times manually.");
  const v = document.createElement("video");
  v.controls = true; v.preload = "metadata"; v.playsInline = true;
  v.src = `media://preview/${j.token}`;
  const fallback = () => { if (media === v) showStill(j, "Preview unavailable for this video — set times manually."); };
  v.onerror = fallback;
  setTimeout(() => { if (v.readyState === 0) fallback(); }, 15000);
  $("player").replaceChildren(v);
  media = v; player.kind = "media";
}

// ---------------------------------------------------------------------------
// Timeline zoom
// ---------------------------------------------------------------------------
const ZOOMS = [1, 4, 16, 64];
let zoomIdx = 0, view = { start: 0, end: 1 };
const pct = t => Math.min(100, Math.max(0, ((t - view.start) / Math.max(0.001, view.end - view.start)) * 100));
function setView(center) {
  const d = info.duration, span = Math.max(2, d / ZOOMS[zoomIdx]);
  if (span >= d) { view = { start: 0, end: d }; }
  else {
    const s = Math.min(Math.max(0, center - span / 2), d - span);
    view = { start: s, end: s + span };
  }
  for (const r of [$("startR"), $("endR")]) { r.min = view.start; r.max = view.end; }
  $("viewStartLabel").textContent = fmt(view.start).replace(/\.\d$/, "");
  $("durLabel").textContent = fmt(view.end).replace(/\.\d$/, "");
  $("zoomLabel").textContent = "×" + ZOOMS[zoomIdx];
  $("zoomOut").disabled = zoomIdx === 0;
  $("zoomIn").disabled = zoomIdx === ZOOMS.length - 1 || d / ZOOMS[zoomIdx + 1] < 2;
  drawRange();
}
function ensureVisible(t) { if (zoomIdx > 0 && (t < view.start || t > view.end)) setView(t); }
$("zoomIn").onclick = () => {
  if (zoomIdx >= ZOOMS.length - 1) return;
  zoomIdx++;
  const len = info.end - info.start, span = info.duration / ZOOMS[zoomIdx];
  setView(len <= span * 0.9 ? (info.start + info.end) / 2 : info.start + span / 2 - span * 0.05);
};
$("zoomOut").onclick = () => { if (zoomIdx > 0) { zoomIdx--; setView((info.start + info.end) / 2); } };

// Playhead + auto-stop at segment end
function tick() {
  if (info && info.duration && player.kind !== "none") {
    const t = player.now();
    const inView = t >= view.start && t <= view.end;
    $("head").style.display = inView ? "" : "none";
    if (inView) $("head").style.left = `calc(${pct(t)}% - 1px)`;
    if (previewStop !== null && t >= previewStop) { player.pause(); previewStop = null; }
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// ---------------------------------------------------------------------------
// Load a URL
// ---------------------------------------------------------------------------
let loginTarget = null;
function showLoadError(msg, loginUrl) {
  $("loadErr").textContent = msg; $("loadErr").hidden = false;
  if (!currentJob) { $("editor").hidden = true; player.pause(); info = null; }
  loginTarget = loginUrl || null;
  $("loginHere").hidden = !loginTarget;
}

const qLabel = h => (h >= 2160 ? "4K" : h >= 1440 ? "1440p (2K)" : h + "p");
function fillQualities(heights) {
  const sel = $("quality");
  const opts = [new Option(heights.length ? "Auto (best: " + qLabel(heights[0]) + ")" : "Auto (best available)", "auto")];
  for (const h of heights) opts.push(new Option(qLabel(h), String(h)));
  sel.replaceChildren(...opts);
  sel.value = "auto";
}

$("urlForm").addEventListener("submit", async e => {
  e.preventDefault();
  const url = $("url").value.trim();
  if (!url || $("loadBtn").disabled) return;
  $("loadErr").hidden = true; $("loginHere").hidden = true;
  $("loadBtn").disabled = true; $("loadBtn").textContent = "Loading...";
  try {
    const j = await Promise.race([
      api.info(url),
      new Promise(r => setTimeout(() => r({ error: "Loading took too long. Try again." }), 150000)),
    ]);
    if (j.error) return showLoadError(j.error, j.loginUrl);
    if (j.isLive) return showLoadError("Live streams cannot be downloaded.");
    info = j;
    previewStop = null;
    $("title").textContent = j.title;
    $("channel").textContent = [j.site, j.channel, j.loggedIn ? "🔑 via your sign-in" : ""].filter(Boolean).join(" · ");
    fillQualities(j.heights || []);

    $("cutCard").hidden = !j.duration;
    $("noCut").hidden = !!j.duration;
    if (j.duration) {
      zoomIdx = 0; info.start = 0; info.end = j.duration;
      setView(j.duration / 2);
      setRange(j.startAt || 0, j.duration);
    } else {
      info.start = info.end = 0;
      $("dlBtn").textContent = "Download entire video";
    }
    fillChapters(j.chapters || []);
    fillSubs(j.subs || []);
    $("thumbLink").hidden = !j.thumb;
    $("playlistLink").hidden = !j.isPlaylist;
    $("snapBtn").disabled = !j.still || !j.duration;
    $("snapMsg").hidden = true;

    const videoBtn = $("modeSeg").querySelector("[data-mode=video]");
    const audioBtn = $("modeSeg").querySelector("[data-mode=audio]");
    videoBtn.disabled = !j.hasVideo;
    audioBtn.disabled = !j.hasAudio;
    audioBtn.title = j.hasAudio ? "" : "This video has no audio";
    if (!j.hasVideo && mode === "video") audioBtn.click();
    if (!j.hasAudio && mode === "audio") videoBtn.click();

    segments = []; renderSegments();
    cropPos = 0.5;
    $("editor").hidden = false;
    if (!currentJob) $("progress").hidden = true;
    loadPlayer(j);
    if (j.startAt) setTimeout(() => player.seek(j.startAt), player.kind === "youtube" ? 1500 : 0);
    updateFormatUI();
    lastClip = j.url; $("clipSuggest").hidden = true;
    nameEdited = false; fillName();
    for (const img of [$("frameStart"), $("frameEnd")]) img.removeAttribute("src");
    $("frames").hidden = !(j.frames && j.duration);
    scheduleFrames();
    updateEstimate();
    initTrimTimeline();
  } catch {
    showLoadError("Unexpected error. Try again.");
  } finally {
    $("loadBtn").disabled = false; $("loadBtn").textContent = "Load";
  }
});

// ---------------------------------------------------------------------------
// Start/end selection
// ---------------------------------------------------------------------------
function setRange(s, e, source) {
  const d = info.duration;
  s = Math.min(Math.max(0, s), d); e = Math.min(Math.max(0, e), d);
  const minLen = zoomIdx > 1 ? 0.2 : 0.5;
  if (e - s < minLen) { if (source === "end") s = Math.max(0, e - minLen); else e = Math.min(d, s + minLen); }
  info.start = s; info.end = e;
  if (source === "start") ensureVisible(s); else if (source === "end") ensureVisible(e);
  if (document.activeElement !== $("startT")) $("startT").value = fmt(s);
  if (document.activeElement !== $("endT")) $("endT").value = fmt(e);
  $("clipLen").textContent = fmt(e - s);
  drawRange();
  updateDlLabel();
  updateEstimate();
  scheduleFrames();
}
function drawRange() {
  if (!info?.duration) return;
  $("startR").value = Math.min(Math.max(info.start, view.start), view.end);
  $("endR").value = Math.min(Math.max(info.end, view.start), view.end);
  $("range").style.left = pct(info.start) + "%";
  $("range").style.width = Math.max(0, pct(info.end) - pct(info.start)) + "%";
}
function updateDlLabel() {
  if (!info) return;
  if (segments.length) {
    const joined = document.querySelector("input[name=merge]:checked")?.value === "1";
    $("dlBtn").textContent = segments.length > 1 ? `Download ${segments.length} segments${joined ? " (joined)" : ""}` : "Download segment from list";
    return;
  }
  const d = info.duration;
  $("dlBtn").textContent = !d || (info.start < 0.05 && info.end > d - 0.05) ? "Download entire video" : "Download segment";
}
$("startR").addEventListener("input", () => { setRange(+$("startR").value, info.end, "start"); player.seek(info.start); });
$("endR").addEventListener("input", () => { setRange(info.start, +$("endR").value, "end"); player.seek(info.end); });
for (const [id, key] of [["startT", "start"], ["endT", "end"]]) {
  $(id).addEventListener("change", () => {
    const v = parseTime($(id).value);
    if (!isNaN(v)) key === "start" ? setRange(v, info.end, "start") : setRange(info.start, v, "end");
    $(id).value = fmt(info[key]);
  });
  $(id).addEventListener("keydown", e => { if (e.key === "Enter") $(id).blur(); });
}
$("setStart").onclick = () => setRange(player.now(), info.end, "start");
$("setEnd").onclick = () => setRange(info.start, player.now(), "end");
$("reset").onclick = () => setRange(0, info.duration);
$("preview").onclick = () => { player.seek(info.start); player.play(); previewStop = info.end; };

// ---------------------------------------------------------------------------
// Format UI
// ---------------------------------------------------------------------------
const isGif = () => mode === "video" && $("vFormat").value === "gif";
function updateFormatUI() {
  const video = mode === "video", gif = isGif();
  const lossless = ["wav", "flac"].includes($("aFormat").value);
  $("vFormat").hidden = !video;
  $("aFormat").hidden = video;
  $("quality").hidden = !video || gif;
  $("aQuality").hidden = video || lossless;
  $("cropRow").hidden = !video;
  $("fillRow").hidden = !video || !crop;
  const sizeRowHidden = !video || gif;
  $("sizeRow").hidden = sizeRowHidden;
  if (!sizeRowHidden) {
    const enabled = $("sizeEnabled").checked;
    $("sizeMB").disabled = !enabled;
  }
  $("muteRow").hidden = sizeRowHidden;
  $("normRow").hidden = gif;
  $("soundRow").hidden = gif;
  $("boomRow").hidden = !video;
  $("textRow").hidden = $("logoRow").hidden = !video;
  $("subsRow").hidden = !video || !info?.subs?.length || !info.duration;
  $("silenceRow").hidden = gif;
  $("sponsorRow").hidden = !info?.youtubeId;
  $("cutRow").hidden = $("silenceRow").hidden && $("sponsorRow").hidden;
  $("gifNote").hidden = !gif;
  updateCropUI();
  updateOptSummary();
}
function updateOptSummary() {
  const video = mode === "video", gif = isGif(), sp = Number($("speed").value);
  const parts = [
    video && crop && crop + (fill === "blur" ? " blur" : ""), sp !== 1 && "×" + String(sp).replace(".", ","),
    video && !gif && $("mute").checked && "no audio",
    !gif && !(video && $("mute").checked) && $("norm").checked && "normalize",
    !gif && $("cutSilence").checked && "remove silences", info?.youtubeId && $("sponsor").checked && "remove sponsors",
    $("fade").checked && "fade", video && $("boomerang").checked && "boomerang",
    video && $("overlayText").value.trim() && "text", video && $("logoPos").value && "logo",
    video && !$("subsRow").hidden && $("subsLang").value && "subtitles",
    video && !gif && $("sizeEnabled")?.checked && Number($("sizeMB").value) && "≤ " + $("sizeMB").value + " MB",
  ].filter(Boolean);
  $("optSummary").textContent = parts.length ? "· " + parts.join(" · ") : "";
}
$("modeSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b || b.disabled) return;
  mode = b.dataset.mode;
  for (const x of $("modeSeg").children) x.classList.toggle("on", x === b);
  updateFormatUI();
  updateEstimate();
  savePrefs();
});
for (const id of ["vFormat", "aFormat", "speed", "sizeMB", "sizeEnabled", "mute", "norm", "fade", "boomerang", "textPos", "subsLang", "subsMode", "cutSilence", "sponsor"]) $(id).addEventListener("change", updateFormatUI);
$("sizeEnabled").addEventListener("change", () => {
  $("sizeMB").disabled = !$("sizeEnabled").checked;
  updateFormatUI();
  updateEstimate();
  savePrefs();
});

// ---------------------------------------------------------------------------
// Quality dropdown format handling
// ---------------------------------------------------------------------------
let quality = "auto"; // "auto" | "best" | number (height in pixels)
function updateQualityUI() {
  const video = mode === "video", gif = isGif();
  $("quality").hidden = !video || gif;
  $("aQuality").hidden = video || gif;
  $("sizeRow").hidden = !video || gif;
}
$("quality").addEventListener("change", () => {
  quality = $("quality").value;
  updateQualityUI();
  updateEstimate();
  savePrefs();
});
$("aQuality").addEventListener("change", () => {
  quality = $("aQuality").value;
  updateQualityUI();
  updateEstimate();
  savePrefs();
});
updateQualityUI();

// ---------------------------------------------------------------------------
// Trim Timeline
// ---------------------------------------------------------------------------
let trimActive = null; // 'left' or 'right'
let trimDragging = false;
const trimHandles = { left: $("handleLeft"), right: $("handleRight") };
const trimLabels = { left: $("labelLeft"), right: $("labelRight") };
const trimBar = $("trimHighlight");
const trimTimeline = $("trimTimeline");

// Trim timeline helper functions (defined at top level so they can be called from anywhere)
function updateTrimLabels() {
  if (!info?.duration || !trimTimeline) return;
  const s = fmt(info.start), e = fmt(info.end);
  trimLabels.left.textContent = s;
  trimLabels.right.textContent = e;
  trimBar.style.width = `${(info.end - info.start) / info.duration * 100}%`;
  trimBar.style.left = `${(info.start) / info.duration * 100}%`;
}

function setTrimFromHandles() {
  updateTrimLabels();
}

function startDrag(handle) {
  trimActive = handle;
  trimDragging = true;
  trimHandles[handle].classList.add("dragging");
}

function endDrag() {
  trimActive = null;
  trimDragging = false;
  trimHandles.left.classList.remove("dragging");
  trimHandles.right.classList.remove("dragging");
}

function moveHandle(handle, xPercent) {
  if (!info?.duration) return;
  const d = Math.max(0.1, info.duration); // min 1s gap
  let newStart = Math.max(0, Math.min(d - 0.1, (xPercent / 100) * d));
  let newEnd = Math.max(newStart + 0.1, Math.min(d, (xPercent / 100) * d));

  if (handle === "left") {
    info.start = newStart;
    info.end = Math.max(info.end, newStart + 0.1);
  } else {
    info.end = newEnd;
    info.start = Math.min(info.start, newEnd - 0.1);
  }
  setTrimFromHandles();
  player.seek(info.start);
  updateDlLabel();
  updateEstimate();
}

function updateTrimFromValues() {
  if (!info?.duration || !trimTimeline) return;
  // Update handle positions based on start/end values
  const startP = (info.start / info.duration) * 100;
  const endP = (info.end / info.duration) * 100;
  trimHandles.left.style.left = `${startP}%`;
  trimHandles.right.style.left = `${endP}%`;
  trimLabels.left.textContent = fmt(info.start);
  trimLabels.right.textContent = fmt(info.end);
  trimBar.style.width = `${(info.end - info.start) / info.duration * 100}%`;
  trimBar.style.left = `${(info.start) / info.duration * 100}%`;
}

// Sync start/end inputs when handles move
function syncTrimInputs() {
  if (!info) return;
  $("startT").value = fmt(info.start);
  $("endT").value = fmt(info.end);
}

// Initialize trim on load (call after info is loaded)
function initTrimTimeline() {
  if (!trimTimeline) return;
  updateTrimLabels();
}

// Keyboard shortcuts for trim
document.addEventListener("keydown", e => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
  if (trimDragging) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    if (trimActive === "left") {
      info.start = Math.max(0, info.start - step);
    } else {
      info.end = Math.min(info.duration, info.end + step);
    }
    setTrimFromHandles();
    updateDlLabel();
    updateEstimate();
  }
});

// Trim timeline setup (event listeners only)
if (trimTimeline) {
  // Trim timeline drag & drop
  trimTimeline.addEventListener("pointerdown", e => {
    const rect = trimTimeline.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickPercent = clickX / rect.width * 100;

    // Determine which handle is closest
    const leftCenter = parseFloat(trimHandles.left.style.left) || 0;
    const rightCenter = parseFloat(trimHandles.right.style.left) || 0;

    const leftDiff = Math.abs(clickPercent - leftCenter);
    const rightDiff = Math.abs(clickPercent - rightCenter);

    if (leftDiff < rightDiff && leftDiff < 30) {
      startDrag("left");
    } else if (rightDiff < 30) {
      startDrag("right");
    }
  });

  window.addEventListener("pointerup", () => {
    if (trimDragging) {
      endDrag();
    }
  });

  window.addEventListener("pointermove", e => {
    if (!trimDragging || !trimActive) return;
    const rect = trimTimeline.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const xPercent = Math.max(0, Math.min(100, x / rect.width * 100));
    moveHandle(trimActive, xPercent);
  });

  // Sync handle positions when range inputs change
  $("startR").addEventListener("input", () => {
    const v = Math.min(Math.max(0, +$("startR").value), info.end);
    info.start = v;
    $("startT").value = fmt(v);
    updateTrimFromValues();
  });
  $("endR").addEventListener("input", () => {
    const v = Math.min(Math.max(0, +$("endR").value), info.duration);
    info.end = v;
    $("endT").value = fmt(v);
    updateTrimFromValues();
  });
}


let fill = "crop";
$("fillSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  fill = b.dataset.fill;
  for (const x of $("fillSeg").children) x.classList.toggle("on", x === b);
  updateCropUI(); updateOptSummary(); updateEstimate(); savePrefs();
});

function showLogoName(name) { $("logoName").textContent = name || ""; $("logoPick").textContent = name ? "Change..." : "Choose image..."; }
async function pickLogo() {
  const name = await api.chooseLogo().catch(() => null);
  if (name) { showLogoName(name); if (!$("logoPos").value) $("logoPos").value = "tr"; }
  return name;
}
$("logoPick").onclick = () => pickLogo().then(() => { updateOptSummary(); savePrefs(); });
$("logoPos").addEventListener("change", async () => {
  if ($("logoPos").value && !$("logoName").textContent && !(await pickLogo())) $("logoPos").value = "";
  updateOptSummary(); savePrefs();
});

function fillSubs(list) {
  const keep = $("subsLang").value;
  $("subsLang").replaceChildren(new Option("None", ""), ...list.map(s => new Option(s.label + (s.auto ? " (auto)" : ""), s.code)));
  $("subsLang").value = list.some(s => s.code === keep) ? keep : "";
}

// Footer menu
$("moreLink").onclick = e => { e.preventDefault(); e.stopPropagation(); $("moreMenu").hidden = !$("moreMenu").hidden; };
document.addEventListener("click", e => { if (!$("moreMenu").hidden && !e.target.closest(".more")) $("moreMenu").hidden = true; });
document.addEventListener("keydown", e => { if (e.key === "Escape") $("moreMenu").hidden = true; });
for (const id of ["termsLink", "aboutLink"]) $(id).addEventListener("click", () => { $("moreMenu").hidden = true; });

// ---------------------------------------------------------------------------
// Crop UI (draggable frame on preview)
// ---------------------------------------------------------------------------
let crop = "", cropPos = 0.5;
const CROP_RATIOS = { "9:16": 9 / 16, "1:1": 1, "4:5": 4 / 5 };
$("cropSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  crop = b.dataset.crop;
  for (const x of $("cropSeg").children) x.classList.toggle("on", x === b);
  $("fillRow").hidden = mode !== "video" || !crop;
  updateCropUI();
  updateOptSummary();
  updateEstimate();
  savePrefs();
});

function videoRect() {
  const box = $("player").getBoundingClientRect();
  const a = info?.width && info?.height ? info.width / info.height : 16 / 9;
  let w = box.width, h = box.width / a;
  if (h > box.height) { h = box.height; w = h * a; }
  return { left: (box.width - w) / 2, top: (box.height - h) / 2, w, h };
}
function updateCropUI() {
  const active = !!crop && mode === "video" && !!info && fill !== "blur";
  $("cropNote").hidden = !active;
  $("cropLayer").hidden = !active;
  if (!active) return;
  const r = CROP_RATIOS[crop], v = videoRect();
  const cw = Math.min(v.w, v.h * r), ch = Math.min(v.h, v.w / r);
  const x = v.left + (v.w - cw) * cropPos, y = v.top + (v.h - ch) * cropPos;
  const f = $("cropFrame").style;
  f.width = cw + "px"; f.height = ch + "px"; f.left = x + "px"; f.top = y + "px";
  const a = $("shadeA").style, b = $("shadeB").style;
  if (v.w - cw >= v.h - ch) {
    Object.assign(a, { left: v.left + "px", top: v.top + "px", width: x - v.left + "px", height: v.h + "px" });
    Object.assign(b, { left: x + cw + "px", top: v.top + "px", width: v.left + v.w - x - cw + "px", height: v.h + "px" });
  } else {
    Object.assign(a, { left: v.left + "px", top: v.top + "px", width: v.w + "px", height: y - v.top + "px" });
    Object.assign(b, { left: v.left + "px", top: y + ch + "px", width: v.w + "px", height: v.top + v.h - y - ch + "px" });
  }
  $("cropLabel").textContent = crop;
}
new ResizeObserver(() => updateCropUI()).observe($("player"));
{
  let drag = null;
  $("cropGrip").addEventListener("pointerdown", e => {
    const v = videoRect(), r = CROP_RATIOS[crop];
    const cw = Math.min(v.w, v.h * r), ch = Math.min(v.h, v.w / r);
    const horizontal = v.w - cw >= v.h - ch;
    drag = { x: e.clientX, y: e.clientY, pos: cropPos, span: horizontal ? v.w - cw : v.h - ch, horizontal };
    $("cropGrip").setPointerCapture(e.pointerId);
  });
  $("cropGrip").addEventListener("pointermove", e => {
    if (!drag || drag.span <= 0) return;
    const delta = drag.horizontal ? e.clientX - drag.x : e.clientY - drag.y;
    cropPos = Math.min(1, Math.max(0, drag.pos + delta / drag.span));
    updateCropUI();
  });
  const end = () => { drag = null; };
  $("cropGrip").addEventListener("pointerup", end);
  $("cropGrip").addEventListener("pointercancel", end);
}

// ---------------------------------------------------------------------------
// Multiple segments
// ---------------------------------------------------------------------------
let segments = [];
function renderSegments() {
  $("segBox").hidden = !segments.length;
  $("segCount").textContent = segments.length;
  $("segList").replaceChildren(...segments.map((s, i) => {
    const li = document.createElement("li");
    const row = document.createElement("div");
    const t = document.createElement("span");
    t.className = "t"; t.title = "Review / edit this segment";
    t.textContent = `${fmt(s.start)} → ${fmt(s.end)}  (${fmt(s.end - s.start)})` + (s.name ? "  " + s.name : "");
    t.onclick = () => { setRange(s.start, s.end); player.seek(s.start); };
    const actions = document.createElement("span"); actions.className = "row";
    const play = document.createElement("button"); play.type = "button"; play.className = "small"; play.textContent = "▶";
    play.title = "Play"; play.onclick = () => { player.seek(s.start); player.play(); previewStop = s.end; };
    const del = document.createElement("button"); del.type = "button"; del.className = "small"; del.textContent = "✕";
    del.title = "Remove"; del.onclick = () => { segments.splice(i, 1); renderSegments(); };
    actions.append(play, del);
    row.append(t, actions); li.append(row);
    return li;
  }));
  updateDlLabel();
  updateEstimate();
}
function addSegment() {
  if (!info?.duration) return;
  if (segments.length >= 20) return;
  if (segments.some(s => Math.abs(s.start - info.start) < 0.05 && Math.abs(s.end - info.end) < 0.05)) return;
  segments.push({ start: info.start, end: info.end });
  segments.sort((a, b) => a.start - b.start);
  renderSegments();
}
$("addSeg").onclick = addSegment;
$("segClear").onclick = () => { segments = []; renderSegments(); };
const setMerge = on => { document.querySelector(`input[name=merge][value="${on ? 1 : 0}"]`).checked = true; };

function removeSelection() {
  if (!info?.duration) return;
  const d = info.duration, cuts = (segments.length ? segments : [{ start: info.start, end: info.end }]).slice().sort((a, b) => a.start - b.start);
  const keep = [];
  let t = 0;
  for (const c of cuts) { if (c.start - t >= 0.3) keep.push({ start: t, end: c.start }); t = Math.max(t, c.end); }
  if (d - t >= 0.3) keep.push({ start: t, end: d });
  if (!keep.length || keep.length > 20) return;
  segments = keep;
  setMerge(keep.length > 1);
  renderSegments();
  $("segBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
$("removeSeg").onclick = removeSelection;

// Chapters
function fillChapters(list) {
  const sel = $("chapterSel");
  sel.hidden = !list.length;
  if (!list.length) { sel.replaceChildren(); return; }
  sel.replaceChildren(new Option(`Chapters (${list.length})...`, ""),
    ...list.map((c, i) => new Option(`${fmt(c.start).replace(/\.\d$/, "")}  ${c.title || "Chapter " + (i + 1)}`, String(i))),
    new Option("↳ All chapters, one file each", "all"));
  sel.value = "";
}
$("chapterSel").addEventListener("change", () => {
  const list = info?.chapters || [], v = $("chapterSel").value;
  $("chapterSel").value = "";
  if (v === "all") {
    const base = $("fileName").value.trim() || info.title;
    segments = list.slice(0, 20).map((c, i) => ({ start: c.start, end: Math.min(c.end, info.duration), name: `${base} - ${String(i + 1).padStart(2, "0")} ${c.title}`.slice(0, 150) }));
    setMerge(false);
    renderSegments();
    return;
  }
  const c = list[Number(v)];
  if (c) { setRange(c.start, Math.min(c.end, info.duration)); ensureVisible(c.start); player.seek(c.start); }
});

// Thumbnails
let frameTimer = null, frameReq = 0;
function scheduleFrames() {
  if (!info?.frames || !info.duration || $("frames").hidden) return;
  clearTimeout(frameTimer);
  frameTimer = setTimeout(async () => {
    const req = ++frameReq, s = info.start, e = Math.max(s, info.end - 0.1), token = info.token;
    $("frameStartT").textContent = fmt(s); $("frameEndT").textContent = fmt(info.end);
    for (const img of [$("frameStart"), $("frameEnd")]) img.classList.add("loading");
    const [a, b] = await Promise.all([api.frameAt(token, s), api.frameAt(token, e)]).catch(() => [null, null]);
    if (req !== frameReq || token !== info?.token) return;
    for (const [img, src] of [[$("frameStart"), a], [$("frameEnd"), b]]) {
      img.classList.remove("loading");
      if (src && /^data:image\/jpeg;base64,/.test(src)) img.src = src; else img.removeAttribute("src");
    }
  }, 350);
}

// File name
let nameEdited = false;
function cleanTitle(t) {
  const s = String(t || "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[#@][\p{L}\p{N}_]+/gu, " ")
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}‍️⃣]/gu, " ")
    .replace(/…|\.{3,}/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—|·:,.]+|[\s\-–—|·:,]+$/g, "")
    .trim();
  return s || String(t || "").trim();
}
function fillName() {
  if (!info || nameEdited) return;
  $("fileName").value = ($("cleanNames").checked ? cleanTitle(info.title) : info.title).slice(0, 150);
}
$("fileName").addEventListener("input", () => { nameEdited = true; });
$("cleanNames").addEventListener("change", () => { nameEdited = false; fillName(); savePrefs(); });

// Size estimate
const AUDIO_KBPS = { mp3: 245, wav: 1411, flac: 900, m4a: 256, ogg: 192, opus: 160 };
function humanSize(bytes) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + " GB";
  if (bytes >= 1024 ** 2) return Math.round(bytes / 1024 ** 2) + " MB";
  return Math.max(1, Math.round(bytes / 1024)) + " KB";
}
function updateEstimate() {
  const out = $("sizeEst");
  if (!info) { out.textContent = "—"; return; }
  const speed = Number($("speed").value) || 1;
  const lens = segments.length ? segments.map(s => s.end - s.start) : [info.duration ? info.end - info.start : 0];
  const total = lens.reduce((a, b) => a + b, 0) / speed * (mode === "video" && $("boomerang").checked ? 2 : 1);
  if (!total) { out.textContent = "unknown (duration not provided by site)"; return; }
  const aspect = info.width && info.height ? info.width / info.height : 16 / 9, r = CROP_RATIOS[crop];
  const area = !r ? 1 : fill === "blur" ? (aspect >= r ? 1 / (aspect * r) : aspect / r) : Math.min(r / aspect, aspect / r);
  let kbps;
  if (mode === "audio") kbps = $("aQuality").hidden || $("aQuality").value === "0" ? AUDIO_KBPS[$("aFormat").value] || 192 : Number($("aQuality").value);
  else if (isGif()) kbps = 5500 * (r ? 1.6 * r * (fill === "blur" ? 1.1 : 1) : 1);
  else {
    const hs = info.heights || [], q = $("quality").value;
    const h = q === "auto" ? hs[0] : Number(q);
    const vk = info.rates?.video?.[h] || Object.values(info.rates?.video || {})[0];
    if (!vk) { out.textContent = "unknown for this site"; return; }
    kbps = vk * area + ($("mute").checked ? 0 : info.rates.audio || 128);
  }
  let bytes = (kbps * 1000 / 8) * total;
  const target = mode === "video" && !isGif() && $("sizeEnabled")?.checked ? Number($("sizeMB").value) * 1024 * 1024 : 0;
  const files = segments.length > 1 && document.querySelector("input[name=merge]:checked")?.value !== "1" ? segments.length : 1;
  if (target) bytes = Math.min(bytes, target * files);
  out.textContent = "≈ " + humanSize(bytes) + (files > 1 ? ` total (${files} files)` : "") + (target ? ` · max ${$("sizeMB").value} MB/file` : "");
}
for (const id of ["quality", "aQuality", "vFormat", "aFormat", "speed", "sizeMB", "mute", "norm", "fade", "boomerang", "textPos", "logoPos", "subsMode", "cutSilence", "sponsor"]) $(id).addEventListener("change", () => { updateEstimate(); savePrefs(); });
for (const r of document.querySelectorAll("input[name=merge]")) r.addEventListener("change", () => { updateEstimate(); updateDlLabel(); savePrefs(); });

// Preferences
let prefsReady = false, prefsTimer = null;
function savePrefs() {
  if (!prefsReady) return;
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(() => api.savePrefs({
    mode, vFormat: $("vFormat").value, aFormat: $("aFormat").value, crop, fill, speed: Number($("speed").value),
    sizeMB: Number($("sizeMB").value), sizeEnabled: $("sizeEnabled").checked, merge: document.querySelector("input[name=merge]:checked")?.value === "1",
    mute: $("mute").checked, cleanNames: $("cleanNames").checked, aQuality: $("aQuality").value,
    fade: $("fade").checked, norm: $("norm").checked, logoPos: $("logoPos").value, textPos: $("textPos").value, subsMode: $("subsMode").value,
    cutSilence: $("cutSilence").checked, sponsor: $("sponsor").checked,
  }), 300);
}
function applyPrefs(p) {
  if (p.vFormat) $("vFormat").value = p.vFormat;
  if (p.aFormat) $("aFormat").value = p.aFormat;
  if (p.aQuality) $("aQuality").value = p.aQuality;
  if (p.speed) $("speed").value = String(p.speed);
  if (p.sizeMB !== undefined) $("sizeMB").value = String(p.sizeMB);
  if (p.sizeEnabled !== undefined) $("sizeEnabled").checked = p.sizeEnabled;
  for (const k of ["mute", "cleanNames", "fade", "norm", "cutSilence", "sponsor", "boomerang", "sizeEnabled"]) if (typeof p[k] === "boolean") $(k).checked = p[k];
  if (typeof p.text === "string") $("overlayText").value = p.text;
  for (const k of ["textPos", "subsMode"]) if (p[k]) $(k).value = p[k];
  if (p.logoPos && $("logoName").textContent) $("logoPos").value = p.logoPos;
  if (typeof p.merge === "boolean") setMerge(p.merge);
  if (p.fill) $("fillSeg").querySelector(`[data-fill="${p.fill}"]`)?.click();
  if (p.crop !== undefined) $("cropSeg").querySelector(`[data-crop="${p.crop}"]`)?.click();
  if (p.mode) $("modeSeg").querySelector(`[data-mode="${p.mode}"]`)?.click();
  updateFormatUI();
  prefsReady = true;
}

function currentOpts() {
  return {
    mode, format: mode === "audio" ? $("aFormat").value : $("vFormat").value, quality: $("quality").value,
    merge: document.querySelector("input[name=merge]:checked")?.value === "1",
    crop: mode === "video" ? crop : "", cropPos, fill,
    speed: Number($("speed").value) || 1, mute: mode === "video" && !isGif() && $("mute").checked,
    sizeMB: mode === "video" && !isGif() && $("sizeEnabled")?.checked ? Number($("sizeMB").value) : 0,
    aQuality: $("aQuality").value, fade: $("fade").checked, norm: $("norm").checked,
    boomerang: mode === "video" && $("boomerang").checked,
    text: mode === "video" ? $("overlayText").value.trim() : "", textPos: $("textPos").value,
    logoPos: mode === "video" ? $("logoPos").value : "",
    subsLang: mode === "video" && !$("subsRow").hidden ? $("subsLang").value : "", subsMode: $("subsMode").value,
    cutSilence: !isGif() && $("cutSilence").checked, sponsor: !!info?.youtubeId && $("sponsor").checked,
  };
}

// Download
function resetProgressUI() {
  $("progress").hidden = false;
  $("result").hidden = true; $("dlErr").hidden = true;
  $("bar").classList.add("indet"); $("bar").firstElementChild.style.width = "";
  $("status").textContent = "Starting...";
  $("cancelBtn").hidden = false;
}
function finish() { currentJob = null; $("dlBtn").disabled = false; $("cancelBtn").hidden = true; }

$("dlBtn").onclick = async () => {
  $("dlBtn").disabled = true;
  resetProgressUI();
  const r = await api.download({
    ...currentOpts(), token: info.token, start: info.start, end: info.end, segments, name: $("fileName").value.trim(),
  }).catch(() => ({ error: "Unexpected error." }));
  if (r.error) { finish(); $("bar").classList.remove("indet"); $("dlErr").textContent = r.error; $("dlErr").hidden = false; return; }
  currentJob = r.id;
};
$("cancelBtn").onclick = () => currentJob && api.cancel(currentJob);

api.onProgress(p => {
  if (queueProgress(p)) return;
  if (p.id !== currentJob) return;
  if (p.percent != null) { $("bar").classList.remove("indet"); $("bar").firstElementChild.style.width = p.percent + "%"; }
  $("status").textContent = p.line + (p.percent != null && p.status === "running" ? ` ${Math.round(p.percent)}%` : "");
  if (p.status === "running") return;
  finish();
  if (p.status === "done") {
    doneJob = p.id;
    const files = p.files || [];
    $("doneText").textContent = files.length > 1 ? `✓ ${files.length} files saved` : "✓ File saved";
    renderFileList(p.id, files);
    $("result").hidden = false;
  } else if (p.status === "cancelled") {
    $("bar").classList.remove("indet"); $("bar").firstElementChild.style.width = "0";
  } else {
    $("bar").classList.remove("indet");
    $("dlErr").textContent = "Failed: " + p.error; $("dlErr").hidden = false;
  }
});
$("reveal").onclick = () => doneJob && api.reveal(doneJob);
$("openFile").onclick = () => doneJob && api.openFile(doneJob);

function renderFileList(jobId, files) {
  $("fileList").replaceChildren(...files.map((name, i) => {
    const li = document.createElement("li");
    li.draggable = true;
    li.title = "Drag this file to your editor, Discord, a folder...";
    const grip = document.createElement("span"); grip.className = "grip"; grip.textContent = "⠿";
    const label = document.createElement("span"); label.textContent = name;
    li.append(grip, label);
    li.addEventListener("dragstart", e => { e.preventDefault(); api.startDrag(jobId, i); });
    return li;
  }));
}

// Snapshots
function showSnap(r) {
  const box = $("snapMsg");
  box.hidden = false;
  if (r.error) { box.className = "snap-msg err"; box.textContent = r.error; return; }
  box.className = "snap-msg";
  const item = document.createElement("span");
  item.className = "snap-file"; item.draggable = true; item.textContent = "✓ " + r.file;
  item.title = "Drag this file to your editor, Discord, a folder...";
  item.addEventListener("dragstart", e => { e.preventDefault(); api.startDrag(r.id, 0); });
  const open = document.createElement("a"); open.href = "#"; open.textContent = "Open";
  open.onclick = e => { e.preventDefault(); api.openFile(r.id); };
  const show = document.createElement("a"); show.href = "#"; show.textContent = "Folder";
  show.onclick = e => { e.preventDefault(); api.reveal(r.id); };
  box.replaceChildren(item, open, show);
}
async function takeSnapshot() {
  if (!info?.still || !info.duration || $("snapBtn").disabled) return;
  const b = $("snapBtn");
  b.disabled = true;
  const r = await api.snapshot({ token: info.token, t: player.kind === "none" ? info.start : player.now(), crop: mode === "video" ? crop : "", cropPos, fill, name: $("fileName").value.trim() })
    .catch(() => ({ error: "Unexpected error." }));
  b.disabled = false;
  showSnap(r);
}
$("snapBtn").onclick = takeSnapshot;
$("thumbLink").onclick = async e => {
  e.preventDefault();
  if (!info) return;
  showSnap(await api.saveThumb({ token: info.token, name: $("fileName").value.trim() }).catch(() => ({ error: "Unexpected error." })));
};
$("playlistLink").onclick = async e => {
  e.preventDefault();
  if (!info) return;
  const link = $("playlistLink"), label = link.textContent;
  link.textContent = "Reading playlist...";
  const n = await addPlaylistToQueue($("url").value.trim() || info.url);
  link.textContent = label;
  showSnap(typeof n === "string" ? { error: n } : { id: null, file: "" });
  if (typeof n === "number") {
    $("snapMsg").textContent = `✓ ${n} videos added to queue`;
    openQueuePanel();
  }
};

// Footer
async function refreshSettings() {
  const s = await api.getSettings();
  $("folderLink").textContent = s.downloadDir;
  $("ytVer").textContent = s.ytdlp || "?";
  $("appVer").textContent = s.version ? "v" + s.version : "";
  showLogoName(s.logo);
  if (!prefsReady) { presets = s.presets || []; renderPresets(); applyPrefs(s.prefs || {}); }
}
$("folderLink").onclick = e => { e.preventDefault(); api.openFolder(); };
$("changeFolder").onclick = async e => { e.preventDefault(); $("folderLink").textContent = await api.chooseFolder(); };
$("updateLink").onclick = async e => {
  e.preventDefault();
  const link = $("updateLink");
  link.textContent = "checking...";
  const r = await api.updateYtdlp();
  link.textContent = r.busy ? "wait for current download"
    : r.error ? "update failed"
    : r.updated ? "updated ✓" : "already up to date ✓";
  refreshSettings();
  setTimeout(() => { link.textContent = "Update yt-dlp"; }, 4000);
};
api.onYtdlpUpdated(() => refreshSettings());
refreshSettings();

// Login panel
async function refreshLogins() {
  const list = await api.loginList();
  $("loginList").replaceChildren(...list.map(({ domain, count }) => {
    const li = document.createElement("li");
    li.innerHTML = `<span>${domain}</span><span class="row"><span class="badge">${count}</span><button class="small" title="Disconnect">✕</button></span>`;
    li.querySelector("button").onclick = () => api.loginForget(domain).then(refreshLogins);
    return li;
  }));
  $("loginForgetAll").onclick = () => api.loginForgetAll().then(refreshLogins);
}
for (const b of $("loginPresets").children) b.onclick = () => { api.loginOpen(b.dataset.site); refreshLogins(); };
$("loginOther").addEventListener("submit", e => { e.preventDefault(); const u = $("loginUrl").value.trim(); if (u) { api.loginOpen(u); $("loginUrl").value = ""; refreshLogins(); } });
$("loginClose").onclick = () => { $("loginPanel").hidden = true; $("urlForm").hidden = false; };

// Terms
$("termsCheck").addEventListener("change", () => { $("termsAccept").disabled = !$("termsCheck").checked; });
$("termsAccept").onclick = () => { api.acceptTerms(); $("terms").hidden = true; $("urlForm").hidden = false; };
$("termsRefuse").onclick = () => { api.refuseTerms(); };
$("termsClose").onclick = () => { $("terms").hidden = true; $("urlForm").hidden = false; };

// Panels
function openPanel(id) {
  for (const p of ["queuePanel", "historyPanel", "aboutPanel", "loginPanel"]) $(p).hidden = p !== id;
  if (id === "queuePanel") refreshQueue();
  if (id === "historyPanel") refreshHistory();
}
$("queueLink").onclick = e => { e.preventDefault(); openPanel("queuePanel"); };
$("historyLink").onclick = e => { e.preventDefault(); openPanel("historyPanel"); };
$("aboutLink").onclick = e => { e.preventDefault(); openPanel("aboutPanel"); };
$("loginLink").onclick = e => { e.preventDefault(); openPanel("loginPanel"); refreshLogins(); };
$("termsLink").onclick = e => { e.preventDefault(); $("terms").hidden = false; };
$("aboutClose").onclick = () => openPanel("");
$("queueClose").onclick = () => openPanel("");
$("historyClose").onclick = () => openPanel("");
$("loginClose").onclick = () => openPanel("");
$("moreMenu").hidden = true;

// Queue
let queue = [], queueStopAsked = false, queueProcessing = false;
async function addPlaylistToQueue(url) {
  const link = validateUrl(url);
  if (!link) return "Not a valid link.";
  const r = await api.playlistEntries(link);
  if (r.error) return r.error;
  for (const e of r.entries) queue.push({ url: e.url, title: e.title, opts: currentOpts(), status: "waiting", jobId: null });
  refreshQueue();
  return r.entries.length;
}
async function addBulkLinks() {
  const text = $("bulkLinks").value.trim();
  if (!text) return;
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  for (const link of lines) {
    const v = validateUrl(link);
    if (v) queue.push({ url: v, title: link, opts: currentOpts(), status: "waiting", jobId: null });
  }
  $("bulkLinks").value = ""; refreshQueue();
}
function refreshQueue() {
  $("queueList").replaceChildren(...queue.map((q, i) => {
    const li = document.createElement("li");
    const row = document.createElement("div");
    const t = document.createElement("span");
    t.className = "t"; t.textContent = q.title.slice(0, 80) + (q.title.length > 80 ? "..." : "");
    const status = document.createElement("span"); status.className = "badge " + q.status;
    status.textContent = q.status === "waiting" ? "Waiting" : q.status === "running" ? "Downloading" : q.status === "done" ? "Done" : q.status === "error" ? "Error" : "Cancelled";
    const actions = document.createElement("span"); actions.className = "row";
    if (q.status === "waiting") {
      const del = document.createElement("button"); del.type = "button"; del.className = "small"; del.textContent = "✕";
      del.title = "Remove"; del.onclick = () => { queue.splice(i, 1); refreshQueue(); };
      actions.append(del);
    } else if (q.status === "running") {
      const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "small"; cancel.textContent = "Cancel";
      cancel.onclick = () => { api.cancel(q.jobId); };
      actions.append(cancel);
    } else if (q.status === "done" && q.jobId) {
      const open = document.createElement("button"); open.type = "button"; open.className = "small"; open.textContent = "Open";
      open.onclick = () => api.openFile(q.jobId);
      const reveal = document.createElement("button"); reveal.type = "button"; reveal.className = "small"; reveal.textContent = "Folder";
      reveal.onclick = () => api.reveal(q.jobId);
      actions.append(open, reveal);
    }
    row.append(t, status, actions); li.append(row);
    return li;
  }));
  const waiting = queue.filter(q => q.status === "waiting").length;
  const running = queue.filter(q => q.status === "running").length;
  $("queueBadge").textContent = waiting + running ? " " + (waiting + running) : "";
  $("queueStart").hidden = queueProcessing || !queue.some(q => q.status === "waiting");
  $("queueStop").hidden = !queueProcessing;
}
async function processQueue() {
  queueProcessing = true; refreshQueue();
  for (const q of queue) {
    if (q.status !== "waiting") continue;
    if (queueStopAsked) break;
    q.status = "running"; refreshQueue();
    const r = await api.download({ ...q.opts, token: "", start: 0, end: 0, segments: [], name: "" }).catch(() => ({ error: "Unexpected error." }));
    if (r.error) { q.status = "error"; q.error = r.error; }
    else { q.jobId = r.id; q.status = "running"; }
    refreshQueue();
    if (r.error) continue;
    await new Promise(res => {
      const handler = p => {
        if (p.id !== q.jobId) return;
        if (p.status === "done") { q.status = "done"; api.offProgress(handler); res(); }
        else if (p.status === "error" || p.status === "cancelled") { q.status = p.status; q.error = p.error; api.offProgress(handler); res(); }
      };
      api.onProgress(handler);
    });
    refreshQueue();
  }
  queueProcessing = false; queueStopAsked = false; refreshQueue();
}
$("bulkAdd").onclick = addBulkLinks;
$("queueStart").onclick = processQueue;
$("queueStop").onclick = () => { queueStopAsked = true; };
$("queueClear").onclick = () => { queue = []; refreshQueue(); };

// Queue progress handler (called from api.onProgress for queue downloads)
function queueProgress(p) {
  const q = queue.find(o => o.jobId === p.id);
  if (!q) return false;
  q.percent = p.percent;
  if (p.status !== "running") {
    q.status = p.status;
    q.msg = p.status === "error" ? p.error : p.status === "done" ? (p.files || []).join(", ") : "";
  }
  refreshQueue();
  return true;
}

// History
async function refreshHistory() {
  const list = await api.historyList();
  $("historyList").replaceChildren(...list.map(h => {
    const li = document.createElement("li");
    const row = document.createElement("div");
    const t = document.createElement("span");
    t.className = "t"; t.textContent = `${new Date(h.date).toLocaleString()} · ${h.title} (${h.site})`;
    const actions = document.createElement("span"); actions.className = "row";
    if (h.exists) {
      const open = document.createElement("button"); open.type = "button"; open.className = "small"; open.textContent = "Open";
      open.onclick = () => api.historyReveal(h.id);
      const reveal = document.createElement("button"); reveal.type = "button"; reveal.className = "small"; reveal.textContent = "Folder";
      reveal.onclick = () => api.historyReveal(h.id);
      actions.append(open, reveal);
    }
    const del = document.createElement("button"); del.type = "button"; del.className = "small"; del.textContent = "✕";
    del.title = "Remove"; del.onclick = () => { api.historyRemove(h.id).then(refreshHistory); };
    actions.append(del);
    row.append(t, actions); li.append(row);
    return li;
  }));
}
$("historyClear").onclick = () => { if (confirm("Clear all history?")) { api.historyClear().then(refreshHistory); } };

// Keyboard shortcuts
document.addEventListener("keydown", e => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable) return;
  if (player.kind === "youtube" && document.activeElement === yt.frame) return;
  switch (e.key) {
    case " ": e.preventDefault(); player.toggle(); break;
    case "ArrowLeft": e.preventDefault(); player.seek(player.now() - (e.shiftKey ? 0.1 : 1)); break;
    case "ArrowRight": e.preventDefault(); player.seek(player.now() + (e.shiftKey ? 0.1 : 1)); break;
    case "i": case "I": if (info?.duration) { setRange(player.now(), info.end, "start"); } break;
    case "o": case "O": if (info?.duration) { setRange(info.start, player.now(), "end"); } break;
    case "p": case "P": if (info?.duration) { player.seek(info.start); player.play(); previewStop = info.end; } break;
    case "a": case "A": if (info?.duration) { addSegment(); } break;
    case "x": case "X": if (info?.duration) { removeSelection(); } break;
    case "s": case "S": if (info?.still && info.duration) { takeSnapshot(); } break;
    case "?": $("keysModal").hidden = false; break;
    case "Escape": $("keysModal").hidden = true; $("notesModal").hidden = true; $("moreMenu").hidden = true; break;
  }
});
$("keysClose").onclick = () => $("keysModal").hidden = true;
$("notesClose").onclick = () => $("notesModal").hidden = true;
$("keysBtn").onclick = () => $("keysModal").hidden = false;

// Drag & drop
document.addEventListener("dragover", e => { e.preventDefault(); $("dropHint").hidden = false; });
document.addEventListener("dragleave", e => { if (!e.relatedTarget) $("dropHint").hidden = true; });
document.addEventListener("drop", e => {
  e.preventDefault(); $("dropHint").hidden = true;
  const text = e.dataTransfer.getData("text/plain").trim();
  const url = validateUrl(text);
  if (url) { $("url").value = url; $("urlForm").dispatchEvent(new Event("submit")); }
});

function validateUrl(input) {
  if (typeof input !== "string" || input.length > 2048) return null;
  let s = input.trim();
  if (!s || /[\s\u0000-\u001f]/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  return u.toString();
}

// Presets
let presets = [];
function renderPresets() {
  $("presetSel").replaceChildren(new Option("Presets...", ""), ...presets.map(p => new Option(p.name, p.name)));
  $("presetList").replaceChildren(...presets.map(p => {
    const li = document.createElement("li");
    li.innerHTML = `<span>${p.name}</span><button class="small" title="Delete">✕</button>`;
    li.querySelector("button").onclick = () => { presets = presets.filter(x => x !== p); api.savePresets(presets); renderPresets(); };
    li.querySelector("span").onclick = () => { applyPreset(p); $("presetBox").hidden = true; };
    return li;
  }));
}
function applyPreset(p) {
  if (p.opts) {
    for (const [k, v] of Object.entries(p.opts)) {
      if (k === "mode") continue;
      if (typeof v === "boolean") $(k).checked = v;
      else if (v !== undefined) $(k).value = v;
    }
    if (p.opts.fill) $("fillSeg").querySelector(`[data-fill="${p.opts.fill}"]`)?.click();
    if (p.opts.crop !== undefined) $("cropSeg").querySelector(`[data-crop="${p.opts.crop}"]`)?.click();
    updateFormatUI(); savePrefs();
  }
}
$("presetSel").addEventListener("change", () => {
  const p = presets.find(x => x.name === $("presetSel").value);
  if (p) applyPreset(p);
  $("presetSel").value = "";
});
$("presetSave").onclick = () => {
  const name = $("presetName").value.trim();
  if (!name) return;
  const opts = currentOpts();
  opts.boomerang = $("boomerang").checked;
  opts.text = $("overlayText").value.trim();
  presets = [...presets.filter(p => p.name.toLowerCase() !== name.toLowerCase()), { name, opts }].slice(0, 20);
  api.savePresets(presets);
  renderPresets();
  $("presetName").value = ""; $("presetBox").hidden = true;
};
$("presetClose").onclick = () => { $("presetBox").hidden = true; };
$("presetSel").addEventListener("focus", () => { $("presetBox").hidden = false; });

// Clipboard suggestion
let lastClip = "";
setInterval(async () => {
  if (currentJob || $("editor").hidden === false) return;
  const link = await api.clipboardLink();
  if (link && link !== lastClip && link !== $("url").value.trim()) {
    lastClip = link;
    $("clipText").textContent = link.slice(0, 60) + (link.length > 60 ? "..." : "");
    $("clipSuggest").hidden = false;
  }
}, 2000);
$("clipUse").onclick = () => { $("url").value = lastClip; $("clipSuggest").hidden = true; $("urlForm").dispatchEvent(new Event("submit")); };
$("clipDismiss").onclick = () => { $("clipSuggest").hidden = true; lastClip = ""; };

// App updates
api.onAppUpdate(s => {
  if (s.state === "available") {
    $("updBanner").hidden = false;
    $("updText").textContent = `Update available: v${s.version}`;
    $("updBtn").textContent = "Download";
    $("updNotesBtn").hidden = false;
    $("updBtn").onclick = () => api.appUpdateDownload();
    $("updNotesBtn").onclick = () => { $("notesText").innerHTML = s.notes.replace(/\n/g, "<br>"); $("notesModal").hidden = false; };
  } else if (s.state === "downloading") {
    $("updBtn").textContent = `Downloading ${s.percent}%`;
  } else if (s.state === "ready") {
    $("updBtn").textContent = "Install and restart";
    $("updBtn").onclick = () => api.appUpdateInstall();
  } else if (s.state === "error") {
    $("updText").textContent = "Update check failed";
    $("updBtn").textContent = "Retry";
    $("updBtn").onclick = () => api.appUpdateDownload();
  }
});

// Open licenses
$("openLicenses").onclick = () => api.openLicenses();

