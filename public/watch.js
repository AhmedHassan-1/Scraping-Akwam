const $ = (sel) => document.querySelector(sel);

const watchTitle = $("#watchTitle");
const watchSubtitle = $("#watchSubtitle");
const watchPoster = $("#watchPoster");
const qualitySection = $("#qualitySection");
const qualitySelect = $("#qualitySelect");
const downloadBtn = $("#downloadBtn");
const sourceWatchLink = $("#sourceWatchLink");
const playerHint = $("#playerHint");
const video = $("#player");
const playerWrap = video?.closest(".player-wrap");

let player = null;
let sources = [];
let currentIndex = 0;
let errorCount = 0;
let retryTimer = null;
let data = null;
let sourceEvents;
let refreshed = false;

/* ─────────────────────────────────────────────
   HELPERS
───────────────────────────────────────────── */

function qualitySize(label = "") {
  const n = (label || "").match(/(\d{3,4})/);
  if (n) return parseInt(n[1], 10);
  if (/4k|2160/i.test(label)) return 2160;
  if (/fhd|1080/i.test(label)) return 1080;
  if (/hd|720/i.test(label)) return 720;
  if (/480/i.test(label)) return 480;
  return 0;
}

function isNonStreamable(url) {
  return /\.(rar|zip|torrent)(\?|$)/i.test(url.toLowerCase());
}

function buildStreamUrl(src, download = false, sequential = false) {
  if (!src?.url) return "";
  if (src.url.startsWith("/media/stream")) {
    if (!download || src.url.includes("download=1")) return src.url;
    return `${src.url}${src.url.includes("?") ? "&" : "?"}download=1`;
  }
  const params = new URLSearchParams({ url: src.url });
  if (src.streamReferer) params.set("ref", src.streamReferer);
  if (download) params.set("download", "1");
  if (sequential) params.set("sequential", "1");
  return `/media/stream?${params.toString()}`;
}

function mySeedWatchPage(src) {
  for (const value of [src.watchPageUrl, src.url]) {
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || !/(^|\.)myseed\.tv$/i.test(url.hostname)) continue;
      if (!/\/(?:watch|download)\/?$/.test(url.pathname)) continue;
      url.pathname = url.pathname.replace(/\/(?:watch|download)\/?$/, "/watch/");
      url.search = "";
      url.hash = "";
      return url.href;
    } catch (_) {}
  }
  return "";
}

async function fetchDirectSources(src) {
  const page = mySeedWatchPage(src);
  if (!page) return [];

  try {
    const query = new URLSearchParams({ url: page });
    const response = await fetch(`/media/playback?${query}`, { cache: "no-store" });
    if (!response.ok) return [];
    const { sources: resolved } = await response.json();
    return resolved.map(item => ({
      label: item.quality,
      url: item.watchUrl,
      watchPageUrl: page,
      size: item.size,
      mediaType: item.mediaType,
      streamReferer: item.streamReferer,
    }));
  } catch (_) {
    return [];
  }
}

function showHint(msg) {
  if (!playerHint) return;
  playerHint.textContent = msg;
  playerHint.classList.remove("hidden");
}
function hideHint() {
  if (!playerHint) return;
  playerHint.classList.add("hidden");
}

