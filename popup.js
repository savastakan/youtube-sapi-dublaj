'use strict';

// content.js içindeki DEFAULTS ile aynı olmalı (voiceByLang yalnızca popup'ta kullanılır).
const DEFAULTS = {
  enabled: true,
  targetLang: 'tr',
  voiceName: '',
  voiceByLang: {}, // dil -> o dil için en son seçilen ses; dil değişince geri yüklenir
  rate: 1.0,
  sync: 'video', // geride kalınca: 'video' = videoyu yavaşlat, 'speech' = konuşmayı hızlandır
  maxRate: 2.2,
  hold: true, // dublaj sesi gelene kadar videoyu beklet
  ttsVolume: 1.0,
  duck: 0.15,
  hideSubs: false,
};

const LANGS = [
  ['tr', 'Türkçe'],
  ['en', 'İngilizce'],
  ['de', 'Almanca'],
  ['fr', 'Fransızca'],
  ['es', 'İspanyolca'],
  ['it', 'İtalyanca'],
  ['pt', 'Portekizce'],
  ['nl', 'Felemenkçe'],
  ['ru', 'Rusça'],
  ['uk', 'Ukraynaca'],
  ['pl', 'Lehçe'],
  ['ar', 'Arapça'],
  ['fa', 'Farsça'],
  ['az', 'Azerbaycanca'],
  ['ja', 'Japonca'],
  ['ko', 'Korece'],
  ['zh-Hans', 'Çince (Basitleştirilmiş)'],
  ['hi', 'Hintçe'],
  ['id', 'Endonezce'],
];

const SAMPLES = {
  tr: 'Merhaba, bu dublaj sesi denemesidir.',
  en: 'Hello, this is a test of the dubbing voice.',
  de: 'Hallo, dies ist ein Test der Synchronstimme.',
  fr: 'Bonjour, ceci est un essai de la voix de doublage.',
  es: 'Hola, esta es una prueba de la voz de doblaje.',
};

const $ = (id) => document.getElementById(id);
const baseLang = (code) => String(code || '').split(/[-_]/)[0].toLowerCase();

let settings = { ...DEFAULTS };
// Arka plandan gelir: chrome = tarayıcının gördüğü Windows sesleri, sapi5 = köprü sesleri,
// online = tarayıcının çevrimiçi sesleri (Chrome'da Google, Edge'de Microsoft "Online (Natural)").
let voices = { chrome: [], sapi5: [], online: [], bridge: false };

const allVoices = () => [...voices.chrome, ...voices.sapi5, ...(voices.online || [])];

function save(patch) {
  Object.assign(settings, patch);
  chrome.storage.sync.set(patch);
}

function fillLanguages() {
  const select = $('targetLang');
  for (const [code, name] of LANGS) select.add(new Option(name, code));
  if (!LANGS.some(([code]) => code === settings.targetLang)) {
    select.add(new Option(settings.targetLang, settings.targetLang));
  }
  select.value = settings.targetLang;
}

function addGroup(select, title, list) {
  if (!list.length) return;
  const group = document.createElement('optgroup');
  group.label = title;
  for (const v of list) group.appendChild(new Option(`${v.label} (${v.lang || '?'})`, v.value));
  select.appendChild(group);
}

// Listede yalnızca hedef dilin (çevirinin yapıldığı dilin) sesleri gösterilir. O dilde hiç
// ses yoksa, bir ses seçilebilsin diye tüm sesler gösterilir (hasMatch = false).
function visibleVoices(source, targetLang) {
  const target = baseLang(targetLang);
  const matches = (v) => baseLang(v.lang) === target;
  const groups = {
    chrome: source.chrome || [],
    sapi5: source.sapi5 || [],
    online: source.online || [],
  };
  const all = [...groups.chrome, ...groups.sapi5, ...groups.online];
  const hasMatch = all.some(matches);
  if (hasMatch) for (const key of Object.keys(groups)) groups[key] = groups[key].filter(matches);
  return { groups, hasMatch, all, shown: [...groups.chrome, ...groups.sapi5, ...groups.online] };
}

function fillVoices() {
  const select = $('voiceName');
  const { groups, hasMatch, all, shown } = visibleVoices(voices, settings.targetLang);
  const langName = (LANGS.find(([code]) => code === settings.targetLang) || [])[1] || settings.targetLang;

  // Kayıtlı ses başka bir dile aitse (dil değiştirilmişse) otomatiğe dön.
  if (settings.voiceName && all.some((v) => v.value === settings.voiceName) && !shown.some((v) => v.value === settings.voiceName)) {
    save({ voiceName: '' });
  }

  select.replaceChildren(new Option(hasMatch ? `Otomatik (ilk ${langName} ses)` : 'Otomatik', ''));
  addGroup(select, 'Windows sesleri (tarayıcı üzerinden)', groups.chrome);
  addGroup(select, 'Windows SAPI5 (köprü üzerinden)', groups.sapi5);
  addGroup(select, 'Çevrimiçi sesler (internet gerekir)', groups.online);
  select.value = shown.some((v) => v.value === settings.voiceName) ? settings.voiceName : '';

  const warn = $('voiceWarn');
  if (!all.length) {
    warn.textContent = 'Kullanılabilir ses bulunamadı.';
  } else if (!hasMatch) {
    warn.textContent =
      `${langName} için yüklü ses yok; bu yüzden diğer dillerin sesleri gösteriliyor ve telaffuz bozuk ` +
      'olabilir. Windows Ayarlar → Saat ve dil → Konuşma → Ses ekle ile bu dilin sesini yükleyip ' +
      'tarayıcıyı yeniden başlatın.';
  } else {
    warn.textContent = '';
  }
  warn.hidden = !warn.textContent;
  $('bridgeHint').hidden = voices.bridge;

  $('voiceCount').textContent = hasMatch
    ? `${langName} için ${shown.length} ses bulundu; diğer dillerin sesleri (${all.length - shown.length}) gizlendi.`
    : '';
  $('voiceCount').hidden = !hasMatch;
}

