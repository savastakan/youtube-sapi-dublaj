// Sayfa dünyasında (MAIN) çalışır: YouTube oynatıcısının altyazı isteklerini izler,
// altyazıyı hedef dile çevrilmiş olarak alır ve içerik betiğine (content.js) iletir.
(() => {
  'use strict';
  if (window.__ytdubInjected) return;
  window.__ytdubInjected = true;

  const IN = 'ytdub-content';
  const OUT = 'ytdub-main';

  const captured = new Map(); // videoId -> oynatıcının son kullandığı timedtext adresi
  const bodies = new Map(); // videoId -> [{ lang, tlang, cues }]
  const origFetch = window.fetch;
  const origOpen = XMLHttpRequest.prototype.open;
  let loadSeq = 0;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const baseLang = (code) => String(code || '').split('-')[0].toLowerCase();
  const sameLang = (a, b) => !!a && !!b && baseLang(a) === baseLang(b);
  const safe = (fn) => {
    try {
      return fn();
    } catch (_) {
      return undefined;
    }
  };

  function trim(map) {
    while (map.size > 30) map.delete(map.keys().next().value);
  }

  // ---- timedtext isteklerini izleme -------------------------------------------------

  function parseTimedtextUrl(raw) {
    try {
      const url = new URL(String(raw), location.href);
      if (!url.pathname.startsWith('/api/timedtext')) return null;
      const v = url.searchParams.get('v');
      if (!v) return null;
      return {
        v,
        href: url.toString(),
        lang: url.searchParams.get('lang') || '',
        tlang: url.searchParams.get('tlang') || '',
      };
    } catch (_) {
      return null;
    }
  }

  function noteUrl(info) {
    captured.delete(info.v);
    captured.set(info.v, info.href);
    trim(captured);
  }

  function noteBody(info, payload) {
    try {
      const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
      const cues = parseJson3(data);
      if (!cues.length) return;
      const list = (bodies.get(info.v) || []).filter((b) => !(b.lang === info.lang && b.tlang === info.tlang));
      list.push({ lang: info.lang, tlang: info.tlang, cues });
      bodies.delete(info.v);
      bodies.set(info.v, list);
      trim(bodies);
    } catch (_) {
      /* json3 değil; yok say */
    }
  }

  window.fetch = function (input) {
    const promise = origFetch.apply(this, arguments);
    try {
      const info = parseTimedtextUrl(typeof input === 'string' ? input : (input && input.url) || input);
      if (info) {
        noteUrl(info);
        promise.then(
          (res) => {
            safe(() => res.clone().text().then((t) => noteBody(info, t), () => {}));
          },
          () => {}
        );
      }
    } catch (_) {
      /* izleme hatası oynatıcıyı etkilemesin */
    }
    return promise;
  };

  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      const info = parseTimedtextUrl(url);
      if (info) {
        noteUrl(info);
        this.addEventListener('load', () => {
          safe(() => {
            const type = this.responseType;
            if (type === '' || type === 'text') noteBody(info, this.responseText);
            else if (type === 'json' && this.response) noteBody(info, this.response);
          });
        });
      }
    } catch (_) {
      /* yok say */
    }
    return origOpen.apply(this, arguments);
  };

  // ---- json3 altyazı ayrıştırma -----------------------------------------------------

  function parseJson3(data) {
    const out = [];
    for (const ev of (data && data.events) || []) {
      if (!ev.segs) continue;
      const text = ev.segs
        .map((s) => s.utf8 || '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      const start = (ev.tStartMs || 0) / 1000;
      out.push({ start, end: start + (ev.dDurationMs || 0) / 1000, text });
    }
    out.sort((a, b) => a.start - b.start);
    // Kayan (üst üste binen) satırlarda bir satırın sonu, sonrakinin başını geçmesin.
    for (let i = 0; i < out.length - 1; i++) {
      if (out[i].end > out[i + 1].start) out[i].end = out[i + 1].start;
    }
    // Art arda aynı metni tekrarlayan satırları ayıkla.
    return out.filter((c, i) => i === 0 || c.text !== out[i - 1].text || c.start - out[i - 1].start > 1);
  }

  // ---- oynatıcı yardımcıları --------------------------------------------------------

  function getPlayer() {
    const p = document.getElementById('movie_player');
    return p && typeof p.getVideoData === 'function' ? p : null;
  }

  async function waitFor(fn, timeoutMs, stale) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const value = safe(fn);
      if (value) return value;
      if (Date.now() > until || stale()) return null;
      await sleep(150);
    }
  }

  // Tercih sırası: hedef dilde elle yazılmış altyazı > videonun kendi dilinde elle yazılmış >
  // İngilizce elle yazılmış > herhangi bir elle yazılmış > otomatik (ASR) altyazı.
  function pickTrack(tracks, targetLang) {
    const manual = tracks.filter((t) => t.kind !== 'asr');
    const asr = tracks.find((t) => t.kind === 'asr');
    return (
      manual.find((t) => sameLang(t.languageCode, targetLang)) ||
      (asr && manual.find((t) => sameLang(t.languageCode, asr.languageCode))) ||
      manual.find((t) => sameLang(t.languageCode, 'en')) ||
      manual[0] ||
      asr ||
      tracks[0]
    );
  }

  function capturedUrlFor(videoId, lang) {
    const href = captured.get(videoId);
    if (!href) return null;
    const info = parseTimedtextUrl(href);
    return info && info.lang === lang ? href : null;
  }

  function findBody(videoId, targetLang) {
    const list = bodies.get(videoId) || [];
    const hit = list.find((b) => (b.tlang ? sameLang(b.tlang, targetLang) : sameLang(b.lang, targetLang)));
    return hit ? hit.cues : null;
  }

  // Oynatıcıya altyazı parçasını (gerekirse çeviri diliyle) seçtirir; bu, oynatıcının
  // geçerli imzalı timedtext isteğini yapmasını sağlar.
  function selectTrack(player, track, translateTo, attempt) {
    safe(() => player.loadModule && player.loadModule('captions'));
    const list = safe(() => player.getOption('captions', 'tracklist')) || [];
    const found =
      list.find((t) => t.vss_id && t.vss_id === track.vssId) ||
      list.find((t) => t.languageCode === track.languageCode && (t.kind || '') === (track.kind || ''));
    const option = Object.assign({}, found || { languageCode: track.languageCode });
    if (!found && track.kind) option.kind = track.kind;

    if (translateTo) {
      const langs = safe(() => player.getOption('captions', 'translationLanguages')) || [];
      option.translationLanguage = langs.find((l) => l.languageCode === translateTo) || {
        languageCode: translateTo,
        languageName: translateTo,
      };
    } else if (attempt > 0) {
      // Aynı parça zaten seçiliyse yeniden istek yapılsın diye önce seçimi boşalt.
      safe(() => player.setOption('captions', 'track', {}));
    }
    safe(() => player.setOption('captions', 'track', option));

    if (attempt >= 2) {
      const button = document.querySelector('.ytp-subtitles-button');
      if (button && button.getAttribute('aria-pressed') === 'false') safe(() => button.click());
    }
  }

  async function triggerAndWait(player, videoId, track, translateTo, stale) {
    const done = () =>
      translateTo ? !!findBody(videoId, translateTo) : !!capturedUrlFor(videoId, track.languageCode);
    for (let i = 0; i < 14 && !stale() && !done(); i++) {
      if (i % 4 === 0) selectTrack(player, track, translateTo, i / 4);
      await sleep(500);
    }
    return done();
  }

  function buildUrl(href, targetLang) {
    const url = new URL(href, location.origin);
    url.searchParams.set('fmt', 'json3');
    if (sameLang(url.searchParams.get('lang'), targetLang)) url.searchParams.delete('tlang');
    else url.searchParams.set('tlang', targetLang);
    return url.toString();
  }

  async function fetchCues(href) {
    const res = await origFetch.call(window, href, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    if (!text.trim()) throw new Error('boş yanıt');
    const cues = parseJson3(JSON.parse(text));
    if (!cues.length) throw new Error('altyazı satırı yok');
    return cues;
  }

  // ---- ana akış ---------------------------------------------------------------------

  async function load(videoId, targetLang) {
    const seq = ++loadSeq;
    const stale = () => seq !== loadSeq;
    const send = (type, extra) => {
      if (!stale()) window.postMessage(Object.assign({ source: OUT, type, videoId, targetLang }, extra), location.origin);
    };

    send('status', { state: 'loading' });

    const player = await waitFor(
      () => {
        const p = getPlayer();
        return p && (p.getVideoData() || {}).video_id === videoId ? p : null;
      },
      15000,
      stale
    );
    if (stale()) return;
    if (!player) return send('status', { state: 'error', detail: 'oynatıcı bulunamadı' });

    const response = await waitFor(
      () => {
        const r = player.getPlayerResponse && player.getPlayerResponse();
        return r && r.videoDetails && r.videoDetails.videoId === videoId ? r : null;
      },
      8000,
      stale
    );
    if (stale()) return;

    const tracks = safe(() => response.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
    if (!tracks.length) return send('status', { state: 'nocaptions' });

    const track = pickTrack(tracks, targetLang);
    const translated = !sameLang(track.languageCode, targetLang);
    let lastError = null;

    // 1) Oynatıcı bu dili zaten indirdiyse ek istek yapma.
    let cues = findBody(videoId, targetLang);

    // 2) Oynatıcının imzalı adresini yakala, hedef dil için yeniden iste.
    if (!cues) {
      if (!capturedUrlFor(videoId, track.languageCode)) {
        await triggerAndWait(player, videoId, track, null, stale);
        if (stale()) return;
      }
      cues = findBody(videoId, targetLang);
      const candidates = [capturedUrlFor(videoId, track.languageCode), captured.get(videoId), track.baseUrl];
      for (const href of [...new Set(candidates.filter(Boolean))]) {
        if (cues) break;
        try {
          cues = await fetchCues(buildUrl(href, targetLang));
        } catch (err) {
          lastError = err;
        }
        if (stale()) return;
      }
    }

    // 3) Olmadıysa çeviriyi oynatıcının kendisine yaptır ve yanıtını yakala.
    if (!cues && translated) {
      await triggerAndWait(player, videoId, track, targetLang, stale);
      if (stale()) return;
      cues = findBody(videoId, targetLang);
    }

    if (!cues || !cues.length) {
      return send('status', {
        state: 'error',
        detail: lastError ? String(lastError.message || lastError) : 'altyazı yanıtı alınamadı',
      });
    }
    send('cues', { cues, srcLang: track.languageCode, translated });
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== IN) return;
    if (e.data.type === 'load') load(String(e.data.videoId), String(e.data.targetLang));
    else if (e.data.type === 'cancel') loadSeq++;
  });
})();