function applySource(index, preserveTime, sequential = false, resumePlayback) {
  const src = sources[index];
  if (!src) return;

  currentIndex = index;
  sourceEvents?.abort();
  sourceEvents = new AbortController();
  const sourceType = src.mediaType;
  if (playerWrap) playerWrap.dataset.sourceType = sourceType;
  if (sourceWatchLink) {
    const pageUrl = sourceType !== "video" ? (mySeedWatchPage(src) || src.watchPageUrl || src.url) : "";
    sourceWatchLink.classList.toggle("hidden", !pageUrl);
    if (pageUrl) sourceWatchLink.href = pageUrl;
    else sourceWatchLink.removeAttribute("href");
  }
  if (downloadBtn) {
    const isDirectVideo = sourceType === "video";
    const downloadUrl = isDirectVideo
      ? buildStreamUrl(src, true)
      : (src.downloadUrl || "");
    downloadBtn.classList.toggle("hidden", !downloadUrl);
    if (downloadUrl) downloadBtn.href = downloadUrl;
    else downloadBtn.removeAttribute("href");
    if (isDirectVideo) downloadBtn.setAttribute("download", "");
    else downloadBtn.removeAttribute("download");
    const label = downloadBtn.querySelector(".btn-download-text");
    if (label) {
      label.textContent = isDirectVideo
        ? "تحميل الفيديو"
        : "خيارات التحميل من MySeed";
    }
  }
  if (watchSubtitle) {
    watchSubtitle.textContent = src.label + (src.size ? ` — ${src.size}` : "");
  }

  if (qualitySelect && qualitySelect.value != index) {
    qualitySelect.value = index;
  }

  if (isNonStreamable(src.url)) {
    showHint("هذا الملف مضغوط (RAR/ZIP). يرجى استخدام زر التحميل.");
    return;
  }

  hideHint();

  if (sourceType !== "video") {
    video?.pause();
    showHint("تعذّر استخراج رابط فيديو مباشر. يمكنك فتح صفحة المصدر.");
    return;
  }

  const media = player?.media || video;
  if (!media) return;

  const savedTime = preserveTime ? (media.currentTime || 0) : 0;
  const wasPlaying = resumePlayback ?? (preserveTime ? !media.paused : true);
  const allowSequential = Boolean(mySeedWatchPage(src));
  const signal = sourceEvents.signal;
  let startupTimer;

  // ── reset ────────────────────────────────────────
  try { media.pause(); } catch (_) {}
  media.removeAttribute("src");
  if (data?._poster) media.setAttribute("poster", data._poster);

  // ── canplay ──────────────────────────────────────
  function onCanPlay() {
    clearTimeout(startupTimer);
    errorCount = 0;
    hideHint();
    if (savedTime > 1) {
      try { media.currentTime = savedTime; } catch (_) {}
    }
    if (wasPlaying) {
      if (player && typeof player.play === "function") {
        player.play().catch(() => media.play?.().catch(() => {}));
      } else if (typeof media.play === "function") {
        media.play().catch(() => {});
      }
    }
  }

  function trySequential() {
    if (!allowSequential || sequential || signal.aborted) return false;
    applySource(index, false, true, wasPlaying);
    showHint("جارٍ بدء البث المتتابع من بداية الفيديو…");
    return true;
  }

  const eventOptions = { once: true, signal };
  media.addEventListener("canplay", onCanPlay, eventOptions);
  media.addEventListener("error", () => {
    clearTimeout(startupTimer);
    media.removeEventListener("canplay", onCanPlay);
    if (!trySequential()) void handleError(src, signal);
  }, eventOptions);

  // ── set stream URL (HTTP 206 Partial Content + video/mp4 via Plyr)
  const streamUrl = buildStreamUrl(src, false, sequential);
  media.src = streamUrl;
  media.load();
  if (allowSequential && !sequential) {
    startupTimer = setTimeout(() => {
      if (media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) trySequential();
    }, 8000);
    signal.addEventListener("abort", () => clearTimeout(startupTimer), { once: true });
  }

  // ── sync Plyr quality badge if supported ──────────
  const sz = qualitySize(src.label);
  if (sz && player) {
    try {
      player.quality = sz;
    } catch {}
  }
}

/* ─────────────────────────────────────────────
   ERROR HANDLER
───────────────────────────────────────────── */

