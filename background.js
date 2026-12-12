// Arka plan (service worker): konuşmayı iki motordan birine yönlendirir.
//   - "chrome": chrome.tts üzerinden Chrome'un gördüğü Windows sesleri (ör. Microsoft Tolga)
//   - "native": native/sapi5host.exe köprüsü üzerinden klasik SAPI5 sesleri (ör. Zira Desktop,
//               sonradan kurulan üçüncü taraf SAPI5 sesleri). Köprü kurulu değilse yok sayılır.
// Ayrıca Udemy için yedek çeviri (Google Çeviri) isteklerini yapar.

const NATIVE_HOST = 'com.ytdub.sapi5';
const NATIVE_PREFIX = 'sapi5:'; // ayarlarda köprü seslerinin adı bu önekle saklanır
const NATIVE_IDLE_MS = 90000;

const baseLang = (code) => String(code || '').split(/[-_]/)[0].toLowerCase();

// ---- tarayıcının (chrome.tts) gördüğü sesler -----------------------------------------

let browserVoiceCache = null;

chrome.tts.onVoicesChanged?.addListener(() => {
  browserVoiceCache = null;
});

async function browserVoices() {
  if (!browserVoiceCache) browserVoiceCache = await chrome.tts.getVoices();
  return browserVoiceCache;
}

// Windows'a kurulu (SAPI üzerinden çalışan) ses mi? Çevrimiçi sesler (Chrome'da Google,
// Edge'de "Online (Natural)") ve başka eklentilerin sesleri değildir.
const isWindowsVoice = (v) => !v.remote && !v.extensionId && !/online|natural/i.test(v.voiceName || '');

async function chromeVoices() {
  return (await browserVoices()).filter(isWindowsVoice);
}

async function onlineVoices() {
  return (await browserVoices()).filter((v) => !isWindowsVoice(v));
}

// ---- SAPI5 köprüsü ------------------------------------------------------------------

let native = null; // { port, voices: Promise<[]>, resolveVoices, handlers: Map<id, send>, idleTimer }
let nativeFailedAt = 0;
let nativeSeq = 0;

function getNative(force) {
  if (native) return native;
  if (!force && Date.now() - nativeFailedAt < 10000) return null;

  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (_) {
    nativeFailedAt = Date.now();
    return null;
  }

  // voiceList: köprü yanıt verince dolar. Yanıt gecikirse bekleyenler boş liste alır ama
  // sonradan gelen yanıt yine de saklanır (bir sonraki istekte kullanılır).
  const state = { port, handlers: new Map(), idleTimer: null, voiceList: null, closed: false, waiters: [] };
  state.resolveVoices = (list) => {
    if (list) state.voiceList = list;
    for (const waiter of state.waiters.splice(0)) waiter(state.voiceList || []);
  };

  port.onMessage.addListener((msg) => {
    if (msg.type === 'voices') {
      state.resolveVoices(Array.isArray(msg.voices) ? msg.voices : []);
    } else if (msg.type === 'tts') {
      const handler = state.handlers.get(msg.id);
      if (!handler) return;
      if (msg.event !== 'start') state.handlers.delete(msg.id);
      handler(msg.event, msg.errorMessage);
    }
  });

  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // köprü kurulu değilse buraya düşer
    state.closed = true;
    state.resolveVoices(null);
    clearTimeout(state.idleTimer);
    for (const handler of state.handlers.values()) handler('error', 'SAPI5 köprüsü kapandı');
    state.handlers.clear();
    if (native === state) {
      native = null;
      nativeFailedAt = Date.now();
    }
  });

  port.postMessage({ type: 'voices' });
  native = state;
  touchNative();
  return state;
}

// Köprü bir süre kullanılmazsa kapat (service worker ve exe boşuna açık kalmasın).
function touchNative() {
  if (!native) return;
  const state = native;
  clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    if (native !== state) return;
    if (state.handlers.size) return touchNative();
    native = null;
    try {
      state.port.disconnect();
    } catch (_) {
      /* zaten kapalı */
    }
  }, NATIVE_IDLE_MS);
}

function nativeVoices(force) {
  const state = getNative(force);
  if (!state) return Promise.resolve([]);
  if (state.voiceList || state.closed) return Promise.resolve(state.voiceList || []);
  return new Promise((resolve) => {
    state.waiters.push(resolve);
    setTimeout(() => {
      const at = state.waiters.indexOf(resolve);
      if (at >= 0) {
        state.waiters.splice(at, 1);
        resolve([]);
      }
    }, 6000);
  });
}

// ---- ses seçimi ---------------------------------------------------------------------

