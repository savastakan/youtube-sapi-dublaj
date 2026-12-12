// İçerik betiği (yalıtılmış dünya): altyazı satırlarını videoyla eşzamanlı olarak arka plana
// (Windows SAPI sesleri) okutur. YouTube'da altyazıyı inject.js getirir; Udemy'de bu dosya
// Udemy'nin kendi API'sinden alır ve gerekirse çevirir.
(() => {
  'use strict';

  const DEFAULTS = {
    enabled: true,
    targetLang: 'tr',
    voiceName: '', // boş = hedef dile uygun ses; "sapi5:" önekli adlar köprü sesleridir
    rate: 1.0, // konuşma hızı (gerçek çarpan)
    // Dublaj videonun gerisinde kalacaksa ne yapılsın?
    //   'video'  : konuşma hızı sabit kalır, video yavaşlatılır (varsayılan)
    //   'speech' : video hızı değişmez, konuşma maxRate'e kadar hızlandırılır
    sync: 'video',
    maxRate: 2.2, // 'speech' kipinde çıkılabilecek en yüksek konuşma hızı
    hold: true, // dublaj sesi gelene kadar (altyazı/çeviri/ses beklenirken) videoyu beklet
    ttsVolume: 1.0,
    duck: 0.15, // dublaj sırasında özgün sesin düzeyi (0–1)
    hideSubs: false,
  };

  const IN = 'ytdub-main';
  const OUT = 'ytdub-content';
  const TICK_MS = 80;
  const MAX_LAG = 4; // bu kadar saniyeden fazla geride kalan bölüm atlanır
  const SPEED_WINDOW = 40; // hız ihtiyacı önümüzdeki bu kadar saniyeye göre hesaplanır
  const OVERRUN = 2; // tek bir bölümün süresini aşmasına tanınan pay (saniye)
  const VIDEO_WINDOW = 25; // video hızı önümüzdeki bu kadar saniyelik bölümlere göre ayarlanır
  const SLACK = 1; // 'video' kipinde bir bölümün sonraki bölüme taşmasına tanınan pay (saniye)
  const MIN_VIDEO_RATE = 0.4; // video en çok bu hıza kadar yavaşlatılır
  const HOLD_LOAD_MS = 6000; // altyazı yüklenirken video en çok bu kadar bekletilir
  const HOLD_PENDING_MS = 10000; // çeviri beklenirken en çok bu kadar
  const HOLD_START_MS = 3000; // sesin başlaması beklenirken en çok bu kadar
  const STALL_MS = 700; // ardışık cümlelerde ses bu kadar gecikirse video bekletilir
  const MIN_TAIL = 1; // oynatma, bitmesine bundan az (saniye) kalmış bir cümlenin içinde başlarsa o cümle atlanır
  const LATE_START = 1; // cümlenin içine bundan geç (saniye) girildiyse yalnızca kalan kısmı okunur
  const SITE = /(^|\.)udemy\.com$/.test(location.hostname) ? 'udemy' : 'youtube';

  let settings = { ...DEFAULTS };
  let dead = false;
  let timer = null;
  let port = null;

  let cues = []; // { start, end, text, pending?, source? }
  let loadedId = null;
  let requestedId = null;
  let retryFor = null;
  let retries = 0;
  let next = 0;
  let lastStep = null; // son kullanılan SAPI hız adımı (hız yumuşak değişsin diye)
  let lastTime = -1;

  // { id, chars, applied, postedAt, expected, deadline, elapsed, limit, tainted }
  let speaking = null;
  let ttsPaused = false;
  let utteranceId = 0;
  let model = null; // okuma süresi tahmini (aşağıda newModel); ölçülerek güncellenir
  let samples = []; // { chars, speed, seconds }: son ölçümler
  let rateIgnored = false; // ses motoru hız isteğini uygulamıyor gibi görünüyor
  let lastApplied = 0; // son bölümde uygulanan konuşma hızı
  // Video hızı denetimi. holding: video bekletiliyor (hız 0).
  const freshRateCtl = () => ({ video: null, user: 1, set: null, at: 0, changedAt: 0, fights: 0, holding: false, holdSince: 0, told: false });
  let rateCtl = freshRateCtl();
  let awaitStart = true; // dublaj yeni başlıyor (yükleme/sarma sonrası): ilk ses gelene kadar beklet
  let noStartEvents = false; // ses motoru 'start' olayı yollamıyor; ses beklenirken bekletme yapılamaz
  let waitSince = 0; // bekleme nedeninin başladığı an (üst sınır için)
  let loadAt = 0; // bu video için altyazının ilk istendiği an
  let freshStart = true; // dublaj yeni konumdan başlıyor: içinde bulunulan cümle ortasından okunur
  let resume = null; // duraklatmada yarıda kalan cümle: { index, text }
  let pauseHold = null; // hızı değiştirilemeyen oynatıcıda bekletme için duraklatılan video: { video }
  let holdOverridden = false; // kullanıcı bekletmeyi oynat'a basarak geçti; bu bekleme bitene kadar karışma
  let rateBlocked = null; // oynatıcısı hız değişikliğini geri alan video (o videoda konuşma hızlandırılır)

  let status = { state: 'idle', text: 'Video bekleniyor' };
  let duck = { video: null, orig: 1, set: null };
  let toastTimer = null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const baseLang = (code) => String(code || '').split(/[-_]/)[0].toLowerCase();
  const sameLang = (a, b) => !!a && !!b && baseLang(a) === baseLang(b);

  // <pure>
  // ---- hız dönüşümü -----------------------------------------------------------------
  // SAPI hızı -10..10 tam sayı adımlıdır; her adım hızı 3^(1/10) kat değiştirir. Chrome,
  // chrome.tts "rate" değerini bu ölçeğe trunc(10·log10(rate)) ile çevirir. İstenen gerçek
  // hızı en yakın adıma yuvarlar; köprü için adımı, chrome.tts için o adımı veren rate'i üretir.
  const exactStep = (speed) => (10 * Math.log(Math.min(3, Math.max(1 / 3, speed)))) / Math.log(3);

  function fromStep(rawStep) {
    const step = Math.max(-10, Math.min(10, Math.round(rawStep)));
    const nudged = step + (step >= 0 ? 0.05 : -0.05);
    return {
      step,
      speed: Math.pow(3, step / 10),
      rate: Math.min(10, Math.max(0.1, Math.pow(10, nudged / 10))),
    };
  }

  // ---- okuma süresi tahmini ----------------------------------------------------------
  // Bir bölümün okunması (istekten bitişe, gerçek saniye):  lead + karakter / (cps × hız)
  //   lead: hızdan bağımsız sabit pay (ağ gecikmesi, baştaki/sondaki sessizlik)
  //   cps : 1.0× hızda saniyede okunan karakter
  // İkisi de ölçümlerden ağırlıklı en küçük kareler ile öğrenilir. Sabit payı hesaba katmayan
  // eski tahmin cps'yi olduğundan düşük buluyor, bu da hızı gereksiz yere tavana itiyordu.
  function addSample(m, x, y, weight) {
    const w = weight || 1;
    const keep = 0.96; // eski ölçümler yavaşça unutulur
    m.n = m.n * keep + w;
    m.sx = m.sx * keep + w * x;
    m.sy = m.sy * keep + w * y;
    m.sxx = m.sxx * keep + w * x * x;
    m.sxy = m.sxy * keep + w * x * y;
    const den = m.n * m.sxx - m.sx * m.sx;
    if (den < 1e-6) return;
    const slope = (m.n * m.sxy - m.sx * m.sy) / den;
    if (!(slope > 0)) return;
    m.cps = Math.min(30, Math.max(8, 1 / slope));
    m.lead = Math.min(2.5, Math.max(0, (m.sy - m.sx / m.cps) / m.n));
  }

  function newModel() {
    const m = { n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0, cps: 15, lead: 0.5 };
    // Önsel: iki sanal ölçüm; gerçek ölçümler geldikçe ağırlıkları azalır.
    addSample(m, 2, 0.5 + 2 / 15, 3);
    addSample(m, 8, 0.5 + 8 / 15, 3);
    return m;
  }

  const estimate = (m, chars, speed) => m.lead + chars / (m.cps * speed);

  // Çevirisi bitmemiş bölümün uzunluğu kaynağından kestirilir.
  const cueChars = (cue) => (cue.pending ? Math.round((cue.source || cue.text).length * 1.15) : cue.text.length);

  // Metnin, okunmuş sayılan `fraction` (0–1) kadarından sonrasını döndürür; bağlam kopmasın diye
  // bir sözcük geriden başlar.
  function tailText(text, fraction) {
    const words = String(text).split(' ');
    const skip = Math.floor(words.length * Math.min(1, Math.max(0, fraction))) - 1;
    return skip <= 0 ? text : words.slice(skip).join(' ');
  }

  const nextStartOf = (list, i) =>
    i + 1 < list.length ? Math.max(list[i + 1].start, list[i].end) : list[i].end + 1.5;

  // Ses motoru hız isteğini uyguluyor mu? Farklı hızlarda ölçülen "karakter başına süre"
  // birbirine çok yakınsa uygulamıyordur. Dönüş: 'ok' | 'ignored' | null (veri yetersiz).
  function rateResponse(list) {
    const groups = new Map();
    for (const s of list) {
      if (s.chars < 40) continue;
      const key = s.speed.toFixed(2);
      if (!groups.has(key)) groups.set(key, { speed: s.speed, values: [] });
      groups.get(key).values.push(s.seconds / s.chars);
    }
    const usable = [...groups.values()].filter((g) => g.values.length >= 3).sort((a, b) => a.speed - b.speed);
    if (usable.length < 2) return null;
    const slow = usable[0];
    const fast = usable[usable.length - 1];
    const expected = fast.speed / slow.speed;
    if (expected < 1.2) return null;
    const median = (values) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const observed = median(slow.values) / median(fast.values);
    return observed < 1 + 0.3 * (expected - 1) ? 'ignored' : 'ok';
  }

  // ---- 'speech' kipi: konuşma hızı seçimi ---------------------------------------------
  // Hız her bölümün kendi süresine göre seçilirse kısa/uzun bölümlerde sürekli değişir
  // ("bir hızlanıyor bir yavaşlıyor"). Bunun yerine:
  //   1) İhtiyaç, önümüzdeki ~SPEED_WINDOW saniyelik bölümlerin toplamına göre hesaplanır.
  //   2) Tek bir bölüm süresini OVERRUN saniyeye kadar aşabilir; aradaki boşluklar bunu emer.
  //   3) Hız bölümden bölüme en çok bir SAPI adımı (~%12) değişir; yavaşlamak için ihtiyacın
  //      belirgin biçimde düşmesi beklenir (gidip gelmeyi önler).
  // Dönüş: SAPI adımı (-10..10).
  function planStep(list, index, now, playbackRate, m, baseRate, maxRate, prevStep) {
    const pr = playbackRate || 1;
    const cue = list[index];

    let chars = 0;
    let count = 0;
    let windowEnd = now;
    for (let i = index; i < list.length && list[i].start < cue.start + SPEED_WINDOW; i++) {
      chars += cueChars(list[i]);
      count++;
      windowEnd = nextStartOf(list, i);
    }
    // videoSeconds kadar video süresine sığması için gereken konuşma hızı
    const need = (c, n, videoSeconds) => {
      const wall = videoSeconds / pr - n * m.lead;
      return wall > 0.2 ? c / (m.cps * wall) : Infinity;
    };
    const windowNeed = need(chars, count, Math.max(1, windowEnd - now));
    const cueNeed = need(cueChars(cue), 1, Math.max(0.4, nextStartOf(list, index) - now) + OVERRUN);

    const ceiling = Math.max(baseRate, maxRate);
    const exact = exactStep(Math.min(ceiling, Math.max(baseRate, windowNeed, cueNeed)));
    let step = prevStep;
    if (step === null || step === undefined) step = Math.round(exact);
    else if (exact - step >= 1) step += 1;
    else if (step - exact >= 1.75) step -= 1;

    const lowest = Math.round(exactStep(baseRate));
    const highest = Math.max(lowest, Math.floor(exactStep(ceiling) + 1e-9));
    return Math.max(lowest, Math.min(highest, step));
  }

  // ---- 'video' kipi: video hızı seçimi -------------------------------------------------
  // Konuşma hızı sabittir (speed). Önümüzdeki ~VIDEO_WINDOW saniyelik bölümler, hiçbiri bir
  // sonrakine SLACK saniyeden fazla taşmadan okunabilsin diye videonun olabileceği en yüksek
  // hızı bulur (userRate'i aşmaz). current: o an okunan bölüm { remain: kalan gerçek saniye,
  // deadline: bitmesi gereken video zamanı } ya da null.
  function planVideoRate(list, index, now, userRate, speed, m, current) {
    const lowest = Math.min(MIN_VIDEO_RATE, userRate);
    const fits = (rate) => {
      let t = now;
      if (current) {
        t += current.remain * rate;
        if (t > current.deadline + SLACK) return false;
      }
      for (let i = index; i < list.length && list[i].start < now + VIDEO_WINDOW; i++) {
        t = Math.max(t, list[i].start) + estimate(m, cueChars(list[i]), speed) * rate;
        if (t > nextStartOf(list, i) + SLACK) return false;
      }
      return true;
    };
    if (fits(userRate)) return userRate;
    if (!fits(lowest)) return lowest;
    let lo = lowest;
    let hi = userRate;
    for (let k = 0; k < 10; k++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  // </pure>

  model = newModel();

  // ---- site uyarlayıcıları ----------------------------------------------------------

  const sites = {
    youtube: {
      mediaId() {
        if (location.pathname !== '/watch') return null;
        return new URLSearchParams(location.search).get('v');
      },
      video() {
        return (
          document.querySelector('#movie_player video.html5-main-video') ||
          document.querySelector('#movie_player video')
        );
      },
      isAd() {
        const p = document.getElementById('movie_player');
        return !!p && p.classList.contains('ad-showing');
      },
      toastHost() {
        return document.getElementById('movie_player');
      },
      load(id) {
        window.postMessage({ source: OUT, type: 'load', videoId: id, targetLang: settings.targetLang }, location.origin);
      },
      cancel() {
        window.postMessage({ source: OUT, type: 'cancel' }, location.origin);
      },
    },

    udemy: {
      mediaId() {
        const m = location.pathname.match(/\/learn\/(?:v4\/t\/)?lecture\/(\d+)/);
        return m ? m[1] : null;
      },
      video() {
        return document.querySelector(
          '[class*="video-player-module"] video, [class*="lecture-view--container"] video, [class*="video-viewer"] video'
        );
      },
      isAd() {
        return false;
      },
      toastHost() {
        const video = this.video();
        return video ? video.closest('[class*="video-player-module--video-player"]') || video.parentElement : null;
      },
      load(id) {
        loadUdemy(id);
      },
      cancel() {
        udemySeq++;
      },
    },
  };
  const site = sites[SITE];

  // ---- yardımcılar ------------------------------------------------------------------

  function alive() {
    if (dead) return false;
    try {
      if (chrome.runtime && chrome.runtime.id) return true;
    } catch (_) {
      /* aşağıda kapat */
    }
    shutdown();
    return false;
  }

  // Eklenti yeniden yüklendiğinde eski betik geçersiz kalır; sessizce kapan.
  function shutdown() {
    dead = true;
    if (timer) clearInterval(timer);
    restoreDuck();
    restoreRate();
    document.documentElement.classList.remove('ytdub-hide-subs');
    if (toggleBtn) toggleBtn.remove();
  }

  function setStatus(state, text, showToast) {
    status = { state, text };
    if (showToast) toast(text);
  }

  function toast(text) {
    const host = site.toastHost() || document.body;
    if (!host) return;
    let el = document.getElementById('ytdub-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ytdub-toast';
    }
    if (el.parentNode !== host) host.appendChild(el);
    el.textContent = 'Dublaj: ' + text;
    el.classList.add('ytdub-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('ytdub-show'), 4500);
  }

  // ---- oynatıcı üstündeki aç/kapat düğmesi -------------------------------------------

  let toggleBtn = null;
  let tickCount = 0;

  function toggleEnabled() {
    if (!alive()) return;
    // Ayar değişince storage.onChanged her sekmede (bu sekme dahil) gerisini halleder.
    chrome.storage.sync.set({ enabled: !settings.enabled });
  }

  function ensureToggle() {
    const host = site.mediaId() ? site.toastHost() : null;
    if (!host) {
      if (toggleBtn && toggleBtn.parentNode) toggleBtn.remove();
      return;
    }
    if (!toggleBtn) {
      toggleBtn = document.createElement('button');
      toggleBtn.id = 'ytdub-toggle';
      toggleBtn.type = 'button';
      toggleBtn.append(document.createElement('i'), document.createElement('span'));
      // Tıklama oynatıcıya ulaşmasın (yoksa video duraklar ya da tam ekrana geçer).
      for (const type of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) {
        toggleBtn.addEventListener(type, (e) => {
          e.stopPropagation();
          if (type !== 'click') return;
          e.preventDefault();
          toggleBtn.blur(); // odak düğmede kalırsa oynatıcının klavye kısayolları çalışmaz
          toggleEnabled();
        });
      }
    }
    if (toggleBtn.parentNode !== host) {
      if (getComputedStyle(host).position === 'static') host.classList.add('ytdub-host');
      host.appendChild(toggleBtn);
    }
    const on = String(!!settings.enabled);
    if (toggleBtn.dataset.on !== on) {
      toggleBtn.dataset.on = on;
      toggleBtn.setAttribute('aria-pressed', on);
      toggleBtn.lastChild.textContent = settings.enabled ? 'Dublaj açık' : 'Dublaj kapalı';
    }
    const title = `${status.text} — açmak/kapatmak için tıklayın (Alt+Shift+D)`;
    if (toggleBtn.title !== title) toggleBtn.title = title;
  }

  function applyHideSubs() {
    document.documentElement.classList.toggle(
      'ytdub-hide-subs',
      settings.enabled && settings.hideSubs && cues.length > 0
    );
  }

  // ---- altyazı satırlarını konuşma bölümlerine birleştirme -------------------------

  function cleanText(text) {
    return String(text || '')
      .replace(/\[[^\]]*\]/g, ' ') // [Müzik], [Alkış] vb.
      .replace(/[♪♫]+/g, ' ')
      .replace(/^\s*(>>+|-)\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function mergeCues(raw) {
    const out = [];
    let cur = null;
    for (const c of raw) {
      const text = cleanText(c.text);
      if (!text) continue;
      if (cur) {
        const sentenceEnd = /[.!?…。！？]["'”’)\]]?$/.test(cur.text);
        const fits = c.end - cur.start <= 8 && cur.text.length + text.length <= 200;
        if (!sentenceEnd && fits && c.start - cur.end < 0.7) {
          cur.text += ' ' + text;
          cur.end = Math.max(cur.end, c.end);
          continue;
        }
        out.push(cur);
      }
      cur = { start: c.start, end: Math.max(c.end, c.start), text };
    }
    if (cur) out.push(cur);
    return out;
  }

  // ---- TTS bağlantısı ---------------------------------------------------------------

  function getPort() {
    if (port) return port;
    if (!alive()) return null;
    try {
      port = chrome.runtime.connect({ name: 'ytdub' });
    } catch (_) {
      shutdown();
      return null;
    }
    port.onMessage.addListener(onTtsEvent);
    port.onDisconnect.addListener(() => {
      port = null;
      speaking = null;
      ttsPaused = false;
    });
    return port;
  }

  function post(msg) {
    const p = getPort();
    if (!p) return false;
    try {
      p.postMessage(msg);
      return true;
    } catch (_) {
      port = null;
      return false;
    }
  }

  function stopTts() {
    if (speaking || ttsPaused) post({ type: 'stop' });
    speaking = null;
    ttsPaused = false;
    awaitStart = true; // konuşma kesildi (sarma, yeni video…): yeniden başlarken ilk ses beklenir
    freshStart = true;
    resume = null;
  }

  // Video duraklayınca konuşma kesilir; devam edilince cümlenin kalan kısmı yeniden okunur.
  // (Sesi duraklatıp sürdürmek her ses motorunda çalışmıyor: sürdürünce ses gelmeyebiliyor ve
  // bir sonraki cümleye kadar sessiz kalınıyordu.)
  function pauseTts() {
    if (!speaking) return;
    const { index, text, started, startedAt, postedAt, expected } = speaking;
    const clock = performance.now();
    const length = Math.max(0.5, expected - model.lead); // konuşmanın kendisinin tahmini süresi
    const heard = started ? (clock - startedAt) / 1000 : noStartEvents ? (clock - postedAt) / 1000 - 0.5 : 0;
    const fraction = Math.max(0, heard) / length;
    stopTts();
    if (fraction < 0.92) resume = { index, text: tailText(text, fraction) };
  }

  function onTtsEvent(msg) {
    if (!msg || msg.type !== 'tts' || !speaking || msg.id !== speaking.id) return;
    // Arka plan, sesin türüne göre gerçekten uyguladığı hızı bildirir.
    if (typeof msg.applied === 'number' && msg.applied > 0) {
      speaking.applied = msg.applied;
      lastApplied = msg.applied;
    }
    if (msg.event === 'start') {
      speaking.started = true;
      speaking.startedAt = performance.now();
      awaitStart = false;
      noStartEvents = false;
      return;
    }
    if (msg.event === 'end' && !speaking.started) noStartEvents = true; // 'start' hiç gelmedi
    awaitStart = false;
    if (msg.event === 'end' && !speaking.tainted) {
      learn(speaking.chars, speaking.applied, (performance.now() - speaking.postedAt) / 1000);
    }
    if (msg.event === 'error') setStatus('error', 'Ses hatası: ' + (msg.errorMessage || 'bilinmiyor'), true);
    speaking = null;
  }

  // Ses motoru hızı uygulamıyorsa planlama gerçek hıza (1×) göre yapılır.
  const effective = (speed) => (rateIgnored ? 1 : speed);

  function rebuildModel() {
    model = newModel();
    for (const s of samples) addSample(model, s.chars / effective(s.speed), s.seconds);
  }

  function resetLearning() {
    samples = [];
    rateIgnored = false;
    noStartEvents = false;
    lastApplied = 0;
    model = newModel();
  }

  // Bir bölümün ölçülen okunma süresinden öğren.
  function learn(chars, speed, seconds) {
    if (chars < 15 || seconds < 0.2) return;
    if (seconds > estimate(model, chars, effective(speed)) * 3 + 3) return; // ağ takılması vb.
    samples.push({ chars, speed, seconds });
    if (samples.length > 60) samples.shift();
    addSample(model, chars / effective(speed), seconds);

    const response = rateResponse(samples);
    if (response === 'ignored' && !rateIgnored) {
      rateIgnored = true;
      rebuildModel();
      toast('bu ses hız ayarını uygulamıyor; başka bir ses seçin');
    } else if (response === 'ok' && rateIgnored) {
      rateIgnored = false;
      rebuildModel();
    }
  }

  // override: duraklatmadan sonra okunacak kalan metin (yoksa bölümün kendi metni).
  function speakCue(index, now, video, override) {
    const cue = cues[index];
    let text = override || cue.text;
    // Oynatma bir cümlenin ortasında başladıysa (oynat'a basma, ileri/geri sarma, kalınan
    // yerden devam) cümlenin bitmesini sessizce bekleme: kalan kısmını hemen oku.
    if (!override && freshStart && now - cue.start > LATE_START) {
      text = tailText(cue.text, (now - cue.start) / Math.max(0.5, cue.end - cue.start));
    }
    freshStart = false;
    let speed;
    if (speechSync(video)) {
      // Video hızı değişmez; yetişmek için konuşma hızlandırılır.
      lastStep = planStep(cues, index, now, video.playbackRate, model, settings.rate, settings.maxRate, lastStep);
      speed = fromStep(lastStep).speed;
    } else {
      // Konuşma tam olarak ayarlanan hızda; gerekirse video yavaşlatılır (syncVideoRate).
      lastStep = null;
      speed = settings.rate;
    }
    const legacy = fromStep(exactStep(speed));
    const expected = estimate(model, text.length, effective(speed));

    const id = ++utteranceId;
    speaking = {
      id,
      index,
      text,
      chars: text.length,
      applied: speed, // arka plan 'applied' bildirince güncellenir
      started: false, // 'start' olayı geldi mi (ses çıkmaya başladı mı)
      startedAt: 0,
      postedAt: performance.now(),
      expected,
      deadline: nextStartOf(cues, index),
      elapsed: 0,
      limit: expected * 3000 + 6000,
      tainted: false,
    };
    lastApplied = speed;
    const sent = post({
      type: 'speak',
      id,
      text,
      speed, // istenen gerçek hız çarpanı; arka plan sesin türüne göre uygular
      rate: legacy.rate, // (eski arka plan sürümüyle uyum için)
      sapiRate: legacy.step,
      volume: settings.ttsVolume,
      voiceName: settings.voiceName,
      lang: settings.targetLang,
    });
    if (!sent) speaking = null;
  }

  // ---- video hızını dublaja uydurma ('video' kipi) -----------------------------------

  function restoreRate() {
    const { video, set, user } = rateCtl;
    if (video && set !== null) {
      try {
        // Hız bizim bıraktığımız değerdeyse kullanıcının hızına geri dön.
        if (Math.abs(video.playbackRate - set) < 0.004) video.playbackRate = user;
      } catch (_) {
        /* video kaldırılmış */
      }
    }
    rateCtl = freshRateCtl();
    releasePauseHold();
  }

  // Bu videoda eşzamanlama konuşmayı hızlandırarak mı yapılıyor?
  const speechSync = (video) => settings.sync === 'speech' || rateBlocked === video;

  // Videonun hızını yönetmeye hazırlan; kullanıcının kendi hızını izle. Oynatıcı hız
  // değişikliğini geri alıyorsa (rateBlocked) false döner.
  function attachRate(video, clock) {
    if (rateBlocked === video) return false;
    if (rateCtl.video !== video) {
      restoreRate();
      rateCtl.video = video;
      rateBlocked = null;
    }
    // Hız bizim ayarladığımızdan farklıysa kullanıcı (ya da oynatıcı) değiştirmiştir.
    if (rateCtl.set === null) {
      rateCtl.user = video.playbackRate || 1;
    } else if (Math.abs(video.playbackRate - rateCtl.set) > 0.004) {
      // Ayarladığımız hız hemen geri alınıyorsa oynatıcı izin vermiyordur; üç kez olursa bırak.
      rateCtl.fights = clock - rateCtl.changedAt < 1200 ? rateCtl.fights + 1 : 0;
      rateCtl.user = video.playbackRate || 1;
      rateCtl.set = null;
      if (rateCtl.fights >= 3) {
        rateBlocked = video;
        restoreRate();
        toast('oynatıcı video hızını değiştirtmiyor; konuşma hızlandırılacak');
        return false;
      }
    }
    return true;
  }

  function applyRate(video, want, clock) {
    let value = want;
    try {
      video.playbackRate = value;
    } catch (_) {
      if (value !== 0) return false;
      try {
        value = 0.07; // 0 kabul edilmezse en düşük geçerli hıza yakın bir değer
        video.playbackRate = value;
      } catch (err) {
        return false;
      }
    }
    rateCtl.set = Math.abs(value - rateCtl.user) < 1e-9 ? null : value;
    rateCtl.changedAt = clock;
    return true;
  }

  // ---- dublaj sesi gelene kadar videoyu bekletme -------------------------------------
  // Video duraklatılmaz (oynatıcının oynat/duraklat durumu karışmasın diye); hızı 0 yapılır.

  // Oynatıcı hız değişikliğini geri alıyorsa bekletme, videoyu gerçekten duraklatarak yapılır.
  function holdByPause(video) {
    if (holdOverridden) return false;
    if (!pauseHold) {
      try {
        video.pause();
      } catch (_) {
        return false;
      }
      pauseHold = { video };
    }
    return true;
  }

  function releasePauseHold() {
    if (!pauseHold) return;
    const { video } = pauseHold;
    pauseHold = null;
    try {
      const playing = video.play();
      if (playing && playing.catch) playing.catch(() => toast('devam etmek için oynat düğmesine basın'));
    } catch (_) {
      /* video kaldırılmış */
    }
  }

  // Bekletme için duraklattığımız videoyu kullanıcı oynattıysa bekletmeyi bırak.
  function checkPauseHold(video) {
    if (pauseHold && (pauseHold.video !== video || !video.paused)) {
      pauseHold = null;
      holdOverridden = true;
    }
  }

  function holdVideo(video, clock) {
    if (!attachRate(video, clock)) return holdByPause(video);
    if (!rateCtl.holding) {
      rateCtl.holding = true;
      rateCtl.holdSince = clock;
      rateCtl.told = false;
    }
    if (rateCtl.set === null || rateCtl.set > 0.08) {
      if (!applyRate(video, 0, clock)) return false;
    }
    if (!rateCtl.told && clock - rateCtl.holdSince > 800) {
      rateCtl.told = true;
      toast('ses bekleniyor, video bekletiliyor…');
    }
    return true;
  }

  // Şu an dublaj sesi bekleniyor mu (ve bekletme süresi dolmadı mı)?
  function shouldHold(now, clock) {
    if (!settings.hold) return false;
    let limit = 0;
    if (speaking) {
      // Ses istendi ama henüz başlamadı: dublaj yeni başlıyorsa hemen, akış içindeyse
      // yalnızca belirgin biçimde geciktiyse beklet.
      const wait = clock - speaking.postedAt;
      if (!speaking.started && !noStartEvents && (awaitStart || wait > STALL_MS)) limit = HOLD_START_MS;
    } else if (next < cues.length && cues[next].pending && cues[next].start <= now + 0.08) {
      limit = HOLD_PENDING_MS; // sırası gelen bölümün çevirisi bitmedi
    }
    if (!limit) {
      waitSince = 0;
      holdOverridden = false;
      return false;
    }
    if (!waitSince) waitSince = clock;
    if (clock - waitSince < limit) return true;
    // Süre doldu: 'start' olayı gelmiyorsa bu ses için bir daha bekleme.
    if (speaking && !speaking.started) noStartEvents = true;
    return false;
  }

  function syncVideoRate(video, now) {
    const clock = performance.now();
    if (shouldHold(now, clock) && holdVideo(video, clock)) return;
    releasePauseHold();
    const wasHolding = rateCtl.holding;
    rateCtl.holding = false;

    if (speechSync(video)) {
      if (rateCtl.video) restoreRate();
      return;
    }
    if (!attachRate(video, clock)) return;
    if (!wasHolding && clock - rateCtl.at < 300) return;
    rateCtl.at = clock;

    let current = null;
    if (speaking) {
      const done = (clock - speaking.postedAt) / 1000;
      current = { remain: Math.max(0.15, speaking.expected - done), deadline: speaking.deadline };
    }
    const user = rateCtl.user;
    const target = planVideoRate(cues, next, now, user, effective(settings.rate), model, current);
    // 0,05'lik adımlara aşağı yuvarla (gerekenden hızlı kalmasın).
    let want = target >= user - 1e-6 ? user : Math.floor(target * 20 + 1e-6) / 20;
    want = Math.min(user, Math.max(Math.min(MIN_VIDEO_RATE, user), want));

    const cur = rateCtl.set === null ? user : rateCtl.set;
    const down = want < cur - 0.001;
    // Yukarı doğru değişiklikler seyrek ve belirgin olsun (hız gidip gelmesin).
    const up = (want >= cur + 0.1 - 1e-9 || (want >= user - 1e-9 && cur < user)) && clock - rateCtl.changedAt > 3000;
    if (!down && !up && !wasHolding) return;
    applyRate(video, want, clock);
  }

  // Popup'ta gösterilen anlık durum satırı.
  function liveText() {
    if (!settings.enabled || !cues.length) return '';
    const parts = [];
    const spoken = speaking ? speaking.applied : lastApplied;
    if (spoken) parts.push(`Konuşma ${spoken.toFixed(2)}×`);
    const video = site.video();
    if (video && rateCtl.holding) {
      parts.push('video bekletiliyor (dublaj sesi bekleniyor)');
    } else if (video) {
      parts.push(
        rateCtl.set !== null
          ? `video ${video.playbackRate.toFixed(2)}× (dublaja uyduruldu; sizin ayarınız ${rateCtl.user.toFixed(2)}×)`
          : `video ${video.playbackRate.toFixed(2)}×`
      );
    }
    if (video && rateBlocked === video) parts.push('oynatıcı video hızını değiştirtmiyor, konuşma hızlandırılıyor');
    if (rateIgnored) parts.push('UYARI: bu ses hız ayarını uygulamıyor, başka bir ses seçin');
    return parts.join(' · ');
  }

  // ---- özgün sesi kısma -------------------------------------------------------------

  function applyDuck(video) {
    if (duck.video !== video) {
      restoreDuck();
      duck = { video, orig: video.volume, set: null };
    } else if (duck.set !== null && Math.abs(video.volume - duck.set) > 0.004) {
      duck.orig = video.volume; // kullanıcı ya da oynatıcı sesi değiştirdi
    }
    const target = Math.min(1, Math.max(0, duck.orig * settings.duck));
    if (Math.abs(video.volume - target) > 0.004) video.volume = target;
    duck.set = target;
  }

  function restoreDuck() {
    if (duck.video && duck.set !== null) {
      try {
        duck.video.volume = duck.orig;
      } catch (_) {
        /* video kaldırılmış */
      }
    }
    duck = { video: null, orig: 1, set: null };
  }

  // ---- altyazı yükleme (ortak) ------------------------------------------------------

  function resetCues() {
    stopTts();
    restoreDuck();
    restoreRate();
    cues = [];
    loadedId = null;
    next = 0;
    lastStep = null;
    lastTime = -1;
    applyHideSubs();
  }

  function requestLoad(id) {
    if (retryFor !== id) {
      retryFor = id;
      retries = 0;
      loadAt = performance.now();
    }
    resetCues();
    requestedId = id;
    setStatus('loading', 'Altyazı yükleniyor…');
    site.load(id);
  }

  function deactivate() {
    if (requestedId) site.cancel();
    resetCues();
    requestedId = null;
    setStatus(settings.enabled ? 'idle' : 'off', settings.enabled ? 'Video bekleniyor' : 'Dublaj kapalı');
  }

  function findStart(time) {
    // İçinde bulunulan cümle de dahil: bitmiş ya da bitmek üzere olanlar geçilir.
    let i = 0;
    while (i < cues.length && cues[i].end <= time + MIN_TAIL) i++;
    return i;
  }

  const current = (id, targetLang) => settings.enabled && id === requestedId && targetLang === settings.targetLang;

  // list: konuşma bölümleri (zaten birleştirilmiş). Çevirisi süren bölümlerde pending = true.
  function acceptCues(id, targetLang, list, srcLang, translated) {
    if (!current(id, targetLang)) return false;
    cues = list;
    loadedId = id;
    const video = site.video();
    next = findStart(video ? video.currentTime : 0);
    lastTime = -1;
    applyHideSubs();
    const langs = translated ? `${srcLang} → ${targetLang}` : targetLang;
    if (list.some((c) => c.pending)) setStatus('translating', `Çevriliyor… (${langs})`, true);
    else setStatus('ready', `${list.length} bölüm hazır (${langs})`, true);
    return true;
  }

  function acceptFailure(id, targetLang, state, detail) {
    if (!current(id, targetLang)) return;
    if (state === 'nocaptions') {
      // Udemy'de video olmayan derslerde (makale, sınav) bildirim gösterme.
      setStatus('nocaptions', 'Bu videoda altyazı yok, dublaj yapılamıyor', !!site.video());
      return;
    }
    if (retries < 2) {
      retries++;
      setStatus('loading', 'Altyazı alınamadı, yeniden deneniyor…');
      setTimeout(() => {
        if (requestedId === id && loadedId !== id) requestedId = null; // tick yeniden ister
      }, 4000);
    } else {
      setStatus('error', 'Altyazı alınamadı: ' + (detail || 'bilinmeyen hata'), true);
    }
  }

  // YouTube: inject.js'ten gelen sonuçlar.
  window.addEventListener('message', (e) => {
    if (SITE !== 'youtube' || e.source !== window || !e.data || e.data.source !== IN) return;
    const m = e.data;
    if (m.type === 'cues' && Array.isArray(m.cues)) {
      acceptCues(m.videoId, m.targetLang, mergeCues(m.cues), m.srcLang, m.translated);
    } else if (m.type === 'status' && (m.state === 'nocaptions' || m.state === 'error')) {
      acceptFailure(m.videoId, m.targetLang, m.state, m.detail);
    }
  });

  // ---- Udemy: altyazıyı al, gerekirse çevir -----------------------------------------

  let udemySeq = 0;

  function udemyCourseId() {
    const el = document.querySelector('[data-module-id="course-taking"]');
    try {
      return JSON.parse(el.dataset.moduleArgs).courseId || null;
    } catch (_) {
      return null;
    }
  }

  // Udemy yerel kodu (en_US, zh_TW) -> dil kodu
  function localeToLang(locale) {
    const [lang, region] = String(locale || '').split(/[-_]/);
    if (lang === 'zh') return region === 'TW' || region === 'HK' ? 'zh-Hant' : 'zh-Hans';
    return (lang || '').toLowerCase();
  }

  // Hedef dilde altyazı varsa onu (Udemy'nin kendi çevirisi dahil), yoksa çevrilecek kaynağı seç.
  function pickUdemyCaption(captions, targetLang) {
    const inLang = (code) => captions.filter((c) => sameLang(localeToLang(c.locale_id), code));
    const manualFirst = (list) => list.find((c) => c.source === 'manual') || list[0];
    return (
      manualFirst(inLang(targetLang)) ||
      captions.find((c) => c.source === 'manual') ||
      manualFirst(inLang('en')) ||
      captions[0]
    );
  }

  function parseVtt(text) {
    const toSeconds = (stamp) =>
      stamp
        .replace(',', '.')
        .split(':')
        .reduce((total, part) => total * 60 + Number(part), 0);
    const out = [];
    for (const block of String(text).replace(/\r/g, '').split(/\n{2,}/)) {
      const lines = block.split('\n');
      const at = lines.findIndex((l) => l.includes('-->'));
      if (at < 0) continue;
      const m = lines[at].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if (!m) continue;
      const body = lines
        .slice(at + 1)
        .join(' ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim()
        // "Instructor: ..." gibi konuşmacı etiketleri seslendirilmesin.
        .replace(/^(instructor|narrator|lecturer|speaker(?: \d+)?|eğitmen|anlatıcı)\s*:\s*/i, '');
      const start = toSeconds(m[1]);
      const end = toSeconds(m[2]);
      if (body && Number.isFinite(start) && Number.isFinite(end)) out.push({ start, end, text: body });
    }
    return out.sort((a, b) => a.start - b.start);
  }

  // Chrome'un cihaz içi çevirmeni (Translator API). Kullanılamıyorsa null.
  async function createBuiltInTranslator(src, tgt) {
    if (!('Translator' in self)) return null;
    const code = (lang) => (lang === 'zh-Hans' ? 'zh' : lang);
    try {
      const langs = { sourceLanguage: code(src), targetLanguage: code(tgt) };
      const availability = await self.Translator.availability(langs);
      if (availability === 'unavailable') return null;
      // Dil paketi inmemişse create() uzun sürebilir (ya da kullanıcı etkileşimi ister);
      // o durumda beklemeyip yedek çeviriye geç. İndirme arka planda sürer.
      const limit = availability === 'available' ? 10000 : 2500;
      const pending = self.Translator.create(langs);
      pending.catch(() => {});
      return (await Promise.race([pending, sleep(limit).then(() => null)])) || null;
    } catch (_) {
      return null;
    }
  }

  async function googleTranslate(texts, src, tgt) {
    const res = await chrome.runtime.sendMessage({ type: 'translate', texts, src, tgt });
    if (!res || !res.ok) throw new Error((res && res.error) || 'çeviri yanıtı yok');
    return res.texts;
  }

  // Bölümleri oynatma konumundan başlayarak sırayla çevirir; çevrilen bölüm hemen okunabilir.
  async function translateCues(list, src, tgt, stale) {
    const builtIn = await createBuiltInTranslator(src, tgt);
    let failures = 0;
    try {
      for (;;) {
        if (stale() || cues !== list) return;
        let from = list.findIndex((c, i) => c.pending && i >= next);
        if (from < 0) from = list.findIndex((c) => c.pending);
        if (from < 0) break;

        const batch = [];
        let chars = 0;
        for (let i = from; i < list.length && list[i].pending; i++) {
          batch.push(i);
          chars += list[i].source.length;
          if (batch.length >= (builtIn ? 5 : 25) || chars >= 1800) break;
        }

        try {
          const texts = batch.map((i) => list[i].source);
          let translated;
          if (builtIn) {
            translated = [];
            for (const text of texts) translated.push(await builtIn.translate(text));
          } else {
            translated = await googleTranslate(texts, src, tgt);
          }
          batch.forEach((i, n) => {
            list[i].text = cleanText(translated[n]) || list[i].source;
            list[i].pending = false;
          });
          failures = 0;
        } catch (err) {
          if (++failures >= 3) {
            if (!stale() && cues === list) setStatus('error', 'Çeviri yapılamadı: ' + (err.message || err), true);
            return;
          }
          await sleep(1500);
        }
      }
      if (!stale() && cues === list) {
        const engine = builtIn ? 'Chrome cihaz içi çeviri' : 'Google Çeviri';
        setStatus('ready', `${list.length} bölüm hazır (${src} → ${tgt}, ${engine})`);
      }
    } finally {
      try {
        if (builtIn && builtIn.destroy) builtIn.destroy();
      } catch (_) {
        /* yok say */
      }
    }
  }

  async function loadUdemy(lectureId) {
    const seq = ++udemySeq;
    const stale = () => dead || seq !== udemySeq;
    const targetLang = settings.targetLang;
    try {
      let courseId = null;
      for (let i = 0; i < 60 && !stale() && !(courseId = udemyCourseId()); i++) await sleep(200);
      if (stale()) return;
      if (!courseId) throw new Error('kurs kimliği bulunamadı');

      const api =
        `${location.origin}/api-2.0/users/me/subscribed-courses/${courseId}/lectures/${lectureId}/` +
        '?fields[lecture]=asset&fields[asset]=captions';
      const res = await fetch(api, { credentials: 'include' });
      if (stale()) return;
      if (!res.ok) throw new Error('Udemy API HTTP ' + res.status);
      const captions = ((await res.json()).asset || {}).captions || [];
      if (stale()) return;
      if (!captions.length) return acceptFailure(lectureId, targetLang, 'nocaptions');

      const track = pickUdemyCaption(captions, targetLang);
      const srcLang = localeToLang(track.locale_id);
      const vttRes = await fetch(track.url);
      if (!vttRes.ok) throw new Error('altyazı dosyası HTTP ' + vttRes.status);
      const merged = mergeCues(parseVtt(await vttRes.text()));
      if (stale()) return;
      if (!merged.length) throw new Error('altyazı dosyası boş');

      if (sameLang(srcLang, targetLang)) {
        acceptCues(lectureId, targetLang, merged, srcLang, false);
        return;
      }
      for (const cue of merged) {
        cue.source = cue.text;
        cue.pending = true;
      }
      if (acceptCues(lectureId, targetLang, merged, srcLang, true)) {
        translateCues(merged, srcLang, targetLang, stale);
      }
    } catch (err) {
      if (!stale()) acceptFailure(lectureId, targetLang, 'error', String(err.message || err));
    }
  }

  // ---- ana döngü --------------------------------------------------------------------

  function tick() {
    if (!alive()) return;
    if (tickCount++ % 6 === 0) ensureToggle(); // yaklaşık yarım saniyede bir

    const id = settings.enabled ? site.mediaId() : null;
    if (!id) {
      if (requestedId || cues.length) deactivate();
      return;
    }
    if (id !== requestedId) requestLoad(id);

    const video = site.video();
    if (!video || !cues.length || loadedId !== id) {
      // Altyazı yüklenirken video ilerlemesin (dublaj baştan yetişsin); üst sınırı var.
      if (video) {
        const clock = performance.now();
        checkPauseHold(video);
        const loading = status.state === 'loading' && requestedId === id && clock - loadAt < HOLD_LOAD_MS;
        if (!loading) holdOverridden = false;
        if (settings.hold && loading && (!video.paused || pauseHold) && !site.isAd()) holdVideo(video, clock);
        else if (rateCtl.holding || pauseHold) restoreRate();
      }
      return;
    }

    if (site.isAd()) {
      stopTts();
      restoreRate();
      lastTime = -1;
      return;
    }
    applyDuck(video);

    checkPauseHold(video);
    if (!pauseHold && (video.paused || video.ended || video.seeking || video.readyState < 3)) {
      pauseTts();
      return;
    }

    const now = video.currentTime;
    if (lastTime >= 0 && Math.abs(now - lastTime) > 1.5) {
      // Atlama (ileri/geri sarma, döngü): konuşmayı kes, yeni konuma göre hizalan.
      stopTts();
      next = findStart(now);
    }
    lastTime = now;

    // Duraklatmada yarıda kalan cümlenin kalanını oku.
    if (resume && !speaking) {
      const { index, text } = resume;
      resume = null;
      if (cues[index] && next === index + 1) speakCue(index, now, video, text);
    }

    syncVideoRate(video, now);

    if (speaking) {
      speaking.elapsed += TICK_MS;
      if (speaking.elapsed < speaking.limit) return;
      stopTts(); // bitiş olayı gelmedi; takılı kalma
    }

    while (next < cues.length && cues[next].end < now - MAX_LAG) next++;
    if (next >= cues.length || cues[next].start > now + 0.08) return;
    if (cues[next].pending) return; // çevirisi henüz bitmedi

    speakCue(next, now, video);
    next++;
  }

  document.addEventListener(
    'seeking',
    (e) => {
      if (dead || !cues.length || e.target !== site.video()) return;
      stopTts();
      next = findStart(e.target.currentTime);
      lastTime = e.target.currentTime;
    },
    true
  );

  // ---- ayarlar ve popup -------------------------------------------------------------

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || dead) return;
    const before = settings;
    settings = { ...settings };
    for (const key of Object.keys(changes)) {
      if (key in DEFAULTS) settings[key] = changes[key].newValue ?? DEFAULTS[key];
    }
    if (before.enabled !== settings.enabled) {
      ensureToggle();
      if (site.mediaId()) toast(settings.enabled ? 'açıldı' : 'kapatıldı');
    }
    if (before.voiceName !== settings.voiceName || before.targetLang !== settings.targetLang) {
      resetLearning(); // başka ses: okuma süresi ölçümleri baştan
    }
    if (before.rate !== settings.rate || before.maxRate !== settings.maxRate || before.sync !== settings.sync) {
      lastStep = null; // yeni hız bir sonraki cümlede hemen uygulansın
      rateCtl.at = 0;
      rateCtl.changedAt = 0;
      if (before.sync !== settings.sync) rateBlocked = null;
      if (settings.sync === 'speech') restoreRate();
      if (settings.enabled && cues.length && before.rate !== settings.rate) {
        toast(`konuşma hızı ${settings.rate.toFixed(2)}× (sonraki cümleden itibaren)`);
      }
    }
    if (!settings.enabled) deactivate();
    else if (before.targetLang !== settings.targetLang) {
      if (requestedId) site.cancel();
      requestedId = null; // tick yeni dille yeniden yükler
    }
    applyHideSubs();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'ytdub-status') sendResponse({ ...status, live: liveText() });
  });

  window.addEventListener('pagehide', () => {
    stopTts();
    restoreDuck();
    restoreRate();
  });

  chrome.storage.sync.get(DEFAULTS).then((stored) => {
    settings = { ...DEFAULTS, ...stored };
    if (!settings.enabled) setStatus('off', 'Dublaj kapalı');
    timer = setInterval(tick, TICK_MS);
  });
})();
