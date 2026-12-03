const $ = (sel) => document.querySelector(sel);

const watchTitle = $("#watchTitle");
const watchSubtitle = $("#watchSubtitle");
const watchPoster = $("#watchPoster");
const resumeBanner = $("#resumeBanner");
const resumeBannerText = $("#resumeBannerText");
const startFromBeginningBtn = $("#startFromBeginningBtn");
const qualitySection = $("#qualitySection");
const qualitySelectGroup = $("#qualitySelectGroup");
const qualitySelect = $("#qualitySelect");
const bufferWindowSelect = $("#bufferWindowSelect");
const autoplayToggle = $("#autoplayToggle");
const autoNextToggleWrap = $("#autoNextToggleWrap");
const autoNextToggle = $("#autoNextToggle");
const episodeNavBar = $("#episodeNavBar");
const prevEpisodeBtn = $("#prevEpisodeBtn");
const episodeSelect = $("#episodeSelect");
const nextEpisodeBtn = $("#nextEpisodeBtn");
const nextEpisodeBtnLabel = $("#nextEpisodeBtnLabel");
const nextEpisodeOverlay = $("#nextEpisodeOverlay");
const nextEpOverlayTitle = $("#nextEpOverlayTitle");
const nextEpCountdownText = $("#nextEpCountdownText");
const nextEpCountdownBar = $("#nextEpCountdownBar");
const playNextNowBtn = $("#playNextNowBtn");
const cancelNextBtn = $("#cancelNextBtn");
const streamBufferStatus = $("#streamBufferStatus");
const streamBufferText = $("#streamBufferText");
const downloadBtn = $("#downloadBtn");
const sourceWatchLink = $("#sourceWatchLink");
const playerHint = $("#playerHint");
const video = $("#player");
const playerWrap = video?.closest(".player-wrap");

const STORAGE_BUFFER_KEY = "media_buffer_window_sec";
const STORAGE_AUTOPLAY_KEY = "media_autoplay_on_open";
const STORAGE_AUTONEXT_KEY = "media_autonext_episode";
const WATCH_HISTORY_KEY = "media_watch_history_v1";
const MAX_HISTORY_ENTRIES = 120;
const SEGMENT_DURATION_SEC = 6;

let player = null;
let hls = null;
let sources = [];
let currentIndex = 0;
let errorCount = 0;
let retryTimer = null;
let data = null;
let sourceEvents;
let refreshed = false;

let activeTotalDuration = 0;
let activeSegmentCount = 0;
let isHlsLoadingActive = false;
let isProgressiveArmed = false;

let pendingResumeTime = 0;
let lastProgressSavedAt = 0;
let resetToStartHandler = null;
let episodePlaylist = [];
let currentEpisodeIndex = -1;
let isSwitchingEpisode = false;
let isApplyingSource = false;
let countdownInterval = null;
let countdownRemaining = 0;
let countdownTotal = 10;
let countdownDismissedForIndex = -1;
let qualitySelectWired = false;
let lifecycleListenersWired = false;

/* ─────────────────────────────────────────────
   HELPERS
───────────────────────────────────────────── */

function getBufferWindowSec() {
  const val = parseInt(bufferWindowSelect?.value || "15", 10);
  return Number.isFinite(val) && val >= 10 && val <= 60 ? val : 15;
}

function getAutoplayOnOpen() {
  return Boolean(autoplayToggle?.checked);
}