async function handleError(src, signal) {
  clearTimeout(retryTimer);
  if (!refreshed && mySeedWatchPage(src)) {
    refreshed = true;
    showHint("جارٍ تحديث رابط الفيديو…");
    const updated = await fetchDirectSources(src);
    if (signal.aborted) return;
    const byQuality = new Map(updated.map(item => [item.label, item]));
    sources = sources.map(item => byQuality.get(item.label) || item);
    if (byQuality.has(src.label)) {
      applySource(currentIndex, true);
      return;
    }
  }

  errorCount++;

  if (errorCount >= sources.length) {
    showHint("تعذّر تشغيل رابط الفيديو. جرّب جودة أخرى أو افتح صفحة المصدر.");
    const sourcePage = mySeedWatchPage(src);
    if (sourceWatchLink && sourcePage) {
      sourceWatchLink.href = sourcePage;
      sourceWatchLink.classList.remove("hidden");
    }
    errorCount = 0;
    return;
  }

  const next = (currentIndex + 1) % sources.length;
  showHint(
    `فشل تشغيل "${sources[currentIndex]?.label}" — جارٍ تجربة "${sources[next]?.label}"…`,
  );

  retryTimer = setTimeout(() => {
    hideHint();
    applySource(next, false);
  }, 1200);
}

/* ─────────────────────────────────────────────
   PLYR INIT
───────────────────────────────────────────── */

function buildPlyr(startIndex) {
  if (sources.every((source) => source.mediaType !== "video")) {
    applySource(startIndex, false);
    return;
  }
  const sizes = sources.map((s) => qualitySize(s.label)).filter(Boolean);
  const unique = [...new Set(sizes)].sort((a, b) => b - a);
  const multi = sources.length > 1 && unique.length > 1;

  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  const nativeFS = !!(
    document.fullscreenEnabled ||
    document.webkitFullscreenEnabled ||
    document.mozFullScreenEnabled ||
    document.msFullscreenEnabled
  );

  const opts = {
    ratio: "16:9",
    loadSprite: true,
    iconUrl: "/vendor/plyr/plyr.svg",
    fullscreen: {
      enabled: true,
      fallback: !nativeFS,
      iosNative: isIOS,
    },
    keyboard: { focused: true, global: false },
    tooltips: { controls: false, seek: true },
    controls: [
      "play-large",
      "play",
      "progress",
      "current-time",
      "mute",
      "volume",
      "settings",
      "pip",
      "airplay",
      "fullscreen",
    ],
    settings: multi ? ["quality", "speed"] : ["speed"],
  };

  if (multi && unique.length > 0) {
    opts.quality = {
      default: unique.includes(sizes[startIndex]) ? sizes[startIndex] : unique[0],
      options: unique,
      forced: true,
      onChange(q) {
        const idx = sources.findIndex((s) => qualitySize(s.label) === q);
        if (idx >= 0 && idx !== currentIndex) {
          errorCount = 0;
          clearTimeout(retryTimer);
          applySource(idx, true);
        }
      },
    };
  }

  try {
    if (typeof Plyr !== "undefined") {
      player = new Plyr(video, opts);

      if (data?._poster) {
        player.on("ready", () => {
          player.media?.setAttribute("poster", data._poster);
        });
      }
    } else {
      player = { media: video, play: () => video.play() };
    }
  } catch (err) {
    console.warn("Plyr initialization fallback to HTML5 video element:", err);
    player = { media: video, play: () => video.play() };
  }

  applySource(startIndex, false);
}

/* ─────────────────────────────────────────────
   LOAD DATA
───────────────────────────────────────────── */