async function listVoices(force) {
  if (force) browserVoiceCache = null;
  const [fromChrome, fromOnline, fromNative] = await Promise.all([chromeVoices(), onlineVoices(), nativeVoices(force)]);
  const browserItem = (v) => ({ value: v.voiceName, label: v.voiceName, lang: v.lang || '' });
  return {
    chrome: fromChrome.map(browserItem),
    sapi5: fromNative.map((v) => ({ value: NATIVE_PREFIX + v.name, label: v.name, lang: v.lang || '' })),
    online: fromOnline.map(browserItem),
    bridge: fromNative.length > 0,
  };
}

// Dönüş: { engine: 'chrome' | 'native', name, linear }
// linear: ses SAPI değilse (çevrimiçi) hız doğrudan çarpan olarak verilir.
async function resolveVoice(voiceName, lang) {
  const fromChrome = await chromeVoices();
  const fromOnline = await onlineVoices();
  const windows = (v) => ({ engine: 'chrome', name: v.voiceName, linear: false });
  const online = (v) => ({ engine: 'chrome', name: v.voiceName, linear: true });
  const matches = (v) => baseLang(v.lang) === baseLang(lang);

  if (voiceName && voiceName.startsWith(NATIVE_PREFIX)) {
    const name = voiceName.slice(NATIVE_PREFIX.length);
    if ((await nativeVoices(false)).some((v) => v.name === name)) return { engine: 'native', name };
  } else if (voiceName) {
    const chosen = fromChrome.find((v) => v.voiceName === voiceName);
    if (chosen) return windows(chosen);
    const chosenOnline = fromOnline.find((v) => v.voiceName === voiceName);
    if (chosenOnline) return online(chosenOnline);
  }

  // Otomatik: hedef dile uyan Windows sesi > köprü sesi > çevrimiçi ses.
  const chromeMatch = fromChrome.find(matches);
  if (chromeMatch) return windows(chromeMatch);
  const fromNative = await nativeVoices(false);
  const nativeMatch = fromNative.find(matches);
  if (nativeMatch) return { engine: 'native', name: nativeMatch.name };
  const onlineMatch = fromOnline.find(matches);
  if (onlineMatch) return online(onlineMatch);
  if (fromChrome[0]) return windows(fromChrome[0]);
  if (fromNative[0]) return { engine: 'native', name: fromNative[0].name };
  return { engine: 'chrome', name: '', linear: false };
}

// ---- konuşma ------------------------------------------------------------------------

let active = null; // { engine, owner }

function stopEngine(engine) {
  if (engine === 'native') {
    if (native) {
      native.handlers.clear();
      native.port.postMessage({ type: 'stop' });
    }
  } else {
    chrome.tts.stop();
  }
}

// ---- hız dönüşümü ---------------------------------------------------------------------
// İçerik betiği istenen gerçek hız çarpanını (msg.speed) yollar; burada sesin türüne göre
// uygulanır ve gerçekten uygulanan çarpan olaylarla ('applied') geri bildirilir.
//   - SAPI sesleri (chrome.tts'in Windows sesleri ve köprü): hız -10..10 tam sayı adımlıdır,
//     her adım hızı 3^(1/10) kat değiştirir. Chrome, "rate" değerini bu ölçeğe
//     trunc(10·log10(rate)) ile çevirir; o adımı verecek rate hesaplanır.
//   - Çevrimiçi sesler (Edge "Online (Natural)", Chrome "Google ..."): rate doğrudan çarpandır.
function sapiSpeed(speed) {
  const s = Math.min(3, Math.max(1 / 3, Number(speed) || 1));
  const step = Math.max(-10, Math.min(10, Math.round((10 * Math.log(s)) / Math.log(3))));
  const nudged = step + (step >= 0 ? 0.05 : -0.05);
  return { step, applied: Math.pow(3, step / 10), rate: Math.min(10, Math.max(0.1, Math.pow(10, nudged / 10))) };
}

const linearSpeed = (speed) => Math.round(Math.min(2, Math.max(0.5, Number(speed) || 1)) * 100) / 100;