function formatTime(totalSec) {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return "00:00";
  const sec = Math.floor(totalSec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/* ─────────────────────────────────────────────
   WATCH HISTORY & RESUME PLAYBACK
───────────────────────────────────────────── */

function readWatchHistory() {
  try {
    const raw = localStorage.getItem(WATCH_HISTORY_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeWatchHistory(historyMap) {
  try {
    const entries = Object.entries(historyMap || {});
    if (entries.length > MAX_HISTORY_ENTRIES) {
      entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
      historyMap = Object.fromEntries(entries.slice(0, MAX_HISTORY_ENTRIES));
    }
    localStorage.setItem(WATCH_HISTORY_KEY, JSON.stringify(historyMap));
  } catch (_) {}
}

function computeWatchHistoryKey(title, list) {
  const arr = Array.isArray(list) ? list : [];
  for (const s of arr) {
    if (s?.watchPageUrl) {
      try {
        const u = new URL(s.watchPageUrl);
        const normPath = decodeURIComponent(u.pathname).replace(/\/+$/, "").toLowerCase();
        return `page:${u.origin.toLowerCase()}${normPath}`;
      } catch (_) {}
    }
  }
  const cleanTitle = String(title || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (cleanTitle) return `title:${cleanTitle}`;
  if (arr[0]?.url) {
    try {
      const u = new URL(arr[0].url);
      return `url:${u.origin.toLowerCase()}${u.pathname}`;
    } catch (_) {}
  }
  return "";
}

function getActiveHistoryKey() {
  const candidateSources = sources.length ? sources : data?.sources;
  return computeWatchHistoryKey(data?.title, candidateSources);
}

function getSavedWatchProgress() {
  const key = getActiveHistoryKey();
  if (!key) return 0;
  const history = readWatchHistory();
  const entry = history[key];
  if (!entry || !Number.isFinite(entry.time) || entry.time < 5) return 0;
  if (Number.isFinite(entry.duration) && entry.duration > 60 && entry.time >= entry.duration - 10) {
    return 0;
  }
  return entry.time;
}

function updateResumeBanner(resumeSec) {
  if (!resumeBanner || !resumeBannerText) return;
  if (Number.isFinite(resumeSec) && resumeSec >= 5) {
    const autoHint = getAutoplayOnOpen()
      ? " — جاري الاستكمال"
      : " — اضغط تشغيل للمتابعة";
    resumeBannerText.textContent = `تم استرجاع موضع المشاهدة عند ${formatTime(resumeSec)}${autoHint}`;
    resumeBanner.classList.remove("hidden");
  } else {
    resumeBanner.classList.add("hidden");
  }
}

function saveCurrentProgress(force = false) {
  if (isApplyingSource || isSwitchingEpisode) return;
  const media = player?.media || video;
  if (!media) return;

  const t = media.currentTime || 0;
  const dur =
    Number.isFinite(media.duration) && media.duration > 0
      ? media.duration
      : activeTotalDuration || 0;

  const key = getActiveHistoryKey();
  if (!key) return;

  if (media.ended || (dur > 60 && t >= dur - 8)) {
    const history = readWatchHistory();
    if (key in history) {
      delete history[key];
      writeWatchHistory(history);
    }
    return;
  }

  if (t < 5) return;

  const now = Date.now();
  if (!force && now - lastProgressSavedAt < 4000) return;
  lastProgressSavedAt = now;

  const history = readWatchHistory();
  history[key] = {
    time: Math.floor(t * 10) / 10,
    duration: Math.round(dur),
    updatedAt: now,
    title: data?.title || "",
  };
  writeWatchHistory(history);
}

function clearCurrentWatchProgress() {
  const key = getActiveHistoryKey();
  if (key) {
    const history = readWatchHistory();
    if (key in history) {
      delete history[key];
      writeWatchHistory(history);
    }
  }
  pendingResumeTime = 0;
  updateResumeBanner(0);
}

function setTelemetry(state, text) {
  if (!streamBufferStatus || !streamBufferText) return;
  streamBufferStatus.classList.remove("hidden");
  streamBufferStatus.dataset.state = state;
  streamBufferText.textContent = text;
}

function hideTelemetry() {
  streamBufferStatus?.classList.add("hidden");
}

function getBufferedAhead(media) {
  if (!media || !media.buffered || media.buffered.length === 0) {
    return { aheadSec: 0, rangeEnd: media?.currentTime || 0 };
  }
  const now = media.currentTime || 0;
  for (let i = 0; i < media.buffered.length; i++) {
    const start = media.buffered.start(i);
    const end = media.buffered.end(i);
    if (now >= start - 0.5 && now <= end + 0.5) {
      return { aheadSec: Math.max(0, end - now), rangeEnd: end };
    }
  }
  return { aheadSec: 0, rangeEnd: now };
}

function refreshBufferTelemetry(media, mode = "hls") {
  if (!media) return;
  const totalDur = Number.isFinite(media.duration) && media.duration > 0
    ? media.duration
    : activeTotalDuration;
  const totalStr = totalDur > 0 ? ` من ${formatTime(totalDur)}` : "";
  const { aheadSec, rangeEnd } = getBufferedAhead(media);
  const winSec = getBufferWindowSec();

  if (mode === "progressive") {
    if (!isProgressiveArmed) {
      setTelemetry("paused", "جاهز للتشغيل التدريجي (2 ميجا/جزء) — لن يبدأ التحميل حتى تضغط تشغيل");
      return;
    }
    if (media.paused) {
      setTelemetry(
        "paused",
        `متوقف مؤقتاً (البث التدريجي) • محمّل حتى ${formatTime(rangeEnd)}${totalStr}`,
      );
      return;
    }
    setTelemetry(
      "playing",
      `بث تدريجي بأجزاء 2 ميجا • محمّل أمامك: ${Math.round(aheadSec)} ث (حتى ${formatTime(rangeEnd)}${totalStr})`,
    );
    return;
  }

  if (!isHlsLoadingActive && aheadSec <= 0.1 && media.paused) {
    const segInfo = activeSegmentCount > 0 ? ` (${activeSegmentCount} جزء × ${SEGMENT_DURATION_SEC}ث)` : "";
    setTelemetry(
      "paused",
      `البث المُجزّأ جاهز${segInfo}${totalDur > 0 ? ` • المدة ${formatTime(totalDur)}` : ""} — لم يُحمّل شيء بعد، اضغط تشغيل للبدء`,
    );
    return;
  }

  if (media.paused) {
    setTelemetry(
      "paused",
      `متوقف مؤقتاً — تم إيقاف التحميل التلقائي • محمّل أمامك: ${Math.round(aheadSec)} ث (حتى ${formatTime(rangeEnd)}${totalStr})`,
    );
    return;
  }

  setTelemetry(
    "playing",
    `بث مُجزّأ حسب المشاهدة (${SEGMENT_DURATION_SEC}ث/جزء • حد ${winSec}ث) • محمّل أمامك: ${Math.round(aheadSec)} ث (حتى ${formatTime(rangeEnd)}${totalStr})`,
  );
}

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

function extractRawVideoUrl(url) {
  if (!url) return "";
  if (url.startsWith("/media/stream")) {
    try {
      const inner = new URLSearchParams(url.split("?")[1] || "").get("url");
      return inner || url;
    } catch (_) {
      return url;
    }
  }
  return url;
}

function buildStreamUrl(src, download = false) {
  if (!src?.url) return "";
  if (src.url.startsWith("/media/stream")) {
    if (!download || src.url.includes("download=1")) return src.url;
    return `${src.url}${src.url.includes("?") ? "&" : "?"}download=1`;
  }
  const params = new URLSearchParams({ url: src.url });
  if (src.streamReferer) params.set("ref", src.streamReferer);
  if (download) params.set("download", "1");
  else params.set("chunk", "2");
  return `/media/stream?${params.toString()}`;
}

function buildHlsUrl(src, segSec = SEGMENT_DURATION_SEC) {
  const raw = extractRawVideoUrl(src?.url);
  if (!raw || !/^https?:\/\//i.test(raw)) return "";
  const params = new URLSearchParams({ url: raw, seg: String(segSec) });
  if (src.streamReferer) params.set("ref", src.streamReferer);
  return `/media/hls/playlist.m3u8?${params.toString()}`;
}

/** Returns the raw CDN URL (no proxy) — used for copy-to-clipboard only */
function rawMediaUrl(src) {
  if (!src?.url) return "";
  return extractRawVideoUrl(src.url);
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
    return resolved.map((item) => ({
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

function destroyHls() {
  if (hls) {
    try {
      hls.destroy();
    } catch (_) {}
    hls = null;
  }
  resetToStartHandler = null;
  isHlsLoadingActive = false;
  activeTotalDuration = 0;
  activeSegmentCount = 0;
}

/* ─────────────────────────────────────────────
   PROGRESSIVE FALLBACK (2MB Range, lazy start)
───────────────────────────────────────────── */

function startProgressiveFallback(src, media, savedTime, shouldPlayNow, signal) {
  destroyHls();
  isProgressiveArmed = false;

  const streamUrl = buildStreamUrl(src, false);
  let resumeTarget = savedTime > 1 ? savedTime : 0;
  resetToStartHandler = () => {
    resumeTarget = 0;
    if (isProgressiveArmed) {
      try {
        media.currentTime = 0;
      } catch (_) {}
    }
    refreshBufferTelemetry(media, "progressive");
  };
  try {
    media.pause();
  } catch (_) {}
  media.removeAttribute("src");
  media.preload = "none";
  if (data?._poster) media.setAttribute("poster", data._poster);

  const armAndPlay = (playAfterLoad) => {
    if (signal.aborted) return;
    if (!isProgressiveArmed) {
      isProgressiveArmed = true;
      media.preload = "metadata";
      media.src = streamUrl;
      media.load();
    }

    const onCanPlay = () => {
      errorCount = 0;
      hideHint();
      if (resumeTarget > 1 && Math.abs((media.currentTime || 0) - resumeTarget) > 1.5) {
        try {
          media.currentTime = resumeTarget;
        } catch (_) {}
      }
      if (playAfterLoad) {
        if (player && typeof player.play === "function") {
          player.play().catch(() => media.play?.().catch(() => {}));
        } else {
          media.play?.().catch(() => {});
        }
      }
      refreshBufferTelemetry(media, "progressive");
    };

    media.addEventListener("canplay", onCanPlay, { once: true, signal });
    media.addEventListener(
      "error",
      () => {
        media.removeEventListener("canplay", onCanPlay);
        void handleError(src, signal);
      },
      { once: true, signal },
    );
  };

  media.addEventListener(
    "play",
    () => {
      if (!isProgressiveArmed) armAndPlay(true);
      refreshBufferTelemetry(media, "progressive");
    },
    { signal },
  );
  media.addEventListener("pause", () => refreshBufferTelemetry(media, "progressive"), { signal });
  media.addEventListener("timeupdate", () => refreshBufferTelemetry(media, "progressive"), { signal });
  media.addEventListener("progress", () => refreshBufferTelemetry(media, "progressive"), { signal });

  refreshBufferTelemetry(media, "progressive");

  if (shouldPlayNow) {
    armAndPlay(true);
  }
}

/* ─────────────────────────────────────────────
   HLS SEGMENTED STREAMING (Duration-based)
───────────────────────────────────────────── */

function startHlsSegmentedPlayback(src, media, savedTime, shouldPlayNow, signal) {
  destroyHls();
  const raw = extractRawVideoUrl(src?.url);
  if (raw && /\.webm(?:[?#]|$)/i.test(raw)) {
    startProgressiveFallback(src, media, savedTime, shouldPlayNow, signal);
    return;
  }
  const hlsUrl = buildHlsUrl(src, SEGMENT_DURATION_SEC);
  if (!hlsUrl || typeof Hls === "undefined" || !Hls.isSupported()) {
    // Native Safari HLS or non-HLS browser fallback
    if (hlsUrl && media.canPlayType("application/vnd.apple.mpegurl")) {
      let nativeTarget = savedTime > 1 ? savedTime : 0;
      resetToStartHandler = () => {
        nativeTarget = 0;
        try {
          media.currentTime = 0;
        } catch (_) {}
      };
      media.preload = shouldPlayNow ? "auto" : "none";
      media.src = hlsUrl;
      if (nativeTarget > 1) {
        media.addEventListener(
          "loadedmetadata",
          () => {
            if (nativeTarget > 1) {
              try {
                media.currentTime = nativeTarget;
              } catch (_) {}
            }
          },
          { once: true, signal },
        );
      }
      if (shouldPlayNow) {
        player?.play?.().catch(() => media.play?.().catch(() => {}));
      }
      return;
    }
    startProgressiveFallback(src, media, savedTime, shouldPlayNow, signal);
    return;
  }

  const winSec = getBufferWindowSec();
  let wantsPlayback = shouldPlayNow;
  let isManifestParsed = false;
  let mediaRecoveredOnce = false;
  let seekPreviewStopPending = false;
  let startPosition = savedTime > 1 ? savedTime : 0;
  let initialResumeApplied = startPosition <= 1;

  resetToStartHandler = () => {
    if (isHlsLoadingActive || (media.readyState >= 1 && media.currentTime > 0.5)) {
      startPosition = 0;
      initialResumeApplied = true;
      seekPreviewStopPending = false;
      if (hls && hls === instance) {
        instance.config.startPosition = 0;
      }
      try {
        media.currentTime = 0;
      } catch (_) {}
      beginLoadingAt(0);
    } else {
      // Rebuild cleanly with startPosition = 0 so Hls.js internal StreamController never retains stale resume state
      applySource(currentIndex, false, wantsPlayback);
    }
  };

  try {
    media.pause();
  } catch (_) {}
  media.removeAttribute("src");
  if (data?._poster) media.setAttribute("poster", data._poster);

  const instance = new Hls({
    autoStartLoad: false,
    startPosition,
    maxBufferLength: winSec,
    maxMaxBufferLength: winSec + 6,
    backBufferLength: 20,
    maxBufferSize: 25 * 1000 * 1000,
    maxBufferHole: 0.5,
    enableWorker: true,
    lowLatencyMode: false,
    fragLoadingTimeOut: 28000,
    manifestLoadingTimeOut: 20000,
    fragLoadingMaxRetry: 4,
    manifestLoadingMaxRetry: 2,
  });
  hls = instance;

  const beginLoadingAt = (posSec) => {
    if (!hls || hls !== instance || signal.aborted) return;
    const targetPos = Number.isFinite(posSec) && posSec >= 0 ? posSec : 0;
    const targetWin = media.paused && seekPreviewStopPending ? 6 : getBufferWindowSec();
    instance.config.maxBufferLength = targetWin;
    instance.config.maxMaxBufferLength = targetWin + 6;
    if (!isManifestParsed) {
      startPosition = targetPos;
      refreshBufferTelemetry(media, "hls");
      return;
    }
    if (!isHlsLoadingActive) {
      isHlsLoadingActive = true;
      instance.startLoad(targetPos);
    }
    refreshBufferTelemetry(media, "hls");
  };

  const stopLoading = () => {
    if (!hls || hls !== instance || signal.aborted) return;
    if (isHlsLoadingActive) {
      isHlsLoadingActive = false;
      instance.stopLoad();
    }
    refreshBufferTelemetry(media, "hls");
  };

  setTelemetry("loading", "جاري قراءة خريطة الأجزاء الزمنية للفيديو…");

  instance.on(Hls.Events.MANIFEST_PARSED, () => {
    if (signal.aborted || hls !== instance) return;
    isManifestParsed = true;
    errorCount = 0;
    hideHint();
    refreshBufferTelemetry(media, "hls");
    if (wantsPlayback) {
      beginLoadingAt(startPosition);
      if (player && typeof player.play === "function") {
        player.play().catch(() => media.play?.().catch(() => {}));
      } else {
        media.play?.().catch(() => {});
      }
    }
  });

  instance.on(Hls.Events.LEVEL_LOADED, (_ev, levelData) => {
    if (signal.aborted || hls !== instance) return;
    const details = levelData?.details;
    if (details) {
      activeTotalDuration = details.totalduration || 0;
      activeSegmentCount = details.fragments?.length || 0;
      refreshBufferTelemetry(media, "hls");
    }
  });

  instance.on(Hls.Events.FRAG_BUFFERED, (_ev, fragData) => {
    if (signal.aborted || hls !== instance) return;
    const frag = fragData?.frag;
    if (
      seekPreviewStopPending &&
      media.paused &&
      (!frag || Math.abs((frag.start || 0) - startPosition) <= SEGMENT_DURATION_SEC * 2)
    ) {
      seekPreviewStopPending = false;
      stopLoading();
      return;
    }
    refreshBufferTelemetry(media, "hls");
  });

  instance.on(Hls.Events.ERROR, (_ev, errData) => {
    if (signal.aborted || hls !== instance || !errData?.fatal) return;

    const httpCode = errData?.response?.code;
    if (httpCode === 422) {
      startProgressiveFallback(src, media, media.currentTime || savedTime, wantsPlayback, signal);
      return;
    }

    if (errData.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecoveredOnce) {
      mediaRecoveredOnce = true;
      instance.recoverMediaError();
      return;
    }

    destroyHls();
    void handleError(src, signal);
  });

  media.addEventListener(
    "play",
    () => {
      wantsPlayback = true;
      seekPreviewStopPending = false;
      const resumeAt = media.currentTime > 0.5 ? media.currentTime : startPosition;
      beginLoadingAt(resumeAt);
    },
    { signal },
  );

  media.addEventListener(
    "canplay",
    () => {
      if (
        !initialResumeApplied &&
        startPosition > 4 &&
        media.readyState >= 1 &&
        Math.abs((media.currentTime || 0) - startPosition) > SEGMENT_DURATION_SEC
      ) {
        initialResumeApplied = true;
        try {
          media.currentTime = startPosition;
        } catch (_) {}
      } else {
        initialResumeApplied = true;
      }
      if (wantsPlayback && media.paused) {
        media.play?.().catch(() => {});
      }
      refreshBufferTelemetry(media, "hls");
    },
    { signal },
  );

  media.addEventListener(
    "pause",
    () => {
      wantsPlayback = false;
      if (!media.seeking && !media.ended) {
        stopLoading();
      }
    },
    { signal },
  );

  media.addEventListener(
    "seeking",
    () => {
      startPosition = media.currentTime || 0;
      if (media.paused) {
        seekPreviewStopPending = true;
        isHlsLoadingActive = false;
        beginLoadingAt(startPosition);
      } else {
        seekPreviewStopPending = false;
        beginLoadingAt(startPosition);
      }
    },
    { signal },
  );

  media.addEventListener(
    "seeked",
    () => {
      if (seekPreviewStopPending && media.paused) {
        const { aheadSec } = getBufferedAhead(media);
        if (aheadSec >= 1) {
          seekPreviewStopPending = false;
          stopLoading();
        }
      }
      refreshBufferTelemetry(media, "hls");
    },
    { signal },
  );

  media.addEventListener("timeupdate", () => refreshBufferTelemetry(media, "hls"), { signal });
  media.addEventListener("progress", () => refreshBufferTelemetry(media, "hls"), { signal });

  instance.attachMedia(media);
  instance.loadSource(hlsUrl);

  signal.addEventListener(
    "abort",
    () => {
      if (hls === instance) destroyHls();
    },
    { once: true },
  );
}

/* ─────────────────────────────────────────────
   APPLY SOURCE
───────────────────────────────────────────── */

function applySource(index, preserveTime, resumePlayback) {
  const src = sources[index];
  if (!src) return;

  isApplyingSource = true;
  try {
    currentIndex = index;
    sourceEvents?.abort();
    sourceEvents = new AbortController();
    destroyHls();

    const sourceType = src.mediaType;
    if (playerWrap) playerWrap.dataset.sourceType = sourceType;
    if (sourceWatchLink) {
      const pageUrl =
        sourceType !== "video" ? mySeedWatchPage(src) || src.watchPageUrl || src.url : "";
      sourceWatchLink.classList.toggle("hidden", !pageUrl);
      if (pageUrl) sourceWatchLink.href = pageUrl;
      else sourceWatchLink.removeAttribute("href");
    }
    if (downloadBtn) {
      const isDirectVideo = sourceType === "video";
      const downloadUrl = isDirectVideo
        ? buildStreamUrl(src, true)
        : src.downloadUrl || "";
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
      hideTelemetry();
      updateResumeBanner(0);
      showHint("هذا الملف مضغوط (RAR/ZIP). يرجى استخدام زر التحميل.");
      return;
    }

    hideHint();

    if (sourceType !== "video") {
      video?.pause();
      hideTelemetry();
      updateResumeBanner(0);
      showHint("تعذّر استخراج رابط فيديو مباشر. يمكنك فتح صفحة المصدر.");
      return;
    }

    const media = player?.media || video;
    if (!media) return;

    const savedTime = preserveTime
      ? media.currentTime || 0
      : pendingResumeTime > 1
        ? pendingResumeTime
        : 0;
    updateResumeBanner(preserveTime ? 0 : savedTime);

    const shouldPlayNow =
      resumePlayback ?? (preserveTime ? !media.paused : getAutoplayOnOpen());
    const signal = sourceEvents.signal;

    startHlsSegmentedPlayback(src, media, savedTime, shouldPlayNow, signal);

    // Sync Plyr quality badge if supported
    const sz = qualitySize(src.label);
    if (sz && player) {
      try {
        player.quality = sz;
      } catch {}
    }
  } finally {
    isApplyingSource = false;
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
    const byQuality = new Map(updated.map((item) => [item.label, item]));
    sources = sources.map((item) => byQuality.get(item.label) || item);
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
    applySource(next, false, true);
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
    seekTime: 5,
    invertTime: false,
    fullscreen: {
      enabled: true,
      fallback: !nativeFS,
      iosNative: isIOS,
    },
    keyboard: { focused: true, global: true },
    tooltips: { controls: false, seek: true },
    controls: [
      "play-large",
      "rewind",
      "play",
      "fast-forward",
      "progress",
      "current-time",
      "duration",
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

      if (nextEpisodeOverlay && player?.elements?.container) {
        player.elements.container.appendChild(nextEpisodeOverlay);
      }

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

  wireMediaLifecycleListeners();
  applySource(startIndex, false);
}

/* ─────────────────────────────────────────────
   NEXT EPISODE & AUTO-NEXT COUNTDOWN
───────────────────────────────────────────── */

function hasNextEpisode() {
  return (
    episodePlaylist.length > 1 &&
    currentEpisodeIndex >= 0 &&
    currentEpisodeIndex < episodePlaylist.length - 1
  );
}

function isAutoNextEnabled() {
  return autoNextToggle ? autoNextToggle.checked : true;
}

function formatEpisodeDisplayTitle(ep, fallbackIndex = 0) {
  if (!ep) return `الحلقة ${fallbackIndex + 1}`;
  const shortT = (ep.shortTitle || "").trim();
  const epT = (ep.episodeTitle || "").trim();
  const fullT = (ep.title || "").trim();
  if (shortT && epT && epT !== shortT && !epT.includes(shortT)) {
    return `${shortT} — ${epT}`;
  }
  return epT || fullT || shortT || `الحلقة ${fallbackIndex + 1}`;
}

function formatArabicSeconds(sec) {
  const n = Math.max(0, Math.floor(sec));
  if (n === 1) return "ثانية واحدة";
  if (n === 2) return "ثانيتين";
  if (n >= 3 && n <= 10) return `${n} ثوانٍ`;
  return `${n} ثانية`;
}

function updateCountdownDisplay() {
  if (nextEpCountdownText) {
    nextEpCountdownText.textContent = `سيتم التشغيل خلال ${formatArabicSeconds(countdownRemaining)}…`;
  }
  if (nextEpCountdownBar) {
    const pct =
      countdownTotal > 0
        ? Math.max(0, Math.min(100, (countdownRemaining / countdownTotal) * 100))
        : 0;
    nextEpCountdownBar.style.width = `${pct}%`;
  }
}

function cancelNextCountdown(markDismissed = false) {
  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }
  if (markDismissed) {
    countdownDismissedForIndex = currentEpisodeIndex;
  }
  nextEpisodeOverlay?.classList.add("hidden");
}

function startNextEpisodeCountdown(seconds = 10) {
  if (!hasNextEpisode() || isSwitchingEpisode || countdownInterval) return;
  const nextEp = episodePlaylist[currentEpisodeIndex + 1];
  if (!nextEp) return;

  countdownTotal = Math.max(2, Math.floor(seconds));
  countdownRemaining = countdownTotal;

  if (nextEpOverlayTitle) {
    nextEpOverlayTitle.textContent = formatEpisodeDisplayTitle(nextEp, currentEpisodeIndex + 1);
  }
  updateCountdownDisplay();
  nextEpisodeOverlay?.classList.remove("hidden");

  countdownInterval = setInterval(() => {
    countdownRemaining -= 1;
    updateCountdownDisplay();
    if (countdownRemaining <= 0) {
      cancelNextCountdown(false);
      void switchToEpisode(currentEpisodeIndex + 1, { autoPlay: true });
    }
  }, 1000);
}

function refreshEpisodeNavButtons() {
  const hasSeriesList = episodePlaylist.length > 1;
  episodeNavBar?.classList.toggle("hidden", !hasSeriesList);
  autoNextToggleWrap?.classList.toggle("hidden", !hasSeriesList);
  if (!hasSeriesList) return;

  if (prevEpisodeBtn) {
    prevEpisodeBtn.disabled = currentEpisodeIndex <= 0;
  }
  if (nextEpisodeBtn) {
    nextEpisodeBtn.disabled = currentEpisodeIndex >= episodePlaylist.length - 1;
  }
  if (nextEpisodeBtnLabel) {
    const nextEp = episodePlaylist[currentEpisodeIndex + 1];
    nextEpisodeBtnLabel.textContent = nextEp?.shortTitle
      ? `الحلقة التالية (${nextEp.shortTitle})`
      : "الحلقة التالية";
  }
  if (episodeSelect && episodeSelect.value !== String(currentEpisodeIndex)) {
    episodeSelect.value = String(currentEpisodeIndex);
  }
}

function normalizeSourceList(rawSources) {
  return (rawSources || [])
    .filter((s) => s?.url?.startsWith("http"))
    .map((s) => ({
      ...s,
      mediaType:
        s.mediaType ||
        (/\.(mp4|m3u8|webm|mov)(?:[?#]|$)/i.test(s.url) ? "video" : "page"),
    }));
}

function populateQualitySelect(selectedIndex = 0) {
  if (!qualitySelect || !qualitySelectGroup) return;
  if (sources.length > 1) {
    qualitySelect.innerHTML = "";
    sources.forEach((s, idx) => {
      const opt = document.createElement("option");
      opt.value = idx;
      opt.textContent = s.label + (s.size ? ` — (${s.size})` : "");
      qualitySelect.appendChild(opt);
    });
    qualitySelect.value = selectedIndex;
    qualitySelectGroup.classList.remove("hidden");
    if (qualitySection) qualitySection.classList.remove("hidden");
  } else {
    qualitySelect.innerHTML = "";
    qualitySelectGroup.classList.add("hidden");
  }

  if (!qualitySelectWired) {
    qualitySelectWired = true;
    qualitySelect.addEventListener("change", () => {
      const idx = parseInt(qualitySelect.value, 10);
      if (!isNaN(idx) && idx >= 0 && idx < sources.length && idx !== currentIndex) {
        errorCount = 0;
        clearTimeout(retryTimer);
        applySource(idx, true);
      }
    });
  }
}

function pickPreferredQualityIndex(list, preferredLabel) {
  if (!list.length) return 0;
  if (preferredLabel) {
    const exact = list.findIndex((s) => s.label === preferredLabel);
    if (exact >= 0) return exact;
    const prefSize = qualitySize(preferredLabel);
    if (prefSize) {
      let bestIdx = 0;
      let bestDiff = Infinity;
      list.forEach((s, idx) => {
        const diff = Math.abs(qualitySize(s.label) - prefSize);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = idx;
        }
      });
      return bestIdx;
    }
  }
  return 0;
}

async function switchToEpisode(targetIndex, { autoPlay = true } = {}) {
  if (
    isSwitchingEpisode ||
    targetIndex < 0 ||
    targetIndex >= episodePlaylist.length ||
    targetIndex === currentEpisodeIndex
  ) {
    return;
  }

  cancelNextCountdown(false);
  countdownDismissedForIndex = -1;
  saveCurrentProgress(true);

  isSwitchingEpisode = true;
  try {
    sourceEvents?.abort();
    destroyHls();
    clearTimeout(retryTimer);
    errorCount = 0;
    refreshed = false;

    const ep = episodePlaylist[targetIndex];
    const prevQualityLabel = sources[currentIndex]?.label || data?.startQuality || "";

    currentEpisodeIndex = targetIndex;
    refreshEpisodeNavButtons();

    data = {
      ...(data || {}),
      title: ep.title || data?.title || "مشاهدة الحلقة",
      subtitle: ep.episodeTitle || "",
      poster: ep.poster || data?.poster || "",
      sources: ep.sources || [],
      startQuality: prevQualityLabel,
      playlist: episodePlaylist,
      currentEpisodeIndex: targetIndex,
    };

    if (watchTitle) watchTitle.textContent = data.title;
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

    let nextSources = normalizeSourceList(ep.sources);
    if (!nextSources.some((s) => s.mediaType === "video") && nextSources.length > 0) {
      showHint(`جارٍ تجهيز ${ep.shortTitle || "الحلقة"}…`);
      setTelemetry("loading", `جارٍ جلب روابط ${ep.shortTitle || "الحلقة"}…`);
      const resolved = await fetchDirectSources(nextSources[0]);
      if (resolved.length) {
        nextSources = resolved;
        episodePlaylist[targetIndex].sources = resolved;
        data.sources = resolved;
      }
    } else {
      nextSources = nextSources.filter((s) => s.mediaType === "video");
    }

    if (!nextSources.length) {
      showHint("تعذّر العثور على رابط تشغيل لهذه الحلقة.");
      return;
    }

    sources = nextSources;
    const startIdx = pickPreferredQualityIndex(sources, prevQualityLabel);
    populateQualitySelect(startIdx);

    try {
      sessionStorage.setItem("mediaWatchV2", JSON.stringify(data));
    } catch (_) {}

    pendingResumeTime = getSavedWatchProgress();

    if (!player) {
      buildPlyr(startIdx);
    } else {
      applySource(startIdx, false, autoPlay);
    }
  } finally {
    isSwitchingEpisode = false;
  }
}

function setupEpisodeNavigation() {
  const list = Array.isArray(data?.playlist) ? data.playlist : [];
  episodePlaylist = list;

  if (list.length <= 1) {
    currentEpisodeIndex = -1;
    refreshEpisodeNavButtons();
    return;
  }

  let idx = Number.isInteger(data?.currentEpisodeIndex)
    ? data.currentEpisodeIndex
    : -1;
  if (idx < 0 || idx >= list.length) {
    idx = list.findIndex((ep) => ep.title === data?.title);
    if (idx < 0) idx = 0;
  }
  currentEpisodeIndex = idx;

  if (episodeSelect) {
    episodeSelect.innerHTML = "";
    list.forEach((ep, i) => {
      const opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = formatEpisodeDisplayTitle(ep, i);
      episodeSelect.appendChild(opt);
    });
    episodeSelect.value = String(currentEpisodeIndex);
  }

  refreshEpisodeNavButtons();
}

function wireMediaLifecycleListeners() {
  if (lifecycleListenersWired) return;
  const media = player?.media || video;
  if (!media) return;
  lifecycleListenersWired = true;

  media.addEventListener("timeupdate", () => {
    saveCurrentProgress(false);
    if (isSwitchingEpisode || isApplyingSource) return;

    const dur =
      Number.isFinite(media.duration) && media.duration > 0
        ? media.duration
        : activeTotalDuration || 0;
    const rem = dur - (media.currentTime || 0);

    if (
      hasNextEpisode() &&
      isAutoNextEnabled() &&
      countdownDismissedForIndex !== currentEpisodeIndex &&
      dur > 30
    ) {
      if (rem > 0.5 && rem <= 12 && !countdownInterval) {
        startNextEpisodeCountdown(Math.max(3, Math.ceil(rem)));
      } else if (countdownInterval && rem > 16) {
        cancelNextCountdown(false);
      }
    }
  });

  media.addEventListener("pause", () => {
    saveCurrentProgress(true);
  });

  media.addEventListener("seeked", () => {
    saveCurrentProgress(true);
  });

  media.addEventListener("ended", () => {
    saveCurrentProgress(true);
    if (
      !isSwitchingEpisode &&
      hasNextEpisode() &&
      isAutoNextEnabled() &&
      countdownDismissedForIndex !== currentEpisodeIndex
    ) {
      if (!countdownInterval) {
        startNextEpisodeCountdown(5);
      } else if (countdownRemaining > 4) {
        countdownRemaining = 3;
        updateCountdownDisplay();
      }
    }
  });

  window.addEventListener("pagehide", () => saveCurrentProgress(true));
  window.addEventListener("beforeunload", () => saveCurrentProgress(true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveCurrentProgress(true);
  });

  startFromBeginningBtn?.addEventListener("click", () => {
    clearCurrentWatchProgress();
    if (typeof resetToStartHandler === "function") {
      resetToStartHandler();
    } else {
      try {
        media.currentTime = 0;
      } catch (_) {}
    }
  });

  prevEpisodeBtn?.addEventListener("click", () => {
    if (currentEpisodeIndex > 0) {
      void switchToEpisode(currentEpisodeIndex - 1, { autoPlay: true });
    }
  });

  nextEpisodeBtn?.addEventListener("click", () => {
    if (hasNextEpisode()) {
      void switchToEpisode(currentEpisodeIndex + 1, { autoPlay: true });
    }
  });

  episodeSelect?.addEventListener("change", () => {
    const idx = parseInt(episodeSelect.value, 10);
    if (!isNaN(idx) && idx >= 0 && idx < episodePlaylist.length) {
      void switchToEpisode(idx, { autoPlay: true });
    }
  });

  playNextNowBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    cancelNextCountdown(false);
    if (hasNextEpisode()) {
      void switchToEpisode(currentEpisodeIndex + 1, { autoPlay: true });
    }
  });

  cancelNextBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    cancelNextCountdown(true);
  });

  nextEpisodeOverlay?.addEventListener("click", (e) => {
    e.stopPropagation();
  });
}

/* ─────────────────────────────────────────────
   BUFFER & AUTOPLAY SETTINGS INIT
───────────────────────────────────────────── */

function initStreamingPreferences() {
  if (bufferWindowSelect) {
    try {
      const savedWin = localStorage.getItem(STORAGE_BUFFER_KEY);
      if (savedWin && ["15", "25", "45"].includes(savedWin)) {
        bufferWindowSelect.value = savedWin;
      }
    } catch (_) {}

    bufferWindowSelect.addEventListener("change", () => {
      const winSec = getBufferWindowSec();
      try {
        localStorage.setItem(STORAGE_BUFFER_KEY, String(winSec));
      } catch (_) {}
      if (hls) {
        hls.config.maxBufferLength = winSec;
        hls.config.maxMaxBufferLength = winSec + 6;
      }
      refreshBufferTelemetry(player?.media || video, hls ? "hls" : "progressive");
    });
  }

  if (autoplayToggle) {
    try {
      autoplayToggle.checked = localStorage.getItem(STORAGE_AUTOPLAY_KEY) === "1";
    } catch (_) {
      autoplayToggle.checked = false;
    }

    autoplayToggle.addEventListener("change", () => {
      try {
        localStorage.setItem(STORAGE_AUTOPLAY_KEY, autoplayToggle.checked ? "1" : "0");
      } catch (_) {}
    });
  }

  if (autoNextToggle) {
    try {
      autoNextToggle.checked = localStorage.getItem(STORAGE_AUTONEXT_KEY) !== "0";
    } catch (_) {
      autoNextToggle.checked = true;
    }

    autoNextToggle.addEventListener("change", () => {
      try {
        localStorage.setItem(STORAGE_AUTONEXT_KEY, autoNextToggle.checked ? "1" : "0");
      } catch (_) {}
      if (!autoNextToggle.checked) {
        cancelNextCountdown(false);
      }
    });
  }
}

/* ─────────────────────────────────────────────
   LOAD DATA
───────────────────────────────────────────── */

async function loadWatchData() {
  initStreamingPreferences();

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

  sources = normalizeSourceList(data.sources);
  if (!sources.length) {
    location.href = "/";
    return;
  }

  setupEpisodeNavigation();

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

  if (sources.some((source) => source.mediaType === "video")) {
    sources = sources.filter((source) => source.mediaType === "video");
  } else {
    showHint("جارٍ استخراج رابط الفيديو…");
    const directSources = await fetchDirectSources(sources[0]);
    if (directSources.length) sources = directSources;
  }

  const startIndex = pickPreferredQualityIndex(sources, data.startQuality);
  populateQualitySelect(startIndex);

  pendingResumeTime = getSavedWatchProgress();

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
      // For video sources, copy the raw CDN URL directly (not the proxy URL)
      const currentUrl =
        source?.mediaType === "video"
          ? rawMediaUrl(source)
          : source?.watchPageUrl || source?.url;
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