const FORMAT = {
  rate: (v) => v.toFixed(2) + '×',
  maxRate: (v) => v.toFixed(1) + '×',
  ttsVolume: (v) => Math.round(v * 100) + '%',
  duck: (v) => Math.round(v * 100) + '%',
};

function bindSlider(id) {
  const input = $(id);
  const out = $(id + 'Out');
  input.value = settings[id];
  out.textContent = FORMAT[id](Number(input.value));
  input.addEventListener('input', () => {
    out.textContent = FORMAT[id](Number(input.value));
  });
  // chrome.storage.sync yazma sınırına takılmamak için yalnızca bırakınca kaydet.
  input.addEventListener('change', () => save({ [id]: Number(input.value) }));
}

async function refreshStatus() {
  const el = $('status');
  const live = $('live');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'ytdub-status' });
    el.textContent = res && res.text ? res.text : 'Durum bilinmiyor';
    live.textContent = (res && res.live) || '';
  } catch (_) {
    el.textContent =
      'Bu sekmede YouTube ya da Udemy videosu yok (eklentiyi yeni yüklediyseniz sayfayı yenileyin).';
    live.textContent = '';
  }
  live.hidden = !live.textContent;
}

const SYNC_HINTS = {
  video:
    'Konuşma her zaman yukarıda seçtiğiniz hızda okunur. Çeviri o hızda videoya sığmıyorsa video ' +
    'geçici olarak yavaşlatılır, yetişince sizin ayarladığınız hıza döner.',
  speech:
    'Video hızı değişmez. Çeviri videoya sığmıyorsa konuşma, aşağıdaki sınıra kadar hızlandırılır; ' +
    'bu durumda “Konuşma hızı” yalnızca en düşük hızı belirler.',
};

function showSync() {
  $('sync').value = settings.sync === 'speech' ? 'speech' : 'video';
  $('syncHint').textContent = SYNC_HINTS[$('sync').value];
  $('maxRateField').hidden = $('sync').value !== 'speech';
}

async function testVoice() {
  const target = baseLang(settings.targetLang);
  const list = allVoices();
  const voice = list.find((v) => v.value === settings.voiceName) || list.find((v) => baseLang(v.lang) === target);
  const out = $('testResult');
  out.hidden = false;
  out.textContent = 'Okunuyor…';
  const res = await chrome.runtime.sendMessage({
    type: 'test',
    text: SAMPLES[voice ? baseLang(voice.lang) : target] || SAMPLES[target] || SAMPLES.en,
    voiceName: settings.voiceName,
    lang: settings.targetLang,
    speed: settings.rate,
    volume: settings.ttsVolume,
  });
  if (res && !res.ok) {
    out.textContent = 'Ses hatası: ' + res.error;
  } else if (res && res.ms) {
    // Aynı cümle farklı hızlarda farklı sürmeli; sürmüyorsa seçili ses hız ayarını uygulamıyordur.
    out.textContent =
      `Deneme ${(res.ms / 1000).toFixed(1)} sn sürdü` + (res.applied ? ` (uygulanan hız ${res.applied.toFixed(2)}×).` : '.');
  } else {
    out.textContent = '';
    out.hidden = true;
  }
}

async function init() {
  settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
  try {
    voices = (await chrome.runtime.sendMessage({ type: 'voices' })) || voices;
  } catch (_) {
    /* arka plan yanıt vermedi; boş listeyle devam */
  }

  fillLanguages();
  fillVoices();
  ['rate', 'maxRate', 'ttsVolume', 'duck'].forEach(bindSlider);

  $('enabled').checked = settings.enabled;
  $('hideSubs').checked = settings.hideSubs;
  showSync();
  $('sync').addEventListener('change', (e) => {
    save({ sync: e.target.value });
    showSync();
    setTimeout(refreshStatus, 300);
  });

  $('enabled').addEventListener('change', (e) => {
    save({ enabled: e.target.checked });
    setTimeout(refreshStatus, 300);
  });
  $('hideSubs').addEventListener('change', (e) => save({ hideSubs: e.target.checked }));
  $('hold').checked = settings.hold;
  $('hold').addEventListener('change', (e) => save({ hold: e.target.checked }));
  $('targetLang').addEventListener('change', (e) => {
    // Dil değişince o dil için daha önce seçilmiş sesi geri getir (yoksa otomatik).
    const targetLang = e.target.value;
    save({ targetLang, voiceName: (settings.voiceByLang || {})[baseLang(targetLang)] || '' });
    fillVoices();
    setTimeout(refreshStatus, 300);
  });
  $('voiceName').addEventListener('change', (e) => {
    const voiceByLang = { ...(settings.voiceByLang || {}), [baseLang(settings.targetLang)]: e.target.value };
    save({ voiceName: e.target.value, voiceByLang });
    fillVoices();
  });
  $('test').addEventListener('click', testVoice);

  // Oynatıcıdaki düğmeden ya da kısayoldan açılıp kapatılırsa anahtar da güncellensin.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.enabled) {
      settings.enabled = changes.enabled.newValue ?? DEFAULTS.enabled;
      $('enabled').checked = settings.enabled;
    }
  });

  refreshStatus();
  setInterval(refreshStatus, 1500);
}

init();