// send(event, errorMessage, applied): 'start' | 'end' | 'interrupted' | 'cancelled' | 'error'
async function speak(owner, send, msg) {
  const voice = await resolveVoice(msg.voiceName, msg.lang);
  if (active && active.engine !== voice.engine) stopEngine(active.engine);
  active = { engine: voice.engine, owner };
  const volume = typeof msg.volume === 'number' ? msg.volume : 1;
  const sapi = sapiSpeed(msg.speed);

  if (voice.engine === 'native') {
    const state = getNative(false);
    if (!state) return send('error', 'SAPI5 köprüsüne bağlanılamadı');
    const id = ++nativeSeq;
    state.handlers.clear(); // yeni konuşma eskisini keser; eski olaylar beklenmez
    state.handlers.set(id, (event, errorMessage) => send(event, errorMessage, sapi.applied));
    state.port.postMessage({
      type: 'speak',
      id,
      text: msg.text,
      voice: voice.name,
      rate: sapi.step,
      volume: Math.round(volume * 100),
    });
    touchNative();
    return;
  }

  const applied = voice.linear ? linearSpeed(msg.speed) : sapi.applied;
  const options = {
    rate: voice.linear ? applied : sapi.rate,
    volume,
    enqueue: false,
    onEvent(ev) {
      if (['start', 'end', 'interrupted', 'cancelled', 'error'].includes(ev.type)) send(ev.type, ev.errorMessage, applied);
    },
  };
  if (voice.name) options.voiceName = voice.name;
  chrome.tts.speak(msg.text, options, () => {
    if (chrome.runtime.lastError) send('error', chrome.runtime.lastError.message, applied);
  });
}

function control(owner, type) {
  if (!active || active.owner !== owner) return;
  if (active.engine === 'native') {
    if (!native) return;
    if (type === 'stop') native.handlers.clear();
    native.port.postMessage({ type });
  } else if (type === 'stop') chrome.tts.stop();
  else if (type === 'pause') chrome.tts.pause();
  else if (type === 'resume') chrome.tts.resume();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ytdub') return;

  port.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'speak') {
      speak(
        port,
        (event, errorMessage, applied) => {
          try {
            port.postMessage({ type: 'tts', id: msg.id, event, errorMessage, applied });
          } catch (_) {
            /* sekme kapanmış */
          }
        },
        msg
      );
    } else if (['stop', 'pause', 'resume'].includes(msg.type)) {
      control(port, msg.type);
    }
  });

  port.onDisconnect.addListener(() => {
    control(port, 'stop');
    if (active && active.owner === port) active = null;
  });
});

// ---- yedek çeviri (Google Çeviri) ----------------------------------------------------
// Chrome'un cihaz içi çevirmeni kullanılamadığında içerik betiği buraya düşer.

const GOOGLE_LANG = { 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW', zh: 'zh-CN' };

async function googleTranslateOnce(text, src, tgt) {
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t' +
    `&sl=${encodeURIComponent(GOOGLE_LANG[src] || src || 'auto')}&tl=${encodeURIComponent(GOOGLE_LANG[tgt] || tgt)}`;
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ q: text }) });
  if (!res.ok) throw new Error('Google Çeviri HTTP ' + res.status);
  const data = await res.json();
  return (data[0] || []).map((part) => part[0] || '').join('');
}

async function googleTranslate(texts, src, tgt) {
  // Satırları tek istekte yolla; satır sayısı korunmazsa tek tek çevir.
  const joined = await googleTranslateOnce(texts.join('\n'), src, tgt);
  const lines = joined.split('\n').map((s) => s.trim());
  if (lines.length === texts.length) return lines;
  const out = [];
  for (const text of texts) out.push((await googleTranslateOnce(text, src, tgt)).trim());
  return out;
}

// ---- klavye kısayolu (varsayılan Alt+Shift+D): dublajı aç/kapat ------------------------

chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'toggle-dubbing') return;
  const { enabled } = await chrome.storage.sync.get({ enabled: true });
  await chrome.storage.sync.set({ enabled: !enabled });
});

// ---- popup ve içerik betiği istekleri -------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === 'voices') {
    listVoices(true).then(sendResponse, () => sendResponse({ chrome: [], sapi5: [], online: [], bridge: false }));
    return true;
  }

  if (msg.type === 'test') {
    // Deneme cümlesini okur; bitince ne kadar sürdüğünü ve uygulanan hızı bildirir (popup
    // bunu gösterir: hız ayarı sesi gerçekten değiştiriyor mu, buradan görülür).
    let answered = false;
    const answer = (value) => {
      if (!answered) {
        answered = true;
        sendResponse(value);
      }
    };
    const asked = Date.now();
    let started = 0;
    speak('test', (event, errorMessage, applied) => {
      if (event === 'start') started = Date.now();
      else if (event === 'error') answer({ ok: false, error: errorMessage || 'bilinmeyen hata' });
      else if (event === 'end') answer({ ok: true, ms: Date.now() - (started || asked), applied });
      else answer({ ok: true, applied });
    }, msg).catch((err) => answer({ ok: false, error: String(err.message || err) }));
    setTimeout(() => answer({ ok: true }), 25000);
    return true;
  }

  if (msg.type === 'translate') {
    googleTranslate(msg.texts || [], msg.src, msg.tgt).then(
      (texts) => sendResponse({ ok: true, texts }),
      (err) => sendResponse({ ok: false, error: String(err.message || err) })
    );
    return true;
  }

  return false;
});