async function loadWatchData() {
  const params = new URLSearchParams(window.location.search);
  const qUrl = params.get("url");
  const qTitle = params.get("title");
  const qPoster = params.get("poster");

  if (qUrl) {
    data = {
      title: qTitle || "مشاهدة الفيديو",
      poster: qPoster || "",
      sources: [{ label: "الأصلية", url: qUrl, size: "" }],
      startQuality: "الأصلية",
    };
  } else {
    let raw;
    try {
      raw = sessionStorage.getItem("mediaWatchV2");
    } catch {
      raw = null;
    }

    if (!raw) {
      location.href = "/";
      return;
    }

    try {
      data = JSON.parse(raw);
    } catch {
      location.href = "/";
      return;
    }
  }

  sources = (data.sources || [])
    .filter((s) => s?.url?.startsWith("http"))
    .map((s) => ({
      ...s,
      mediaType: s.mediaType || (/\.(mp4|m3u8|webm|mov)(?:[?#]|$)/i.test(s.url) ? "video" : "page"),
    }));
  if (!sources.length) {
    location.href = "/";
    return;
  }

  if (watchTitle) watchTitle.textContent = data.title || "مشاهدة الحلقة";
  if (watchSubtitle) watchSubtitle.textContent = data.subtitle || "";

  if (data.poster) {
    const proxyUrl = `/media/proxy-image?url=${encodeURIComponent(data.poster)}`;
    data._poster = proxyUrl;
    if (watchPoster) {
      watchPoster.src = proxyUrl;
      watchPoster.classList.remove("hidden");
    }
    if (video) video.setAttribute("poster", proxyUrl);
  }

  if (sources.some(source => source.mediaType === "video")) {
    sources = sources.filter(source => source.mediaType === "video");
  } else {
    showHint("جارٍ استخراج رابط الفيديو…");
    const directSources = await fetchDirectSources(sources[0]);
    if (directSources.length) sources = directSources;
  }

  let startIndex = 0;
  if (data.startQuality) {
    const idx = sources.findIndex((s) => s.label === data.startQuality);
    if (idx >= 0) startIndex = idx;
  }

  // Populate Quality Select dropdown if multiple qualities exist
  if (sources.length > 1 && qualitySelect) {
    qualitySelect.innerHTML = "";
    sources.forEach((s, idx) => {
      const opt = document.createElement("option");
      opt.value = idx;
      opt.textContent = s.label + (s.size ? ` — (${s.size})` : "");
      qualitySelect.appendChild(opt);
    });
    qualitySelect.value = startIndex;
    if (qualitySection) qualitySection.classList.remove("hidden");

    qualitySelect.addEventListener("change", () => {
      const idx = parseInt(qualitySelect.value, 10);
      if (!isNaN(idx) && idx >= 0 && idx < sources.length && idx !== currentIndex) {
        errorCount = 0;
        clearTimeout(retryTimer);
        applySource(idx, true);
      }
    });
  } else if (qualitySection) {
    qualitySection.classList.add("hidden");
  }

  buildPlyr(startIndex);
}

document.addEventListener("DOMContentLoaded", loadWatchData);

document.addEventListener("DOMContentLoaded", () => {
  const backBtn = document.getElementById("backToSearchBtn");
  if (backBtn) {
    backBtn.addEventListener("click", (e) => {
      e.preventDefault();
      if (window.history.length > 1) {
        window.history.back();
      } else {
        window.location.href = "/";
      }
    });
  }

  // Theater Mode / Wide Cinema Stage Toggle
  const theaterBtn = document.getElementById("theaterModeToggleBtn");
  const watchApp = document.querySelector(".watch-app");
  if (theaterBtn && watchApp) {
    theaterBtn.addEventListener("click", () => {
      const isExpanded = watchApp.classList.toggle("theater-expanded");
      theaterBtn.classList.toggle("active", isExpanded);
      const btnText = theaterBtn.querySelector(".btn-text");
      if (btnText) {
        btnText.textContent = isExpanded ? "الوضع الافتراضي" : "وضع السينما";
      }
    });
  }

  // Copy Direct Stream/Download Link
  const copyBtn = document.getElementById("copyVideoLinkBtn");
  const copyText = document.getElementById("copyVideoLinkText");
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      const source = sources[currentIndex];
      const currentUrl = source?.mediaType === "video"
        ? source.url
        : (source?.watchPageUrl || source?.url);
      if (!currentUrl || currentUrl === "#") return;
      try {
        await navigator.clipboard.writeText(currentUrl);
        if (copyText) copyText.textContent = "تم نسخ الرابط ✓";
        copyBtn.classList.add("copied");
        setTimeout(() => {
          if (copyText) copyText.textContent = "نسخ رابط المشاهدة";
          copyBtn.classList.remove("copied");
        }, 2200);
      } catch (_) {
        if (copyText) copyText.textContent = "فشل النسخ";
      }
    });
  }
});
