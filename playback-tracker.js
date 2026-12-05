// KinoHelper playback tracking v1: passive monitoring, no seeking or player control.
// Loaded only on confirmed player host after user-granted site access.
(() => {
  'use strict';
  if (globalThis.__kinoPlaybackTrackerV1) return;
  globalThis.__kinoPlaybackTrackerV1 = true;

  // Checkpoint every 5 seconds; pause, seek, hidden and pagehide flush immediately.
  const SAVE_INTERVAL_MS = 5000;
  const MAX_DURATION = 8 * 60 * 60;
  const events = ['timeupdate', 'play', 'playing', 'pause', 'seeked', 'ended',
    'loadedmetadata', 'durationchange'];
  const known = new WeakSet();
  const watched = new Set();
  let current = null;
  let lastTime = null;
  let lastSampleAt = 0;
  let confirmedSamples = 0;
  let playedSeconds = 0;
  let pendingRanges = [];
  let lastSentAt = 0;
  let scanTimer = null;
  // crypto.randomUUID exists on HTTPS players; deterministic test realms may
  // not expose crypto, so provide a temporary fallback scoped to this script.
  const newStatsTrackingId = () => globalThis.crypto?.randomUUID?.() ||
    ('local-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2).padEnd(20,'0'));
  let statsTrackingId = newStatsTrackingId();

  const now = () => Date.now();
  function viable(video) {
    if (!video || video.readyState < 2 ||
        !Number.isFinite(video.duration) || video.duration < 60 ||
        video.duration > MAX_DURATION ||
        !Number.isFinite(video.currentTime) || video.currentTime < 0 ||
        video.currentTime > video.duration + 5 ||
        video.videoWidth < 160 || video.videoHeight < 90) return false;
    const rect = typeof video.getBoundingClientRect === 'function'
      ? video.getBoundingClientRect() : null;
    return !rect || (rect.width >= 80 && rect.height >= 60);
  }

  function selectPrimary() {
    const candidates = [...watched].filter(viable);
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const rank = video => (video.paused ? 0 : 4) +
        Math.min(video.videoWidth * video.videoHeight / 1e6, 4) +
        Math.min(video.duration / 3600, 3);
      return rank(b) - rank(a);
    });
    return candidates[0];
  }

  function hasSeriesSelector() {
    // Some series use /film/<id> URLs. Never save their episodes as a film.
    const labels = [...document.querySelectorAll('button.select__item')]
      .slice(0, 20).map(el => String(el.textContent || '').replace(/\s+/g, ' ').trim());
    const seasons = new Set(), episodes = new Set();
    for (const label of labels) {
      const s = /^(?:Сезон|Season)\s*№?\s*(\d{1,3})$/i.exec(label);
      const e = /^(?:Серия|Episode)\s*№?\s*(\d{1,3})$/i.exec(label);
      if (s && Number(s[1]) >= 1 && Number(s[1]) <= 250) seasons.add(Number(s[1]));
      if (e && Number(e[1]) >= 1 && Number(e[1]) <= 250) episodes.add(Number(e[1]));
    }
    return seasons.size === 1 && episodes.size === 1;
  }

  function send(video, eventType) {
    if (!chrome.runtime?.id || !viable(video)) return;
    if (confirmedSamples < 2 || playedSeconds < 2) return;
    const time = video.currentTime;
    const duration = video.duration;
    // No progress on preroll/ad or videos we cannot associate with a film.
    const data = {
      action: 'kinoPlaybackProgress',
      payload: {
        currentTime: Math.round(time * 10) / 10,
        duration: Math.round(duration * 10) / 10,
        playedSeconds: Math.round(playedSeconds),
        // Verified media-time intervals since the previous checkpoint.
        watchedRanges: pendingRanges.map(range => [...range]),
        statsTrackingId,
        seriesSelector: hasSeriesSelector(),
        event: eventType
      }
    };
    lastSentAt = now();
    // A checkpoint owns only the intervals collected since the last send.
    pendingRanges = [];
    try {
      chrome.runtime.sendMessage(data).catch(() => {});
    } catch { /* Service worker may stop during page close. */ }
  }

  function consider(video, eventType) {
    if (!viable(video)) return;
    const primary = selectPrimary();
    if (primary !== video) return;
    if (current !== video) {
      current = video;
      lastTime = null;
      confirmedSamples = 0;
      playedSeconds = 0;
      pendingRanges = [];
      statsTrackingId = newStatsTrackingId();
      lastSampleAt = 0;
      lastSentAt = 0;
    }

    const timestamp = now();
    const time = video.currentTime;
    const dt = lastTime === null ? 0 : time - lastTime;
    const elapsed = lastSampleAt ? (timestamp - lastSampleAt) / 1000 : 0;
    const moving = eventType !== 'seeked' && !video.paused && !video.seeking &&
      dt >= 0.05 && dt <= 5 &&
      (elapsed === 0 || dt <= Math.max(2, elapsed * (video.playbackRate || 1) * 2 + 1));
    if (moving) {
      confirmedSamples += 1;
      playedSeconds += Math.min(dt / Math.max(0.25, video.playbackRate || 1), 5);
      const start = Math.max(0, lastTime);
      const end = Math.min(video.duration, time);
      if (end > start) {
        const last = pendingRanges[pendingRanges.length - 1];
        if (last && start >= last[0] && start <= last[1] + 0.35) {
          last[1] = Math.max(last[1], end);
        } else if (pendingRanges.length < 64) {
          pendingRanges.push([start, end]);
        }
      }
    }
    if (eventType === 'seeked') {
      lastTime = time;
      lastSampleAt = timestamp;
      // Do not treat a seek jump as real playback or as completion.
      if (confirmedSamples >= 2 && playedSeconds >= 2) send(video, 'seeked');
      return;
    }
    lastTime = time;
    lastSampleAt = timestamp;

    if (eventType === 'ended') {
      if (video.ended && time >= durationMinus(video.duration, 5) &&
          playedSeconds >= 30) send(video, 'ended');
      return;
    }

    if (confirmedSamples < 2 || playedSeconds < 2) return;
    if (eventType === 'pause' || eventType === 'pagehide' ||
        eventType === 'hidden') {
      send(video, eventType);
    } else if (!video.paused && timestamp - lastSentAt >= SAVE_INTERVAL_MS) {
      send(video, 'playing');
    }
  }

  function durationMinus(duration, seconds) {
    return Math.max(0, duration - seconds);
  }

  function discover() {
    const stack = [document];
    for (let i = 0; i < stack.length && i < 20; i++) {
      const root = stack[i];
      for (const video of root.querySelectorAll('video')) {
        if (known.has(video)) continue;
        known.add(video);
        watched.add(video);
        for (const event of events) {
          video.addEventListener(event, () => consider(video, event), { passive: true });
        }
      }
      let inspected = 0;
      for (const element of root.querySelectorAll('*')) {
        if (++inspected > 2000 || stack.length >= 20) break;
        if (element.shadowRoot) stack.push(element.shadowRoot);
      }
    }
    for (const video of watched) {
      if (!video.isConnected) watched.delete(video);
    }
  }

  const observer = new MutationObserver(() => discover());
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  discover();

  // A 2-second heartbeat covers players that suppress timeupdate events.
  scanTimer = setInterval(() => {
    discover();
    const primary = selectPrimary();
    if (primary) consider(primary, 'heartbeat');
  }, 2000);

  // Persist the most recent position when leaving the tab, rather than
  // relying on the final pagehide message reaching a terminating service worker.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && current) consider(current, 'hidden');
  });

  window.addEventListener('pagehide', () => {
    if (current) consider(current, 'pagehide');
    if (scanTimer !== null) clearInterval(scanTimer);
    observer.disconnect();
  });
})();
