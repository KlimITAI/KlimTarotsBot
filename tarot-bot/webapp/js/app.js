import { ALL_CARDS, MAJOR_IDS, SPREADS, CATEGORIES, POSITION_LEADS } from './tarot-data.js?v=59';
import { PSYCH_CATEGORIES, PSYCH_GUIDES, PSYCH_PRECHECK_STATES } from './psychology-data.js?v=61';
import {
  ZODIAC_SIGNS,
  ELEMENT_LABELS,
  getZodiacIdxByDate,
  calculateCompatibility,
  calculateAdvancedCompatibility,
} from './zodiac-data.js?v=59';
import * as api from './api-client.js?v=76';

const BOT_INVITE_URL = 'https://t.me/MysticalTarotKlimBot';
const DEFAULT_SHARE_CTA =
  '✨ Интересно, что карты покажут тебе сегодня? Карта дня, совместимость и 21 расклад бесплатно — гадания тут 👇\n🔮 KLIM TAROT · @MysticalTarotKlimBot';

async function shareContentWithPromo(rawText, customCta = '') {
  sound.playTap();
  const base = (rawText || '').trim();
  const cta = customCta || DEFAULT_SHARE_CTA;
  const fullText = base.includes('@MysticalTarotKlimBot') ? base : `${base}\n\n${cta}`;
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(BOT_INVITE_URL)}&text=${encodeURIComponent(fullText)}`;

  if (tg?.openTelegramLink) {
    tg.openTelegramLink(shareUrl);
    return;
  }
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(fullText);
    showToast('Результат скопирован — отправь другу 💌');
  }
}

const _preloadedImgs = new Set();
function preloadCardImage(card) {
  if (!card?.img || _preloadedImgs.has(card.img)) return null;
  _preloadedImgs.add(card.img);
  const im = new Image();
  im.decoding = 'async';
  im.src = card.img;
  return im;
}

/* ════════════════════════════════════════════════════════════════
   1. TELEGRAM WEBAPP BRIDGE & SWIPE PROTECTION
   ════════════════════════════════════════════════════════════════ */

const tg = window.Telegram?.WebApp || null;

function applyTelegramSettings() {
  if (!tg) return;
  try {
    tg.ready();
    tg.expand();
  } catch (_) {}

  try {
    tg.setHeaderColor('#060512');
    tg.setBackgroundColor('#060512');
  } catch (_) {}

  // 1. Disable accidental vertical swipe-down so the Mini App NEVER closes when dragging finger on cards.
  // The app will ONLY close via the explicit Close (✕) button!
  try {
    if (typeof tg.disableVerticalSwipes === 'function') {
      tg.disableVerticalSwipes();
    }
  } catch (err) {
    console.warn('Telegram disableVerticalSwipes:', err);
  }

  // 2. Enable closing confirmation dialog to prevent accidental exit
  try {
    if (typeof tg.enableClosingConfirmation === 'function') {
      tg.enableClosingConfirmation();
    }
  } catch (err) {
    console.warn('Telegram enableClosingConfirmation:', err);
  }
}

applyTelegramSettings();
setTimeout(applyTelegramSettings, 350);
setTimeout(applyTelegramSettings, 1200);

function haptic(type = 'light') {
  if (localStorage.getItem('klim_tarot_haptic') === 'off') return;
  if (!tg?.HapticFeedback) return;
  try {
    if (type === 'selection' && typeof tg.HapticFeedback.selectionChanged === 'function') {
      tg.HapticFeedback.selectionChanged();
    } else if (['success', 'warning', 'error'].includes(type)) {
      tg.HapticFeedback.notificationOccurred(type);
    } else {
      tg.HapticFeedback.impactOccurred(type);
    }
  } catch (_) {}
}

function spawnSparkles(targetEl, count = 12) {
  if (localStorage.getItem('klim_tarot_sparkles') === 'off') return;
  if (!targetEl || !targetEl.getBoundingClientRect) return;
  const rect = targetEl.getBoundingClientRect();
  if (!rect.width && !rect.height) return;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  for (let i = 0; i < count; i++) {
    const p = document.createElement('span');
    p.className = 'tarot-sparkle-particle';
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.5;
    const dist = 26 + Math.random() * 54;
    p.style.left = `${cx}px`;
    p.style.top = `${cy}px`;
    p.style.setProperty('--tx', `${Math.round(Math.cos(angle) * dist)}px`);
    p.style.setProperty('--ty', `${Math.round(Math.sin(angle) * dist)}px`);
    document.body.appendChild(p);
    setTimeout(() => p.remove(), 900);
  }
}

/* ════════════════════════════════════════════════════════════════
   2. MYSTICAL SOUND ENGINE (WEB AUDIO API — ZERO LATENCY)
   Supports optional custom overrides in ./assets/sounds/
   ════════════════════════════════════════════════════════════════ */

class SoundEngine {
  constructor() {
    this.enabled = localStorage.getItem('klim_tarot_sound') !== 'off';
    // Тихий фоновый режим по умолчанию (10% громкости) — играет мягко и не перебивает пользователя
    this.bgmEnabled = localStorage.getItem('klim_tarot_bgm_v2') !== 'off';
    const rawVol = localStorage.getItem('klim_tarot_vol_v3');
    const savedPct = rawVol !== null ? Number(rawVol) : NaN;
    this.volumePercent = Number.isFinite(savedPct) && savedPct >= 0 && savedPct <= 100 ? savedPct : 10;

    const rawSfx = localStorage.getItem('klim_tarot_sfx_vol_v2');
    const savedSfx = rawSfx !== null ? Number(rawSfx) : NaN;
    this.sfxVolumePercent = Number.isFinite(savedSfx) && savedSfx >= 0 && savedSfx <= 100 ? savedSfx : 16;

    this.ctx = null;
    this.bgm = null;
    this.bgmGain = null;
    this.bgmSourceConnected = false;
    this.bgmStarted = false;
    this.bgmTargetVol = this._pctToGain(this.volumePercent);
    this._fadeTimer = null;
    this.playlist = [
      { src: './assets/ambient-1.mp3', name: 'Атмосфера I' },
      { src: './assets/ambient-2.mp3', name: 'Атмосфера II' },
    ];
    this.trackIndex = 0;
    this.burstBuffer = null;
    this._burstLoading = false;
    this._burstArrayBuffer = null;
    this._preloadBurst();
  }

  setSfxVolumePercent(pct) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    this.sfxVolumePercent = clamped;
    localStorage.setItem('klim_tarot_sfx_vol_v2', String(clamped));
    if (clamped > 0 && !this.enabled) {
      this.enabled = true;
      localStorage.setItem('klim_tarot_sound', 'on');
    }
    return clamped;
  }

  _sfxScale() {
    if (!this.enabled || this.sfxVolumePercent <= 0) return 0;
    return Math.pow(this.sfxVolumePercent / 100, 1.35);
  }

  _pctToGain(pct) {
    return Math.max(0, Math.min(0.36, Math.pow(pct / 100, 1.45) * 0.36));
  }

  _applyBgmLevel(level) {
    const v = Math.max(0, Math.min(1, level));
    if (this.bgmGain && this.ctx) {
      try {
        this.bgmGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.04);
      } catch (_) {
        this.bgmGain.gain.value = v;
      }
    }
    if (this.bgm && !this.bgmSourceConnected) {
      try { this.bgm.volume = v; } catch (_) {}
    }
  }

  _attachBgmGain() {
    if (this.bgmSourceConnected || !this.bgm) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    try {
      const src = ctx.createMediaElementSource(this.bgm);
      const gain = ctx.createGain();
      gain.gain.value = (this.enabled && this.bgmEnabled) ? this.bgmTargetVol : 0;
      src.connect(gain).connect(ctx.destination);
      this.bgmGain = gain;
      this.bgmSourceConnected = true;
      try { this.bgm.volume = 1; } catch (_) {}
    } catch (_) {}
  }

  setVolumePercent(pct) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    this.volumePercent = clamped;
    this.bgmTargetVol = this._pctToGain(clamped);
    localStorage.setItem('klim_tarot_vol_v3', String(clamped));

    if (clamped === 0) {
      this.bgmEnabled = false;
      localStorage.setItem('klim_tarot_bgm_v2', 'off');
      if (this.bgm && !this.bgm.paused) this._fadeBgmTo(0, 260, true);
      return clamped;
    }
    this.bgmEnabled = true;
    localStorage.setItem('klim_tarot_bgm_v2', 'on');
    if (!this.enabled) {
      this.enabled = true;
      localStorage.setItem('klim_tarot_sound', 'on');
    }
    this._ensureBgm();
    this._attachBgmGain();
    if (this.bgm && this.bgm.paused) {
      this._playCurrentTrack(false);
    } else {
      this._applyBgmLevel(this.bgmTargetVol);
    }
    return clamped;
  }

  toggleBgm() {
    this.bgmEnabled = !this.bgmEnabled;
    localStorage.setItem('klim_tarot_bgm_v2', this.bgmEnabled ? 'on' : 'off');
    if (this.bgmEnabled) {
      if (!this.enabled) {
        this.enabled = true;
        localStorage.setItem('klim_tarot_sound', 'on');
      }
      if (this.volumePercent <= 0) {
        this.volumePercent = 10;
        this.bgmTargetVol = this._pctToGain(10);
        localStorage.setItem('klim_tarot_vol_v3', '10');
      }
      this._playCurrentTrack(true);
    } else if (this.bgm && !this.bgm.paused) {
      this._fadeBgmTo(0, 280, true);
    }
    return this.bgmEnabled;
  }

  _ensureCtx() {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    if (this._burstArrayBuffer && !this.burstBuffer && !this._burstDecoding) {
      this._burstDecoding = true;
      this.ctx.decodeAudioData(this._burstArrayBuffer.slice(0))
        .then((buf) => { this.burstBuffer = buf; })
        .catch(() => {})
        .finally(() => { this._burstDecoding = false; });
    }
    return this.ctx;
  }

  _preloadBurst() {
    if (this.burstBuffer || this._burstLoading) return;
    this._burstLoading = true;
    fetch('./assets/transition-burst.mp3')
      .then((res) => {
        if (!res.ok) throw new Error('status ' + res.status);
        return res.arrayBuffer();
      })
      .then((ab) => {
        this._burstArrayBuffer = ab;
        if (this.ctx) {
          return this.ctx.decodeAudioData(ab.slice(0)).then((buf) => {
            this.burstBuffer = buf;
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        this._burstLoading = false;
      });
  }

  _ensureBgm() {
    if (!this.bgm) {
      this.bgm = new Audio(this.playlist[this.trackIndex].src);
      this.bgm.loop = false;
      this.bgm.preload = 'auto';
      this.bgm.volume = 0;

      // Плавный автоматический переход к следующему треку по кругу
      this.bgm.addEventListener('ended', () => {
        if (!this.enabled) return;
        this.trackIndex = (this.trackIndex + 1) % this.playlist.length;
        this._playCurrentTrack(true);
      });
    }
    return this.bgm;
  }

  _playCurrentTrack(fadeIn = true) {
    const audio = this._ensureBgm();
    const track = this.playlist[this.trackIndex];
    if (!audio.src.endsWith(track.src.replace('./', ''))) {
      audio.src = track.src;
      audio.load();
    }
    if (fadeIn) this._applyBgmLevel(0);
    this._attachBgmGain();
    return audio.play().then(() => {
      this.bgmStarted = true;
      this._fadeBgmTo(this.bgmTargetVol, fadeIn ? 1400 : 400, false);
    }).catch(() => {});
  }

  _fadeBgmTo(targetVol, durationMs = 1100, pauseAtZero = false) {
    const audio = this.bgm;
    if (!audio) return;
    if (this._fadeTimer) clearInterval(this._fadeTimer);

    const steps = 22;
    const stepMs = Math.max(20, Math.floor(durationMs / steps));
    const startVol = this.bgmGain ? this.bgmGain.gain.value : audio.volume;
    let step = 0;

    this._fadeTimer = setInterval(() => {
      step += 1;
      const t = Math.min(1, step / steps);
      this._applyBgmLevel(startVol + (targetVol - startVol) * t);
      if (t >= 1) {
        clearInterval(this._fadeTimer);
        this._fadeTimer = null;
        if (pauseAtZero && targetVol <= 0.001) {
          audio.pause();
        }
      }
    }, stepMs);
  }

  // Запуск непрерывной фоновой музыки сразу при входе (или при первом касании экрана)
  startAmbience() {
    if (!this.enabled) return;
    const audio = this._ensureBgm();
    if (!this.bgmEnabled) return;
    if (!audio.paused && this.bgmStarted) return;
    this._playCurrentTrack(true);
  }

  nextTrack() {
    this.trackIndex = (this.trackIndex + 1) % this.playlist.length;
    if (!this.enabled) {
      this.enabled = true;
      localStorage.setItem('klim_tarot_sound', 'on');
    }
    this.bgmEnabled = true;
    localStorage.setItem('klim_tarot_bgm_v2', 'on');
    const audio = this._ensureBgm();
    audio.pause();
    audio.currentTime = 0;
    this._playCurrentTrack(true);
    return { index: this.trackIndex + 1, total: this.playlist.length, name: this.playlist[this.trackIndex].name };
  }

  toggle() {
    this.enabled = !this.enabled;
    localStorage.setItem('klim_tarot_sound', this.enabled ? 'on' : 'off');
    if (this.enabled) {
      this.playTap();
      if (this.bgmEnabled) this._playCurrentTrack(true);
    } else if (this.bgm && !this.bgm.paused) {
      this._fadeBgmTo(0, 260, true);
    }
    return this.enabled;
  }

  playWheelTick() {
    const scale = this._sfxScale();
    if (scale <= 0) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(920, now);
    osc.frequency.exponentialRampToValueAtTime(280, now + 0.025);
    gain.gain.setValueAtTime(0.055 * scale, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.035);
  }

  // Особенный мистический звук перехода с разлётом карт (0ms задержки, мягкий бархатный свист)
  playTransitionBurst() {
    if (!this.enabled) return;
    const scale = this._sfxScale();
    if (scale <= 0) return;

    // Сверхмягкая комфортная громкость перехода при запуске
    const targetVol = Math.max(0.015, Math.min(0.14, 0.08 * (scale > 0 ? scale : 0.2)));

    const ctx = this._ensureCtx();
    if (ctx) {
      if (this.burstBuffer) {
        try {
          const src = ctx.createBufferSource();
          src.buffer = this.burstBuffer;
          const gain = ctx.createGain();
          gain.gain.setValueAtTime(targetVol, ctx.currentTime);
          src.connect(gain).connect(ctx.destination);
          src.start(0);
          return;
        } catch (_) {}
      } else if (this._burstArrayBuffer) {
        try {
          ctx.decodeAudioData(this._burstArrayBuffer.slice(0)).then((buf) => {
            this.burstBuffer = buf;
            const src = ctx.createBufferSource();
            src.buffer = buf;
            const gain = ctx.createGain();
            gain.gain.setValueAtTime(targetVol, ctx.currentTime);
            src.connect(gain).connect(ctx.destination);
            src.start(0);
          }).catch(() => {});
          return;
        } catch (_) {}
      }
    }

    // Мгновенный fallback через предзагруженный аудио-тег
    try {
      const audio = document.getElementById('snd-transition-burst');
      if (audio) {
        audio.currentTime = 0;
        audio.volume = targetVol;
        audio.play().catch(() => {});
      }
    } catch (_) {}
  }

  // Soft warm glass chime for UI taps (non-piercing)
  playTap() {
    const scale = this._sfxScale();
    if (scale <= 0) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(392, now);
    osc.frequency.exponentialRampToValueAtTime(523.25, now + 0.065);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.042 * scale, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.1);
  }

  // Velvety low-pass tarot deck brush (soft shuffle rustle)
  playShuffle() {
    const scale = this._sfxScale();
    if (scale <= 0) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    for (let i = 0; i < 4; i++) {
      const start = now + i * 0.085;
      const len = Math.floor(ctx.sampleRate * 0.1);
      const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let j = 0; j < len; j++) {
        data[j] = (Math.random() * 2 - 1) * Math.sin((j / len) * Math.PI);
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(580 + i * 130, start);
      filter.Q.value = 0.9;

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(0.048 * scale, start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0008, start + 0.1);

      src.connect(filter).connect(gain).connect(ctx.destination);
      src.start(start);
    }
  }

  // Gentle celesta chime + soft linen swipe when selecting a card
  playCardPick(index = 0) {
    const scale = this._sfxScale();
    if (scale <= 0) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;

    const len = Math.floor(ctx.sampleRate * 0.06);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      ch[i] = (Math.random() * 2 - 1) * (1 - i / len);
    }
    const noise = ctx.createBufferSource();
    noise.buffer = buf;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1150;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.025 * scale, now);
    ng.gain.exponentialRampToValueAtTime(0.0005, now + 0.06);
    noise.connect(lp).connect(ng).connect(ctx.destination);
    noise.start(now);

    const scaleNotes = [293.66, 329.63, 392.0, 440.0, 523.25, 587.33];
    const freq = scaleNotes[index % scaleNotes.length];
    const osc = ctx.createOscillator();
    const sub = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    sub.type = 'sine';
    osc.frequency.setValueAtTime(freq, now);
    sub.frequency.setValueAtTime(freq * 0.5, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.055 * scale, now + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.42);
    osc.connect(gain);
    sub.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    sub.start(now);
    osc.stop(now + 0.44);
    sub.stop(now + 0.44);
  }

  // Deep resonant Tarot chord on card flip
  playCardFlip(isMajor = false, isReversed = false) {
    const scale = this._sfxScale();
    if (scale <= 0) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;

    const notes = isReversed
      ? [196.0, 233.08, 293.66]
      : isMajor
      ? [196.0, 293.66, 392.0, 493.88]
      : [220.0, 277.18, 329.63];

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      const t = now + idx * 0.055;
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime((isMajor ? 0.052 : 0.04) * scale, t + 0.06);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.95);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 1.0);
    });
  }

  // Warm, deep synthesis chord sweep when final reading completes
  playSynthesisReveal() {
    const scale = this._sfxScale();
    if (scale <= 0) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const chord = [130.81, 196.0, 261.63, 329.63, 392.0];

    chord.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const lp = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      osc.type = i < 2 ? 'sine' : 'triangle';
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(650, now);
      lp.frequency.exponentialRampToValueAtTime(1600, now + 0.6);
      const t = now + i * 0.07;
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.042 * scale, t + 0.14);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 1.5);
      osc.connect(lp).connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 1.55);
    });
  }

  // Deep mystical bell for Yes/No Oracle verdict
  playOracleReveal(weight = 0) {
    const scale = this._sfxScale();
    if (scale <= 0) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const chord =
      weight > 0
        ? [261.63, 329.63, 392.0, 523.25]
        : weight < 0
        ? [174.61, 207.65, 261.63]
        : [220.0, 277.18, 329.63];

    chord.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      const t = now + i * 0.065;
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.048 * scale, t + 0.05);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 1.25);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 1.3);
    });
  }
}

const sound = new SoundEngine();

/* ════════════════════════════════════════════════════════════════
   3. COSMIC STARFIELD CANVAS (SUBTLE 60FPS AMBIENCE)
   ════════════════════════════════════════════════════════════════ */


/* ── SEAMLESS VIDEO LOOP (crossfade two players) ───────────────── */
function initSeamlessLoop(videoEl) {
  if (!videoEl || !videoEl.src && !videoEl.querySelector('source')) return;
  const src = videoEl.querySelector('source')?.src || videoEl.src;
  if (!src) return;

  // Create shadow twin video
  const twin = document.createElement('video');
  twin.style.cssText = videoEl.style.cssText;
  twin.className = videoEl.className;
  twin.setAttribute('muted', '');
  twin.muted = true;
  twin.playsInline = true;
  twin.preload = 'auto';
  twin.loop = false;
  twin.style.opacity = '0';
  twin.style.position = 'absolute';
  twin.style.inset = '0';
  twin.style.width = '100%';
  twin.style.height = '100%';
  twin.style.objectFit = 'cover';
  twin.style.transition = 'opacity 1.8s ease';
  const twinSrc = document.createElement('source');
  twinSrc.src = src;
  twinSrc.type = 'video/mp4';
  twin.appendChild(twinSrc);
  videoEl.loop = false;
  videoEl.style.transition = 'opacity 1.8s ease';
  videoEl.parentNode.insertBefore(twin, videoEl.nextSibling);

  let active = videoEl, inactive = twin;
  let crossing = false;

  function crossfade() {
    if (crossing) return;
    crossing = true;
    inactive.currentTime = 0;
    inactive.play().catch(() => {});
    inactive.style.opacity = window.getComputedStyle(active).opacity; // inherit visibility
    // If main-bg-video — match the .visible class opacity (0.18)
    const isBgMain = active.id === 'main-bg-video' || active.classList.contains('main-bg-video');
    inactive.style.opacity = isBgMain ? '0.18' : (active.classList.contains('visible') ? '0.18' : '1');
    active.style.opacity = '0';
    setTimeout(() => {
      active.pause();
      active.currentTime = 0;
      [active, inactive] = [inactive, active];
      crossing = false;
    }, 1900);
  }

  function onTimeUpdate() {
    const v = active;
    if (!v.duration || isNaN(v.duration)) return;
    if (v.currentTime >= v.duration - 2.0 && !crossing) {
      crossfade();
    }
  }

  videoEl.addEventListener('timeupdate', onTimeUpdate);
  twin.addEventListener('timeupdate', () => {
    if (!twin.duration || isNaN(twin.duration)) return;
    if (twin.currentTime >= twin.duration - 2.0 && active === twin && !crossing) {
      crossfade();
    }
  });

  videoEl.play().catch(() => {});
}
function initCosmosCanvas() {
  const canvas = document.getElementById('cosmos-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  let w = 0, h = 0;
  const stars = [];

  function resize() {
    w = canvas.width = window.innerWidth;
    h = canvas.height = window.innerHeight;
  }
  resize();
  window.addEventListener('resize', resize);

  const count = 65;
  for (let i = 0; i < count; i++) {
    stars.push({
      x: Math.random() * w,
      y: Math.random() * h,
      r: Math.random() * 1.4 + 0.3,
      phase: Math.random() * Math.PI * 2,
      speed: 0.008 + Math.random() * 0.018,
      tint: i % 5 === 0 ? '#f5c969' : i % 7 === 0 ? '#22d3ee' : '#f6f4ff',
    });
  }

  function frame() {
    ctx.clearRect(0, 0, w, h);
    for (const s of stars) {
      s.phase += s.speed;
      const alpha = 0.25 + 0.65 * (0.5 + 0.5 * Math.sin(s.phase));
      ctx.globalAlpha = alpha;
      ctx.fillStyle = s.tint;
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    requestAnimationFrame(frame);
  }
  frame();
}

/* ════════════════════════════════════════════════════════════════
   4. TAROT ENGINE (DRAW, INTERPRETATIONS, SYNTHESIS, STORAGE)
   ════════════════════════════════════════════════════════════════ */

function getPositionLead(position) {
  const lower = position.toLowerCase();
  for (const [key, phrase] of Object.entries(POSITION_LEADS)) {
    if (lower.includes(key)) return phrase;
  }
  return 'здесь открывается';
}

function drawRandomCards(n) {
  let pool = [...ALL_CARDS];
  if (state.isProMode) {
    if (state.proDeckMode === 'major') {
      pool = ALL_CARDS.filter((c) => MAJOR_IDS.has(c.id));
    } else if (state.proDeckMode === 'minor') {
      pool = ALL_CARDS.filter((c) => !MAJOR_IDS.has(c.id));
    }
  }
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const revProb = state.isProMode ? (state.proReversals !== undefined ? state.proReversals : 0.5) : 0.25;
  return pool.slice(0, n).map((card) => ({
    card,
    reversed: Math.random() < revProb,
  }));
}

const OFFLINE_CRISIS_IDS = new Set([
  'tower', 'devil', 'death', 'hanged', 'moon',
  'swords_3', 'swords_5', 'swords_7', 'swords_8', 'swords_9', 'swords_10',
  'pentacles_5', 'cups_5', 'cups_7',
]);

function buildSynthesis(spreadName, positions, drawn, question = '') {
  const n = drawn.length;
  if (n === 0) return { intro: '', arc: '', blindSpot: '', keyAdvice: '', tone: 'pragmatic' };
  const qPrefix = question && question.trim() ? `По запросу «${question.trim().slice(0, 110)}»: ` : '';

  if (n === 1) {
    const { card, reversed } = drawn[0];
    const kw = (reversed ? card.reversed : card.upright).split(',')[0].trim().toLowerCase();
    const isHeavy = OFFLINE_CRISIS_IDS.has(card.id) || (reversed && (card.yes_weight || 0) >= 0);
    return {
      intro: isHeavy
        ? `${qPrefix}Выпал жёсткий сигнал — «${card.name}»${reversed ? ' (перевёрнутая)' : ''}. Ключевой узел: «${kw}». Ситуация требует трезвой коррекции курса, а не ожидания.`
        : reversed
        ? `${qPrefix}Аркан «${card.name}» лёг перевёрнутым: импульс тормозит фактор «${kw}». Продвижение буксует, пока не устранена внутренняя или организационная ошибка.`
        : `${qPrefix}Аркан «${card.name}» фиксирует рабочий вектор «${kw}». Опора есть, но итог зависит от точности действий, а не удачи.`,
      arc: card.story,
      blindSpot: OFFLINE_CRISIS_IDS.has(card.id)
        ? `Болевая точка «${card.name}» (${kw}): попытка сгладить углы или отложить разговор лишь усилит потери.`
        : `Проверьте мелкие условия и допущения: риск прячется там, где вы решили «и так сойдёт».`,
      keyAdvice: card.advice,
      tone: isHeavy ? 'warning' : (reversed ? 'sober' : 'direct'),
    };
  }

  const first = drawn[0];
  const last = drawn[n - 1];
  const middle = drawn.slice(1, -1);
  const firstKw = (first.reversed ? first.card.reversed : first.card.upright).split(',')[0].trim().toLowerCase();
  const lastKw = (last.reversed ? last.card.reversed : last.card.upright).split(',')[0].trim().toLowerCase();

  const suitCounts = { major: 0, wands: 0, cups: 0, swords: 0, pentacles: 0 };
  drawn.forEach(({ card }) => {
    if (MAJOR_IDS.has(card.id)) suitCounts.major++;
    else if (suitCounts[card.suit] !== undefined) suitCounts[card.suit]++;
  });

  const majorDrawn = drawn.filter((d) => MAJOR_IDS.has(d.card.id));
  const heavyDrawn = drawn.filter(
    (d) => OFFLINE_CRISIS_IDS.has(d.card.id) || (d.reversed && ['sun', 'world', 'emperor', 'justice', 'lovers', 'pentacles_10'].includes(d.card.id))
  );
  const revCount = drawn.filter((d) => d.reversed).length;

  let tone = 'pragmatic';
  let intro = '';
  if (heavyDrawn.length >= 2 || (heavyDrawn.length > 0 && OFFLINE_CRISIS_IDS.has(last.card.id))) {
    const names = heavyDrawn.slice(0, 3).map((d) => `«${d.card.name}»`).join(', ');
    intro = `${qPrefix}Расклад вскрывает жёсткое напряжение: в узловых точках ${names}. Ситуация не «рассосётся сама» — цена бездействия сейчас выше цены честного решения.`;
    tone = 'warning';
  } else if (majorDrawn.length >= Math.ceil(n * 0.5)) {
    const names = majorDrawn.slice(0, 3).map((d) => `«${d.card.name}»`).join(' и ');
    intro = `${qPrefix}Концентрация Старших Арканов (${majorDrawn.length} из ${n}: ${names}). Вопрос упирается в системный выбор и смену правил, которые больше нельзя откладывать.`;
    tone = 'sober';
  } else if (suitCounts.swords >= Math.ceil(n * 0.4)) {
    intro = `${qPrefix}Доминируют Мечи (${suitCounts.swords} из ${n}) — конфликт логик и жёсткие решения. Нужны факты и границы вместо эмоциональных компромиссов.`;
    tone = 'sober';
  } else if (suitCounts.wands >= Math.ceil(n * 0.4)) {
    intro = `${qPrefix}Ведёт Огонь (Жезлы): высокий напор и инициатива, но без расчёта импульс выгорит.`;
  } else if (suitCounts.cups >= Math.ceil(n * 0.4)) {
    intro = `${qPrefix}Преобладают Кубки: фокус на эмоциональной связке и ожиданиях — осторожнее с проекциями на людей.`;
  } else if (suitCounts.pentacles >= Math.ceil(n * 0.4)) {
    intro = `${qPrefix}Опора на Пентакли: результат решат деньги, сроки, договоры и дисциплина, а не слова.`;
  } else if (revCount >= Math.ceil(n * 0.5)) {
    intro = `${qPrefix}${revCount} из ${n} карт перевёрнуты — ресурс уходит на внутреннее сопротивление или замалчивание проблемы.`;
    tone = 'sober';
  } else {
    intro = `${qPrefix}Энергии распределены ровно: сценарий не жёстко задан и зависит от того, какой рычаг вы нажмёте первым.`;
  }

  const firstPosName = (positions[0] || 'Старт').split('(')[0].trim();
  const lastPosName = (positions[n - 1] || 'Итог').split('(')[0].trim();
  let middleClause = '';
  if (middle.length > 0) {
    const midCard = middle[0];
    const midKw = (midCard.reversed ? midCard.card.reversed : midCard.card.upright).split(',')[0].trim().toLowerCase();
    middleClause = ` через точку «${midCard.card.name}» (${midKw})`;
  }

  const lastNeg = OFFLINE_CRISIS_IDS.has(last.card.id) || last.reversed || (last.card.yes_weight || 0) < 0;
  let arc = '';
  if (lastNeg) {
    arc = `Динамика от «${firstPosName}» («${first.card.name}»: ${firstKw})${middleClause} выводит в сложный финал «${lastPosName}» — «${last.card.name}» (${lastKw}). Если ничего не менять, точка принесёт просадку или острый конфликт.`;
  } else if (first.reversed || OFFLINE_CRISIS_IDS.has(first.card.id)) {
    arc = `Вход тяжёлый («${first.card.name}»: ${firstKw}), но связка${middleClause} вытягивает ситуацию к рабочему итогу «${last.card.name}» (${lastKw}) — через прямой разбор, а не обход проблемы.`;
  } else {
    arc = `Вектор от «${first.card.name}» (${firstKw})${middleClause} к «${last.card.name}» (${lastPosName}: ${lastKw}) даёт реальный шанс на результат при сохранении контроля над деталями.`;
  }

  const blindSpot = heavyDrawn.length > 0
    ? `Слепая зона по «${heavyDrawn[0].card.name}»: иллюзия или промедление там, где нужен жёсткий пересмотр условий.`
    : 'Риск в самоуверенности: проверьте обещания, сроки и скрытые затраты до того, как сделаете шаг.';

  const actionPrefix = tone === 'warning' ? 'Антикризисный шаг: ' : 'Практический шаг: ';
  const keyAdvice = last.reversed
    ? `${actionPrefix}устраните риск по перевёрнутой «${last.card.name}» (${lastKw}). ${last.card.advice}`
    : `${actionPrefix}${last.card.advice}`;

  return { intro, arc, blindSpot, keyAdvice, tone };
}

/* ── МЕСТНОЕ ВРЕМЯ ПОЛЬЗОВАТЕЛЯ: КАРТА ДНЯ И НОЧИ + КУЛДАУНЫ ── */

const COOLDOWNS_MS = {
  spread: 15 * 60 * 1000, // 15 минут между раскладами
  oracle: 5 * 60 * 1000,  // 5 минут между вопросами Да/Нет
  friend: 10 * 60 * 1000, // 10 минут между гаданиями для друга
};

const COOLDOWN_LABELS = {
  spread: 'Новый расклад',
  oracle: 'Новый вопрос Оракулу',
  friend: 'Новое гадание для друга',
};

function formatLocalDate(d) {
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
}

function formatLocalKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getUserDayNightPeriod() {
  const now = new Date(); // Точное местное время устройства пользователя
  const h = now.getHours();
  const m = now.getMinutes();
  const s = now.getSeconds();
  const isDay = h >= 6 && h < 21;

  // Ночь с 21:00 до 06:00 по местному времени — единый период (не сбрасывается в 00:00)
  const anchor = new Date(now.getTime());
  if (h < 6) {
    anchor.setDate(anchor.getDate() - 1);
  }
  const periodKey = `${formatLocalKey(anchor)}-${isDay ? 'day' : 'night'}`;

  const curSecs = h * 3600 + m * 60 + s;
  const targetSecs = isDay ? 21 * 3600 : (h >= 21 ? 30 * 3600 : 6 * 3600);
  const diffSecs = Math.max(1, targetSecs - curSecs);
  const remH = Math.floor(diffSecs / 3600);
  const remM = Math.floor((diffSecs % 3600) / 60);
  const remS = diffSecs % 60;
  const remClock = `${String(remH).padStart(2, '0')}:${String(remM).padStart(2, '0')}:${String(remS).padStart(2, '0')}`;
  const remText = remH > 0 ? `${remH} ч ${remM} мин` : `${remM} мин`;

  return {
    isDay,
    mode: isDay ? 'day' : 'night',
    periodKey,
    dateStr: formatLocalDate(now),
    timeStr: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
    remClock,
    nextIcon: isDay ? '🌙' : '🌅',
    nextShortLabel: isDay ? 'Ночная' : 'Дневная',
    title: isDay ? '🌅 Карта дня' : '🌙 Карта этой ночи',
    badge: isDay ? 'КАРТА ДНЯ' : 'КАРТА ЭТОЙ НОЧИ',
    position: isDay ? 'Послание этого дня' : 'Послание этой ночи',
    promptDesc: isDay
      ? 'Дневной аркан (06:00–21:00) — энергия и фокус вашего дня'
      : 'Ночной аркан (21:00–06:00) — подсказка интуиции и снов на эту ночь',
    nextNote: isDay
      ? `Карта этой ночи откроется в 21:00 (через ${remText})`
      : `Карта дня откроется в 06:00 (через ${remText})`,
  };
}

function pluralizeDays(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  const mod100 = num % 100;
  const mod10 = num % 10;
  if (mod100 >= 11 && mod100 <= 19) return `${num} дней`;
  if (mod10 === 1) return `${num} день`;
  if (mod10 >= 2 && mod10 <= 4) return `${num} дня`;
  return `${num} дней`;
}

/* ══════════════════════════════════════════════════════════════
   CLOUD SYNC & CROSS-DEVICE COOLDOWNS (TELEGRAM CLOUDSTORAGE)
   Синхронизирует таймер Колеса, Карты Дня и Осколки между ПК и телефоном
   ══════════════════════════════════════════════════════════════ */
const CloudSync = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem(key);
      if (v !== null && v !== undefined) return v;
    } catch (_) {}
    return fallback;
  },

  set(key, val) {
    const sVal = String(val);
    try {
      localStorage.setItem(key, sVal);
    } catch (_) {}

    // 1. Telegram CloudStorage — мгновенная кросс-девайсная синхронизация в аккаунте Telegram
    try {
      if (window.Telegram?.WebApp?.CloudStorage?.setItem) {
        window.Telegram.WebApp.CloudStorage.setItem(key, sVal, (err) => {
          if (err) console.warn('[CloudStorage] setItem err:', err);
        });
      }
    } catch (_) {}
  },

  initSync() {
    // 1. Проверяем URL-параметры прямо от серверного бота (wl, sh, dk, pdays, pexp, refc, refd)
    try {
      const params = new URLSearchParams(window.location.search);
      const urlWl = parseInt(params.get('wl') || '0', 10);
      const urlSh = parseInt(params.get('sh') || '-1', 10);
      const curWl = parseInt(localStorage.getItem('klim_tarot_wheel_last') || '0', 10);
      const curSh = parseInt(localStorage.getItem('klim_tarot_shards') || '0', 10);

      if (urlWl > curWl) {
        localStorage.setItem('klim_tarot_wheel_last', String(urlWl));
      }
      if (urlSh >= 0 && urlSh > curSh) {
        localStorage.setItem('klim_tarot_shards', String(urlSh));
      }

      const urlDays = parseInt(params.get('pdays') || '0', 10);
      const urlExp = parseInt(params.get('pexp') || '0', 10);
      const urlExpMs = urlExp > 0 ? urlExp * 1000 : 0;
      const curExpMs = parseInt(localStorage.getItem('klim_tarot_pro_exp') || '0', 10);
      const hasSrv = typeof state !== 'undefined' && state?.serverSynced;
      if (!hasSrv) {
        if (urlExpMs > curExpMs) {
          localStorage.setItem('klim_tarot_pro_exp', String(urlExpMs));
          if (urlDays > 0) {
            localStorage.setItem('klim_tarot_pro_days', String(urlDays));
            localStorage.setItem('klim_tarot_pro_granted', 'true');
          }
        } else if (urlDays > 0 && curExpMs <= 0) {
          localStorage.setItem('klim_tarot_pro_days', String(urlDays));
          localStorage.setItem('klim_tarot_pro_granted', 'true');
        }
      }
      const refc = parseInt(params.get('refc') || '0', 10);
      const refd = parseInt(params.get('refd') || '0', 10);
      if (refc > 0) {
        localStorage.setItem('klim_tarot_ref_count', String(refc));
      }
      if (refd > 0) {
        localStorage.setItem('klim_tarot_ref_bonus', String(refd));
      }
    } catch (_) {}

    // 2. Telegram CloudStorage: подтягиваем значения, сохраненные с других устройств (ПК / телефон)
    try {
      if (window.Telegram?.WebApp?.CloudStorage?.getItems) {
        window.Telegram.WebApp.CloudStorage.getItems(
          [
            'klim_tarot_wheel_last',
            'klim_tarot_shards',
            'klim_tarot_daily_local',
            'klim_tarot_pro_days',
            'klim_tarot_pro_exp',
            'klim_tarot_ref_count',
            'klim_tarot_ref_bonus'
          ],
          (err, values) => {
            if (!err && values) {
              const cloudWl = parseInt(values.klim_tarot_wheel_last || '0', 10);
              const cloudSh = parseInt(values.klim_tarot_shards || '-1', 10);
              const curWl = parseInt(localStorage.getItem('klim_tarot_wheel_last') || '0', 10);
              const curSh = parseInt(localStorage.getItem('klim_tarot_shards') || '0', 10);

              if (cloudWl > curWl) {
                localStorage.setItem('klim_tarot_wheel_last', String(cloudWl));
                if (typeof checkWheelCooldown === 'function') checkWheelCooldown();
              }
              if (cloudSh >= 0 && cloudSh > curSh) {
                localStorage.setItem('klim_tarot_shards', String(cloudSh));
                if (typeof renderShardsUI === 'function') renderShardsUI();
              }
              const srvAlreadySynced = typeof state !== 'undefined' && Boolean(state?.serverSynced);
              const curExpMs = parseInt(localStorage.getItem('klim_tarot_pro_exp') || '0', 10);
              const cExp = parseInt(values.klim_tarot_pro_exp || '0', 10);
              if (!srvAlreadySynced && cExp > curExpMs) {
                localStorage.setItem('klim_tarot_pro_exp', String(cExp));
                if (typeof state !== 'undefined' && state) state.proExpiresAt = cExp;
                if (values.klim_tarot_pro_days) {
                  const cDays = parseInt(values.klim_tarot_pro_days, 10);
                  if (cDays > 0) {
                    localStorage.setItem('klim_tarot_pro_days', String(cDays));
                    if (typeof state !== 'undefined' && state) state.proDays = cDays;
                  }
                }
              } else if (!srvAlreadySynced && !curExpMs && values.klim_tarot_pro_days) {
                const cDays = parseInt(values.klim_tarot_pro_days, 10);
                if (cDays > 0) {
                  localStorage.setItem('klim_tarot_pro_days', String(cDays));
                  if (typeof state !== 'undefined' && state) state.proDays = cDays;
                }
              }
              if (values.klim_tarot_ref_count) {
                localStorage.setItem('klim_tarot_ref_count', String(values.klim_tarot_ref_count));
                if (typeof state !== 'undefined' && state) state.referralCount = parseInt(values.klim_tarot_ref_count, 10);
              }
              if (values.klim_tarot_ref_bonus) {
                localStorage.setItem('klim_tarot_ref_bonus', String(values.klim_tarot_ref_bonus));
                if (typeof state !== 'undefined' && state) state.referralBonusDays = parseInt(values.klim_tarot_ref_bonus, 10);
              }
              if (values.klim_tarot_daily_local) {
                try {
                  const cloudDaily = JSON.parse(values.klim_tarot_daily_local);
                  const localDaily = JSON.parse(localStorage.getItem('klim_tarot_daily_local') || 'null');
                  if (cloudDaily && (!localDaily || localDaily.periodKey !== cloudDaily.periodKey)) {
                    localStorage.setItem('klim_tarot_daily_local', values.klim_tarot_daily_local);
                  }
                } catch (_) {}
              }
              if (typeof updateProDaysUI === 'function') updateProDaysUI();
            }
          }
        );
      }
    } catch (_) {}

    // 3. Авторизованная серверная синхронизация (Render REST API через initData / signed token)
    setTimeout(() => {
      syncWithServer();
    }, 400);
  },
};

function getDailyCard() {
  const period = getUserDayNightPeriod();
  try {
    const saved = JSON.parse(localStorage.getItem('klim_tarot_daily_local') || 'null');
    if (saved && saved.periodKey === period.periodKey) {
      const card = ALL_CARDS.find((c) => c.id === saved.cardId);
      if (card) return { card, reversed: saved.reversed, opened: true, period };
    }
  } catch (_) {}
  return null;
}

function drawAndSaveDailyCard() {
  const existing = getDailyCard();
  if (existing) return existing;
  const period = getUserDayNightPeriod();
  const [{ card, reversed }] = drawRandomCards(1);
  CloudSync.set(
    'klim_tarot_daily_local',
    JSON.stringify({ periodKey: period.periodKey, cardId: card.id, reversed })
  );
  return { card, reversed, opened: false, period };
}

function getCooldownRemaining(kind) {
  const memRem = Math.max(0, Number(state?.cooldownUntil?.[kind] || 0) - Date.now());
  const limit = COOLDOWNS_MS[kind] || 0;
  let lsRem = 0;
  if (limit) {
    try {
      const map = JSON.parse(localStorage.getItem('klim_tarot_cooldowns') || '{}');
      const lastTs = Number(map[kind] || 0);
      if (lastTs) lsRem = Math.max(0, limit - (Date.now() - lastTs));
    } catch (_) {}
  }
  return Math.max(memRem, lsRem);
}

function markCooldown(kind) {
  try {
    const map = JSON.parse(localStorage.getItem('klim_tarot_cooldowns') || '{}');
    map[kind] = Date.now();
    CloudSync.set('klim_tarot_cooldowns', JSON.stringify(map));
  } catch (_) {}
}

function formatDurationMs(ms) {
  const totalSec = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins > 0) return `${mins} мин ${String(secs).padStart(2, '0')} сек`;
  return `${secs} сек`;
}

function showCooldownModal(kind, remainingMs) {
  haptic('warning');
  const label = COOLDOWN_LABELS[kind] || 'Новое гадание';
  const period = getUserDayNightPeriod();
  const body = document.getElementById('modal-body');
  body.innerHTML = `
    <div style="text-align:center;padding:8px 0 6px;">
      <div style="font-size:44px;line-height:1;margin-bottom:10px;">⏳</div>
      <h2 style="margin:0 0 8px;font-family:var(--font-display);font-size:28px;">Колода отдыхает</h2>
      <p style="margin:0 0 14px;font-size:14px;color:var(--text-muted);">
        Чтобы ответы Таро оставались точными, между гаданиями нужен небольшой перерыв.
      </p>
      <div class="synthesis-key" style="margin-bottom:14px;">
        ${escapeHtml(label)} откроется через <strong id="cooldown-live-timer">${formatDurationMs(remainingMs)}</strong>
      </div>
      <p style="margin:0 0 16px;font-size:12.5px;color:var(--text-faint);">
        Сейчас ${escapeHtml(period.timeStr)} · ${escapeHtml(period.nextNote)}
      </p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <button class="btn-glass-secondary" id="cd-open-history">📜 Моя история</button>
        <button class="btn-glass-secondary" id="cd-open-dict">📖 Словарь карт</button>
      </div>
    </div>
  `;
  const modal = document.getElementById('card-modal');
  modal.classList.remove('hidden');

  document.getElementById('cd-open-history').addEventListener('click', () => {
    modal.classList.add('hidden');
    navigateTo('history');
  });
  document.getElementById('cd-open-dict').addEventListener('click', () => {
    modal.classList.add('hidden');
    navigateTo('dictionary');
  });

  clearInterval(modal._cdTimer);
  modal._cdTimer = setInterval(() => {
    if (modal.classList.contains('hidden')) {
      clearInterval(modal._cdTimer);
      return;
    }
    const rem = getCooldownRemaining(kind);
    const timerEl = document.getElementById('cooldown-live-timer');
    if (!timerEl) {
      clearInterval(modal._cdTimer);
      return;
    }
    if (rem <= 0) {
      clearInterval(modal._cdTimer);
      timerEl.textContent = 'уже доступно ✨';
    } else {
      timerEl.textContent = formatDurationMs(rem);
    }
  }, 1000);
}

function loadHistory() {
  if (state?.serverSynced && Array.isArray(state.serverHistory)) {
    return state.serverHistory.map((item) => ({
      id: item.id,
      spreadKey: item.spreadKey,
      spreadName: item.spreadName,
      friendName: item.friendName || null,
      question: item.question || '',
      cards: (item.cards || []).map((c) => ({
        id: c.card?.id || c.id,
        reversed: Boolean(c.reversed),
      })),
      synthesis: item.synthesis || null,
      extras: item.extras || null,
      paywallLocked: Boolean(item.paywallLocked),
      isFavorite: Boolean(item.isFavorite),
      followups: Array.isArray(item.followups) ? item.followups : [],
      outcome: item.outcome || '',
      note: item.note || '',
      source: item.source || 'webapp',
      time: item.time || '',
    }));
  }
  try {
    return JSON.parse(localStorage.getItem('klim_tarot_history') || '[]');
  } catch (_) {
    return [];
  }
}

function saveReadingToHistory(reading) {
  const entry = {
    id: reading.id || Date.now(),
    time: reading.time || new Date().toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }),
    outcome: reading.outcome || '',
    note: reading.note || '',
    isFavorite: Boolean(reading.isFavorite),
    followups: Array.isArray(reading.followups) ? reading.followups : [],
    ...reading,
  };
  const list = (() => {
    try { return JSON.parse(localStorage.getItem('klim_tarot_history') || '[]'); } catch (_) { return []; }
  })();
  list.unshift(entry);
  localStorage.setItem('klim_tarot_history', JSON.stringify(list.slice(0, 25)));
  if (Array.isArray(state.serverHistory)) {
    state.serverHistory.unshift({
      ...entry,
      cards: (entry.cards || []).map((it) => ({
        card: ALL_CARDS.find((c) => c.id === (it.card?.id || it.id)) || it.card,
        reversed: Boolean(it.reversed),
      })),
    });
    state.historyTotal = Math.max(state.historyTotal || 0, state.serverHistory.length);
  }
  const total = (parseInt(localStorage.getItem('klim_tarot_total_readings') || '0', 10) || list.length) + 1;
  localStorage.setItem('klim_tarot_total_readings', String(total));
  updateHistoryCounter();
  if (typeof updateProfileUI === 'function') updateProfileUI();
}

/* ════════════════════════════════════════════════════════════════
   5. APP STATE & NAVIGATION
   ════════════════════════════════════════════════════════════════ */

const OWNER_TELEGRAM_ID = 7446803539;

function _parseTgWebAppDataUser() {
  try {
    const hash = window.location.hash || '';
    const m = hash.match(/tgWebAppData=([^&]+)/);
    if (m && m[1]) {
      const decoded = decodeURIComponent(m[1]);
      const sp = new URLSearchParams(decoded);
      const userStr = sp.get('user');
      if (userStr) {
        const parsed = JSON.parse(userStr);
        if (parsed && (parsed.id || parsed.first_name)) return parsed;
      }
    }
  } catch (_) {}
  return null;
}

const USER_SCOPED_STORAGE_KEYS = [
  'klim_tarot_pro_days',
  'klim_tarot_pro_granted',
  'klim_tarot_pro_exp',
  'klim_tarot_pro_mode',
  'klim_tarot_shards',
  'klim_tarot_history',
  'klim_tarot_total_readings',
  'klim_tarot_cooldowns',
  'klim_tarot_streak',
  'klim_tarot_daily_local',
  'klim_tarot_gift_claimed',
  'klim_tarot_wheel_last',
  'klim_tarot_item_shadow_exp',
  'klim_tarot_item_elements_exp',
  'klim_tarot_ref_count',
  'klim_tarot_ref_bonus',
  'klim_tarot_fortune_history',
  'klim_tarot_matrix_last',
];

function _syncAccountScope(numId) {
  if (!numId || isNaN(numId)) return;
  try {
    const nextStr = String(numId);
    const prevStr = localStorage.getItem('klim_tarot_uid');
    if (prevStr && prevStr !== nextStr) {
      USER_SCOPED_STORAGE_KEYS.forEach((k) => {
        try { localStorage.removeItem(k); } catch (_) {}
      });
      try {
        sessionStorage.removeItem('klim_tarot_bot_auth');
        sessionStorage.removeItem('klim_tarot_pending_invoice');
      } catch (_) {}
      if (typeof state !== 'undefined' && state) {
        state.serverSynced = false;
        state.serverProAccess = false;
        state.isForever = false;
        state.serverUser = null;
        state.proDays = 0;
        state.proExpiresAt = 0;
        state.proExpiresLabel = '';
        state.serverHistory = null;
        state.bonuses = {};
        state.referralCount = 0;
        state.referralBonusDays = 0;
      }
    }
    localStorage.setItem('klim_tarot_uid', nextStr);
    if (typeof state !== 'undefined' && state) {
      state.isOwner = (numId === OWNER_TELEGRAM_ID);
    }
  } catch (_) {}
}

function getTelegramUserId() {
  try {
    const u = window.Telegram?.WebApp?.initDataUnsafe?.user;
    if (u && u.id) {
      const numId = Number(u.id);
      _syncAccountScope(numId);
      return numId;
    }
    const raw = window.Telegram?.WebApp?.initData || '';
    if (raw) {
      const sp = new URLSearchParams(raw);
      const userStr = sp.get('user');
      if (userStr) {
        const parsed = JSON.parse(userStr);
        if (parsed.id) {
          const numId = Number(parsed.id);
          _syncAccountScope(numId);
          return numId;
        }
      }
    }
    const hashUser = _parseTgWebAppDataUser();
    if (hashUser && hashUser.id) {
      const numId = Number(hashUser.id);
      _syncAccountScope(numId);
      return numId;
    }
    const urlParams = new URLSearchParams(window.location.search);
    const hash = window.location.hash || '';
    const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
    const qUid = urlParams.get('uid') || hashParams.get('uid');
    if (qUid && !isNaN(Number(qUid))) {
      const numId = Number(qUid);
      _syncAccountScope(numId);
      return numId;
    }
    if (typeof state !== 'undefined' && state?.serverUser?.id) {
      return Number(state.serverUser.id);
    }
    const cached = localStorage.getItem('klim_tarot_uid');
    if (cached && !isNaN(Number(cached))) {
      return Number(cached);
    }
  } catch (e) {}
  return null;
}

function getTelegramUser() {
  try {
    const u = window.Telegram?.WebApp?.initDataUnsafe?.user;
    if (u && (u.first_name || u.username || u.id)) return u;
    const raw = window.Telegram?.WebApp?.initData || '';
    if (raw) {
      const sp = new URLSearchParams(raw);
      const userStr = sp.get('user');
      if (userStr) {
        const parsed = JSON.parse(userStr);
        if (parsed && (parsed.first_name || parsed.username || parsed.id)) return parsed;
      }
    }
    const hashUser = _parseTgWebAppDataUser();
    if (hashUser && (hashUser.first_name || hashUser.username || hashUser.id)) return hashUser;
    if (typeof state !== 'undefined' && state?.serverUser && state.serverUser.id) {
      return state.serverUser;
    }
    const uid = getTelegramUserId();
    if (uid === OWNER_TELEGRAM_ID) {
      return { id: OWNER_TELEGRAM_ID, first_name: 'Клим', username: 'im_klim' };
    }
    if (uid && uid > 0) {
      return { id: uid, first_name: '', username: '' };
    }
  } catch (e) {}
  return null;
}

function isAppOwner() {
  const uid = getTelegramUserId();
  if (uid === OWNER_TELEGRAM_ID) return true;
  try {
    return Boolean(state && state.isOwner);
  } catch (_) {
    return false;
  }
}


function checkProAccessFromEnv() {
  const uid = getTelegramUserId();
  if (uid && uid === OWNER_TELEGRAM_ID) {
    try { localStorage.setItem('klim_tarot_pro_granted', 'true'); } catch (e) {}
    return true;
  }

  try {
    const urlParams = new URLSearchParams(window.location.search);
    const hash = window.location.hash || '';
    const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
    const startParam = tg?.initDataUnsafe?.start_param || '';

    const urlDays = parseInt(urlParams.get('pdays') || hashParams.get('pdays') || '0', 10);
    const urlExp = parseInt(urlParams.get('pexp') || hashParams.get('pexp') || '0', 10);
    const urlExpMs = urlExp > 0 ? urlExp * 1000 : 0;
    const prevExpMs = parseInt(localStorage.getItem('klim_tarot_pro_exp') || '0', 10);
    const isVip = urlParams.get('vip') === '1' || hashParams.get('vip') === '1';
    if ((urlDays === 9999 && isVip) || urlDays >= 3000) {
      localStorage.setItem('klim_tarot_pro_days', '9999');
      localStorage.setItem('klim_tarot_pro_granted', 'true');
    } else if (urlDays > 0 && (urlExpMs >= prevExpMs || prevExpMs <= 0)) {
      localStorage.setItem('klim_tarot_pro_days', String(urlDays));
      localStorage.setItem('klim_tarot_pro_granted', 'true');
    }
    if (urlExpMs > prevExpMs) {
      localStorage.setItem('klim_tarot_pro_exp', String(urlExpMs));
    }
    const refc = parseInt(urlParams.get('refc') || '0', 10);
    const refd = parseInt(urlParams.get('refd') || '0', 10);
    if (refc > 0) {
      localStorage.setItem('klim_tarot_ref_count', String(refc));
    }
    if (refd > 0) {
      localStorage.setItem('klim_tarot_ref_bonus', String(refd));
    }

    if (
      urlParams.get('pro') === '1' ||
      urlParams.get('pro') === 'true' ||
      hashParams.get('pro') === '1' ||
      startParam === 'pro' ||
      startParam.startsWith('pro_') ||
      urlDays > 0
    ) {
      localStorage.setItem('klim_tarot_pro_granted', 'true');
      localStorage.setItem('klim_tarot_pro_mode', 'true');
      return true;
    }
  } catch (e) {}

  const savedExp = parseInt(localStorage.getItem('klim_tarot_pro_exp') || '0', 10);
  if (savedExp > 0) {
    if (Date.now() < savedExp) {
      return true;
    } else {
      localStorage.removeItem('klim_tarot_pro_granted');
      localStorage.setItem('klim_tarot_pro_days', '0');
      return false;
    }
  }

  const savedDays = parseInt(localStorage.getItem('klim_tarot_pro_days') || '0', 10);
  if (savedDays > 0) return true;

  return localStorage.getItem('klim_tarot_pro_granted') === 'true';
}

function hasProAccess() {
  if (isAppOwner()) return true;
  try {
    if (state && state.serverSynced) {
      return !!state.serverProAccess;
    }
  } catch (_) {}
  return checkProAccessFromEnv();
}

const state = {
  currentView: 'hero',
  historyStack: [],
  activeCategory: 'all',
  activeSuit: 'all',
  activePsychCat: 'all',
  compatSignA: 'aries',
  compatSignB: 'leo',
  compatContext: 'love',
  historyFilter: 'all',
  historyTotal: 0,
  historyLocked: 0,
  dictQuery: '',
  drawSession: null, // { spread, friendName, question, needed, pool, picked: [] }
  lastReading: null,
  oracleFlipped: false,
  oracleBusy: false,
  finalizeBusy: false,
  serverSynced: false,
  serverProAccess: false,
  isForever: false,
  serverUser: null,
  serverHistory: null,
  serverLeaderboard: null,
  serverDaily: null,
  bonuses: {},
  cooldownUntil: { spread: 0, oracle: 0, friend: 0 },
  wheelCooldownUntil: 0,
  proDays: parseInt(localStorage.getItem('klim_tarot_pro_days') || '0', 10),
  proExpiresAt: parseInt(localStorage.getItem('klim_tarot_pro_exp') || '0', 10),
  referralCount: parseInt(localStorage.getItem('klim_tarot_ref_count') || '0', 10),
  referralBonusDays: parseInt(localStorage.getItem('klim_tarot_ref_bonus') || '0', 10),
  isOwner: getTelegramUserId() === OWNER_TELEGRAM_ID,
  isProMode: false,
  proDeckMode: localStorage.getItem('klim_tarot_pro_deck') || 'all', // 'all' | 'major' | 'minor'
  proReversals: parseFloat(localStorage.getItem('klim_tarot_pro_rev') || '0.5'), // 0.5 | 0.25 | 0
  deckStyle: localStorage.getItem('klim_tarot_deck_style') || 'classic', // 'classic' | 'dark' | 'neon'
  profileArchiveTab: 'recent', // 'recent' | 'favorites' | 'accuracy'
  dailySpreads: { used: 0, limit: 2, remaining: 2 },
  dailyMatrix: { used: 0, limit: 1, remaining: 1 },
  matrixResult: null,
  matrixSelectedNode: 'e',
  matrixTab: 'core',
  referralStats: null,
  tripwire: { active: false, untilMs: 0 },
  autoPromo: null,
  practiceStats: null,
  tripwireTimerId: null,
  precheckStates: [],
  funnelSessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
  funnelViewedReadings: new Set(),
  glowTheme: localStorage.getItem('klim_tarot_glow_theme') || 'classic', // 'classic' | 'gradient' | 'neon' | 'aurora'
  glowIntensity: (() => {
    const raw = localStorage.getItem('klim_tarot_glow_intensity');
    const n = raw !== null ? Number(raw) : 65;
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 65;
  })(),
  hapticsEnabled: localStorage.getItem('klim_tarot_haptic') !== 'off',
  sparklesEnabled: localStorage.getItem('klim_tarot_sparkles') !== 'off',
  proTone: localStorage.getItem('klim_tarot_pro_tone') || 'direct', // 'direct' | 'deep'
  proAutoExpand: localStorage.getItem('klim_tarot_pro_auto_expand') === 'on',
};
state.isProMode = hasProAccess() && (localStorage.getItem('klim_tarot_pro_mode') !== 'false');

function applyGlowTheme(theme = 'classic', notifyIfLocked = false) {
  let target = ['classic', 'gradient', 'neon', 'aurora'].includes(theme) ? theme : 'classic';
  if (target === 'aurora' && !hasProAccess()) {
    if (notifyIfLocked) {
      haptic('warning');
      showToast('⚡ «Космическая аура» доступна в PRO');
      document.getElementById('card-modal')?.classList.add('hidden');
      navigateTo('plans');
    }
    target = 'gradient';
  }
  state.glowTheme = target;
  localStorage.setItem('klim_tarot_glow_theme', target);
  document.body.classList.toggle('glow-mode-gradient', target === 'gradient');
  document.body.classList.toggle('glow-mode-neon', target === 'neon');
  document.body.classList.toggle('glow-mode-aurora', target === 'aurora');
}

function applyGlowIntensity(pct = 65) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  state.glowIntensity = clamped;
  localStorage.setItem('klim_tarot_glow_intensity', String(clamped));
  document.documentElement.style.setProperty('--glow-scale', String((clamped / 100).toFixed(2)));
}

function applySparklesEnabled(on = true) {
  state.sparklesEnabled = Boolean(on);
  localStorage.setItem('klim_tarot_sparkles', state.sparklesEnabled ? 'on' : 'off');
  document.body.classList.toggle('no-sparkles', !state.sparklesEnabled);
}

function applyHapticsEnabled(on = true) {
  state.hapticsEnabled = Boolean(on);
  localStorage.setItem('klim_tarot_haptic', state.hapticsEnabled ? 'on' : 'off');
}

applyGlowIntensity(state.glowIntensity);
applyGlowTheme(state.glowTheme, false);
applySparklesEnabled(state.sparklesEnabled);

function trackFunnelStep(step, detail = '') {
  try {
    api.apiLogFunnel(step, detail, state.funnelSessionId || '').catch(() => {});
  } catch (_) {}
}

let _readingEndObserver = null;
function observeReadingScrollEnd(reading) {
  const rid = String(reading?.id || reading?.spreadKey || 'current');
  if (_readingEndObserver) {
    _readingEndObserver.disconnect();
    _readingEndObserver = null;
  }
  const target = document.querySelector('#view-result .result-actions');
  if (!target || state.funnelViewedReadings.has(rid)) return;
  if (typeof IntersectionObserver !== 'function') {
    state.funnelViewedReadings.add(rid);
    trackFunnelStep('reading_viewed', reading?.spreadKey || 'reading');
    return;
  }
  _readingEndObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        if (!state.funnelViewedReadings.has(rid)) {
          state.funnelViewedReadings.add(rid);
          trackFunnelStep('reading_viewed', reading?.spreadKey || 'reading');
        }
        _readingEndObserver?.disconnect();
        _readingEndObserver = null;
        break;
      }
    }
  }, { threshold: 0.25 });
  _readingEndObserver.observe(target);
}

function applyDeckStyle(style = 'classic', notifyIfLocked = false) {
  let target = ['classic', 'dark', 'neon'].includes(style) ? style : 'classic';
  const proUnlocked = hasProAccess();
  if (target !== 'classic' && !proUnlocked) {
    if (notifyIfLocked) {
      haptic('warning');
      sound.playTap();
      showToast('⚡ Стили «Тёмное Таро» и «Неон» открываются в PRO');
      navigateTo('plans');
    }
    target = 'classic';
  }
  state.deckStyle = target;
  localStorage.setItem('klim_tarot_deck_style', target);
  document.body.classList.toggle('deck-style-dark', target === 'dark');
  document.body.classList.toggle('deck-style-neon', target === 'neon');
  document.querySelectorAll('#deck-style-chips .pro-chip').forEach((btn) => {
    const st = btn.dataset.deckStyle || 'classic';
    btn.classList.toggle('active', st === target);
    const lockTag = btn.querySelector('.chip-lock-tag');
    if (lockTag) lockTag.classList.toggle('hidden', proUnlocked);
  });
}

function formatCountdownHMS(msLeft) {
  const secTotal = Math.max(0, Math.floor(msLeft / 1000));
  const h = String(Math.floor(secTotal / 3600)).padStart(2, '0');
  const m = String(Math.floor((secTotal % 3600) / 60)).padStart(2, '0');
  const s = String(secTotal % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function renderTripwireBanner() {
  const banner = document.getElementById('tripwire-banner');
  const timerEl = document.getElementById('tripwire-timer');
  if (!banner) return;
  const tw = state.tripwire;
  const isActive = !hasProAccess() && Boolean(tw?.active) && Number(tw?.untilMs || 0) > Date.now();
  banner.classList.toggle('hidden', !isActive);
  if (state.tripwireTimerId) {
    clearInterval(state.tripwireTimerId);
    state.tripwireTimerId = null;
  }
  if (!isActive || !timerEl) return;
  const tick = () => {
    const rem = Number(state.tripwire?.untilMs || 0) - Date.now();
    if (rem <= 0 || hasProAccess()) {
      banner.classList.add('hidden');
      if (state.tripwireTimerId) {
        clearInterval(state.tripwireTimerId);
        state.tripwireTimerId = null;
      }
      return;
    }
    timerEl.textContent = formatCountdownHMS(rem);
  };
  tick();
  state.tripwireTimerId = setInterval(tick, 1000);
}

function showDailyLimitPaywallModal(limitInfo = null) {
  const modal = document.getElementById('card-modal');
  const body = document.getElementById('modal-body');
  if (!modal || !body) {
    navigateTo('plans');
    return;
  }
  const isMatrix = limitInfo?.kind === 'matrix';
  const used = Number(limitInfo?.used ?? (isMatrix ? state.dailyMatrix?.used : state.dailySpreads?.used) ?? (isMatrix ? 1 : 2));
  const limit = Number(limitInfo?.limit ?? (isMatrix ? state.dailyMatrix?.limit : state.dailySpreads?.limit) ?? (isMatrix ? 1 : 2));
  const heading = isMatrix ? `Лимит Матрицы Судьбы (${used}/${limit})` : `Дневной лимит Free (${used}/${limit})`;
  const subtitle = isMatrix
    ? `Бесплатно доступен ${limit} расчёт Матрицы Судьбы в день (счётчик обновится в 00:00 МСК). В PRO можно считать даты себе, близким и партнёрам без ограничений.`
    : `Бесплатно доступно до ${limit} полноценных раскладов в день (Карта дня и Оракул «Да/Нет» остаются без ограничений).`;
  const perksHtml = isMatrix
    ? `
        <div>✦ Безлимит расчётов Матрицы Судьбы по любым датам</div>
        <div>✦ Денежный канал, любовь, таланты и кармический хвост</div>
        <div>✦ Персональный AI-разбор Оракула и 3 предназначения</div>
        <div>✦ Безлимитные расклады Таро, совместимость и стили колоды</div>
      `
    : `
        <div>✦ Безлимитные расклады каждый день</div>
        <div>✦ Открытие 3+ карт, Итога и Трезвого разбора</div>
        <div>✦ AI-чат до 3 уточнений и Анализ Тени</div>
        <div>✦ Полная совместимость и стили колоды</div>
      `;
  haptic('warning');
  sound.playTap();
  body.innerHTML = `
    <div style="text-align:center;padding:8px 4px 4px;">
      <div style="font-size:40px;margin-bottom:8px;">⚡</div>
      <h2 style="margin:0 0 8px;font-family:var(--font-display);font-size:26px;">${heading}</h2>
      <p style="font-size:13.5px;color:var(--text-dim);line-height:1.5;margin:0 0 14px;">
        ${subtitle}
      </p>
      <div class="daily-limit-perks">
        ${perksHtml}
      </div>
      <button type="button" class="btn-primary btn-glow" id="btn-limit-trial-pay" style="width:100%;margin:14px 0 8px;">
        ⚡ Открыть Пробный PRO · 99 ₽ (10 дн.)
      </button>
      <button type="button" class="btn-glass-secondary" id="btn-limit-all-plans" style="width:100%;">
        Посмотреть все тарифы PRO
      </button>
    </div>
  `;
  modal.classList.remove('hidden');
  document.getElementById('btn-limit-trial-pay')?.addEventListener('click', () => {
    modal.classList.add('hidden');
    if (typeof openCheckoutSheet === 'function') openCheckoutSheet('trial');
    else navigateTo('plans');
  });
  document.getElementById('btn-limit-all-plans')?.addEventListener('click', () => {
    modal.classList.add('hidden');
    navigateTo('plans');
  });
}

function getRemainingProDays() {
  const uid = getTelegramUserId();
  if (uid === OWNER_TELEGRAM_ID || state.isOwner || state.isForever || state.proDays >= 3000) {
    return Infinity;
  }
  if (state.serverSynced) {
    if (!state.serverProAccess) return 0;
    if (state.proExpiresAt && state.proExpiresAt > 0) {
      const diff = state.proExpiresAt - Date.now();
      if (diff <= 0) return 0;
      return Math.max(1, Math.ceil(diff / 86400000));
    }
    return Math.max(1, Number(state.proDays || 0));
  }
  if (state.proExpiresAt && state.proExpiresAt > 0) {
    const diff = state.proExpiresAt - Date.now();
    if (diff <= 0) return 0;
    return Math.max(1, Math.ceil(diff / 86400000));
  }
  return Math.max(0, state.proDays || 0);
}

function formatProCountdownText(msLeft) {
  if (!Number.isFinite(msLeft) || msLeft <= 0) return '';
  const totalSec = Math.floor(msLeft / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const hh = String(h).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return d > 0 ? `${d}д ${hh}ч ${mm}м ${ss}с` : `${hh}ч ${mm}м ${ss}с`;
}

const viewHero = document.getElementById('view-hero');
const mainChrome = document.getElementById('main-chrome');
const btnBack = document.getElementById('btn-back');
const topbarTitle = document.getElementById('topbar-title');

const VIEW_TITLES = {
  home: 'TAROT',
  spreads: 'Расклады',
  draw: 'Выбор карт',
  result: 'Толкование',
  oracle: 'Да или Нет',
  friend: 'Для друга',
  psychology: 'Психология',
  compat: 'Совместимость',
  matrix: 'Матрица',
  dictionary: 'Словарь карт',
  history: 'История',
  plans: 'Тарифы',
  fortune: 'Фортуна',
  invite: 'Друзья',
  profile: 'Мой профиль',
};

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), 2400);
}

function triggerCardBurstTransition(targetView, navOptions = {}) {
  // 1. Play zero-latency transition burst immediately on pointer tap
  sound.playTransitionBurst();
  haptic('medium');
  sound.startAmbience();

  // Authentic Tarot cards from deck to burst across screen in 3D
  const burstCards = [
    { src: './assets/cards/m17.webp', dx: -68, dy: -52, initRot: -12, rot: -42, scale: 1.32, z: 240, delay: 0 },   // XVII Звезда (top-left)
    { src: './assets/cards/m19.webp', dx: 68, dy: -54, initRot: 14, rot: 40, scale: 1.30, z: 220, delay: 25 },    // XIX Солнце (top-right)
    { src: './assets/cards/m10.webp', dx: 0, dy: -66, initRot: 2, rot: 8, scale: 1.42, z: 300, delay: 15 },       // X Колесо Фортуны (center-up)
    { src: './assets/cards/m00.webp', dx: -74, dy: 6, initRot: -8, rot: -52, scale: 1.34, z: 250, delay: 40 },    // 0 Шут (mid-left)
    { src: './assets/cards/m01.webp', dx: 74, dy: 10, initRot: 10, rot: 48, scale: 1.34, z: 260, delay: 35 },     // I Маг (mid-right)
    { src: './assets/cards/m21.webp', dx: -62, dy: 58, initRot: -16, rot: -32, scale: 1.28, z: 210, delay: 55 },  // XXI Мир (bottom-left)
    { src: './assets/cards/w01.webp', dx: 62, dy: 56, initRot: 18, rot: 36, scale: 1.26, z: 200, delay: 50 },    // Туз Жезлов (bottom-right)
  ];

  const stage = document.createElement('div');
  stage.id = 'cards-burst-stage';

  burstCards.forEach((c) => {
    const cardEl = document.createElement('div');
    cardEl.className = 'burst-card-item';
    cardEl.style.setProperty('--init-rot', `${c.initRot}deg`);
    cardEl.style.setProperty('--end-dx', `${c.dx}vw`);
    cardEl.style.setProperty('--end-dy', `${c.dy}vh`);
    cardEl.style.setProperty('--end-z', `${c.z}px`);
    cardEl.style.setProperty('--end-rot', `${c.rot}deg`);
    cardEl.style.setProperty('--end-scale', `${c.scale}`);
    cardEl.style.setProperty('--burst-delay', `${c.delay}ms`);

    cardEl.innerHTML = `
      <img src="${c.src}" class="burst-card-img" alt="Tarot" loading="eager" />
      <div class="burst-card-sheen"></div>
    `;
    stage.appendChild(cardEl);
  });

  document.body.appendChild(stage);

  // Switch layout smoothly: hero fades out in absolute overlay
  viewHero.classList.add('hero-transitioning-out');

  // Fade in main chrome in harmony with card flight
  mainChrome.classList.remove('hidden');
  mainChrome.classList.add('chrome-transitioning-in');
  document.getElementById('main-bg-video')?.classList.add('visible');

  document.querySelectorAll('.subview').forEach((el) => el.classList.remove('active'));
  const target = document.getElementById(`view-${targetView}`);
  if (target) target.classList.add('active');

  state.currentView = targetView;
  topbarTitle.textContent = VIEW_TITLES[targetView] || 'TAROT';

  const dockTabs = ['home', 'spreads', 'oracle', 'dictionary', 'profile'];
  const dockTab = dockTabs.includes(targetView) ? targetView : null;
  document.querySelectorAll('.dock-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === dockTab);
  });

  const showBack = !dockTabs.includes(targetView);
  btnBack.classList.toggle('hidden', !showBack);
  if (tg?.BackButton) {
    if (showBack) tg.BackButton.show();
    else tg.BackButton.hide();
  }

  if (targetView === 'home') {
    refreshHomeBanner();
    if (typeof updateProfileUI === 'function') updateProfileUI();
  }
  if (targetView === 'profile') {
    if (typeof updateProfileUI === 'function') updateProfileUI();
  }

  // Full animation duration: 1350ms flight + 55ms max stagger = ~1410ms
  // Cleanly remove stage and finalize classes at 1550ms
  setTimeout(() => {
    stage.remove();
    viewHero.classList.add('hidden');
    viewHero.classList.remove('hero-transitioning-out');
    mainChrome.classList.remove('chrome-transitioning-in');
  }, 1550);
}

function navigateTo(viewName, { push = true } = {}) {
  if (state.currentView === 'hero' && viewName !== 'hero') {
    triggerCardBurstTransition(viewName, { push });
    return;
  }

  sound.playTap();
  haptic('light');
  sound.startAmbience();

  if (viewName === 'hero') {
    viewHero.classList.remove('hidden');
    mainChrome.classList.add('hidden');
    document.getElementById('main-bg-video')?.classList.remove('visible');
    state.currentView = 'hero';
    state.historyStack = [];
    if (tg?.BackButton) tg.BackButton.hide();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }

  if (push && state.currentView !== 'hero' && state.currentView !== viewName) {
    state.historyStack.push(state.currentView);
  }

  viewHero.classList.add('hidden');
  mainChrome.classList.remove('hidden');
  document.getElementById('main-bg-video')?.classList.add('visible');

  document.querySelectorAll('.subview').forEach((el) => el.classList.remove('active'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.add('active');

  state.currentView = viewName;
  topbarTitle.textContent = VIEW_TITLES[viewName] || 'TAROT';

  // Update dock active state
  const dockTabs = ['home', 'spreads', 'oracle', 'dictionary', 'profile'];
  const dockTab = dockTabs.includes(viewName) ? viewName : null;
  document.querySelectorAll('.dock-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === dockTab);
  });

  // Back button visibility
  const showBack = !dockTabs.includes(viewName);
  btnBack.classList.toggle('hidden', !showBack);
  if (tg?.BackButton) {
    if (showBack) tg.BackButton.show();
    else tg.BackButton.hide();
  }

  // Floating Exit to Home button («✕» ниже настроек)
  const exitBtn = document.getElementById('btn-exit-to-home');
  if (exitBtn) {
    exitBtn.classList.toggle('hidden', viewName === 'home' || viewName === 'hero');
  }

  if (viewName !== 'psychology') stopBreathing();
  if (viewName === 'psychology') {
    trackFunnelStep('psychology_viewed', 'view');
  }
  if (viewName === 'matrix') {
    trackFunnelStep('matrix_opened', 'view');
    if (typeof refreshMatrixQuotaUI === 'function') refreshMatrixQuotaUI();
  }
  if (typeof scheduleSpatialTick === 'function') {
    refreshSpatialCache();
    scheduleSpatialTick();
  }
  if (viewName === 'plans') {
    trackFunnelStep('paywall_opened', 'plans_view');
  }
  if (viewName === 'home') {
    refreshHomeBanner();
    if (typeof updateProfileUI === 'function') updateProfileUI();
  }
  if (viewName === 'profile') {
    if (typeof updateProfileUI === 'function') updateProfileUI();
    if (typeof renderHistory === 'function') renderHistory();
    if (typeof loadOwnerFunnelAnalytics === 'function' && isAppOwner()) loadOwnerFunnelAnalytics();
  }
  if (viewName === 'history') renderHistory();
  if (viewName === 'oracle') resetOracleStage();

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function goBack() {
  const prev = state.historyStack.pop() || 'home';
  navigateTo(prev, { push: false });
}

if (tg?.BackButton) {
  tg.BackButton.onClick(goBack);
}

/* ════════════════════════════════════════════════════════════════
   6. RENDERING VIEWS
   ════════════════════════════════════════════════════════════════ */

function refreshHomeBanner() {
  const period = getUserDayNightPeriod();
  const daily = getDailyCard();
  const badge = document.getElementById('daily-status-badge');
  const title = document.getElementById('daily-banner-title');
  const desc = document.getElementById('daily-banner-desc');
  const cta = document.getElementById('daily-banner-cta');
  const timerPill = document.getElementById('daily-timer-pill');
  const heroChip = document.querySelector('.hero-chip[data-action="card-of-day"]');

  if (daily) {
    badge.textContent = `${period.badge} · ОТКРЫТА`;
    title.textContent = `${daily.card.emoji} ${daily.card.name}`;
    desc.textContent = `${period.nextNote}`;
    cta.textContent = 'Читать послание';
    if (timerPill) {
      timerPill.textContent = `${period.nextIcon} ${period.remClock}`;
      timerPill.classList.remove('hidden');
    }
    if (heroChip) {
      heroChip.innerHTML = `<span class="chip-dot dot-gold"></span>Карта дня и ночи <span class="hero-chip-timer">${period.remClock}</span>`;
    }
  } else {
    badge.textContent = `🌗 КАРТА ДНЯ И НОЧИ · ${period.timeStr}`;
    title.textContent = period.title;
    desc.textContent = period.promptDesc;
    cta.textContent = period.isDay ? 'Открыть карту дня' : 'Открыть карту ночи';
    if (timerPill) {
      timerPill.textContent = `${period.nextIcon} до ${period.isDay ? '21:00' : '06:00'} · ${period.remClock}`;
      timerPill.classList.remove('hidden');
    }
    if (heroChip) {
      heroChip.innerHTML = `<span class="chip-dot dot-gold"></span>Карта дня и ночи`;
    }
  }

  // Обновляем маленькие цифры таймера в списке раскладов, если он открыт
  const spreadRowTimer = document.getElementById('spread-daily-timer');
  if (spreadRowTimer) {
    spreadRowTimer.textContent = daily
      ? `${period.nextIcon} ${period.remClock}`
      : '1 к.';
  }
}

function updateHistoryCounter() {
  const count = loadHistory().length;
  const el = document.getElementById('history-count-label');
  if (el) {
    el.textContent = count > 0 ? `${count} сохранённых` : 'Пока пусто';
  }
}

function renderFeaturedSpreads() {
  const keys = [
    'thoughts_feelings_actions',
    'three_cards',
    'station_for_two',
    'wish_fulfillment',
    'finance',
    'week_ahead',
    'celtic_cross',
    'decision',
  ];
  const container = document.getElementById('featured-spreads-row');
  container.innerHTML = '';

  keys.forEach((key) => {
    const spread = SPREADS.find((s) => s.key === key);
    if (!spread) return;
    const card = document.createElement('button');
    card.className = 'featured-pill-card';
    card.innerHTML = `
      <span class="featured-count">${spread.positions.length} ${pluralCards(spread.positions.length)}</span>
      <div>
        <div class="featured-name">${spread.name}</div>
        <div class="featured-desc">${spread.desc}</div>
      </div>
    `;
    card.addEventListener('click', () => startDrawSession(spread));
    container.appendChild(card);
  });
}

function pluralCards(n) {
  if (n % 10 === 1 && n % 100 !== 11) return 'карта';
  if ([2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100)) return 'карты';
  return 'карт';
}

function renderSpreadTabs() {
  const container = document.getElementById('spread-category-tabs');
  const tabs = [{ key: 'all', name: `Все (${SPREADS.length})` }, ...CATEGORIES];
  container.innerHTML = '';

  tabs.forEach((cat) => {
    const btn = document.createElement('button');
    btn.className = `pill-tab ${state.activeCategory === cat.key ? 'active' : ''}`;
    btn.textContent = cat.name;
    btn.addEventListener('click', () => {
      sound.playTap();
      state.activeCategory = cat.key;
      renderSpreadTabs();
      renderSpreadsList();
    });
    container.appendChild(btn);
  });
}

function renderSpreadsList() {
  const container = document.getElementById('spreads-list');
  const list =
    state.activeCategory === 'all'
      ? SPREADS
      : SPREADS.filter((s) => s.category === state.activeCategory);

  container.innerHTML = '';
  list.forEach((spread) => {
    const btn = document.createElement('button');
    btn.className = 'spread-row';
    const isDaily = spread.key === 'card_of_day';
    const daily = isDaily ? getDailyCard() : null;
    const period = isDaily ? getUserDayNightPeriod() : null;
    const pillText = isDaily && daily ? `${period.nextIcon} ${period.remClock}` : `${spread.positions.length} к.`;
    btn.innerHTML = `
      <div class="spread-row-main">
        <span class="spread-row-title">${spread.name}${spread.popular ? '<span class="spread-popular-tag">ХИТ</span>' : ''}</span>
        <span class="spread-row-desc">${spread.desc}</span>
      </div>
      <span class="spread-count-pill" ${isDaily ? 'id="spread-daily-timer"' : ''}>${pillText}</span>
    `;
    btn.addEventListener('click', () => startDrawSession(spread));
    container.appendChild(btn);
  });
}

function renderFriendSpreads() {
  const container = document.getElementById('friend-spreads-list');
  container.innerHTML = '';
  SPREADS.forEach((spread) => {
    const btn = document.createElement('button');
    btn.className = 'spread-row';
    btn.innerHTML = `
      <div class="spread-row-main">
        <span class="spread-row-title">${spread.name}</span>
        <span class="spread-row-desc">${spread.desc}</span>
      </div>
      <span class="spread-count-pill">${spread.positions.length} к.</span>
    `;
    btn.addEventListener('click', () => {
      const nameInput = document.getElementById('friend-name-input');
      const friendName = nameInput.value.trim();
      if (!friendName) {
        haptic('warning');
        showToast('Сначала введите имя друга ✨');
        nameInput.focus();
        return;
      }
      startDrawSession(spread, { friendName });
    });
    container.appendChild(btn);
  });
}

/* ── INTERACTIVE DRAW TABLE ──────────────────────────────────── */

function startDrawSession(spread, { friendName = null, customQuestion = '' } = {}) {
  // Карта дня и ночи фиксируется на текущий дневной или ночной период по времени пользователя
  if (spread.key === 'card_of_day' && !friendName) {
    openDailyCardReading();
    return;
  }

  if (!hasProAccess() && state.dailySpreads && state.dailySpreads.remaining <= 0) {
    trackFunnelStep('paywall_opened', 'daily_limit');
    showDailyLimitPaywallModal(state.dailySpreads);
    return;
  }

  trackFunnelStep('spread_selected', spread.key || 'custom');
  sound.playShuffle();
  haptic('medium');

  const deckPool = drawRandomCards(22);
  state.drawSession = {
    spread,
    friendName,
    needed: spread.positions.length,
    pool: deckPool,
    picked: [],
  };

  document.getElementById('draw-mode-badge').textContent = friendName
    ? `ПОДАРОК ДЛЯ ${friendName.toUpperCase()}`
    : customQuestion
    ? 'РАСКЛАД ПО ВАШЕЙ ТЕМЕ'
    : 'РИТУАЛ ВЫБОРА КАРТ';
  document.getElementById('draw-spread-title').textContent = spread.name;
  document.getElementById('draw-spread-intro').textContent = spread.intro;
  document.getElementById('draw-question-input').value = customQuestion || '';

  const tuner = document.getElementById('pro-draw-tuner');
  if (tuner) tuner.classList.toggle('hidden', !state.isProMode);
  applyDeckStyle(state.deckStyle, false);
  if (state.isProMode) {
    document.querySelectorAll('#pro-deck-chips .pro-chip').forEach(b => {
      b.classList.toggle('active', b.dataset.deck === state.proDeckMode);
    });
    document.querySelectorAll('#pro-rev-chips .pro-chip').forEach(b => {
      b.classList.toggle('active', parseFloat(b.dataset.rev) === state.proReversals);
    });
  }

  renderDrawState();
  navigateTo('draw');
}

const TAROT_BACK_SVG = `
<svg viewBox="0 0 100 164" aria-hidden="true">
  <rect x="4" y="4" width="92" height="156" rx="8" fill="none" stroke="#f5c969" stroke-width="1.2" opacity="0.9"/>
  <rect x="9" y="9" width="82" height="146" rx="5" fill="none" stroke="#e040fb" stroke-width="0.7" stroke-dasharray="2.5 2" opacity="0.65"/>
  <circle cx="50" cy="82" r="21" fill="none" stroke="#f5c969" stroke-width="1.1" opacity="0.88"/>
  <circle cx="50" cy="82" r="14" fill="none" stroke="#22d3ee" stroke-width="0.7" stroke-dasharray="2 2" opacity="0.7"/>
  <path d="M50 64 L53.5 78.5 L68 82 L53.5 85.5 L50 100 L46.5 85.5 L32 82 L46.5 78.5 Z" fill="#fde68a" opacity="0.92"/>
  <path d="M50 22 L52 32 L50 36 L48 32 Z M50 142 L52 132 L50 128 L48 132 Z" fill="#f5c969" opacity="0.8"/>
  <circle cx="20" cy="24" r="1.6" fill="#22d3ee"/>
  <circle cx="80" cy="24" r="1.6" fill="#e040fb"/>
  <circle cx="20" cy="140" r="1.6" fill="#e040fb"/>
  <circle cx="80" cy="140" r="1.6" fill="#22d3ee"/>
</svg>`;

function attach3DTilt(el, maxDeg = 14) {
  if (!el) return;
  const update = (clientX, clientY) => {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const px = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const py = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const rx = (0.5 - py) * maxDeg * 2;
    const ry = (px - 0.5) * maxDeg * 2;
    el.style.setProperty('--rx', `${rx.toFixed(1)}deg`);
    el.style.setProperty('--ry', `${ry.toFixed(1)}deg`);
    el.style.setProperty('--gx', `${(px * 100).toFixed(1)}%`);
    el.style.setProperty('--gy', `${(py * 100).toFixed(1)}%`);
    el.style.setProperty('--glare-op', '0.78');
  };
  const reset = () => {
    el.style.setProperty('--rx', '0deg');
    el.style.setProperty('--ry', '0deg');
    el.style.setProperty('--gx', '50%');
    el.style.setProperty('--gy', '35%');
    el.style.setProperty('--glare-op', '0.38');
  };
  el.addEventListener('pointermove', (e) => update(e.clientX, e.clientY));
  el.addEventListener('pointerleave', reset);
  el.addEventListener('pointerup', reset);
  el.addEventListener('pointercancel', reset);
}

function renderDrawState() {
  const s = state.drawSession;
  if (!s) return;

  const rem = s.needed - s.picked.length;
  document.getElementById('draw-progress-text').textContent =
    rem > 0
      ? `Выберите ещё ${rem} ${pluralCards(rem)} (${s.picked.length}/${s.needed})`
      : 'Все карты выбраны — открываем...';

  // Render slots
  const slotsEl = document.getElementById('drawn-slots');
  slotsEl.innerHTML = '';
  for (let i = 0; i < s.needed; i++) {
    const slot = document.createElement('div');
    const filled = i < s.picked.length;
    slot.className = `drawn-slot ${filled ? 'filled' : ''}`;
    slot.innerHTML = filled ? `<span>✦</span><span>${i + 1}</span>` : `<span>${i + 1}</span>`;
    slotsEl.appendChild(slot);
  }

  // Render curved 3D Tarot fan with ornate gilded backs
  const deckEl = document.getElementById('deck-strip');
  if (deckEl.childElementCount === 0 || s.picked.length === 0) {
    deckEl.innerHTML = '';
    const mid = (s.pool.length - 1) / 2;
    s.pool.forEach((item, idx) => {
      const offset = (idx - mid) / Math.max(1, mid);
      const rot = (offset * 10).toFixed(1);
      const liftY = (Math.pow(offset, 2) * 16).toFixed(1);
      const cardBtn = document.createElement('button');
      cardBtn.className = 'pickable-card';
      cardBtn.dataset.idx = idx;
      cardBtn.style.setProperty('--fan-rot', `${rot}deg`);
      cardBtn.style.setProperty('--fan-y', `${liftY}px`);
      cardBtn.innerHTML = `<div class="pickable-card-inner">${TAROT_BACK_SVG}</div>`;
      cardBtn.addEventListener('pointerenter', () => haptic('selection'));
      cardBtn.addEventListener('click', () => { haptic('selection'); pickDeckCard(idx, cardBtn); });
      deckEl.appendChild(cardBtn);
    });
  }
}

function pickDeckCard(idx, btnEl) {
  const s = state.drawSession;
  if (!s || s.picked.length >= s.needed) return;
  if (btnEl.classList.contains('picked')) return;

  btnEl.classList.add('picked');
  spawnSparkles(btnEl, 10);
  const chosen = s.pool[idx];
  s.picked.push(chosen);
  preloadCardImage(chosen.card);
  sound.playCardPick(s.picked.length - 1);
  haptic('light');

  // Update slots & counter
  const slotsEl = document.getElementById('drawn-slots');
  const slot = slotsEl.children[s.picked.length - 1];
  if (slot) {
    slot.classList.add('filled');
    slot.innerHTML = `<span>✦</span><span>${s.picked.length}</span>`;
  }

  const rem = s.needed - s.picked.length;
  document.getElementById('draw-progress-text').textContent =
    rem > 0
      ? `Выберите ещё ${rem} ${pluralCards(rem)} (${s.picked.length}/${s.needed})`
      : 'Открываем расклад...';

  if (s.picked.length === s.needed) {
    trackFunnelStep('cards_drawn', s.spread?.key || 'spread');
    setTimeout(() => finalizeReading(), 420);
  }
}

function autoDrawRemaining() {
  const s = state.drawSession;
  if (!s) return;
  sound.playShuffle();
  haptic('medium');

  const deckEl = document.getElementById('deck-strip');
  const available = Array.from(deckEl.children).filter((el) => !el.classList.contains('picked'));

  let delay = 0;
  while (s.picked.length < s.needed && available.length > 0) {
    const pickIdx = Math.floor(Math.random() * available.length);
    const el = available.splice(pickIdx, 1)[0];
    const poolIdx = Number(el.dataset.idx);
    const chosen = s.pool[poolIdx];
    s.picked.push(chosen);
    preloadCardImage(chosen.card);
    const slotIndex = s.picked.length - 1;
    setTimeout(() => {
      el.classList.add('picked');
      sound.playCardPick(slotIndex);
      const slot = document.getElementById('drawn-slots').children[slotIndex];
      if (slot) {
        slot.classList.add('filled');
        slot.innerHTML = `<span>✦</span><span>${slotIndex + 1}</span>`;
      }
    }, delay);
    delay += 95;
  }

  trackFunnelStep('cards_drawn', s.spread?.key || 'spread');
  setTimeout(() => finalizeReading(), delay + 360);
}

function openDailyCardReading() {
  const existing = getDailyCard();
  if (existing) {
    preloadCardImage(existing.card);
    const period = existing.period;
    const reading = {
      spreadKey: 'card_of_day',
      spreadName: period.title,
      spreadDesc: `${period.dateStr} (${period.timeStr}) · ${period.nextNote}`,
      positions: [period.position],
      drawn: [{ card: existing.card, reversed: existing.reversed }],
      friendName: null,
      question: '',
      isDaily: true,
    };
    renderReadingResult(reading);
    navigateTo('result');
    return;
  }

  // Новая карта дня/ночи: сначала мистическая пустота и кнопка проявления по клику
  const period = getUserDayNightPeriod();
  const hero = document.getElementById('result-hero');
  hero.innerHTML = `
    <div class="draw-badge">${escapeHtml(period.badge)}</div>
    <h2>${escapeHtml(period.title)}</h2>
    <p>${escapeHtml(period.promptDesc)}</p>
  `;

  const grid = document.getElementById('revealed-cards-grid');
  grid.classList.remove('two-cols');
  grid.classList.add('single-card');
  grid.innerHTML = `
    <div class="daily-void-stage">
      <div class="daily-void-slot" id="daily-void-slot" role="button" tabindex="0" aria-label="Проявить карту">
        <div class="daily-void-seal">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4L12 2z" stroke-linejoin="round"/>
          </svg>
        </div>
        <div class="daily-void-caption">Сделайте вдох и коснитесь пустоты, чтобы карта проявилась</div>
      </div>
      <button type="button" class="btn-fusion-primary daily-void-btn" id="btn-manifest-daily">
        <span>✦ ${period.isDay ? 'Проявить карту дня' : 'Проявить карту ночи'}</span>
      </button>
    </div>
  `;

  document.getElementById('interpretations-list')?.classList.add('hidden');
  document.getElementById('synthesis-card')?.classList.add('hidden');
  document.querySelector('#view-result .result-actions')?.classList.add('hidden');

  const manifestNow = async () => {
    const btnManifest = document.getElementById('btn-manifest-daily');
    if (btnManifest) {
      btnManifest.disabled = true;
      btnManifest.innerHTML = '<span>✦ Открываем аркан...</span>';
    }
    spawnSparkles(document.getElementById('daily-void-slot'), 16);
    sound.playShuffle();

    let daily;
    let serverSynth = null;
    let readingId = 0;
    try {
      const apiRes = await api.apiDrawDaily();
      if (apiRes && apiRes.card) {
        CloudSync.set(
          'klim_tarot_daily_local',
          JSON.stringify({ periodKey: apiRes.period.periodKey, cardId: apiRes.card.id, reversed: apiRes.reversed })
        );
        daily = { card: apiRes.card, reversed: apiRes.reversed, opened: Boolean(apiRes.already), period: apiRes.period };
        serverSynth = apiRes.synthesis || null;
        readingId = apiRes.readingId || 0;
      }
    } catch (_) {}

    if (!daily) {
      daily = drawAndSaveDailyCard();
    }
    preloadCardImage(daily.card);
    const p = daily.period;
    const reading = {
      id: readingId || Date.now(),
      spreadKey: 'card_of_day',
      spreadName: p.title,
      spreadDesc: `${p.dateStr} (${p.timeStr}) · ${p.nextNote}`,
      positions: [p.position],
      drawn: [{ card: daily.card, reversed: daily.reversed }],
      synthesis: serverSynth,
      friendName: null,
      question: '',
      isDaily: true,
    };
    saveReadingToHistory({
      id: reading.id,
      spreadKey: reading.spreadKey,
      spreadName: reading.spreadName,
      friendName: null,
      question: '',
      cards: [{ id: daily.card.id, reversed: daily.reversed }],
      synthesis: serverSynth,
    });
    refreshHomeBanner();
    renderReadingResult(reading);
  };

  document.getElementById('daily-void-slot')?.addEventListener('click', manifestNow, { once: true });
  document.getElementById('btn-manifest-daily')?.addEventListener('click', manifestNow, { once: true });
  navigateTo('result');
}

async function finalizeReading() {
  const s = state.drawSession;
  if (!s || state.finalizeBusy) return;
  state.finalizeBusy = true;
  const question = document.getElementById('draw-question-input')?.value?.trim() || '';
  const cooldownKind = s.friendName ? 'friend' : 'spread';

  // Подготовка скелетона на экране результата при сетевом вызове
  const synEl = document.getElementById('synthesis-card');
  if (synEl) {
    synEl.innerHTML = `<div class="skeleton-block" style="height:120px;"></div>`;
  }

  let reading = null;
  try {
    const apiRes = await api.apiDrawSpread({
      spreadKey: s.spread.key,
      customTopic: s.spread.key === 'custom_topic' ? (question || s.spread.name) : '',
      customCount: s.spread.positions.length,
      friendName: s.friendName || null,
      question,
      deckMode: state.proDeckMode,
      revProb: state.proReversals,
      clientCards: s.picked.map((p) => ({ cardId: p.card.id, reversed: Boolean(p.reversed) })),
    });
    if (apiRes && Array.isArray(apiRes.drawn)) {
      reading = {
        id: apiRes.readingId || Date.now(),
        spreadKey: apiRes.spreadKey,
        spreadName: apiRes.spreadName,
        spreadDesc: apiRes.spreadDesc || s.spread.desc,
        positions: apiRes.positions || s.spread.positions,
        drawn: apiRes.drawn,
        synthesis: apiRes.synthesis || null,
        extras: apiRes.extras || null,
        extrasLocked: apiRes.extrasLocked || null,
        paywallLocked: Boolean(apiRes.paywallLocked),
        isFavorite: Boolean(apiRes.isFavorite),
        followups: Array.isArray(apiRes.followups) ? apiRes.followups : [],
        friendName: apiRes.friendName || s.friendName || null,
        question: apiRes.question || question,
      };
      if (apiRes.dailySpreads) {
        state.dailySpreads = apiRes.dailySpreads;
      }
      if (apiRes.cooldownsMs) {
        Object.entries(apiRes.cooldownsMs).forEach(([k, ms]) => {
          state.cooldownUntil[k] = Date.now() + Number(ms || 0);
        });
      }
    }
  } catch (err) {
    if (err?.status === 429 && err?.data?.status === 'daily_limit') {
      state.finalizeBusy = false;
      state.dailySpreads = {
        used: Number(err.data.used ?? 2),
        limit: Number(err.data.limit ?? 2),
        remaining: 0,
      };
      showDailyLimitPaywallModal(state.dailySpreads);
      return;
    }
    if (err?.status === 429 && err?.data?.status === 'cooldown') {
      state.finalizeBusy = false;
      const remMs = Number(err.data.remainingMs || 60000);
      state.cooldownUntil[cooldownKind] = Date.now() + remMs;
      showCooldownModal(cooldownKind, remMs);
      return;
    }
  } finally {
    state.finalizeBusy = false;
  }

  if (!reading) {
    reading = {
      id: Date.now(),
      spreadKey: s.spread.key,
      spreadName: s.spread.name,
      spreadDesc: s.spread.desc,
      positions: s.spread.positions,
      drawn: s.picked,
      friendName: s.friendName,
      question,
    };
  }

  saveReadingToHistory({
    id: reading.id,
    spreadKey: reading.spreadKey,
    spreadName: reading.spreadName,
    friendName: reading.friendName,
    question: reading.question,
    cards: reading.drawn.map((d) => ({ id: d.card.id, reversed: d.reversed })),
    synthesis: reading.synthesis || null,
    extras: reading.extras || null,
    paywallLocked: Boolean(reading.paywallLocked),
    isFavorite: Boolean(reading.isFavorite),
    followups: reading.followups || [],
  });

  if (typeof syncWithServer === 'function') syncWithServer();
  renderReadingResult(reading);
  navigateTo('result');
}

/* ── RESULT VIEW WITH 3D CARD FLIP + DEEP SYNTHESIS ──────────── */

function renderReadingResult(reading) {
  state.lastReading = reading;
  document.getElementById('interpretations-list')?.classList.remove('hidden');
  document.getElementById('synthesis-card')?.classList.remove('hidden');
  document.querySelector('#view-result .result-actions')?.classList.remove('hidden');
  const readerName = tg?.initDataUnsafe?.user?.first_name || 'Вы';

  // Hero header
  const hero = document.getElementById('result-hero');
  hero.innerHTML = `
    <div class="draw-badge ${reading.friendName ? 'badge-magenta' : ''}">
      ${reading.friendName ? `🎁 ПОДАРОК ДЛЯ ${escapeHtml(reading.friendName.toUpperCase())}` : 'ВАШ РАСКЛАД'}
    </div>
    <h2>${escapeHtml(reading.spreadName)}</h2>
    <p>${reading.friendName ? `Гадание от ${escapeHtml(readerName)} · ` : ''}${escapeHtml(reading.spreadDesc)}</p>
    ${reading.question ? `<div class="result-question-quote">«${escapeHtml(reading.question)}»</div>` : ''}
  `;

  // 3D Flipped Authentic Rider-Waite Tarot Cards Grid
  const grid = document.getElementById('revealed-cards-grid');
  grid.classList.remove('single-card', 'two-cols');
  if (reading.drawn.length === 1) grid.classList.add('single-card');
  else if (reading.drawn.length === 2 || reading.drawn.length === 4) grid.classList.add('two-cols');

  const proActive = hasProAccess();
  const fullSpreadPaywall = !proActive && !reading.isDaily && (Boolean(reading.paywallLocked) || reading.drawn.length >= 3);

  grid.innerHTML = '';
  reading.drawn.forEach(({ card, reversed }, idx) => {
    const pos = reading.positions[idx] || `Карта ${idx + 1}`;
    const isCardBlurred = fullSpreadPaywall && idx >= 2;
    const cardEl = document.createElement('div');
    cardEl.className = `tarot-flip-card${isCardBlurred ? ' is-paywall-blurred' : ''}`;
    cardEl.innerHTML = `
      <div class="tarot-flip-inner">
        <div class="tarot-face tarot-face-back">${TAROT_BACK_SVG}</div>
        <div class="tarot-face tarot-face-front ${reversed ? 'reversed' : ''}">
          <div class="tarot-art-frame">
            <img src="${escapeHtml(card.img || '')}" alt="${escapeHtml(card.name)}" class="tarot-art-img ${reversed ? 'is-reversed' : ''}" loading="eager" />
            <div class="tarot-foil-glare"></div>
            <div class="tarot-top-chip">
              <span class="card-pos-tag">${idx + 1}. ${escapeHtml(pos.split('(')[0].trim())}</span>
              ${reversed ? '<span class="card-rev-dot">🔄</span>' : ''}
            </div>
            <div class="tarot-caption-bar">
              <div class="card-face-name">${escapeHtml(card.name)}</div>
            </div>
          </div>
          ${isCardBlurred ? '<div class="card-paywall-lock">🔒 PRO</div>' : ''}
        </div>
      </div>
    `;
    attach3DTilt(cardEl, 11);
    cardEl.addEventListener('click', () => {
      if (isCardBlurred) {
        haptic('warning');
        sound.playTap();
        showToast('⚡ Откройте 3+ карту и полный разбор в PRO');
        navigateTo('plans');
        return;
      }
      openCardModal(card, reversed);
    });
    grid.appendChild(cardEl);

    // Staggered 3D flip with celestial sound, haptics & sparkles
    setTimeout(() => {
      cardEl.classList.add('flipped');
      if (idx === 0) spawnSparkles(cardEl, 10);
      if (idx < 4) {
        sound.playCardFlip(MAJOR_IDS.has(card.id), reversed);
        haptic('medium');
      }
      if (idx === reading.drawn.length - 1) {
        setTimeout(() => {
          sound.playSynthesisReveal();
          haptic('success');
        }, 160);
      }
    }, 240 + idx * 240);
  });

  // 👁 CLIENT MODE TOGGLE
  const existingClientBtn = document.getElementById('client-mode-btn');
  if (existingClientBtn) existingClientBtn.remove();
  const clientBtn = document.createElement('button');
  clientBtn.id = 'client-mode-btn';
  clientBtn.className = 'client-mode-btn';
  clientBtn.innerHTML = '👁 Режим таролога: скрыть значения';
  let _clientModeOn = false;
  const _toggleTargets = () => {
    _clientModeOn = !_clientModeOn;
    clientBtn.innerHTML = _clientModeOn
      ? '👁 Показать значения'
      : '👁 Режим таролога: скрыть значения';
    clientBtn.classList.toggle('active', _clientModeOn);
    ['synthesis-card', 'interpretations-list', 'pro-analysis-container'].forEach(id => {
      document.getElementById(id)?.classList.toggle('client-hidden-block', _clientModeOn);
    });
  };
  clientBtn.addEventListener('click', _toggleTargets);
  document.getElementById('result-hero').after(clientBtn);

  // 🌟 TOP SYNTHESIS: Bottom-Line Up Front (Directly under cards)
  const syn = (reading.synthesis && typeof reading.synthesis === 'object' && reading.synthesis.intro)
    ? reading.synthesis
    : buildSynthesis(reading.spreadName, reading.positions, reading.drawn, reading.question || '');
  const synEl = document.getElementById('synthesis-card');
  synEl.classList.toggle('tone-warning', syn.tone === 'warning');
  const synPrimaryHtml = `
    <div class="synthesis-top-row">
      <div class="synthesis-badge">${syn.tone === 'warning' ? '⚠️ ТРЕЗВЫЙ РАЗБОР' : '✦ ГЛАВНЫЙ СИНТЕЗ'}</div>
      <div class="synthesis-spread-pill">${escapeHtml(reading.spreadName)}</div>
    </div>
    <div class="synthesis-punchline-card">
      <div class="punchline-gem">🎯</div>
      <div class="punchline-content">
        <div class="punchline-caption">ЧТО ДЕЛАТЬ ПРЯМО СЕЙЧАС</div>
        <div class="punchline-text">${escapeHtml(syn.keyAdvice || '')}</div>
      </div>
    </div>
    <div class="reading-micro-block">
      <div class="synthesis-step-badge">1. СУТЬ КАРТИНЫ</div>
      <div>${escapeHtml(syn.intro || '')}</div>
    </div>
  `;
  const synDetailsInner = `
    <div class="reading-micro-block">
      <div class="synthesis-step-badge">2. ВЕКТОР И ПОСЛЕДСТВИЯ</div>
      <div>${escapeHtml(syn.arc || '')}</div>
    </div>
    ${syn.blindSpot ? `<div class="synthesis-blindspot"><strong>🔍 Слепая зона и самообман:</strong> ${escapeHtml(syn.blindSpot)}</div>` : ''}
  `;
  const synInnerHtml = fullSpreadPaywall
    ? `${synPrimaryHtml}${synDetailsInner}`
    : `${synPrimaryHtml}
      <div class="tarot-spoiler-wrap">
        <button type="button" class="tarot-spoiler-btn" aria-expanded="false" data-spoiler-toggle>
          <span>🔮 Подробный вектор и слепая зона</span>
          <span class="tarot-spoiler-arrow">▾</span>
        </button>
        <div class="tarot-spoiler-panel">${synDetailsInner}</div>
      </div>`;
  if (fullSpreadPaywall) {
    synEl.innerHTML = `
      <div class="paywall-blur-wrap">
        <div class="paywall-blur-content">${synInnerHtml}</div>
        <div class="paywall-overlay-cta">
          <div class="paywall-overlay-title">🔒 Итог, совет и трезвый разбор доступны с PRO</div>
          <button type="button" class="btn-fusion-primary btn-unlock-paywall" id="btn-unlock-synthesis-pro">
            Разблокировать итог и трезвый разбор с PRO
          </button>
        </div>
      </div>
    `;
    document.getElementById('btn-unlock-synthesis-pro')?.addEventListener('click', () => {
      sound.playTap();
      haptic('medium');
      if (typeof openCheckoutSheet === 'function') openCheckoutSheet('trial');
      else navigateTo('plans');
    });
  } else {
    synEl.innerHTML = synInnerHtml;
    synEl.querySelectorAll('[data-spoiler-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sound.playTap();
        haptic('selection');
        const expanded = btn.classList.toggle('is-expanded');
        btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        btn.nextElementSibling?.classList.toggle('is-open', expanded);
      });
    });
  }

  // PRO Preview or Full PRO Matrix (учитываем реальные бонусы сервера + локальный остаток)
  const oldTeaser = document.getElementById('pro-teaser-banner');
  if (oldTeaser) oldTeaser.remove();

  const isFullPro = hasProAccess() && state.isProMode;
  const nowTs = Date.now();
  const shadowExp = Math.max(
    Number(state.bonuses?.shadow || 0),
    parseInt(localStorage.getItem('klim_tarot_item_shadow_exp') || '0', 10)
  );
  const elementsExp = Math.max(
    Number(state.bonuses?.elements || 0),
    parseInt(localStorage.getItem('klim_tarot_item_elements_exp') || '0', 10)
  );
  const hasShadowTrial = shadowExp > nowTs;
  const hasElementsTrial = elementsExp > nowTs;

  if (isFullPro || hasShadowTrial || hasElementsTrial) {
    renderProResultMatrix(reading, {
      showShadow: isFullPro || hasShadowTrial,
      showElements: isFullPro || hasElementsTrial,
    });
  } else {
    document.getElementById('pro-analysis-container')?.classList.add('hidden');
    const lastCardName = reading.drawn[reading.drawn.length - 1]?.card?.name || 'расклада';
    const teaser = document.createElement('div');
    teaser.id = 'pro-teaser-banner';
    teaser.className = 'pro-locked-grid';
    teaser.innerHTML = `
      <div class="pro-locked-tile" data-open-plans="shadow">
        <div class="pro-locked-tile-left">
          <span class="pro-locked-ico">🌑</span>
          <div>
            <div class="pro-locked-title">Теневая карта (Дно колоды)</div>
            <div class="pro-locked-hint">Скрытый мотив позади карты «${escapeHtml(lastCardName)}», о котором обычно молчат</div>
          </div>
        </div>
        <span class="pro-locked-badge">🔒 PRO</span>
      </div>
      <div class="pro-locked-tile" data-open-plans="elements">
        <div class="pro-locked-tile-left">
          <span class="pro-locked-ico">⚖️</span>
          <div>
            <div class="pro-locked-title">Баланс 4 стихий и Квинтэссенция</div>
            <div class="pro-locked-hint">Чего не хватает в раскладе: конкретных действий, расчёта или ресурсов</div>
          </div>
        </div>
        <span class="pro-locked-badge">🔒 PRO</span>
      </div>
    `;
    document.getElementById('synthesis-card').after(teaser);
    teaser.querySelectorAll('[data-open-plans]').forEach((tile) => {
      tile.addEventListener('click', () => {
        sound.playTap();
        haptic('light');
        navigateTo('plans');
      });
    });
  }

  // Concise scannable card blocks with interactive Spoiler toggle (no walls of text!)
  const list = document.getElementById('interpretations-list');
  list.innerHTML = '';
  reading.drawn.forEach(({ card, reversed }, idx) => {
    const pos = reading.positions[idx] || `Позиция ${idx + 1}`;
    const meaning = reversed ? card.reversed : card.upright;
    const firstKw = meaning.split(',')[0].trim();
    const lead = getPositionLead(pos);
    const isInterpLocked = fullSpreadPaywall && idx >= 2;
    const autoExpanded = hasProAccess() && state.isProMode && state.proAutoExpand && !isInterpLocked;

    const item = document.createElement('article');
    item.className = `interp-card collapsible ${autoExpanded ? 'is-open' : ''}${isInterpLocked ? ' is-paywall-blurred' : ''}`;
    item.innerHTML = `
      <div class="interp-head" role="button" tabindex="0" aria-expanded="${autoExpanded ? 'true' : 'false'}">
        <div class="interp-head-left">
          <span class="interp-pos-tag">${idx + 1}. ${escapeHtml(pos.split('(')[0].trim())}</span>
          <div class="interp-card-title">
            <span class="interp-emoji">${card.emoji}</span>
            <span class="interp-card-name">${escapeHtml(card.name)}</span>
            <span class="interp-card-num">(${escapeHtml(card.num)})</span>
          </div>
        </div>
        <div class="interp-head-right">
          <span class="card-orient-pill ${reversed ? 'rev' : ''}">${isInterpLocked ? '🔒 PRO' : reversed ? '🔄 Перевёрнутая' : '⬆️ Прямая'}</span>
        </div>
      </div>

      <div class="interp-preview-line${isInterpLocked ? ' paywall-blur-content' : ''}">
        <span class="preview-lead">${escapeHtml(lead)}:</span> <strong>${escapeHtml(firstKw)}</strong> — ${escapeHtml(meaning.split('.')[0])}.
      </div>

      ${isInterpLocked ? '' : `
        <div class="tarot-spoiler-wrap">
          <button type="button" class="tarot-spoiler-btn ${autoExpanded ? 'is-expanded' : ''}" aria-expanded="${autoExpanded ? 'true' : 'false'}" data-card-spoiler>
            <span>📖 ${autoExpanded ? 'Свернуть подробности' : 'Подробная трактовка и совет'}</span>
            <span class="tarot-spoiler-arrow">▾</span>
          </button>
          <div class="tarot-spoiler-panel ${autoExpanded ? 'is-open' : ''}">
            <div class="reading-micro-block">📖 <strong>Архетип и контекст:</strong> ${escapeHtml(card.story)}</div>
            ${
              reversed
                ? `<div class="reading-micro-block" style="border-left-color:#f43f5e;">⚠️ <strong>Теневой аспект:</strong> энергия аркана перевёрнута — проявляется скрыто или требует трезвого пересмотра.</div>`
                : ''
            }
            <div class="reading-micro-block" style="border-left-color:#34d399;">🎯 <strong>Практический совет:</strong> ${escapeHtml(card.advice)}</div>
          </div>
        </div>
      `}
    `;

    const toggleCardSpoiler = () => {
      sound.playTap();
      if (isInterpLocked) {
        haptic('warning');
        showToast('⚡ Полное значение 3+ карты открывается в PRO');
        navigateTo('plans');
        return;
      }
      haptic('selection');
      const opened = item.classList.toggle('is-open');
      const spoilerBtn = item.querySelector('[data-card-spoiler]');
      const spoilerPanel = item.querySelector('.tarot-spoiler-panel');
      if (spoilerBtn) {
        spoilerBtn.classList.toggle('is-expanded', opened);
        spoilerBtn.setAttribute('aria-expanded', opened ? 'true' : 'false');
        const labelSpan = spoilerBtn.querySelector('span:first-child');
        if (labelSpan) labelSpan.textContent = opened ? '📖 Свернуть подробности' : '📖 Подробная трактовка и совет';
      }
      spoilerPanel?.classList.toggle('is-open', opened);
      item.querySelector('.interp-head')?.setAttribute('aria-expanded', opened ? 'true' : 'false');
    };

    item.querySelector('.interp-head')?.addEventListener('click', toggleCardSpoiler);
    item.querySelector('[data-card-spoiler]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleCardSpoiler();
    });

    list.appendChild(item);
  });

  // Favorite reading toggle button (#btn-fav-reading)
  const favBtn = document.getElementById('btn-fav-reading');
  if (favBtn) {
    const syncFavBtn = () => {
      favBtn.textContent = reading.isFavorite ? '★' : '☆';
      favBtn.classList.toggle('is-fav', Boolean(reading.isFavorite));
      favBtn.setAttribute('aria-pressed', reading.isFavorite ? 'true' : 'false');
    };
    syncFavBtn();
    favBtn.onclick = async () => {
      reading.isFavorite = !reading.isFavorite;
      syncFavBtn();
      sound.playTap();
      haptic(reading.isFavorite ? 'success' : 'light');
      const sItem = Array.isArray(state.serverHistory)
        ? state.serverHistory.find((r) => String(r.id) === String(reading.id))
        : null;
      if (sItem) sItem.isFavorite = reading.isFavorite;
      try {
        const raw = JSON.parse(localStorage.getItem('klim_tarot_history') || '[]');
        const loc = raw.find((r) => String(r.id) === String(reading.id));
        if (loc) {
          loc.isFavorite = reading.isFavorite;
          localStorage.setItem('klim_tarot_history', JSON.stringify(raw));
        }
      } catch (_) {}
      try {
        await api.apiUpdateHistoryNote(reading.id, reading.outcome || '', reading.note || '', reading.isFavorite);
      } catch (_) {}
      if (typeof renderHistory === 'function') renderHistory();
      showToast(reading.isFavorite ? '⭐ Сохранено в Избранное' : 'Убрано из Избранного');
    };
  }

  // AI Follow-up Chat under reading (#reading-followup-box) & Bottom Scroll Funnel Observer
  renderFollowupChat(reading);
  observeReadingScrollEnd(reading);

  document.getElementById('btn-share-label').textContent = reading.friendName
    ? `Переслать тизер для ${reading.friendName}`
    : 'Поделиться раскладом';
}

function openFollowupSquareModal(reading, questionText, answerText, remainingCount) {
  const modal = document.getElementById('followup-square-modal');
  if (!modal) return;
  const spEl = document.getElementById('followup-modal-spread');
  const cardsEl = document.getElementById('followup-modal-cards');
  const qEl = document.getElementById('followup-modal-question');
  const aEl = document.getElementById('followup-modal-answer');
  const remEl = document.getElementById('followup-modal-rem');

  if (spEl) spEl.textContent = `✦ ${reading?.spreadName || 'РАСКЛАД ТАРО'}`;
  if (cardsEl) {
    const chips = (reading?.drawn || []).map((d, idx) => {
      const c = d.card || {};
      const pos = (reading?.positions?.[idx] || `Карта ${idx + 1}`).split('(')[0].trim();
      return `<span class="followup-sq-chip">${idx + 1}. ${escapeHtml(pos)}: ${escapeHtml(c.name || '')}${d.reversed ? ' 🔄' : ''}</span>`;
    });
    cardsEl.innerHTML = chips.join('');
  }
  if (qEl) qEl.textContent = `❓ ${questionText || ''}`;
  if (aEl) aEl.textContent = answerText || '';
  if (remEl) remEl.textContent = `Осталось уточнений: ${Math.max(0, Number(remainingCount ?? 0))} / 3`;

  modal.classList.remove('hidden');
}

function closeFollowupSquareModal() {
  document.getElementById('followup-square-modal')?.classList.add('hidden');
}

function renderFollowupChat(reading) {
  const box = document.getElementById('reading-followup-box');
  if (!box) return;
  if (!reading || reading.isDaily || !reading.drawn?.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const proActive = hasProAccess();
  const limit = 3;
  const followups = Array.isArray(reading.followups) ? reading.followups : [];
  const remaining = Math.max(0, limit - followups.length);

  const remPill = document.getElementById('followup-rem-pill');
  const msgList = document.getElementById('followup-msg-list');
  const form = document.getElementById('followup-form');
  const input = document.getElementById('followup-input');
  const sendBtn = document.getElementById('btn-followup-send');
  const lockOverlay = document.getElementById('followup-locked-overlay');
  const unlockBtn = document.getElementById('btn-followup-unlock');

  if (remPill) remPill.textContent = proActive ? `Осталось: ${remaining} / ${limit}` : 'PRO · 3 вопроса';
  if (lockOverlay) lockOverlay.classList.toggle('hidden', proActive);
  if (form) form.classList.toggle('hidden', !proActive || remaining <= 0);

  if (unlockBtn) {
    unlockBtn.onclick = () => {
      haptic('medium');
      trackFunnelStep('paywall_opened', 'followup_lock');
      if (typeof openCheckoutSheet === 'function') openCheckoutSheet('trial');
      else navigateTo('plans');
    };
  }

  if (msgList) {
    msgList.innerHTML = followups.map((it, idx) => {
      const fq = it.question || it.q || '';
      const fa = it.answer || it.a || '';
      return `
      <div class="followup-msg-pair" data-fq-idx="${idx}" title="Открыть в окне">
        <div class="followup-q">❓ ${escapeHtml(fq)}</div>
        <div class="followup-a">🔮 ${escapeHtml(fa)}</div>
      </div>`;
    }).join('') + (proActive && remaining === 0 ? '<div class="followup-done-note">Лимит 3 уточняющих вопроса для этого расклада использован.</div>' : '');

    msgList.querySelectorAll('[data-fq-idx]').forEach((el) => {
      el.style.cursor = 'pointer';
      el.addEventListener('click', () => {
        const it = followups[Number(el.dataset.fqIdx)];
        if (it) {
          haptic('selection');
          openFollowupSquareModal(reading, it.question || it.q || '', it.answer || it.a || '', remaining);
        }
      });
    });
  }

  if (proActive && sendBtn && input) {
    const submitFollowup = async () => {
      const q = (input.value || '').trim();
      if (!q || sendBtn.disabled) return;
      haptic('selection');
      sendBtn.disabled = true;
      sendBtn.textContent = 'Думаю…';

      const primarySyn = (reading.synthesis && typeof reading.synthesis === 'object' && reading.synthesis.intro)
        ? reading.synthesis
        : buildSynthesis(reading.spreadName, reading.positions, reading.drawn, reading.question || '');

      const fullContextPayload = {
        readingId: reading.id || 0,
        spreadName: reading.spreadName || '',
        positions: Array.isArray(reading.positions) ? reading.positions : [],
        cards: (reading.drawn || []).map((d, idx) => ({
          position: (reading.positions && reading.positions[idx]) ? reading.positions[idx] : `Позиция ${idx + 1}`,
          reversed: Boolean(d.reversed),
          card: {
            id: d.card?.id || '',
            name: d.card?.name || '',
            upright: d.card?.upright || '',
            reversed: d.card?.reversed || '',
          },
        })),
        originalQuestion: reading.question || '',
        primarySynthesis: primarySyn,
        question: q,
      };

      try {
        trackFunnelStep('followup_asked', reading.spreadKey || 'reading');
        const res = await api.apiAskReadingFollowup(fullContextPayload);
        if (res && res.answer) {
          reading.followups = Array.isArray(res.followups)
            ? res.followups
            : [...followups, { question: q, answer: res.answer }];
          input.value = '';
          const sItem = Array.isArray(state.serverHistory)
            ? state.serverHistory.find((r) => String(r.id) === String(reading.id))
            : null;
          if (sItem) sItem.followups = reading.followups;
          haptic('success');
          const remLeft = typeof res.remaining === 'number' ? res.remaining : Math.max(0, limit - reading.followups.length);
          renderFollowupChat(reading);
          openFollowupSquareModal(reading, q, res.answer, remLeft);
        }
      } catch (err) {
        haptic('error');
        showToast(err?.message || 'Не удалось получить уточнение');
      } finally {
        sendBtn.disabled = false;
        sendBtn.textContent = 'Спросить ✦';
      }
    };
    sendBtn.onclick = submitFollowup;
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitFollowup();
      }
    };
  }
}

function updateProModeUI() {
  const btn = document.getElementById('btn-pro-toggle');
  if (btn) {
    btn.classList.toggle('is-active', state.isProMode);
    btn.setAttribute('aria-pressed', state.isProMode ? 'true' : 'false');
  }
  const heroBtn = document.getElementById('btn-hero-pro-toggle');
  if (heroBtn) {
    heroBtn.classList.toggle('is-active', state.isProMode);
  }
  document.body.classList.toggle('is-pro-mode', state.isProMode);

  const customBadge = document.getElementById('custom-topic-badge');
  if (customBadge) {
    customBadge.textContent = state.isProMode ? '⚡ PRO · СВОЯ ТЕМА (АКТИВНА)' : '⚡ PRO · СВОЯ ТЕМА';
  }

  const tuner = document.getElementById('pro-draw-tuner');
  if (tuner) {
    tuner.classList.toggle('hidden', !state.isProMode);
  }

  const proResult = document.getElementById('pro-analysis-container');
  if (proResult && state.lastReading) {
    proResult.classList.toggle('hidden', !state.isProMode);
    if (state.isProMode) renderProResultMatrix(state.lastReading);
  }
  applyDeckStyle(state.deckStyle, false);
  renderTripwireBanner();
}

function updateProDaysUI() {
  const days = getRemainingProDays();
  const hasPro = (days > 0 || days === Infinity);
  state.isProMode = hasPro && (localStorage.getItem('klim_tarot_pro_mode') !== 'false');

  const topbarChip = document.getElementById('topbar-pro-days');
  const heroChip = document.getElementById('hero-pro-days');
  const daysText = days === Infinity ? '👑' : pluralizeDays(days);

  if (topbarChip) {
    topbarChip.textContent = daysText;
    topbarChip.classList.toggle('hidden', !hasPro);
  }
  if (heroChip) {
    heroChip.textContent = daysText;
    heroChip.classList.toggle('hidden', !hasPro);
  }

  // Profile Top Card VIP Box
  const profileVipTag = document.getElementById('profile-vip-tag');
  const profileVipDays = document.getElementById('profile-vip-days');
  const profileVipCountdown = document.getElementById('profile-vip-countdown');
  const profileExtendBtn = document.getElementById('btn-profile-vip-extend');

  if (profileVipTag && profileVipDays) {
    if (days === Infinity) {
      profileVipTag.textContent = '👑 VIP НАВСЕГДА';
      profileVipTag.className = 'profile-vip-tag';
      profileVipDays.textContent = 'Бессрочно';
      if (profileVipCountdown) profileVipCountdown.classList.add('hidden');
      if (profileExtendBtn) profileExtendBtn.classList.add('hidden');
    } else if (days > 0) {
      profileVipTag.textContent = '⚡ PRO ДОСТУП';
      profileVipTag.className = 'profile-vip-tag';
      profileVipDays.textContent = `Осталось: ${pluralizeDays(days)}`;
      const remMs = state.proExpiresAt > Date.now() ? (state.proExpiresAt - Date.now()) : 0;
      if (profileVipCountdown) {
        if (remMs > 0) {
          profileVipCountdown.textContent = `⏳ ${formatProCountdownText(remMs)}`;
          profileVipCountdown.classList.remove('hidden');
        } else {
          profileVipCountdown.classList.add('hidden');
        }
      }
      if (profileExtendBtn) {
        profileExtendBtn.textContent = '+ Продлить';
        profileExtendBtn.classList.remove('hidden');
      }
    } else {
      profileVipTag.textContent = 'Базовый доступ';
      profileVipTag.className = 'profile-vip-tag inactive';
      profileVipDays.textContent = '0 дней PRO';
      if (profileVipCountdown) profileVipCountdown.classList.add('hidden');
      if (profileExtendBtn) {
        profileExtendBtn.textContent = '⚡ Получить PRO';
        profileExtendBtn.classList.remove('hidden');
      }
    }
  }

  // Profile Stats Grid - PRO Days & exact expiration label
  const statPro = document.getElementById('profile-stat-pro-days');
  const statProExp = document.getElementById('profile-stat-pro-exp');
  if (statPro) {
    if (days === Infinity) statPro.textContent = '👑 VIP';
    else if (days > 0) statPro.textContent = pluralizeDays(days);
    else statPro.textContent = 'Free';
  }
  if (statProExp) {
    if (days === Infinity) statProExp.textContent = 'Бессрочно';
    else if (days > 0 && state.proExpiresLabel) statProExp.textContent = `до ${state.proExpiresLabel}`;
    else if (days > 0) statProExp.textContent = 'Активный PRO';
    else statProExp.textContent = 'Статус PRO';
  }

  // Invite view stats
  const statRef = document.getElementById('stat-user-referrals');
  const statBonus = document.getElementById('stat-user-bonus-days');
  const statInvitePro = document.getElementById('stat-user-pro-days');

  if (statRef) statRef.textContent = String(state.referralCount || 0);
  if (statBonus) statBonus.textContent = `+${pluralizeDays(state.referralBonusDays || 0)}`;
  if (statInvitePro) statInvitePro.textContent = days === Infinity ? '👑 Навсегда' : pluralizeDays(days);

  updateProModeUI();
}

function renderProResultMatrix(reading, perms = null) {
  const container = document.getElementById('pro-analysis-container');
  if (!container || !reading || !reading.drawn) return;
  container.classList.remove('hidden');

  const allowEl = perms ? perms.showElements : true;
  const allowShadow = perms ? perms.showShadow : true;
  container.querySelector('.pro-card-elements')?.classList.toggle('hidden', !allowEl);
  container.querySelector('.pro-card-quint')?.classList.toggle('hidden', !allowEl);
  container.querySelector('.pro-card-shadow')?.classList.toggle('hidden', !allowShadow);
  container.querySelector('.pro-card-client')?.classList.toggle('hidden', !allowEl && !allowShadow);

  // 1. Стихийный баланс (Золотая Заря)
  let fire = 0, water = 0, air = 0, earth = 0, spirit = 0;
  reading.drawn.forEach(({ card }) => {
    if (MAJOR_IDS.has(card.id)) spirit++;
    else if (card.suit === 'wands') fire++;
    else if (card.suit === 'cups') water++;
    else if (card.suit === 'swords') air++;
    else if (card.suit === 'pentacles') earth++;
  });
  const total = reading.drawn.length || 1;
  const pFire = Math.round((fire / total) * 100);
  const pWater = Math.round((water / total) * 100);
  const pAir = Math.round((air / total) * 100);
  const pEarth = Math.round((earth / total) * 100);
  const pSpirit = Math.round((spirit / total) * 100);

  const barEl = document.getElementById('pro-elements-bar');
  if (barEl) {
    barEl.innerHTML = `
      <div class="elem-seg elem-seg-fire" style="width:${pFire}%" title="Огонь: ${pFire}%"></div>
      <div class="elem-seg elem-seg-water" style="width:${pWater}%" title="Вода: ${pWater}%"></div>
      <div class="elem-seg elem-seg-air" style="width:${pAir}%" title="Воздух: ${pAir}%"></div>
      <div class="elem-seg elem-seg-earth" style="width:${pEarth}%" title="Земля: ${pEarth}%"></div>
      <div class="elem-seg elem-seg-spirit" style="width:${pSpirit}%" title="Дух (СА): ${pSpirit}%"></div>
    `;
  }

  // Диагноз взаимодействия стихий
  let diag = '';
  if (spirit >= Math.ceil(total * 0.5)) {
    diag = `👑 <strong>Высший кармический фон (${spirit}/${total} Старших Арканов):</strong> ситуация выходит за рамки бытовых решений. Здесь действуют судьбоносные силы и архетипический урок.`;
  } else if (fire > 0 && air > 0 && water === 0) {
    diag = `🔥💨 <strong>Синергия Огня и Воздуха (${pFire}% Огонь, ${pAir}% Воздух):</strong> активная мысль мгновенно переходит в действие. Высокий энтузиазм и решительность, но полное отсутствие Воды предупреждает: не забывайте об искренности и чувствах близких.`;
  } else if (water > 0 && earth > 0 && fire === 0) {
    diag = `💧🌱 <strong>Питательный союз Воды и Земли (${pWater}% Вода, ${pEarth}% Земля):</strong> эмоциональная стабильность, надёжная забота и материальное укрепление союза или проекта.`;
  } else if (fire > 0 && water > 0) {
    diag = `🔥💧 <strong>Кипение стихий (Огонь + Вода):</strong> столкновение страстного порыва и глубоких переживаний. Профессиональный совет: избегайте поспешных решений на пике эмоций.`;
  } else if (air > 0 && earth > 0) {
    diag = `💨🌱 <strong>Воздух и Земля (${pAir}% Воздух, ${pEarth}% Земля):</strong> структурированный аналитический расчёт, приземление идей в чёткие сроки и цифры.`;
  } else {
    diag = `⚖️ <strong>Гармоничный поли-стихийный баланс:</strong> все сферы человеческой жизни (воля, чувства, мысли и материя) задействованы в разрешении ситуации.`;
  }

  const diagEl = document.getElementById('pro-elements-diagnosis');
  if (diagEl) {
    diagEl.innerHTML = `
      <div class="pro-elements-legend">
        <span class="legend-item"><span class="legend-dot" style="background:#ef4444"></span>Огонь: ${fire} (${pFire}%)</span>
        <span class="legend-item"><span class="legend-dot" style="background:#06b6d4"></span>Вода: ${water} (${pWater}%)</span>
        <span class="legend-item"><span class="legend-dot" style="background:#a855f7"></span>Воздух: ${air} (${pAir}%)</span>
        <span class="legend-item"><span class="legend-dot" style="background:#10b981"></span>Земля: ${earth} (${pEarth}%)</span>
        <span class="legend-item"><span class="legend-dot" style="background:#fde047"></span>Дух (СА): ${spirit} (${pSpirit}%)</span>
      </div>
      <div>${diag}</div>
    `;
  }

  // 2. Дно колоды (Shadow card)
  const drawnIds = new Set(reading.drawn.map(d => d.card.id));
  const availableShadows = ALL_CARDS.filter(c => !drawnIds.has(c.id));
  const seed = reading.drawn.reduce((acc, d) => acc + (d.card.id.length * 11) + (d.reversed ? 3 : 1), 7);
  const shadowCard = availableShadows[seed % availableShadows.length] || ALL_CARDS[0];

  const shadowEl = document.getElementById('pro-shadow-content');
  if (shadowEl) {
    shadowEl.innerHTML = `
      <img src="${escapeHtml(shadowCard.img || '')}" alt="${escapeHtml(shadowCard.name)}" class="pro-thumb-img" />
      <div class="pro-shadow-info">
        <div class="pro-shadow-name">${shadowCard.emoji} ${escapeHtml(shadowCard.name)} (${escapeHtml(shadowCard.num)})</div>
        <div class="pro-shadow-desc"><strong>Бессознательный импульс ситуации:</strong> ${escapeHtml(shadowCard.upright)}</div>
        <div style="font-size:11px;color:#facc15;margin-top:2px;">Мастер видит здесь скрытый мотив, который остаётся «за кадром» сознания кверента.</div>
      </div>
    `;
  }

  // 2.5 Глубокий Теневой аспект (PRO: где человек сливает энергию или обманывает себя)
  const shadowAspectBox = document.getElementById('pro-shadow-aspect-box');
  const shadowAspectText = document.getElementById('pro-shadow-aspect-text');
  if (shadowAspectBox && shadowAspectText) {
    const revCards = reading.drawn.filter((d) => d.reversed);
    const serverShadowAspect = reading.extras?.shadowAspect;
    const fallbackShadowAspect = revCards.length > 0
      ? `Слив энергии и самообман идут через перевёрнутый аркан «${revCards[0].card.name}»: человек избегает прямого решения и надеется, что ситуация разрешится сама (${revCards[0].card.reversed.split('.')[0]}).`
      : `Скрытая утечка ресурса через фоновую карту «${shadowCard.name}»: чрезмерные ожидания от внешнего контроля тормозят ваш собственный шаг (${shadowCard.advice}).`;
    let aspectText = serverShadowAspect || fallbackShadowAspect;
    if (state.proTone === 'deep') {
      aspectText += ` Глубокий фокус: отследите, какую именно выгоду или защиту даёт вам избегание в связке с «${shadowCard.name}».`;
    }
    if (allowShadow && aspectText) {
      shadowAspectBox.classList.remove('hidden');
      shadowAspectText.textContent = aspectText;
    } else {
      shadowAspectBox.classList.add('hidden');
    }
  }

  // 3. Квинтэссенция (Quintessence)
  let numSum = 0;
  const romans = { '0':0, 'I':1, 'II':2, 'III':3, 'IV':4, 'V':5, 'VI':6, 'VII':7, 'VIII':8, 'IX':9, 'X':10, 'XI':11, 'XII':12, 'XIII':13, 'XIV':14, 'XV':15, 'XVI':16, 'XVII':17, 'XVIII':18, 'XIX':19, 'XX':20, 'XXI':21 };
  reading.drawn.forEach(({ card }) => {
    if (MAJOR_IDS.has(card.id)) {
      const parsed = parseInt(card.num, 10);
      if (!isNaN(parsed)) numSum += parsed;
      else numSum += (romans[card.num] !== undefined ? romans[card.num] : 1);
    } else {
      const match = (card.num || '').match(/\d+/);
      if (match) numSum += parseInt(match[0], 10);
      else numSum += 5;
    }
  });

  let quintNum = numSum;
  while (quintNum > 22) {
    quintNum = String(quintNum).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  }
  if (quintNum === 0 || quintNum > 22) quintNum = 22;

  const majorList = ALL_CARDS.filter(c => MAJOR_IDS.has(c.id));
  const quintCard = majorList[(quintNum - 1) % majorList.length];

  const quintEl = document.getElementById('pro-quint-content');
  if (quintEl) {
    quintEl.innerHTML = `
      <img src="${escapeHtml(quintCard.img || '')}" alt="${escapeHtml(quintCard.name)}" class="pro-thumb-img" />
      <div class="pro-quint-info">
        <div class="pro-quint-name">${quintCard.emoji} ${escapeHtml(quintCard.name)} (Числовой код: ${numSum} → ${quintNum})</div>
        <div class="pro-quint-desc"><strong>Высший духовный урок расклада:</strong> ${escapeHtml(quintCard.advice)}</div>
        <div style="font-size:11px;color:#fde047;margin-top:2px;">Связующий мета-аркан, показывающий вектор развития всей ситуации.</div>
      </div>
    `;
  }

  // 4. Кнопки «+ Доп» под каждой картой в подробном толковании
  const listItems = document.querySelectorAll('#interpretations-list .interp-card');
  listItems.forEach((item, idx) => {
    if (item.querySelector('.btn-pro-clarifier') || item.querySelector('.pro-clarifier-result')) return;
    const btnClarifier = document.createElement('button');
    btnClarifier.type = 'button';
    btnClarifier.className = 'btn-pro-clarifier';
    btnClarifier.innerHTML = '<span>✦ Вытянуть доп (уточнение)</span>';
    btnClarifier.addEventListener('click', () => {
      sound.playCardPick(idx);
      haptic('medium');
      const unused = ALL_CARDS.filter(c => !drawnIds.has(c.id));
      const dopCard = unused[Math.floor(Math.random() * unused.length)] || ALL_CARDS[0];
      const dopRev = Math.random() < 0.35;
      const dopMeaning = dopRev ? dopCard.reversed : dopCard.upright;
      const resEl = document.createElement('div');
      resEl.className = 'pro-clarifier-result';
      resEl.innerHTML = `
        🔍 <strong>Уточняющий доп:</strong> ${dopCard.emoji} <strong>${escapeHtml(dopCard.name)}</strong> (${dopRev ? 'перевёрнутая' : 'прямая'})<br>
        <em>«${escapeHtml(dopMeaning)}»</em>
      `;
      btnClarifier.replaceWith(resEl);
      showToast(`✦ Доп вытянут: ${dopCard.name}`);
    });
    item.appendChild(btnClarifier);
  });

  // 5. Карточка кверента & Экспорт отчёта
  const exportBtn = document.getElementById('btn-pro-export-client');
  if (exportBtn) {
    exportBtn.onclick = () => {
      const notes = (document.getElementById('pro-client-notes')?.value || '').trim();
      const reportLines = [
        `🔮 ЭКСПЕРТНЫЙ ПРОТОКОЛ ТАРО-СЕССИИ`,
        `Расклад: «${reading.spreadName}»`,
      ];
      if (reading.question) reportLines.push(`Вопрос кверента: «${reading.question}»`);
      reportLines.push(``);
      reportLines.push(`🎴 ВЫПАВШИЕ АРКАНЫ:`);
      reading.drawn.forEach(({ card, reversed }, i) => {
        const pos = reading.positions[i] || `Позиция ${i + 1}`;
        reportLines.push(`${i + 1}. ${pos}: ${card.emoji} ${card.name} [${reversed ? '🔄 перевёрнутая' : '⬆️ прямая'}]`);
        reportLines.push(`   → ${reversed ? card.reversed : card.upright}`);
      });
      reportLines.push(``);
      reportLines.push(`⚖️ СТИХИЙНЫЙ БАЛАНС: Огонь ${pFire}% | Вода ${pWater}% | Воздух ${pAir}% | Земля ${pEarth}% | СА ${pSpirit}%`);
      reportLines.push(`🌑 ДНО КОЛОДЫ (ТЕНЬ): ${shadowCard.emoji} ${shadowCard.name} — ${shadowCard.upright.split(',')[0]}`);
      reportLines.push(`🔢 КВИНТЭССЕНЦИЯ: ${quintCard.emoji} ${quintCard.name} — ${quintCard.advice}`);
      if (notes) {
        reportLines.push(``);
        reportLines.push(`📝 ЗАМЕТКИ МАСТЕРА:`);
        reportLines.push(notes);
      }
      reportLines.push(``);
      reportLines.push(`✦ Консультация проведена в KLIM TAROT PRO`);

      const fullReport = reportLines.join('\n');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(fullReport).then(() => {
          haptic('success');
          showToast('✦ Экспертный отчёт скопирован в буфер обмена!');
        }).catch(() => {
          showToast('✦ Текст отчёта подготовлен!');
        });
      } else {
        showToast('✦ Текст отчёта подготовлен!');
      }
    };
  }
}

function formatReadingAsPlainText(reading) {
  const syn = reading.synthesis || buildSynthesis(reading.spreadName, reading.positions, reading.drawn);
  const uid = getTelegramUserId();
  const refParam = uid ? `?start=ref_${uid}` : '';
  const botLink = `https://t.me/MysticalTarotKlimBot${refParam}`;
  const lines = [];
  if (reading.friendName) {
    const first = reading.drawn?.[0];
    lines.push(`🎁 Персональный расклад Таро для ${reading.friendName}`);
    lines.push(`✨ ${reading.spreadName}`);
    if (reading.question) lines.push(`❓ Ситуация: ${reading.question}`);
    if (first?.card) {
      lines.push('');
      lines.push(`1. ${reading.positions?.[0] || 'Ключевая карта'}: ${first.card.emoji || '🃏'} ${first.card.name} (${first.reversed ? 'перевёрнутая' : 'прямая'})`);
    }
    lines.push('');
    lines.push('🔒 Истинные мотивы, оставшиеся карты и прямой совет скрыты в Mini App.');
    lines.push(`👉 Открыть полный разбор и совет карт: ${botLink}`);
    return lines.join('\n');
  }
  lines.push(`✨ ${reading.spreadName}`);
  if (reading.question) lines.push(`❓ Вопрос: ${reading.question}`);
  lines.push('');
  reading.drawn.forEach(({ card, reversed }, idx) => {
    const pos = reading.positions[idx] || `Карта ${idx + 1}`;
    lines.push(`${idx + 1}. ${pos}: ${card.emoji} ${card.name} (${reversed ? 'перевёрнутая' : 'прямая'})`);
  });
  lines.push('');
  if (syn?.keyAdvice && !reading.paywallLocked) {
    lines.push(`🔮 Итог: ${syn.keyAdvice}`);
  } else if (reading.paywallLocked) {
    lines.push(`🔒 Полный итог и трезвый разбор открываются в PRO: ${botLink}`);
  }
  return lines.join('\n');
}

/* ── YES / NO ORACLE ─────────────────────────────────────────── */

function resetOracleStage() {
  state.oracleFlipped = false;
  document.getElementById('oracle-card-3d').classList.remove('flipped');
  document.getElementById('oracle-verdict-panel').classList.add('hidden');
}

function triggerOracle() {
  if (state.oracleFlipped && state.currentOracleCard) {
    sound.playTap();
    openCardModal(state.currentOracleCard, state.currentOracleReversed);
    return;
  }
  revealOracleCard();
}

async function revealOracleCard() {
  if (state.oracleBusy) return;
  state.oracleBusy = true;
  const question = document.getElementById('oracle-question-input')?.value?.trim() || '';

  let card = null;
  let reversed = false;
  let serverVerdict = null;
  let readingId = 0;

  try {
    const apiRes = await api.apiAskOracle({ question });
    if (apiRes && apiRes.card) {
      card = apiRes.card;
      reversed = Boolean(apiRes.reversed);
      serverVerdict = apiRes.verdict || null;
      readingId = apiRes.readingId || 0;
      if (apiRes.cooldownsMs) {
        Object.entries(apiRes.cooldownsMs).forEach(([k, ms]) => {
          state.cooldownUntil[k] = Date.now() + Number(ms || 0);
        });
      }
    }
  } catch (err) {
    if (err?.status === 429 && err?.data?.status === 'cooldown') {
      state.oracleBusy = false;
      const remMs = Number(err.data.remainingMs || 60000);
      state.cooldownUntil.oracle = Date.now() + remMs;
      showCooldownModal('oracle', remMs);
      return;
    }
  } finally {
    state.oracleBusy = false;
  }

  if (!card) {
    const local = drawRandomCards(1)[0];
    card = local.card;
    reversed = local.reversed;
  }

  state.currentOracleCard = card;
  state.currentOracleReversed = reversed;
  let weight = card.yes_weight || 0;
  if (reversed) weight = -weight;

  // Wait briefly for local WebP decode so the card never flips blank
  const pre = preloadCardImage(card);
  if (pre && pre.decode) {
    await Promise.race([
      pre.decode().catch(() => {}),
      new Promise((r) => setTimeout(r, 180)),
    ]);
  }

  const verdict = serverVerdict?.verdict || (weight > 0 ? 'ДА' : weight < 0 ? 'НЕТ' : 'ВОЗМОЖНО');
  const verdictClass = serverVerdict?.verdictClass || (weight > 0 ? 'verdict-yes' : weight < 0 ? 'verdict-no' : 'verdict-maybe');
  const energyNote = serverVerdict?.energy || (
    weight > 0
      ? 'Перевес в пользу «ДА», но результат требует проверки деталей и расчёта.'
      : weight < 0
      ? 'Перевес в пользу «НЕТ»: при текущих вводных риск потерь или тупика слишком высок.'
      : 'Исход не предопределён — всё решит ваш следующий конкретный шаг.'
  );

  saveReadingToHistory({
    id: readingId || Date.now(),
    spreadKey: 'oracle',
    spreadName: 'Оракул Да / Нет',
    question,
    cards: [{ id: card.id, reversed }],
    synthesis: { verdict, energy: energyNote },
  });

  const front = document.getElementById('oracle-front');
  front.innerHTML = `
    <div class="tarot-art-frame" style="border-radius:14px;">
      <span class="oracle-verdict-badge ${verdictClass}">${verdict}</span>
      <img src="${escapeHtml(card.img || '')}" alt="${escapeHtml(card.name)}" class="tarot-art-img ${reversed ? 'is-reversed' : ''}" />
      <div class="tarot-foil-glare"></div>
      <div class="tarot-caption-bar" style="padding:24px 10px 10px;">
        <div class="card-face-name" style="font-size:21px;">${escapeHtml(card.name)}</div>
        <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${reversed ? '🔄 Перевёрнутая' : '⬆️ Прямая'}</div>
      </div>
    </div>
  `;

  state.oracleFlipped = true;
  const stageEl = document.getElementById('oracle-card-3d');
  stageEl.classList.add('flipped');
  spawnSparkles(stageEl, 14);
  sound.playOracleReveal(weight);
  haptic(weight > 0 ? 'success' : weight < 0 ? 'warning' : 'medium');

  const panel = document.getElementById('oracle-verdict-panel');
  panel.innerHTML = `
    ${question ? `<div class="result-question-quote" style="margin:0 0 12px;">«${escapeHtml(question)}»</div>` : ''}
    <p style="margin:0 0 10px;font-weight:600;color:var(--gold-soft);">${escapeHtml(energyNote)}</p>
    <p class="interp-story">📖 ${escapeHtml(card.story)}</p>
    <p class="interp-meaning">💡 ${escapeHtml(reversed ? card.reversed : card.upright)}</p>
    <div class="interp-advice">🎯 Совет: ${escapeHtml(card.advice)}</div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px;">
      <button class="btn-glass-secondary" id="btn-share-oracle">Поделиться 💌</button>
      <button class="btn-glass-secondary" id="btn-oracle-again">Ещё вопрос 🔄</button>
    </div>
  `;
  panel.classList.remove('hidden');
  document.getElementById('btn-share-oracle').addEventListener('click', () => {
    const qLine = question ? `❓ Вопрос: «${question}»\n` : '';
    const txt =
      `🔮 Оракул Да/Нет — ответ: ${verdict}\n` +
      qLine +
      `🃏 Аркан: ${card.emoji} ${card.name} (${reversed ? 'перевёрнутая' : 'прямая'})\n` +
      `🎯 Совет: ${card.advice}`;
    shareContentWithPromo(
      txt,
      '✨ Задай свой вопрос Оракулу бесплатно — гадания тут 👇\n🔮 KLIM TAROT · @MysticalTarotKlimBot'
    );
  });
  document.getElementById('btn-oracle-again').addEventListener('click', () => {
    resetOracleStage();
    sound.playTap();
  });

  saveReadingToHistory({
    spreadKey: 'oracle_yesno',
    spreadName: `Да / Нет → ${verdict}`,
    friendName: null,
    question,
    cards: [{ id: card.id, reversed }],
  });
}

/* ── 78-CARD DICTIONARY ──────────────────────────────────────── */

const SUIT_TABS = [
  {
    key: 'all',
    name: 'Все (78)',
    svg: '<svg class="suit-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="5" y="3" width="11" height="16" rx="2"/><path d="M16 7h2a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-1"/></svg>',
  },
  {
    key: 'major',
    name: 'Старшие',
    svg: '<svg class="suit-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4L12 2z" stroke-linejoin="round"/></svg>',
  },
  {
    key: 'wands',
    name: 'Жезлы',
    svg: '<svg class="suit-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 19L19 5M14 5l5 0 0 5M9 11l4 4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  {
    key: 'cups',
    name: 'Кубки',
    svg: '<svg class="suit-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 4h12v4a6 6 0 0 1-12 0V4zM12 14v6M8 20h8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  {
    key: 'swords',
    name: 'Мечи',
    svg: '<svg class="suit-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v14M8 13h8M10 20h4M12 17v3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  {
    key: 'pentacles',
    name: 'Пентакли',
    svg: '<svg class="suit-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="M12 5.5l2.1 6.2 5.4.1-4.3 3.3 1.6 5.4-4.8-3.3-4.8 3.3 1.6-5.4-4.3-3.3 5.4-.1L12 5.5z" stroke-linejoin="round"/></svg>',
  },
];

function renderDictTabs() {
  const container = document.getElementById('dict-suit-tabs');
  container.innerHTML = '';
  SUIT_TABS.forEach((tab) => {
    const btn = document.createElement('button');
    btn.className = `pill-tab ${state.activeSuit === tab.key ? 'active' : ''}`;
    btn.innerHTML = `${tab.svg}<span>${escapeHtml(tab.name)}</span>`;
    btn.addEventListener('click', () => {
      sound.playTap();
      state.activeSuit = tab.key;
      renderDictTabs();
      renderDictGrid();
    });
    container.appendChild(btn);
  });
}

function renderDictGrid() {
  const container = document.getElementById('dict-grid');
  const q = state.dictQuery.toLowerCase();
  const filtered = ALL_CARDS.filter((c) => {
    if (state.activeSuit !== 'all' && c.suit !== state.activeSuit) return false;
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.upright.toLowerCase().includes(q) ||
      c.reversed.toLowerCase().includes(q)
    );
  });

  container.innerHTML = '';
  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-state" style="grid-column:span 2;">Карты по запросу не найдены</div>`;
    return;
  }

  filtered.forEach((card) => {
    const btn = document.createElement('button');
    btn.className = 'dict-card dict-card-skeleton';
    btn.innerHTML = `
      <div class="dict-thumb-wrap">
        <img src="${escapeHtml(card.img || '')}" alt="${escapeHtml(card.name)}" class="dict-thumb-img" loading="lazy" />
      </div>
      <div class="dict-name">${escapeHtml(card.name)}</div>
    `;
    const _dImg = btn.querySelector('.dict-thumb-img');
    if (_dImg) {
      _dImg.addEventListener('load', () => btn.classList.remove('dict-card-skeleton'), { once: true });
      _dImg.addEventListener('error', () => btn.classList.remove('dict-card-skeleton'), { once: true });
    }
    btn.addEventListener('click', () => {
      sound.playTap();
      openCardModal(card, false);
    });
    container.appendChild(btn);
  });
}

function openCardModal(card, reversed = false) {
  const body = document.getElementById('modal-body');
  const isMajor = MAJOR_IDS.has(card.id);

  // Generate contextual interpretations from card data
  function contextFor(area) {
    const base = reversed ? card.reversed : card.upright;
    const keywords = base.split(',').map(s => s.trim()).filter(Boolean);
    const ctx = {
      love:     { icon: '❤️', label: 'В любви' },
      career:   { icon: '💼', label: 'В работе' },
      health:   { icon: '🌿', label: 'Здоровье' },
      spirit:   { icon: '✨', label: 'Духовный рост' },
    };
    const c = ctx[area];
    return { ...c, text: keywords.slice(0, 2).join(', ') || base.substring(0, 60) };
  }

  // Affirmation mantra based on card
  const mantras = {
    fool: 'Я открыт к новому — вселенная меня поддерживает',
    magician: 'У меня есть всё необходимое для действия прямо сейчас',
    high_priestess: 'Я доверяю своей интуиции и внутреннему голосу',
    empress: 'Я питаю и создаю изобилие в своей жизни',
    emperor: 'Я строю прочный фундамент с уверенностью',
    hierophant: 'Я нахожу мудрость в традиции и наставничестве',
    lovers: 'Я делаю выборы из любви и целостности',
    chariot: 'Я направляю свою волю к победе',
    strength: 'Моя истинная сила — в мягкости и выдержке',
    hermit: 'В тишине я нахожу путь',
    wheel: 'Я принимаю перемены как часть своего пути',
    justice: 'Я действую честно и получаю справедливый результат',
    hanged: 'Пауза открывает новый взгляд на ситуацию',
    death: 'Я отпускаю старое, давая место новому',
    temperance: 'Я нахожу баланс и поток в своей жизни',
    devil: 'Я осознаю ограничения и выбираю свободу',
    tower: 'Крах старого открывает путь к истинному',
    star: 'Я верю в свет впереди — надежда реальна',
    moon: 'Я принимаю неопределённость как часть пути',
    sun: 'Я сияю и дарю радость миру',
    judgement: 'Я слышу зов и поднимаюсь к своей высшей версии',
    world: 'Я завершаю цикл с благодарностью и мудростью',
  };
  const mantra = mantras[card.id] || (reversed
    ? 'Я принимаю теневую сторону как часть роста'
    : 'Я открыт посланию этой карты');

  const loveCtx = contextFor('love');
  const careerCtx = contextFor('career');
  const healthCtx = contextFor('health');
  const spiritCtx = contextFor('spirit');

  body.innerHTML = `
    <div class="modal-card-stage">
      <div class="modal-tarot-3d" id="modal-tarot-3d">
        <div class="tarot-art-frame" style="border-radius:11px;">
          <img src="${escapeHtml(card.img || '')}" alt="${escapeHtml(card.name)}" class="tarot-art-img ${reversed ? 'is-reversed' : ''}" />
          <div class="tarot-foil-glare"></div>
        </div>
      </div>
      <div class="modal-tilt-hint">Покрутите карту пальцем ✦ 3D-обзор</div>
      <h2 style="margin:10px 0 2px;font-family:var(--font-display);font-size:28px;">${escapeHtml(card.name)}</h2>
      <div style="font-size:12.5px;color:var(--gold);">
        ${isMajor ? `Старший Аркан ${escapeHtml(card.num)}` : `Масть · ${escapeHtml(card.suit === 'major' ? 'Старшие' : card.suit === 'cups' ? 'Кубки' : card.suit === 'wands' ? 'Жезлы' : card.suit === 'swords' ? 'Мечи' : 'Пентакли')}`}
        ${reversed ? ' · 🔄 Перевёрнутая' : ' · ↑ Прямая'}
      </div>
    </div>

    <div class="card-meaning-block upright">
      <div class="card-meaning-orient">↑ ПРЯМОЕ ЗНАЧЕНИЕ</div>
      <div class="card-meaning-text">${escapeHtml(card.upright)}</div>
    </div>
    <div class="card-meaning-block reversed">
      <div class="card-meaning-orient">🔄 ПЕРЕВЁРНУТОЕ ЗНАЧЕНИЕ</div>
      <div class="card-meaning-text">${escapeHtml(card.reversed)}</div>
    </div>

    <div class="modal-section-title">📖 История и символизм</div>
    <p class="interp-story" style="font-size:13.5px;line-height:1.6;">${escapeHtml(card.story)}</p>

    <div class="modal-section-title">🎯 Контекст по сферам жизни</div>
    <div class="card-context-grid">
      <div class="card-context-cell">
        <div class="card-context-icon">${loveCtx.icon}</div>
        <div class="card-context-label">${loveCtx.label}</div>
        <div class="card-context-text">${escapeHtml(loveCtx.text)}</div>
      </div>
      <div class="card-context-cell">
        <div class="card-context-icon">${careerCtx.icon}</div>
        <div class="card-context-label">${careerCtx.label}</div>
        <div class="card-context-text">${escapeHtml(careerCtx.text)}</div>
      </div>
      <div class="card-context-cell">
        <div class="card-context-icon">${healthCtx.icon}</div>
        <div class="card-context-label">${healthCtx.label}</div>
        <div class="card-context-text">${escapeHtml(healthCtx.text)}</div>
      </div>
      <div class="card-context-cell">
        <div class="card-context-icon">${spiritCtx.icon}</div>
        <div class="card-context-label">${spiritCtx.label}</div>
        <div class="card-context-text">${escapeHtml(spiritCtx.text)}</div>
      </div>
    </div>

    <div class="card-mantra-block">
      <div class="card-mantra-label">✨ Мантра карты</div>
      <div class="card-mantra-text">${escapeHtml(mantra)}</div>
    </div>

    <div class="synthesis-key">🎯 Совет: ${escapeHtml(card.advice)}</div>
  `;
  attach3DTilt(document.getElementById('modal-tarot-3d'), 18);
  document.getElementById('card-modal').classList.remove('hidden');
}

/* ── HISTORY VIEW ────────────────────────────────────────────── */

async function saveOutcomeMark(entry, outcome, note = null) {
  sound.playTap();
  haptic('light');
  const nextNote = note !== null ? note : (entry.note || '');
  entry.outcome = outcome;
  entry.note = nextNote;

  try {
    const raw = JSON.parse(localStorage.getItem('klim_tarot_history') || '[]');
    const found = raw.find((r) => String(r.id) === String(entry.id));
    if (found) {
      found.outcome = outcome;
      found.note = nextNote;
      localStorage.setItem('klim_tarot_history', JSON.stringify(raw));
    }
  } catch (_) {}

  if (Array.isArray(state.serverHistory)) {
    const sItem = state.serverHistory.find((r) => String(r.id) === String(entry.id));
    if (sItem) {
      sItem.outcome = outcome;
      sItem.note = nextNote;
    }
  }

  try {
    await api.apiUpdateHistoryNote(entry.id, outcome, nextNote, Boolean(entry.isFavorite));
  } catch (_) {}

  renderHistory();
}

async function toggleEntryFavorite(entry) {
  sound.playTap();
  const nextFav = !Boolean(entry.isFavorite);
  entry.isFavorite = nextFav;
  haptic(nextFav ? 'success' : 'light');

  try {
    const raw = JSON.parse(localStorage.getItem('klim_tarot_history') || '[]');
    const found = raw.find((r) => String(r.id) === String(entry.id));
    if (found) {
      found.isFavorite = nextFav;
      localStorage.setItem('klim_tarot_history', JSON.stringify(raw));
    }
  } catch (_) {}

  if (Array.isArray(state.serverHistory)) {
    const sItem = state.serverHistory.find((r) => String(r.id) === String(entry.id));
    if (sItem) sItem.isFavorite = nextFav;
  }

  try {
    await api.apiUpdateHistoryNote(entry.id, entry.outcome || '', entry.note || '', nextFav);
  } catch (_) {}

  showToast(nextFav ? '⭐ Добавлено в Избранное' : 'Убрано из Избранного');
  renderHistory();
}

function renderProfileAccuracyPanel(panel, fullList) {
  if (!panel) return;
  const hitCount = fullList.filter((r) => r.outcome === 'hit').length;
  const progCount = fullList.filter((r) => r.outcome === 'in_progress' || r.outcome === 'partial').length;
  const missCount = fullList.filter((r) => r.outcome === 'miss').length;
  const favCount = fullList.filter((r) => r.isFavorite).length;
  const ps = state.practiceStats;
  const total = Math.max(fullList.length, Number(ps?.total || 0));
  const resolved = hitCount + missCount;
  const accPct = resolved > 0 ? Math.round((hitCount / resolved) * 100) : (ps?.accuracyPct ?? null);

  panel.innerHTML = `
    <div class="accuracy-summary-card">
      <div class="accuracy-kpi-row">
        <div class="accuracy-kpi-val">${accPct !== null ? `${accPct}%` : '—'}</div>
        <div class="accuracy-kpi-text">
          <strong>Точность ваших прогнозов</strong>
          <span>${resolved > 0 ? `Сбылось ${hitCount} из ${resolved} завершённых раскладов` : 'Отмечайте статусы раскладов в истории, чтобы видеть статистику'}</span>
        </div>
      </div>
      <div class="accuracy-breakdown-grid">
        <div class="acc-pill hit"><span>✅ Сбылось</span><strong>${Math.max(hitCount, Number(ps?.hit || 0))}</strong></div>
        <div class="acc-pill prog"><span>⏳ В процессе</span><strong>${Math.max(progCount, Number(ps?.in_progress || 0))}</strong></div>
        <div class="acc-pill miss"><span>❌ Не сбылось</span><strong>${Math.max(missCount, Number(ps?.miss || 0))}</strong></div>
        <div class="acc-pill fav"><span>⭐ Избранное</span><strong>${Math.max(favCount, Number(ps?.favorites || 0))}</strong></div>
      </div>
      <div class="accuracy-total-foot">Всего сохранено в дневнике: <strong>${total}</strong></div>
    </div>
  `;
}

function renderHistory() {
  const fullList = loadHistory();
  const filter = state.historyFilter || 'all';
  const filtered = filter === 'all'
    ? fullList
    : filter === 'fav'
    ? fullList.filter((it) => Boolean(it.isFavorite))
    : filter === 'in_progress'
    ? fullList.filter((it) => it.outcome === 'in_progress' || it.outcome === 'partial')
    : fullList.filter((it) => it.outcome === filter);

  document.querySelectorAll('#history-filter-tabs [data-hist-filter]').forEach((t) => {
    t.classList.toggle('active', t.dataset.histFilter === filter);
  });

  const lockedBanner = document.getElementById('history-locked-banner');
  if (lockedBanner) {
    const locked = (!hasProAccess() && (state.historyLocked || 0) > 0) ? state.historyLocked : 0;
    if (locked > 0) {
      lockedBanner.classList.remove('hidden');
      lockedBanner.innerHTML = `
        <p>🔒 В бесплатном доступе видны <strong>последние 3 расклада</strong>. В архиве скрыто ещё <strong>${locked}</strong> записей дневника.</p>
        <button type="button" class="btn-glass-secondary" id="btn-unlock-history-pro">⚡ Открыть весь архив в PRO</button>
      `;
      document.getElementById('btn-unlock-history-pro')?.addEventListener('click', () => {
        sound.playTap();
        navigateTo('plans');
      });
    } else {
      lockedBanner.classList.add('hidden');
      lockedBanner.innerHTML = '';
    }
  }

  const profileTab = state.profileArchiveTab || 'recent';
  document.querySelectorAll('#profile-archive-tabs [data-profile-tab]').forEach((t) => {
    t.classList.toggle('active', t.dataset.profileTab === profileTab);
  });

  const accPanel = document.getElementById('profile-accuracy-panel');

  const containers = [
    { container: document.getElementById('history-list'), clearBtn: document.getElementById('btn-clear-history'), isMain: true },
    { container: document.getElementById('profile-history-list'), clearBtn: document.getElementById('btn-profile-clear-history'), isMain: false },
  ];

  containers.forEach(({ container, clearBtn, isMain }) => {
    if (!container) return;
    if (!isMain) {
      if (profileTab === 'accuracy') {
        container.classList.add('hidden');
        if (accPanel) {
          accPanel.classList.remove('hidden');
          renderProfileAccuracyPanel(accPanel, fullList);
        }
        return;
      }
      container.classList.remove('hidden');
      accPanel?.classList.add('hidden');
    }

    if (clearBtn) clearBtn.classList.toggle('hidden', fullList.length === 0);

    const viewList = isMain
      ? filtered
      : profileTab === 'favorites'
      ? fullList.filter((it) => Boolean(it.isFavorite))
      : fullList.slice(0, hasProAccess() ? 8 : 3);

    if (viewList.length === 0) {
      container.innerHTML = (!isMain && profileTab === 'favorites')
        ? `<div class="empty-state">У вас пока нет избранных раскладов.<br/>Нажмите ☆ на любом раскладе, чтобы сохранить его сюда.</div>`
        : fullList.length > 0
        ? `<div class="empty-state">Нет раскладов с выбранным фильтром.</div>`
        : `<div class="empty-state">Вы ещё не делали раскладов.<br/>Откройте свой первый аркан ✨</div>`;
      return;
    }

    container.innerHTML = '';
    viewList.forEach((entry) => {
      const cardNames = (entry.cards || [])
        .map((item) => {
          const cid = item.card?.id || item.id;
          const c = ALL_CARDS.find((x) => x.id === cid) || item.card;
          return c ? `${c.name}${item.reversed ? ' (🔄)' : ''}` : '';
        })
        .filter(Boolean);

      const isInProg = entry.outcome === 'in_progress' || entry.outcome === 'partial';
      const cardWrap = document.createElement('div');
      cardWrap.className = 'history-item';
      cardWrap.innerHTML = `
        <div class="history-top">
          <span class="history-title">${entry.friendName ? `🎁 Для ${escapeHtml(entry.friendName)}: ` : ''}${escapeHtml(entry.spreadName)}</span>
          <div class="history-top-right">
            <button type="button" class="history-fav-btn ${entry.isFavorite ? 'is-fav' : ''}" title="В избранное" aria-label="Добавить в избранное">${entry.isFavorite ? '★' : '☆'}</button>
            <span class="history-time">${escapeHtml(entry.time)}</span>
          </div>
        </div>
        ${entry.question ? `<div style="font-size:12px;color:var(--text-muted);font-style:italic;">«${escapeHtml(entry.question)}»</div>` : ''}
        <div class="history-cards">${escapeHtml(cardNames.slice(0, 4).join(' · '))}${cardNames.length > 4 ? ` +${cardNames.length - 4}` : ''}</div>
        ${entry.note ? `<div class="diary-note-preview">📝 ${escapeHtml(entry.note)}</div>` : ''}
          <div class="diary-outcome-row">
            <button type="button" class="outcome-pill ${entry.outcome === 'hit' ? 'active' : ''}" data-outcome="hit">✅ Сбылось</button>
            <button type="button" class="outcome-pill ${isInProg ? 'active' : ''}" data-outcome="in_progress">⏳ В процессе</button>
            <button type="button" class="outcome-pill ${entry.outcome === 'miss' ? 'active' : ''}" data-outcome="miss">❌ Не сбылось</button>
            <button type="button" class="outcome-pill" data-outcome="note">📝 Заметка</button>
          </div>
      `;

      cardWrap.querySelector('.history-fav-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleEntryFavorite(entry);
      });

      cardWrap.addEventListener('click', (e) => {
        if (e.target.closest('.diary-outcome-row, .history-fav-btn')) return;
        const spread = SPREADS.find((s) => s.key === entry.spreadKey);
        const drawn = (entry.cards || [])
          .map((it) => {
            const cid = it.card?.id || it.id;
            const c = ALL_CARDS.find((x) => x.id === cid) || it.card;
            return c ? { card: c, reversed: Boolean(it.reversed) } : null;
          })
          .filter(Boolean);
        if (drawn.length === 0) return;

        renderReadingResult({
          id: entry.id,
          spreadKey: entry.spreadKey,
          spreadName: entry.spreadName,
          spreadDesc: spread ? spread.desc : entry.time,
          positions: spread ? spread.positions : drawn.map((_, i) => `Карта ${i + 1}`),
          drawn,
          synthesis: entry.synthesis || null,
          extras: entry.extras || null,
          paywallLocked: Boolean(entry.paywallLocked),
          isFavorite: Boolean(entry.isFavorite),
          followups: Array.isArray(entry.followups) ? entry.followups : [],
          friendName: entry.friendName || null,
          question: entry.question || '',
        });
        navigateTo('result');
      });

      cardWrap.querySelectorAll('.outcome-pill').forEach((pill) => {
        pill.addEventListener('click', (e) => {
          e.stopPropagation();
          const act = pill.dataset.outcome;
          if (act === 'note') {
            const typed = window.prompt('Заметка к раскладу (что произошло на самом деле):', entry.note || '');
            if (typed !== null) {
              saveOutcomeMark(entry, entry.outcome || '', typed.trim());
            }
          } else {
            const curIsSame = act === 'in_progress'
              ? (entry.outcome === 'in_progress' || entry.outcome === 'partial')
              : entry.outcome === act;
            const nextOut = curIsSame ? '' : act;
            saveOutcomeMark(entry, nextOut);
          }
        });
      });

      container.appendChild(cardWrap);
    });
  });
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ════════════════════════════════════════════════════════════════
   7. WIRE ALL EVENTS & BOOTSTRAP
   ════════════════════════════════════════════════════════════════ */

const HERO_MYSTIC_PHRASES = [
  "Космическая эстетика и трезвый разбор ситуаций",
  "Арканы не обещают чуда — они вскрывают суть вещей",
  "Слушай не голос сомнений, а проверяй факты за эмоциями",
  "Карты показывают риски и развилки — решение за тобой",
  "В тишине колоды рождается кристальная ясность",
  "78 архетипов как зеркало реальных мотивов и последствий",
  "Отдели желаемое от действительного до того, как сделаешь шаг",
  "Где лежит слепая зона — туда и бьёт главный аркан",
  "Честная диагностика вопроса без лишней лести",
  "Спокойный анализ решений в работе, деньгах и союзах",
];

function randomizeHeroSubtitle() {
  const el = document.getElementById('hero-dynamic-subtitle');
  if (!el) return;
  const phrase = HERO_MYSTIC_PHRASES[Math.floor(Math.random() * HERO_MYSTIC_PHRASES.length)];
  el.textContent = phrase;
  el.title = "Нажмите, чтобы сменить мысль дня ✨";
  el.style.cursor = "pointer";
}

function updateSoundIcon() {
  const btn = document.getElementById('btn-sound-toggle');
  if (!btn) return;
  document.getElementById('icon-sound-on')?.classList.toggle('hidden', !sound.enabled);
  document.getElementById('icon-sound-off')?.classList.toggle('hidden', sound.enabled);
  btn.classList.toggle('muted', !sound.enabled);
}

function bindEvents() {
  // Hero dynamic subtitle click to rotate
  const subEl = document.getElementById('hero-dynamic-subtitle');
  if (subEl) {
    subEl.addEventListener('click', () => {
      sound.playTap();
      haptic('light');
      randomizeHeroSubtitle();
    });
  }

  // Hero cards playful lift + chime
  document.querySelectorAll('.hero-tarot-card').forEach((card, idx) => {
    card.addEventListener('click', () => {
      sound.playCardPick(idx);
      haptic('light');
      card.classList.toggle('lifted');
      setTimeout(() => card.classList.remove('lifted'), 650);
    });
  });

  // Hero Enter button
  document.getElementById('btn-enter-app').addEventListener('click', () => {
    sound.playShuffle();
    navigateTo('home');
  });

  // Smooth non-jerking loop for spreads background video
  const spreadsVid = document.querySelector('.spreads-bg-video');
  if (spreadsVid) {
    spreadsVid.addEventListener('timeupdate', () => {
      if (spreadsVid.duration && spreadsVid.currentTime > spreadsVid.duration - 0.4) {
        spreadsVid.style.opacity = '0.19';
      } else {
        spreadsVid.style.opacity = '0.24';
      }
    });
  }

  // Hero Quick Chips
  document.querySelectorAll('.hero-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const action = chip.dataset.action;
      if (action === 'card-of-day') openDailyCardReading();
      else if (action === 'spreads') navigateTo('spreads');
      else if (action === 'oracle') navigateTo('oracle');
      else if (action === 'compat') navigateTo('compat');
      else if (action === 'psych') navigateTo('psych');
      else if (action === 'friend') navigateTo('friend');
      else if (action === 'fortune') navigateTo('fortune');
      else if (action === 'invite') navigateTo('invite');
      else navigateTo('home');
    });
  });

  // Topbar controls
  document.getElementById('btn-back')?.addEventListener('click', goBack);
  document.getElementById('btn-to-hero')?.addEventListener('click', () => navigateTo('hero'));
  document.getElementById('btn-history-shortcut')?.addEventListener('click', () => navigateTo('history'));
  document.getElementById('btn-app-close')?.addEventListener('click', () => {
    sound.playTap();
    haptic('medium');
    if (tg?.close) {
      tg.close();
    } else {
      navigateTo('hero');
    }
  });
  document.getElementById('btn-sound-toggle')?.addEventListener('click', () => {
    const on = sound.toggle();
    updateSoundIcon();
    showToast(on ? '🔊 Музыка и звуки включены' : '🔇 Звук выключен');
  });

  // ⚡ Экспертный режим (PRO) переключатель в шапке и на стартовой заставке
  const toggleProHandler = () => {
    if (!hasProAccess()) {
      haptic('warning');
      sound.playTap();
      showToast('⚡ Полный режим PRO доступен по подписке или за Осколки Судьбы');
      navigateTo('plans');
      return;
    }
    state.isProMode = !state.isProMode;
    localStorage.setItem('klim_tarot_pro_mode', state.isProMode ? 'true' : 'false');
    haptic(state.isProMode ? 'success' : 'light');
    updateProModeUI();
    if (state.isProMode) {
      sound.playShuffle();
      showToast('⚡ Экспертный режим (PRO) включён: открыты стихии, дно колоды и полный дневник');
    } else {
      showToast('🔮 Включён базовый режим');
    }
  };
  document.getElementById('btn-pro-toggle')?.addEventListener('click', toggleProHandler);
  document.getElementById('btn-hero-pro-toggle')?.addEventListener('click', toggleProHandler);

  // PRO Tuner Chips
  document.querySelectorAll('#pro-deck-chips .pro-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#pro-deck-chips .pro-chip').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.proDeckMode = btn.dataset.deck;
      localStorage.setItem('klim_tarot_pro_deck', state.proDeckMode);
      haptic('light');
    });
  });

  document.querySelectorAll('#pro-rev-chips .pro-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#pro-rev-chips .pro-chip').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.proReversals = parseFloat(btn.dataset.rev);
      localStorage.setItem('klim_tarot_pro_rev', String(state.proReversals));
      haptic('light');
    });
  });

  // Выбор стиля рубашки / колоды
  document.querySelectorAll('#deck-style-chips .pro-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      sound.playTap();
      applyDeckStyle(btn.dataset.deckStyle || 'classic', true);
    });
  });

  // Tripwire 24ч кнопка оформления
  document.getElementById('btn-tripwire-claim')?.addEventListener('click', () => {
    sound.playTap();
    haptic('medium');
    if (typeof openCheckoutSheet === 'function') openCheckoutSheet('trial');
    else navigateTo('plans');
  });

  // Вкладки архива в Профиле (Последние / Избранные / Точность)
  document.querySelectorAll('#profile-archive-tabs [data-profile-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      sound.playTap();
      haptic('selection');
      state.profileArchiveTab = tab.dataset.profileTab || 'recent';
      updateProfileUI();
    });
  });

  // Home daily banner
  document.getElementById('banner-daily-card')?.addEventListener('click', (e) => {
    if (e?.target?.closest?.('#btn-spatial-3d')) return;
    openDailyCardReading();
  });

  // Generic [data-nav] buttons
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.addEventListener('click', () => navigateTo(el.dataset.nav));
  });

  // Bottom dock tabs
  document.querySelectorAll('.dock-item').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.tab, { push: false }));
  });

  // Draw auto-pick
  document.getElementById('btn-auto-draw')?.addEventListener('click', autoDrawRemaining);

  // Oracle flip
  document.getElementById('oracle-card-3d')?.addEventListener('click', triggerOracle);

  // Dictionary search
  document.getElementById('dict-search-input')?.addEventListener('input', (e) => {
    state.dictQuery = e.target.value.trim();
    renderDictGrid();
  });

  // History clear & filters
  document.querySelectorAll('#history-filter-tabs [data-hist-filter]').forEach((tab) => {
    tab.addEventListener('click', () => {
      sound.playTap();
      haptic('selection');
      state.historyFilter = tab.dataset.histFilter || 'all';
      renderHistory();
    });
  });

  document.getElementById('btn-clear-history')?.addEventListener('click', () => {
    localStorage.removeItem('klim_tarot_history');
    state.serverHistory = [];
    state.historyTotal = 0;
    state.historyLocked = 0;
    api.apiClearHistory().catch(() => {});
    updateHistoryCounter();
    renderHistory();
    showToast('История очищена');
  });

  // Share reading -> Opens Stories Card Generator (with image & text export)
  document.getElementById('btn-share-reading')?.addEventListener('click', () => {
    if (!state.lastReading) return;
    openShareCardModal(state.lastReading);
  });

  // Send reading back to bot chat
  document.getElementById('btn-send-to-bot')?.addEventListener('click', async () => {
    if (!state.lastReading) return;
    sound.playTap();
    const payload = {
      type: 'reading_result',
      spreadName: state.lastReading.spreadName,
      friendName: state.lastReading.friendName,
      question: state.lastReading.question,
      summary: formatReadingAsPlainText(state.lastReading),
    };
    if (tg?.sendData) {
      try {
        tg.sendData(JSON.stringify(payload));
        return;
      } catch (_) {}
    }
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(payload.summary);
      showToast('Текст расклада скопирован в буфер ✨');
    }
  });

  // Modal close + Escape keyboard shortcut across all dialogs
  const modal = document.getElementById('card-modal');
  document.getElementById('btn-close-modal')?.addEventListener('click', () => modal.classList.add('hidden'));
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });

  const shareModal = document.getElementById('share-card-modal');
  document.getElementById('btn-close-share-modal')?.addEventListener('click', () => shareModal?.classList.add('hidden'));
  shareModal?.addEventListener('click', (e) => {
    if (e.target === shareModal) shareModal.classList.add('hidden');
  });

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    ['followup-square-modal', 'payment-checkout-modal', 'share-card-modal', 'fortune-modal', 'gift-modal', 'card-modal'].forEach((id) => {
      const el = document.getElementById(id);
      if (el && !el.classList.contains('hidden')) {
        el.classList.add('hidden');
      }
    });
  });

  const sqModal = document.getElementById('followup-square-modal');
  document.getElementById('btn-close-followup-modal')?.addEventListener('click', closeFollowupSquareModal);
  document.getElementById('btn-followup-modal-ok')?.addEventListener('click', closeFollowupSquareModal);
  sqModal?.addEventListener('click', (e) => {
    if (e.target === sqModal) closeFollowupSquareModal();
  });

  // Compatibility context + date auto-zodiac listeners
  document.querySelectorAll('#compat-context-row [data-compat-ctx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sound.playTap();
      haptic('light');
      state.compatContext = btn.dataset.compatCtx || 'love';
      document.querySelectorAll('#compat-context-row [data-compat-ctx]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
    });
  });

  document.getElementById('compat-date-a')?.addEventListener('change', (e) => {
    const zIdx = getZodiacIdxByDate(e.target.value);
    if (zIdx !== null && ZODIAC_SIGNS[zIdx]) {
      state.compatSignA = ZODIAC_SIGNS[zIdx].id;
      renderZodiacPickers();
    }
  });

  document.getElementById('compat-date-b')?.addEventListener('change', (e) => {
    const zIdx = getZodiacIdxByDate(e.target.value);
    if (zIdx !== null && ZODIAC_SIGNS[zIdx]) {
      state.compatSignB = ZODIAC_SIGNS[zIdx].id;
      renderZodiacPickers();
    }
  });

  // Psychology anti-stress breathing toggle
  const breathBtn = document.getElementById('btn-breath-toggle');
  if (breathBtn) {
    breathBtn.addEventListener('click', toggleBreathing);
  }

  // Zodiac compatibility calculate button
  const compatBtn = document.getElementById('btn-calc-compat');
  if (compatBtn) {
    compatBtn.addEventListener('click', runCompatibilityCheck);
  }

  // Top-bar settings modal button
  const settingsBtn = document.getElementById('btn-settings');
  if (settingsBtn) {
    settingsBtn.addEventListener('click', openSettingsModal);
  }

  // Custom Topic Spread Builder
  let customTopicCount = 3;
  const topicInput = document.getElementById('custom-topic-input');
  document.querySelectorAll('.topic-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      sound.playTap();
      haptic('light');
      if (topicInput) {
        topicInput.value = chip.dataset.topic || chip.textContent.trim();
        topicInput.focus();
      }
    });
  });
  document.querySelectorAll('.topic-cnt-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      sound.playTap();
      customTopicCount = Number(btn.dataset.cnt) || 3;
      document.querySelectorAll('.topic-cnt-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });
  document.getElementById('btn-launch-custom-topic')?.addEventListener('click', () => {
    if (!state.isProMode) {
      haptic('warning');
      showToast('⚡ «Своя тема» входит в Экспертный режим. Включите PRO вверху!');
      const pToggle = document.getElementById('btn-pro-toggle');
      if (pToggle) {
        pToggle.classList.add('is-active');
        setTimeout(() => { if (!state.isProMode) pToggle.classList.remove('is-active'); }, 1400);
      }
      return;
    }
    const topic = (topicInput?.value || '').trim();
    if (!topic) {
      haptic('warning');
      showToast('Введите тему или выберите подсказку выше ✨');
      topicInput?.focus();
      return;
    }
    const posMap = {
      3: [
        'Суть вашей темы прямо сейчас',
        'Что помогает или скрыто влияет',
        'Совет карт и ближайший исход',
      ],
      5: [
        'Суть ситуации по вашей теме',
        'Скрытый фактор, который важно учесть',
        'Главное препятствие или риск',
        'Лучший шаг, который стоит сделать',
        'Вероятный итог развития темы',
      ],
      7: [
        'Корень и предыстория вопроса',
        'Настоящий момент (точка А)',
        'Ваши внутренние ожидания и страхи',
        'Внешние обстоятельства и люди',
        'Что мешает решению',
        'Ключевой совет карт',
        'Итоговый исход по вашей теме',
      ],
    };
    const customSpread = {
      key: 'custom_topic',
      name: `✨ Тема: ${topic.length > 34 ? topic.slice(0, 34) + '…' : topic}`,
      desc: `Персональный расклад на ${customTopicCount} ${pluralCards(customTopicCount)} по вашему запросу`,
      positions: posMap[customTopicCount] || posMap[3],
      category: 'custom',
      intro: `Сосредоточьтесь на теме «${topic}» и интуитивно выберите ${customTopicCount} ${pluralCards(customTopicCount)}.`,
    };
    startDrawSession(customSpread, { customQuestion: topic });
  });
}

function openSettingsModal() {
  sound.playTap();
  haptic('light');
  preloadGlitchEditAssets();
  const body = document.getElementById('modal-body');
  const proUnlocked = hasProAccess();
  const glowPresets = [
    { key: 'classic', label: '✦ Классика' },
    { key: 'gradient', label: '🌈 Градиент' },
    { key: 'neon', label: '⚡ Неон' },
    { key: 'aurora', label: proUnlocked ? '🌌 Живая аура' : '🌌 Аура (PRO)' },
  ];

  body.innerHTML = `
    <h2 style="margin:0 0 14px;font-family:var(--font-display);font-size:28px;">Настройки</h2>

    <div class="settings-block">
      <div class="settings-section-title">
        <span>🔊 Звук и атмосфера</span>
        <button type="button" class="btn-tuner-settings" id="settings-next-track">Следующий трек ⏭</button>
      </div>
      <div class="settings-row-head">
        <span class="settings-label">Фоновая музыка (изначально тихо)</span>
        <span class="settings-val" id="settings-vol-label">${sound.bgmEnabled ? `${sound.volumePercent}%` : 'Выкл'}</span>
      </div>
      <input
        type="range"
        id="settings-vol-slider"
        class="volume-slider"
        min="0"
        max="100"
        step="1"
        value="${sound.bgmEnabled ? sound.volumePercent : 0}"
      />

      <div class="settings-row-head" style="margin-top:12px;">
        <span class="settings-label">Громкость эффектов</span>
        <span class="settings-val" id="settings-sfx-label">${sound.enabled ? sound.sfxVolumePercent : 0}%</span>
      </div>
      <input
        type="range"
        id="settings-sfx-slider"
        class="volume-slider"
        min="0"
        max="100"
        step="1"
        value="${sound.enabled ? sound.sfxVolumePercent : 0}"
      />

      <div class="settings-audio-btns" style="margin-top:12px;display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <button type="button" class="btn-glass-secondary" id="settings-bgm-toggle">
          ${sound.bgmEnabled ? '🔇 Выкл музыку' : '🎵 Вкл музыку'}
        </button>
        <button type="button" class="btn-glass-secondary" id="settings-sound-toggle">
          ${sound.enabled ? 'Выключить звуки' : 'Включить звуки'}
        </button>
      </div>
    </div>

    <div class="settings-block" style="margin-top:12px;">
      <div class="settings-section-title">
        <span>✨ Подсветка интерфейса (Неон и Градиент)</span>
      </div>
      <div class="settings-chips-grid" id="settings-glow-presets">
        ${glowPresets.map((p) => `
          <button type="button" class="settings-glow-btn ${state.glowTheme === p.key ? 'active' : ''}" data-glow-preset="${p.key}">${p.label}</button>
        `).join('')}
      </div>

      <div class="settings-row-head">
        <span class="settings-label">Интенсивность подсветки</span>
        <span class="settings-val" id="settings-glow-val">${state.glowIntensity}%</span>
      </div>
      <input
        type="range"
        id="settings-glow-slider"
        class="volume-slider"
        min="0"
        max="100"
        step="1"
        value="${state.glowIntensity}"
      />

      <div class="settings-switch-row" style="margin-top:10px;">
        <div class="settings-switch-meta">
          <strong>Звёздный космос и искры</strong>
          <span>Мерцание фона и частицы при выборе карт</span>
        </div>
        <button type="button" class="settings-toggle-pill ${state.sparklesEnabled ? 'is-on' : ''}" id="settings-sparkles-toggle" aria-pressed="${state.sparklesEnabled ? 'true' : 'false'}"></button>
      </div>

      <div class="settings-switch-row">
        <div class="settings-switch-meta">
          <strong>Тактильный отклик (вибрация)</strong>
          <span>Лёгкий импульс при тапах и перевороте карт</span>
        </div>
        <button type="button" class="settings-toggle-pill ${state.hapticsEnabled ? 'is-on' : ''}" id="settings-haptic-toggle" aria-pressed="${state.hapticsEnabled ? 'true' : 'false'}"></button>
      </div>
    </div>

    <div class="settings-pro-card">
      <div class="settings-section-title">
        <span>⚡ Настройки режима PRO</span>
        ${proUnlocked
          ? '<span style="font-size:11px;color:#34d399;">✓ АКТИВЕН</span>'
          : '<button type="button" class="btn-tuner-settings" id="settings-open-plans">Открыть PRO →</button>'}
      </div>

      <div class="settings-switch-row" style="border-top:none;padding-top:2px;">
        <div class="settings-switch-meta">
          <strong>Экспертный режим PRO</strong>
          <span>Матрица 4 стихий, Дно колоды и Теневой аспект</span>
        </div>
        <button type="button" class="settings-toggle-pill ${state.isProMode ? 'is-on' : ''}" id="settings-pro-mode-toggle" aria-pressed="${state.isProMode ? 'true' : 'false'}"></button>
      </div>

      <div style="margin-top:8px;">
        <span class="settings-label" style="font-size:12px;">Стиль рубашки колоды</span>
        <div class="settings-mini-chips" id="settings-deck-style-chips">
          <button type="button" class="pro-chip ${state.deckStyle === 'classic' ? 'active' : ''}" data-set-style="classic">Классика</button>
          <button type="button" class="pro-chip ${state.deckStyle === 'dark' ? 'active' : ''}" data-set-style="dark">🌑 Тёмное Таро</button>
          <button type="button" class="pro-chip ${state.deckStyle === 'neon' ? 'active' : ''}" data-set-style="neon">⚡ Неон</button>
        </div>
      </div>

      <div style="margin-top:10px;">
        <span class="settings-label" style="font-size:12px;">Выборка колоды для расклада</span>
        <div class="settings-mini-chips" id="settings-pro-deck-chips">
          <button type="button" class="pro-chip ${state.proDeckMode === 'all' ? 'active' : ''}" data-set-deck="all">Все 78</button>
          <button type="button" class="pro-chip ${state.proDeckMode === 'major' ? 'active' : ''}" data-set-deck="major">22 Старших</button>
          <button type="button" class="pro-chip ${state.proDeckMode === 'minor' ? 'active' : ''}" data-set-deck="minor">56 Младших</button>
        </div>
      </div>

      <div style="margin-top:10px;">
        <span class="settings-label" style="font-size:12px;">Перевёрнутые карты</span>
        <div class="settings-mini-chips" id="settings-pro-rev-chips">
          <button type="button" class="pro-chip ${state.proReversals === 0.5 ? 'active' : ''}" data-set-rev="0.5">50%</button>
          <button type="button" class="pro-chip ${state.proReversals === 0.25 ? 'active' : ''}" data-set-rev="0.25">25%</button>
          <button type="button" class="pro-chip ${state.proReversals === 0 ? 'active' : ''}" data-set-rev="0">Только прямые</button>
        </div>
      </div>

      <div style="margin-top:10px;">
        <span class="settings-label" style="font-size:12px;">Подача трактовок</span>
        <div class="settings-mini-chips" id="settings-pro-tone-chips">
          <button type="button" class="pro-chip ${state.proTone === 'direct' ? 'active' : ''}" data-set-tone="direct">⚖️ Трезвый аналитик</button>
          <button type="button" class="pro-chip ${state.proTone === 'deep' ? 'active' : ''}" data-set-tone="deep">🧠 Психологический фокус</button>
        </div>
      </div>

      <div class="settings-switch-row" style="margin-top:10px;">
        <div class="settings-switch-meta">
          <strong>Автораскрытие всех карт</strong>
          <span>Открывать все позиции расклада сразу без тапа</span>
        </div>
        <button type="button" class="settings-toggle-pill ${state.proAutoExpand ? 'is-on' : ''}" id="settings-autoexpand-toggle" aria-pressed="${state.proAutoExpand ? 'true' : 'false'}"></button>
      </div>
    </div>

    <div class="support-admin-card" style="margin-top:12px;">
      <div class="support-admin-title">Возникли проблемы или вопросы?</div>
      <p class="support-admin-desc">
        Если что-то не открывается, есть идея по улучшению или нужна помощь — напишите администратору напрямую в Telegram.
      </p>
      <button type="button" class="support-admin-btn" id="btn-contact-admin">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 5L2 12.5l7 2.5 2.5 7L21 5z" stroke-linejoin="round"/>
          <path d="M9 15l12-10" stroke-linecap="round"/>
        </svg>
        <span>Связь с администратором · @im_klim</span>
      </button>
    </div>

    <div class="settings-brand-block">
      <img src="./assets/klim-logo.png" alt="KLIM" id="settings-klim-logo" class="settings-brand-logo" role="button" tabindex="0" />
      <div class="settings-brand-info">
        <span class="settings-brand-name">KLIM TAROT</span>
        <span class="settings-brand-author">Авторский проект · @im_klim</span>
      </div>
    </div>
  `;

  const slider = document.getElementById('settings-vol-slider');
  const volLabel = document.getElementById('settings-vol-label');
  const sfxSlider = document.getElementById('settings-sfx-slider');
  const sfxLabel = document.getElementById('settings-sfx-label');
  const toggleBtn = document.getElementById('settings-sound-toggle');
  const bgmBtn = document.getElementById('settings-bgm-toggle');

  slider?.addEventListener('input', (e) => {
    const pct = sound.setVolumePercent(e.target.value);
    if (volLabel) volLabel.textContent = pct > 0 ? `${pct}%` : 'Выкл';
    if (bgmBtn) bgmBtn.textContent = pct > 0 ? '🔇 Выкл музыку' : '🎵 Вкл музыку';
    updateSoundIcon();
  });

  sfxSlider?.addEventListener('input', (e) => {
    const pct = sound.setSfxVolumePercent(e.target.value);
    if (sfxLabel) sfxLabel.textContent = `${pct}%`;
    sound.playTap();
  });

  bgmBtn?.addEventListener('click', () => {
    const on = sound.toggleBgm();
    if (slider) slider.value = String(on ? sound.volumePercent : 0);
    if (volLabel) volLabel.textContent = on ? `${sound.volumePercent}%` : 'Выкл';
    bgmBtn.textContent = on ? '🔇 Выкл музыку' : '🎵 Вкл музыку';
    updateSoundIcon();
  });

  document.getElementById('settings-next-track')?.addEventListener('click', () => {
    const tr = sound.nextTrack();
    if (volLabel) volLabel.textContent = `${sound.volumePercent}%`;
    if (bgmBtn) bgmBtn.textContent = '🔇 Выкл музыку';
    updateSoundIcon();
    showToast(`🎵 Трек ${tr.index}/${tr.total}: ${tr.name}`);
  });

  toggleBtn?.addEventListener('click', () => {
    const on = sound.toggle();
    updateSoundIcon();
    const shownMusic = (on && sound.bgmEnabled) ? sound.volumePercent : 0;
    const shownSfx = on ? sound.sfxVolumePercent : 0;
    if (slider) slider.value = String(shownMusic);
    if (volLabel) volLabel.textContent = shownMusic > 0 ? `${shownMusic}%` : 'Выкл';
    if (sfxSlider) sfxSlider.value = String(shownSfx);
    if (sfxLabel) sfxLabel.textContent = `${shownSfx}%`;
    toggleBtn.textContent = on ? 'Выключить звуки' : 'Включить звуки';
  });

  // Glow Presets & Slider
  document.querySelectorAll('#settings-glow-presets [data-glow-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      haptic('selection');
      applyGlowTheme(btn.dataset.glowPreset || 'classic', true);
      document.querySelectorAll('#settings-glow-presets [data-glow-preset]').forEach((b) => {
        b.classList.toggle('active', b.dataset.glowPreset === state.glowTheme);
      });
    });
  });

  document.getElementById('settings-glow-slider')?.addEventListener('input', (e) => {
    applyGlowIntensity(e.target.value);
    const valEl = document.getElementById('settings-glow-val');
    if (valEl) valEl.textContent = `${state.glowIntensity}%`;
  });

  const spBtn = document.getElementById('settings-sparkles-toggle');
  spBtn?.addEventListener('click', () => {
    applySparklesEnabled(!state.sparklesEnabled);
    haptic('selection');
    spBtn.classList.toggle('is-on', state.sparklesEnabled);
    spBtn.setAttribute('aria-pressed', state.sparklesEnabled ? 'true' : 'false');
  });

  const hapBtn = document.getElementById('settings-haptic-toggle');
  hapBtn?.addEventListener('click', () => {
    applyHapticsEnabled(!state.hapticsEnabled);
    if (state.hapticsEnabled) haptic('medium');
    hapBtn.classList.toggle('is-on', state.hapticsEnabled);
    hapBtn.setAttribute('aria-pressed', state.hapticsEnabled ? 'true' : 'false');
  });

  // PRO Settings inside Modal
  const guardPro = () => {
    if (hasProAccess()) return true;
    haptic('warning');
    showToast('⚡ Доступно в подписке PRO');
    document.getElementById('card-modal')?.classList.add('hidden');
    navigateTo('plans');
    return false;
  };

  document.getElementById('settings-open-plans')?.addEventListener('click', () => {
    document.getElementById('card-modal')?.classList.add('hidden');
    navigateTo('plans');
  });

  const proModeBtn = document.getElementById('settings-pro-mode-toggle');
  proModeBtn?.addEventListener('click', () => {
    if (!guardPro()) return;
    state.isProMode = !state.isProMode;
    localStorage.setItem('klim_tarot_pro_mode', state.isProMode ? 'true' : 'false');
    haptic('selection');
    proModeBtn.classList.toggle('is-on', state.isProMode);
    updateProModeUI();
  });

  document.querySelectorAll('#settings-deck-style-chips [data-set-style]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.setStyle || 'classic';
      if (next !== 'classic' && !guardPro()) return;
      applyDeckStyle(next, false);
      haptic('selection');
      document.querySelectorAll('#settings-deck-style-chips [data-set-style]').forEach((b) => {
        b.classList.toggle('active', b.dataset.setStyle === state.deckStyle);
      });
    });
  });

  document.querySelectorAll('#settings-pro-deck-chips [data-set-deck]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!guardPro()) return;
      state.proDeckMode = btn.dataset.setDeck || 'all';
      localStorage.setItem('klim_tarot_pro_deck', state.proDeckMode);
      haptic('selection');
      document.querySelectorAll('#settings-pro-deck-chips [data-set-deck]').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('#pro-deck-chips .pro-chip').forEach((b) => b.classList.toggle('active', b.dataset.deck === state.proDeckMode));
    });
  });

  document.querySelectorAll('#settings-pro-rev-chips [data-set-rev]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!guardPro()) return;
      state.proReversals = parseFloat(btn.dataset.setRev);
      localStorage.setItem('klim_tarot_pro_rev', String(state.proReversals));
      haptic('selection');
      document.querySelectorAll('#settings-pro-rev-chips [data-set-rev]').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('#pro-rev-chips .pro-chip').forEach((b) => b.classList.toggle('active', parseFloat(b.dataset.rev) === state.proReversals));
    });
  });

  document.querySelectorAll('#settings-pro-tone-chips [data-set-tone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!guardPro()) return;
      state.proTone = btn.dataset.setTone === 'deep' ? 'deep' : 'direct';
      localStorage.setItem('klim_tarot_pro_tone', state.proTone);
      haptic('selection');
      document.querySelectorAll('#settings-pro-tone-chips [data-set-tone]').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  const autoExpBtn = document.getElementById('settings-autoexpand-toggle');
  autoExpBtn?.addEventListener('click', () => {
    if (!guardPro()) return;
    state.proAutoExpand = !state.proAutoExpand;
    localStorage.setItem('klim_tarot_pro_auto_expand', state.proAutoExpand ? 'on' : 'off');
    haptic('selection');
    autoExpBtn.classList.toggle('is-on', state.proAutoExpand);
  });

  document.getElementById('btn-contact-admin')?.addEventListener('click', () => {
    sound.playTap();
    const adminUrl = 'https://t.me/im_klim';
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(adminUrl);
    } else {
      window.open(adminUrl, '_blank', 'noopener');
    }
  });

  document.getElementById('card-modal').classList.remove('hidden');
}

/* ── PSYCHOLOGY & TAROT GUIDE ────────────────────────────────── */

let _breathTimer = null;
let _breathTick = 0;

function stopBreathing() {
  if (_breathTimer) {
    clearInterval(_breathTimer);
    _breathTimer = null;
  }
  const ring = document.getElementById('breath-ring');
  const counter = document.getElementById('breath-counter');
  const title = document.getElementById('breath-phase-title');
  const sub = document.getElementById('breath-phase-sub');
  const btn = document.getElementById('btn-breath-toggle');
  if (ring) ring.className = 'breath-ring';
  if (counter) counter.textContent = '4–4–4';
  if (title) title.textContent = 'Пауза от стресса · 1 мин';
  if (sub) sub.textContent = 'Спокойное дыхание перед раскладом или после смены';
  if (btn) {
    btn.textContent = 'Начать';
    btn.classList.remove('active');
  }
}

function toggleBreathing() {
  sound.playTap();
  haptic('light');
  if (_breathTimer) {
    stopBreathing();
    return;
  }
  const ring = document.getElementById('breath-ring');
  const counter = document.getElementById('breath-counter');
  const title = document.getElementById('breath-phase-title');
  const sub = document.getElementById('breath-phase-sub');
  const btn = document.getElementById('btn-breath-toggle');
  if (!ring || !btn) return;

  btn.textContent = 'Стоп';
  btn.classList.add('active');
  _breathTick = 0;

  const phases = [
    { cls: 'inhale', label: 'Спокойный вдох', hint: 'Плавно вдыхайте через нос' },
    { cls: 'hold', label: 'Задержка', hint: 'Отпустите напряжение в плечах' },
    { cls: 'exhale', label: 'Мягкий выдох', hint: 'Медленно выдыхайте всю усталость' },
  ];

  const step = () => {
    const cycleSec = _breathTick % 12;
    const phaseIdx = Math.floor(cycleSec / 4);
    const secLeft = 4 - (cycleSec % 4);
    const p = phases[phaseIdx];
    ring.className = `breath-ring ${p.cls}`;
    if (counter) counter.textContent = `${secLeft}с`;
    if (title) title.textContent = p.label;
    if (sub) sub.textContent = p.hint;
    if (cycleSec % 4 === 0) haptic('light');
    _breathTick += 1;
    if (_breathTick >= 60) {
      stopBreathing();
      showToast('Отлично — 1 минута перезагрузки завершена 🌿');
    }
  };

  step();
  _breathTimer = setInterval(step, 1000);
}

function renderPsychPrecheck() {
  const grid = document.getElementById('psych-precheck-grid');
  const badge = document.getElementById('psych-precheck-badge');
  const resBox = document.getElementById('psych-precheck-result');
  const focusEl = document.getElementById('psych-precheck-focus');
  const launchBtn = document.getElementById('btn-precheck-launch');
  const launchLbl = document.getElementById('btn-precheck-launch-label');
  if (!grid) return;

  const selected = Array.isArray(state.precheckStates) ? state.precheckStates : [];
  grid.innerHTML = '';
  PSYCH_PRECHECK_STATES.forEach((st) => {
    const active = selected.includes(st.key);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `psych-state-chip${active ? ' active' : ''}`;
    chip.dataset.precheckState = st.key;
    chip.innerHTML = `<span class="state-check-box">${active ? '✓' : ''}</span><span>${st.icon} ${escapeHtml(st.label)}</span>`;
    chip.addEventListener('click', () => {
      haptic('selection');
      const idx = state.precheckStates.indexOf(st.key);
      if (idx >= 0) state.precheckStates.splice(idx, 1);
      else state.precheckStates.push(st.key);
      trackFunnelStep('psychology_viewed', `precheck:${st.key}`);
      renderPsychPrecheck();
    });
    grid.appendChild(chip);
  });

  if (badge) {
    badge.textContent = selected.length > 0 ? `Отмечено: ${selected.length}` : 'Выберите 1+ тег';
  }
  if (!resBox || !focusEl || !launchBtn) return;

  if (selected.length === 0) {
    resBox.classList.add('hidden');
    return;
  }
  const primary = PSYCH_PRECHECK_STATES.find((x) => x.key === selected[selected.length - 1]) || PSYCH_PRECHECK_STATES[0];
  resBox.classList.remove('hidden');
  focusEl.textContent = primary.focus;
  if (launchLbl) launchLbl.textContent = `Перейти: ${primary.spreadLabel}`;
  launchBtn.onclick = () => {
    haptic('medium');
    const spreadObj = SPREADS.find((s) => s.key === primary.spreadKey) || SPREADS[1] || SPREADS[0];
    if (spreadObj) {
      startDrawSession(spreadObj, { customQuestion: primary.question });
    }
  };
}

function renderPsychTabs() {
  const container = document.getElementById('psych-cat-tabs');
  if (!container) return;
  container.innerHTML = '';
  PSYCH_CATEGORIES.forEach((cat) => {
    const btn = document.createElement('button');
    btn.className = `pill-tab ${state.activePsychCat === cat.key ? 'active' : ''}`;
    btn.textContent = cat.name;
    btn.addEventListener('click', () => {
      haptic('selection');
      state.activePsychCat = cat.key;
      renderPsychTabs();
      renderPsychGuides();
    });
    container.appendChild(btn);
  });
}

function renderPsychGuides() {
  const container = document.getElementById('psych-guides-list');
  if (!container) return;
  const list =
    state.activePsychCat === 'all'
      ? PSYCH_GUIDES
      : PSYCH_GUIDES.filter((g) => g.cat === state.activePsychCat);

  container.innerHTML = '';
  list.forEach((guide) => {
    const btn = document.createElement('button');
    btn.className = 'psych-guide-card';
    btn.innerHTML = `
      <div class="psych-guide-top">
        <span class="psych-guide-badge">${escapeHtml(guide.icon)} ${escapeHtml(guide.badge)}</span>
        <svg class="chevron-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:16px;height:16px;"><path d="M9 6l6 6-6 6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </div>
      <div class="psych-guide-title">${escapeHtml(guide.title)}</div>
      <div class="psych-guide-sub">${escapeHtml(guide.subtitle)}</div>
    `;
    btn.addEventListener('click', () => {
      haptic('light');
      trackFunnelStep('psychology_viewed', guide.id);
      openPsychGuideModal(guide);
    });
    container.appendChild(btn);
  });
}

function openPsychGuideModal(guide) {
  const body = document.getElementById('modal-body');
  const cards = (guide.relatedCards || [])
    .map((id) => ALL_CARDS.find((c) => c.id === id))
    .filter(Boolean);
  const spread = SPREADS.find((s) => s.key === guide.recommendedSpread);

  body.innerHTML = `
    <div style="margin-bottom:10px;">
      <span class="psych-guide-badge">${escapeHtml(guide.icon)} ${escapeHtml(guide.badge)}</span>
    </div>
    <h2 style="margin:0 0 8px;font-family:var(--font-display);font-size:27px;line-height:1.15;">${escapeHtml(guide.title)}</h2>
    <p style="margin:0 0 12px;font-size:13.5px;line-height:1.55;color:var(--text-muted);">${escapeHtml(guide.summary)}</p>

    <div class="field-label">Что сделать на практике</div>
    <div class="psych-step-list">
      ${guide.steps
        .map(
          (st, i) => `
        <div class="psych-step-item">
          <span class="psych-step-num">${i + 1}</span>
          <span>${escapeHtml(st)}</span>
        </div>`
        )
        .join('')}
    </div>

    ${
      cards.length
        ? `
      <div class="field-label">Ключевые арканы по теме (нажмите для разбора)</div>
      <div class="psych-card-chips" id="psych-modal-cards">
        ${cards
          .map(
            (c) => `<button class="psych-card-chip" data-card-id="${escapeHtml(c.id)}">${escapeHtml(c.emoji)} ${escapeHtml(c.name)}</button>`
          )
          .join('')}
      </div>`
        : ''
    }

    ${
      spread
        ? `<button class="btn-fusion-primary" id="btn-psych-launch-spread" style="width:100%;margin-top:4px;">${escapeHtml(guide.spreadBtnLabel || `Расклад «${spread.name}»`)}</button>`
        : ''
    }
    <button class="btn-glass-secondary" id="btn-share-psych" style="width:100%;margin-top:8px;">Поделиться практикой 💌</button>
  `;

  document.getElementById('btn-share-psych')?.addEventListener('click', () => {
    const txt =
      `${guide.icon} ${guide.title}\n` +
      `${guide.summary}\n\n` +
      guide.steps.map((s, idx) => `${idx + 1}. ${s}`).join('\n');
    shareContentWithPromo(
      txt,
      '🌿 Больше практик, карта дня и Таро бесплатно — гадания тут 👇\n🔮 KLIM TAROT · @MysticalTarotKlimBot'
    );
  });

  body.querySelectorAll('[data-card-id]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const card = ALL_CARDS.find((c) => c.id === chip.dataset.cardId);
      if (card) {
        sound.playTap();
        openCardModal(card, false);
      }
    });
  });

  const spreadBtn = document.getElementById('btn-psych-launch-spread');
  if (spreadBtn && spread) {
    spreadBtn.addEventListener('click', () => {
      document.getElementById('card-modal').classList.add('hidden');
      startDrawSession(spread);
    });
  }

  document.getElementById('card-modal').classList.remove('hidden');
}

/* ── STORIES / SHARE CARD GENERATOR (1080x1920) ───────────────── */

async function renderStoriesCanvas(data) {
  const canvas = document.getElementById('share-card-canvas');
  if (!canvas || !data) return null;
  const ctx = canvas.getContext('2d');
  const W = 1080, H = 1920;

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#070614');
  bg.addColorStop(0.45, '#150f36');
  bg.addColorStop(1, '#09071a');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const glow = ctx.createRadialGradient(W / 2, 560, 40, W / 2, 560, 520);
  glow.addColorStop(0, 'rgba(245, 201, 105, 0.22)');
  glow.addColorStop(1, 'rgba(245, 201, 105, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = 'rgba(255, 251, 235, 0.55)';
  for (let i = 0; i < 65; i++) {
    const x = ((i * 197 + 41) % (W - 60)) + 30;
    const y = ((i * 313 + 79) % (H - 120)) + 60;
    const r = (i % 3) + 1;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.strokeStyle = 'rgba(245, 201, 105, 0.45)';
  ctx.lineWidth = 4;
  ctx.strokeRect(42, 42, W - 84, H - 84);

  ctx.textAlign = 'center';
  ctx.fillStyle = '#fde68a';
  ctx.font = '700 34px "Manrope", sans-serif';
  ctx.fillText('✦  KLIM TAROT  ✦', W / 2, 130);

  ctx.fillStyle = '#ffffff';
  ctx.font = '600 58px "Cormorant Garamond", serif';
  const titleLines = wrapCanvasText(ctx, data.title || 'Расклад Таро', W - 150, 2);
  titleLines.forEach((ln, i) => ctx.fillText(ln, W / 2, 225 + i * 68));

  if (data.subtitle) {
    ctx.fillStyle = '#cbd5e1';
    ctx.font = 'italic 32px "Manrope", sans-serif';
    wrapCanvasText(ctx, data.subtitle, W - 180, 2).forEach((ln, i) => {
      ctx.fillText(ln, W / 2, 370 + i * 42);
    });
  }

  const cards = (data.cards || []).slice(0, 3);
  const count = cards.length;
  const cw = count === 1 ? 360 : count === 2 ? 320 : 276;
  const ch = Math.round(cw * 1.66);
  const gap = 34;
  const totalW = count * cw + Math.max(0, count - 1) * gap;
  const startX = (W - totalW) / 2;
  const startY = 470;

  const loadImg = (src) => new Promise((resolve) => {
    if (!src) return resolve(null);
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => resolve(im);
    im.onerror = () => resolve(null);
    im.src = src;
  });

  const imgs = await Promise.all(cards.map((c) => loadImg(c.card?.img)));
  cards.forEach((item, idx) => {
    const x = startX + idx * (cw + gap);
    const y = startY;
    ctx.save();
    ctx.strokeStyle = 'rgba(245, 201, 105, 0.72)';
    ctx.lineWidth = 4;
    ctx.fillStyle = '#141132';
    ctx.fillRect(x, y, cw, ch);
    ctx.strokeRect(x, y, cw, ch);

    const im = imgs[idx];
    if (im) {
      ctx.save();
      ctx.translate(x + cw / 2, y + ch / 2);
      if (item.reversed) ctx.rotate(Math.PI);
      ctx.drawImage(im, -cw / 2 + 4, -ch / 2 + 4, cw - 8, ch - 8);
      ctx.restore();
    }
    ctx.restore();

    ctx.fillStyle = '#fde68a';
    ctx.font = '700 24px "Manrope", sans-serif';
    ctx.fillText(
      `${item.card?.name || ''}${item.reversed ? ' (🔄)' : ''}`,
      x + cw / 2,
      y + ch + 40
    );
  });

  const boxY = startY + ch + 100;
  ctx.fillStyle = 'rgba(15, 13, 36, 0.88)';
  ctx.strokeStyle = 'rgba(245, 201, 105, 0.35)';
  ctx.lineWidth = 3;
  ctx.fillRect(88, boxY, W - 176, 460);
  ctx.strokeRect(88, boxY, W - 176, 460);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#f5c969';
  ctx.font = '800 26px "Manrope", sans-serif';
  ctx.fillText('КЛЮЧЕВОЙ РАЗБОР', 132, boxY + 58);

  ctx.fillStyle = '#f8fafc';
  ctx.font = '500 32px "Manrope", sans-serif';
  const bodyLines = wrapCanvasText(ctx, data.summary || '', W - 264, 8);
  bodyLines.forEach((ln, i) => ctx.fillText(ln, 132, boxY + 116 + i * 44));

  ctx.textAlign = 'center';
  ctx.fillStyle = '#f5c969';
  ctx.font = '800 34px "Manrope", sans-serif';
  ctx.fillText('@MysticalTarotKlimBot', W / 2, H - 150);
  ctx.fillStyle = '#94a3b8';
  ctx.font = '500 24px "Manrope", sans-serif';
  ctx.fillText('Открой свой расклад, карту дня и совместимость в Telegram', W / 2, H - 102);

  return canvas;
}

function wrapCanvasText(ctx, text, maxW, maxLines = 6) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxW && line) {
      lines.push(line);
      line = w;
      if (lines.length >= maxLines) break;
    } else {
      line = test;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && words.length > 0) {
    lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, '…');
  }
  return lines;
}

async function openShareCardModal(reading) {
  const modal = document.getElementById('share-card-modal');
  if (!modal || !reading) return;
  sound.playTap();
  haptic('light');

  const syn = (reading.synthesis && typeof reading.synthesis === 'object' && reading.synthesis.intro)
    ? reading.synthesis
    : buildSynthesis(reading.spreadName, reading.positions, reading.drawn, reading.question || '');

  const payload = {
    title: reading.spreadName,
    subtitle: reading.question ? `«${reading.question}»` : (reading.spreadDesc || ''),
    cards: reading.drawn || [],
    summary: `${syn.keyAdvice || ''}\n${syn.intro || ''}`.trim(),
    plainText: formatReadingAsPlainText(reading),
  };

  modal.classList.remove('hidden');
  const canvas = await renderStoriesCanvas(payload);

  const btnNative = document.getElementById('btn-share-image-native');
  const btnDownload = document.getElementById('btn-share-download');
  const btnText = document.getElementById('btn-share-text-only');

  if (btnNative) {
    btnNative.onclick = async () => {
      sound.playTap();
      if (canvas && navigator.share && navigator.canShare) {
        try {
          const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
          const file = new File([blob], 'klim-tarot-reading.png', { type: 'image/png' });
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({
              files: [file],
              title: 'KLIM TAROT',
              text: 'Мой расклад в @MysticalTarotKlimBot',
            });
            return;
          }
        } catch (_) {}
      }
      shareContentWithPromo(payload.plainText);
    };
  }

  if (btnDownload) {
    btnDownload.onclick = () => {
      if (!canvas) return;
      sound.playTap();
      const url = canvas.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = url;
      a.download = `klim-tarot-${Date.now()}.png`;
      a.click();
      showToast('📥 Карточка сохранена для Stories');
    };
  }

  if (btnText) {
    btnText.onclick = () => shareContentWithPromo(payload.plainText);
  }
}

/* ── ZODIAC + TAROT COMPATIBILITY ──────────────────────────────── */

function renderZodiacPickers() {
  const renderGrid = (containerId, selectedId, onSelect) => {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.innerHTML = '';
    ZODIAC_SIGNS.forEach((sign) => {
      const btn = document.createElement('button');
      btn.className = `zodiac-pill ${selectedId === sign.id ? 'selected' : ''}`;
      btn.innerHTML = `
        <span class="zodiac-sym">${sign.symbol}</span>
        <span class="zodiac-name">${escapeHtml(sign.name)}</span>
        <span class="zodiac-dates">${escapeHtml(sign.dates)}</span>
      `;
      btn.addEventListener('click', () => {
        sound.playTap();
        haptic('light');
        onSelect(sign.id);
      });
      el.appendChild(btn);
    });
  };

  const signA = ZODIAC_SIGNS.find((s) => s.id === state.compatSignA) || ZODIAC_SIGNS[0];
  const signB = ZODIAC_SIGNS.find((s) => s.id === state.compatSignB) || ZODIAC_SIGNS[4];
  const lblA = document.getElementById('compat-label-a');
  const lblB = document.getElementById('compat-label-b');
  if (lblA) lblA.textContent = `${signA.symbol} ${signA.name}`;
  if (lblB) lblB.textContent = `${signB.symbol} ${signB.name}`;

  renderGrid('zodiac-grid-a', state.compatSignA, (id) => {
    state.compatSignA = id;
    renderZodiacPickers();
  });
  renderGrid('zodiac-grid-b', state.compatSignB, (id) => {
    state.compatSignB = id;
    renderZodiacPickers();
  });
}

async function runCompatibilityCheck() {
  const btn = document.getElementById('btn-calc-compat');
  const signA = ZODIAC_SIGNS.find((s) => s.id === state.compatSignA) || ZODIAC_SIGNS[0];
  const signB = ZODIAC_SIGNS.find((s) => s.id === state.compatSignB) || ZODIAC_SIGNS[4];
  const nameA = document.getElementById('compat-name-a')?.value?.trim() || '';
  const dateA = document.getElementById('compat-date-a')?.value || '';
  const nameB = document.getElementById('compat-name-b')?.value?.trim() || '';
  const dateB = document.getElementById('compat-date-b')?.value || '';
  const context = state.compatContext || 'love';

  const cardEl = document.getElementById('compat-result-card');
  if (!cardEl) return;

  if (btn) btn.disabled = true;
  cardEl.classList.remove('hidden');
  cardEl.innerHTML = `<div class="skeleton-block" style="height:200px;"></div>`;

  const drawn = drawRandomCards(3);
  let res = null;
  try {
    const apiRes = await api.apiCompatAnalyze({
      signA: signA.idx,
      signB: signB.idx,
      nameA,
      dateA,
      nameB,
      dateB,
      context,
      clientCards: drawn.map((d) => ({ cardId: d.card.id, reversed: Boolean(d.reversed) })),
    });
    if (apiRes && apiRes.blocks) {
      res = apiRes;
    }
  } catch (_) {}

  if (!res) {
    res = calculateAdvancedCompatibility({ signA, signB, nameA, dateA, nameB, dateB, context, cards: drawn });
  }
  if (btn) btn.disabled = false;

  const cardsList = res.cards || drawn.map((d, i) => ({
    position: ['Точки притяжения', 'Конфликт и риск', 'Истинные мотивы партнёра'][i],
    card: d.card,
    reversed: d.reversed,
  }));
  cardsList.forEach((it) => preloadCardImage(it.card));

  sound.playCardFlip(true, false);
  haptic(res.score >= 75 ? 'success' : 'medium');

  const r = 34;
  const circ = 2 * Math.PI * r;
  const targetOffset = circ * (1 - (res.score || 50) / 100);
  const pa = res.partnerA || { label: nameA || signA.name, sign: signA, arcanaNum: 1 };
  const pb = res.partnerB || { label: nameB || signB.name, sign: signB, arcanaNum: 1 };
  const elA = ELEMENT_LABELS[signA.el];
  const elB = ELEMENT_LABELS[signB.el];
  const blocks = res.blocks;
  const compatLocked = !hasProAccess() || Boolean(res.compatLocked);

  const lockedBlocksHtml = `
    <div class="compat-block-item is-risk">
      <div class="compat-block-head">
        <span class="compat-block-title">${escapeHtml(blocks.conflicts.title)}</span>
        <span class="compat-block-tag">${escapeHtml(blocks.conflicts.cardName || '')}</span>
      </div>
      <div class="compat-block-body">${escapeHtml(blocks.conflicts.body)}</div>
    </div>

    <div class="compat-block-item">
      <div class="compat-block-head">
        <span class="compat-block-title">${escapeHtml(blocks.motives.title)}</span>
        <span class="compat-block-tag">${escapeHtml(blocks.motives.cardName || '')}</span>
      </div>
      <div class="compat-block-body">${escapeHtml(blocks.motives.body)}</div>
    </div>

    <div class="compat-block-item is-verdict">
      <div class="compat-block-head">
        <span class="compat-block-title">${escapeHtml(blocks.verdict.title)}</span>
        <span class="compat-block-tag">${escapeHtml(blocks.verdict.badge)}</span>
      </div>
      <div class="compat-block-body">${escapeHtml(blocks.verdict.body)}</div>
      ${blocks.verdict.action ? `<div style="margin-top:8px;font-size:12.5px;color:var(--gold-soft);">🎯 Что делать: ${escapeHtml(blocks.verdict.action)}</div>` : ''}
    </div>
  `;

  cardEl.innerHTML = `
    <div class="compat-hero-row">
      <div class="compat-pair-info">
        <div class="compat-pair-title">${signA.symbol} ${escapeHtml(pa.label)} × ${signB.symbol} ${escapeHtml(pb.label)}</div>
        <div class="compat-pair-sub">${elA.icon} ${elA.name} (Аркан ${pa.arcanaNum}) + ${elB.icon} ${elB.name} (Аркан ${pb.arcanaNum})</div>
        <div class="compat-verdict">${escapeHtml(blocks.verdict.badge)}</div>
      </div>
      <div class="compat-gauge">
        <svg viewBox="0 0 82 82">
          <defs>
            <linearGradient id="compatGrad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="#f43f5e"/>
              <stop offset="50%" stop-color="#e879f9"/>
              <stop offset="100%" stop-color="#f5c969"/>
            </linearGradient>
          </defs>
          <circle class="compat-gauge-bg" cx="41" cy="41" r="${r}"/>
          <circle class="compat-gauge-fill" id="compat-gauge-arc" cx="41" cy="41" r="${r}"
            stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${circ.toFixed(1)}"/>
        </svg>
        <div class="compat-gauge-val">${res.score}%</div>
      </div>
    </div>

    <div class="compat-cards-stage" id="compat-cards-stage">
      ${cardsList.map((item, idx) => {
        const cardBlurred = compatLocked && idx >= 1;
        return `
          <div class="compat-tarot-mini ${item.reversed ? 'reversed' : ''} ${cardBlurred ? 'is-paywall-blurred' : ''}" data-compat-card-idx="${idx}">
            <img src="${escapeHtml(item.card?.img || '')}" alt="${escapeHtml(item.card?.name || '')}" />
            <div class="compat-tarot-pos">${escapeHtml(item.position)}</div>
            <div class="compat-tarot-name">${cardBlurred ? '🔒 PRO' : `${escapeHtml(item.card?.name || '')}${item.reversed ? ' 🔄' : ''}`}</div>
          </div>
        `;
      }).join('')}
    </div>

    <div class="compat-block-list">
      <div class="compat-block-item">
        <div class="compat-block-head">
          <span class="compat-block-title">${escapeHtml(blocks.attraction.title)}</span>
          <span class="compat-block-tag">${escapeHtml(blocks.attraction.cardName || '')}</span>
        </div>
        ${(() => {
          const fullTxt = String(blocks.attraction.body || '').trim();
          const splitAt = fullTxt.indexOf('. ');
          if (splitAt > 35 && fullTxt.length > splitAt + 35) {
            const shortPart = fullTxt.slice(0, splitAt + 1);
            const restPart = fullTxt.slice(splitAt + 2);
            return `
              <div class="compat-block-body">${escapeHtml(shortPart)}</div>
              <div class="tarot-spoiler-wrap">
                <button type="button" class="tarot-spoiler-btn" aria-expanded="false" data-compat-spoiler>
                  <span>📖 Подробный разбор</span>
                  <span class="tarot-spoiler-arrow">▾</span>
                </button>
                <div class="tarot-spoiler-panel"><div class="reading-micro-block">${escapeHtml(restPart)}</div></div>
              </div>
            `;
          }
          return `<div class="compat-block-body">${escapeHtml(fullTxt)}</div>`;
        })()}
      </div>

      ${compatLocked ? `
        <div class="paywall-blur-wrap">
          <div class="paywall-blur-content">${lockedBlocksHtml}</div>
          <div class="paywall-overlay-cta">
            <div class="paywall-overlay-title">🔒 Зоны конфликтов, мотивы и вердикт скрыты в Free</div>
            <button type="button" class="btn-fusion-primary btn-unlock-paywall" id="btn-unlock-compat-pro">
              Открыть полный разбор в PRO
            </button>
          </div>
        </div>
      ` : lockedBlocksHtml}
    </div>

    <div class="compat-actions" style="margin-top:14px;">
      <button class="btn-glass-secondary" id="btn-share-compat">Карточка союза 💌</button>
      <button class="btn-glass-secondary" id="btn-compat-love-spread">Глубокий расклад 💞</button>
    </div>
  `;

  cardEl.querySelectorAll('[data-compat-spoiler]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sound.playTap();
      haptic('selection');
      const expanded = btn.classList.toggle('is-expanded');
      btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      btn.nextElementSibling?.classList.toggle('is-open', expanded);
    });
  });

  if (compatLocked) {
    document.getElementById('btn-unlock-compat-pro')?.addEventListener('click', () => {
      sound.playTap();
      haptic('medium');
      if (typeof openCheckoutSheet === 'function') openCheckoutSheet('trial');
      else navigateTo('plans');
    });
  }

  spawnSparkles(cardEl, 10);
  requestAnimationFrame(() => {
    const arc = document.getElementById('compat-gauge-arc');
    if (arc) arc.style.strokeDashoffset = targetOffset.toFixed(1);
  });

  cardEl.querySelectorAll('[data-compat-card-idx]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.compatCardIdx);
      if (compatLocked && idx >= 1) {
        haptic('warning');
        sound.playTap();
        showToast('⚡ Полные арканы совместимости доступны в PRO');
        navigateTo('plans');
        return;
      }
      const it = cardsList[idx];
      if (it?.card) openCardModal(it.card, Boolean(it.reversed));
    });
  });

  document.getElementById('btn-compat-love-spread')?.addEventListener('click', () => {
    const loveSpread = SPREADS.find((s) => s.key === 'love_simple');
    if (loveSpread) startDrawSession(loveSpread);
  });

  document.getElementById('btn-share-compat')?.addEventListener('click', () => {
    const compatReading = {
      spreadKey: 'compatibility',
      spreadName: `Совместимость: ${pa.label} и ${pb.label}`,
      spreadDesc: `${blocks.verdict.badge} · Индекс ${res.score}%`,
      positions: cardsList.map((c) => c.position),
      drawn: cardsList.map((c) => ({ card: c.card, reversed: Boolean(c.reversed) })),
      synthesis: {
        intro: blocks.attraction.body,
        arc: blocks.conflicts.body,
        keyAdvice: blocks.verdict.body,
      },
      question: `${signA.symbol} ${signA.name} + ${signB.symbol} ${signB.name} (${res.score}%)`,
    };
    openShareCardModal(compatReading);
  });

  cardEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Ensure background looping videos & ambient playlist start immediately on entry
function unlockMediaOnEntry() {
  document.querySelectorAll('video').forEach((v) => {
    v.muted = true;
    v.play().catch(() => {});
  });
  sound.startAmbience();
}
unlockMediaOnEntry();
window.addEventListener('pointerdown', unlockMediaOnEntry, { once: true });
window.addEventListener('touchstart', unlockMediaOnEntry, { once: true });

// Ставим музыку на паузу при сворачивании (и возобновляем только если пользователь сам её включил)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (sound.bgm && !sound.bgm.paused) sound.bgm.pause();
  } else if (sound.enabled && sound.bgmEnabled && sound.bgm) {
    sound.bgm.play().catch(() => {});
  }
});

// Boot
initCosmosCanvas();

// Seamless video loops for all background videos
requestAnimationFrame(() => {
  setTimeout(() => {
    const heroVid = document.querySelector('.hero-bg-video');
    if (heroVid) initSeamlessLoop(heroVid);
    const mainVid = document.getElementById('main-bg-video');
    if (mainVid) initSeamlessLoop(mainVid);
    const spreadsVid = document.querySelector('.spreads-bg-video');
    if (spreadsVid) initSeamlessLoop(spreadsVid);
  }, 800);
});

updateSoundIcon();
refreshHomeBanner();
setInterval(refreshHomeBanner, 1000);
updateHistoryCounter();
renderFeaturedSpreads();
renderSpreadTabs();
renderSpreadsList();
renderFriendSpreads();
renderPsychPrecheck();
renderPsychTabs();
renderPsychGuides();
renderZodiacPickers();
renderDictTabs();
renderDictGrid();
bindEvents();
randomizeHeroSubtitle();

// 🖱️ Надёжная прокрутка колёсиком мыши на компьютерах в Telegram Desktop
window.addEventListener('wheel', (e) => {
  if (e.defaultPrevented) return;
  const openModal = document.querySelector('.modal-backdrop:not(.hidden) .modal-sheet');
  if (openModal) {
    openModal.scrollTop += e.deltaY;
    return;
  }
  window.scrollBy({ top: e.deltaY, behavior: 'auto' });
}, { passive: true });
updateProModeUI();

// Показываем поздравление с триалом ТОЛЬКО когда сервер подтвердил trial=1 в URL запуска
function checkAndShowWelcomeGift() {
  const giftModal = document.getElementById('gift-modal');
  if (!giftModal) return;

  const alreadyShown = localStorage.getItem('klim_tarot_gift_claimed') === 'true';
  const params = new URLSearchParams(window.location.search);
  const isTrialLaunch = params.get('trial') === '1' || params.get('refgift') === '1';
  const isRefGift = params.get('refgift') === '1';

  if (alreadyShown || !isTrialLaunch) {
    return;
  }

  const titleEl = document.getElementById('gift-modal-title');
  const subEl = document.getElementById('gift-modal-subtitle');
  if (titleEl && subEl) {
    if (isRefGift) {
      titleEl.textContent = 'Тебе подарок от друга — 24 часа режима PRO бесплатно';
      subEl.textContent = 'Переход по приглашению открыл 24 часа полного режима PRO: все карты, трезвый разбор, Тень и AI-чат без ограничений.';
    } else {
      titleEl.textContent = '24 часа режима PRO бесплатно!';
      subEl.textContent = 'Полный доступ ко всем закрытым инструментам Таро уже активирован на 1 день.';
    }
  }

  setTimeout(() => {
    giftModal.classList.remove('hidden');
    sound.playShuffle();
    haptic('success');
  }, 450);

  const closeBtn = document.getElementById('btn-close-gift-modal');
  const claimBtn = document.getElementById('btn-gift-claim');
  const inviteBtn = document.getElementById('btn-gift-invite');

  const closeGift = () => {
    giftModal.classList.add('hidden');
    localStorage.setItem('klim_tarot_gift_claimed', 'true');
    haptic('medium');
  };

  closeBtn?.addEventListener('click', closeGift);
  giftModal.addEventListener('click', (e) => {
    if (e.target === giftModal) closeGift();
  });

  claimBtn?.addEventListener('click', () => {
    closeGift();
    sound.playShuffle();
    haptic('success');
    showToast('🎉 24 часа режима PRO активированы! Приятных раскладов!');
  });

  inviteBtn?.addEventListener('click', () => {
    sound.playTap();
    haptic('medium');
    const uid = getTelegramUserId() || '';
    const refParam = uid ? `start=ref_${uid}` : 'start=ref';
    const refLink = `https://t.me/MysticalTarotKlimBot?${refParam}`;
    const shareText = '✨ Дарю тебе 24 часа бесплатного PRO-доступа в KLIM TAROT! 78 карт, Карта дня и расклады тут 👇';
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent(shareText)}`;
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(shareUrl);
    } else {
      window.open(shareUrl, '_blank');
    }
  });
}
checkAndShowWelcomeGift();

// Preload today's card immediately if already drawn
const _savedDaily = getDailyCard();
if (_savedDaily?.card) preloadCardImage(_savedDaily.card);

/* ══════════════════════════════════════════════════════════════
   🎡 КОЛЕСО ФОРТУНЫ & ОСКОЛКИ СУДЬБЫ (X АРКАН)
   ══════════════════════════════════════════════════════════════ */
/* ══════════════════════════════════════════════════════════════
   🎡 КОЛЕСО ФОРТУНЫ & ОСКОЛКИ СУДЬБЫ (X АРКАН)
   ══════════════════════════════════════════════════════════════ */

// 🥠 Печенье судьбы / Личные предсказания от карт Таро
const FORTUNE_PREDICTIONS = [
  "✨ Карты шепчут: сегодняшнее маленькое решение приведёт к большому счастливому повороту событий. Доверьтесь первому порыву!",
  "🌱 Энергия Императрицы с вами: всё, во что вы вложите заботу и внимание сегодня, принесёт щедрые и радостные плоды.",
  "☀️ Аркан Солнце озаряет ваш путь: сомнение, тревожившее вас последние дни, растает как утренний туман до заката.",
  "🗝️ Маг напоминает: все нужные инструменты и внутренние ресурсы уже в ваших руках. Перестаньте сомневаться — начните!",
  "🌊 Мудрость Воды: отпустите излишний контроль в одном незначительном вопросе. Позвольте миру приятно удивить вас сегодня.",
  "🍀 Колесо Фортуны поворачивается в вашу пользу: ждите неожиданного тёплого сообщения или счастливой случайной встречи!",
  "🕊️ Аркан Мир: сделайте глубокий вдох и отпустите недавнее напряжение. Ситуация складывается самым гармоничным образом.",
  "💎 Карта Силы: вы гораздо сильнее и выносливее, чем вам кажется. Любое препятствие сегодня окажется лишь ступенькой вверх.",
  "🔮 Верховная Жрица говорит: обратите внимание на сегодняшний сон или знак — Вселенная передаёт вам важную подсказку.",
  "🕯️ Отшельник дарит ясность: всего 10 минут тишины наедине с собой сегодня откроют верный ответ на давний вопрос.",
  "⚡ Башня освобождает пространство: если какие-то планы изменились — радуйтесь, судьба расчищает место для лучшего!",
  "🍷 Туз Кубков переполнен любовью: проявите искреннее душевное тепло, и оно вернётся к вам стократной поддержкой.",
  "⚔️ Туз Мечей приносит кристальную ясность: сегодня вы увидите истинную суть ситуации без иллюзий и лишних сомнений.",
  "🪙 Туз Пентаклей стучится в дверь: новая материальная возможность уже рядом, проявите практичность и сделайте шаг.",
  "🔥 Рыцарь Жезлов зажигает огонь: смелая идея ждёт воплощения. Действуйте решительно, удача на стороне смелых!",
  "🌟 Аркан Звезда: ваш внутренний свет ведёт вас в верном направлении. До заветной мечты осталось гораздо меньше, чем кажется.",
  "🦋 Умеренность дарит внутренний покой: буря улеглась, наступает период гармонии, исцеления и душевного равновесия.",
  "🧭 Шут зовёт в новое приключение: позвольте себе лёгкость и непосредственность сегодня — день полон чистой магии!",
  "🌺 Влюблённые благословляют выбор: выбирайте то, к чему искренне тянется сердце, а не то, что диктует страх.",
  "⚖️ Справедливость на вашей стороне: правда и порядок восторжествуют. Сохраняйте внутреннее достоинство и покой.",
  "💫 Колесница несёт к победе: направьте энергию в одну главную цель, не распыляясь, и триумф будет за вами!",
  "🌙 Луна раскрывает интуицию: доверяйте не словам, а своим глубинным ощущениям — внутренний компас не ошибётся.",
  "🌾 Восьмёрка Пентаклей: мастерство растёт с каждым днём. Труд, вложенный с душой, скоро принесёт заслуженное признание.",
  "🎉 Четвёрка Жезлов: повод для праздника и радости уже на пороге. Разделите приятные моменты с теми, кто вам дорог!"
];

function pickRandomFortunePrediction() {
  return FORTUNE_PREDICTIONS[Math.floor(Math.random() * FORTUNE_PREDICTIONS.length)];
}

function showFortuneCookieModal(prediction) {
  const modal = document.getElementById('fortune-cookie-modal');
  const textEl = document.getElementById('fortune-cookie-text');
  if (textEl) textEl.textContent = prediction;

  localStorage.setItem('klim_tarot_last_prediction', JSON.stringify({
    text: prediction,
    timestamp: Date.now()
  }));

  if (modal) {
    modal.classList.remove('hidden');
    sound.playCardPick(1);
    haptic('success');
  }

  const closeBtn = document.getElementById('btn-fortune-accept');
  const backdrop = document.getElementById('fortune-cookie-backdrop');

  const closeModal = () => {
    sound.playTap();
    modal?.classList.add('hidden');
    if (typeof updateProfileUI === 'function') updateProfileUI();
  };

  closeBtn?.replaceWith(closeBtn.cloneNode(true));
  backdrop?.replaceWith(backdrop.cloneNode(true));

  document.getElementById('btn-fortune-accept')?.addEventListener('click', closeModal);
  document.getElementById('fortune-cookie-backdrop')?.addEventListener('click', closeModal);

  renderShardsUI();
}

// Секторы Колеса Фортуны (в точности совпадают с эталонным скриншотом по часовой стрелке от 12:00)
// Шанс на Талисман Удачи и Мудрость Таро (предсказание) существенно повышен по просьбе пользователя!
const WHEEL_SECTORS = [
  { label: '+3 Осколка', icon: '💎', type: 'shard', val: 3, weight: 1.0, bg1: '#854d0e', bg2: '#ca8a04', border: '#fde047', text: '#fefce8' },
  { label: 'Мудрость Таро', icon: '🥠', type: 'prediction', weight: 3.5, bg1: '#9a3412', bg2: '#ea580c', border: '#fdba74', text: '#fff7ed' },
  { label: '+1 Осколок', icon: '🔮', type: 'shard', val: 1, weight: 2.5, bg1: '#3b0764', bg2: '#7c3aed', border: '#c084fc', text: '#f3e8ff' },
  { label: 'Супер-джекпот!', icon: '🎉', type: 'jackpot', val: 3, weight: 0.8, bg1: '#881337', bg2: '#e11d48', border: '#fb7185', text: '#fff1f2' },
  { label: 'Дно колоды', icon: '🌑', type: 'feature_shadow', weight: 2.0, bg1: '#1e3a8a', bg2: '#2563eb', border: '#60a5fa', text: '#eff6ff' },
  { label: '+2 Осколка', icon: '✨', type: 'shard', val: 2, weight: 2.0, bg1: '#581c87', bg2: '#9333ea', border: '#d8b4fe', text: '#faf5ff' },
  { label: 'Талисман Удачи', icon: '🍀', type: 'talisman', weight: 3.5, bg1: '#064e3b', bg2: '#059669', border: '#34d399', text: '#ecfdf5' },
  { label: '4 Стихии', icon: '🌊', type: 'feature_elements', weight: 2.0, bg1: '#155e75', bg2: '#06b6d4', border: '#67e8f9', text: '#ecfeff' },
];

let wheelState = {
  currentAngle: 0,
  isSpinning: false,
};

function getShardsCount() {
  return parseInt(localStorage.getItem('klim_tarot_shards') || '0', 10);
}

function setShardsCount(cnt) {
  CloudSync.set('klim_tarot_shards', String(Math.max(0, cnt)));
  renderShardsUI();
}

function renderShardsUI() {
  const cnt = getShardsCount();
  const isOwner = isAppOwner();
  const hasPro = hasProAccess();
  const now = Date.now();

  // 1. Wheel view
  const wheelNumEl = document.getElementById('shards-num');
  if (wheelNumEl) wheelNumEl.textContent = cnt;

  const wheelSlots = document.querySelectorAll('#shards-slots .shard-slot');
  wheelSlots.forEach((slot, idx) => {
    slot.classList.toggle('filled', idx < cnt);
  });

  const wheelForgeBtn = document.getElementById('btn-forge-shards');
  if (wheelForgeBtn) {
    if (cnt >= 5) {
      wheelForgeBtn.classList.remove('disabled');
      wheelForgeBtn.textContent = '✨ Собрать 5 осколков (+2 дня PRO)!';
    } else {
      wheelForgeBtn.classList.add('disabled');
      wheelForgeBtn.textContent = `✨ Собрать 5 осколков (нужно ещё ${5 - cnt})`;
    }
  }

  // 2. Profile view (Осколки и Инвентарь для всех пользователей)
  const profileNumEl = document.getElementById('profile-shards-num');
  if (profileNumEl) profileNumEl.textContent = cnt;

  const profileSlots = document.querySelectorAll('#profile-shards-slots .shard-slot');
  profileSlots.forEach((slot, idx) => {
    slot.classList.toggle('filled', idx < cnt);
  });

  const profileForgeBtn = document.getElementById('btn-profile-forge-shards');
  if (profileForgeBtn) {
    if (cnt >= 5) {
      profileForgeBtn.classList.remove('disabled');
      profileForgeBtn.textContent = '✨ Собрать (+2 дня PRO)';
    } else {
      profileForgeBtn.classList.add('disabled');
      profileForgeBtn.textContent = `Собрать (${cnt}/5)`;
    }
  }

  // 3. Profile Stats Grid Shards Box
  const statShards = document.getElementById('profile-stat-shards');
  if (statShards) statShards.textContent = `${cnt} / 5`;

  // 4. Profile Inventory Items с обратным отсчетом 1-часовых бонусов
  const talisExp = parseInt(localStorage.getItem('klim_tarot_item_talisman') || '0', 10);
  const hasTalisman = talisExp > now;
  const talismanBadge = document.getElementById('inv-item-talisman');
  const talismanStatus = document.getElementById('inv-status-talisman');
  if (talismanBadge && talismanStatus) {
    talismanBadge.classList.toggle('active', hasTalisman);
    talismanStatus.textContent = hasTalisman ? 'Активен сегодня ✨' : 'В Колесе Фортуны';
  }

  const shadowExp = parseInt(localStorage.getItem('klim_tarot_item_shadow_exp') || '0', 10);
  const hasShadowBonus = shadowExp > now;
  const hasShadow = isOwner || hasPro || hasShadowBonus;
  const shadowBadge = document.getElementById('inv-item-shadow');
  const shadowStatus = document.getElementById('inv-status-shadow');
  if (shadowBadge && shadowStatus) {
    shadowBadge.classList.toggle('active', hasShadow);
    if (isOwner || hasPro) {
      shadowStatus.textContent = '⚡ PRO Навсегда';
    } else if (hasShadowBonus) {
      const rem = shadowExp - now;
      const mins = Math.floor(rem / 60000);
      const secs = Math.floor((rem % 60000) / 1000);
      shadowStatus.textContent = `⏳ ${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')} (PRO 30м)`;
    } else {
      shadowStatus.textContent = '🔒 Закрыт';
    }
  }

  const elementsExp = parseInt(localStorage.getItem('klim_tarot_item_elements_exp') || '0', 10);
  const hasElementsBonus = elementsExp > now;
  const hasElements = isOwner || hasPro || hasElementsBonus;
  const elementsBadge = document.getElementById('inv-item-elements');
  const elementsStatus = document.getElementById('inv-status-elements');
  if (elementsBadge && elementsStatus) {
    elementsBadge.classList.toggle('active', hasElements);
    if (isOwner || hasPro) {
      elementsStatus.textContent = '⚡ PRO Навсегда';
    } else if (hasElementsBonus) {
      const rem = elementsExp - now;
      const mins = Math.floor(rem / 60000);
      const secs = Math.floor((rem % 60000) / 1000);
      elementsStatus.textContent = `⏳ ${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')} (PRO 30м)`;
    } else {
      elementsStatus.textContent = '🔒 Закрыт';
    }
  }

  const promoDiscount = localStorage.getItem('klim_tarot_promo_discount');
  const discountBadge = document.getElementById('inv-item-discount');
  const discountStatus = document.getElementById('inv-status-discount');
  if (discountBadge && discountStatus) {
    const hasDiscount = !!promoDiscount;
    discountBadge.classList.toggle('active', hasDiscount);
    discountStatus.textContent = hasDiscount ? `Скидка ${promoDiscount}% активна` : 'Не активирована';
  }

  // 5. Карточка личного предсказания в профиле
  const predCard = document.getElementById('profile-prediction-card');
  const predText = document.getElementById('profile-prediction-text');
  const savedPred = localStorage.getItem('klim_tarot_last_prediction');
  if (predCard && predText) {
    if (savedPred) {
      try {
        const parsed = JSON.parse(savedPred);
        predText.textContent = parsed.text || savedPred;
      } catch (e) {
        predText.textContent = savedPred;
      }
      predCard.classList.remove('hidden');
    } else {
      predCard.classList.add('hidden');
    }
  }
}

async function forgeShardsAction() {
  const cnt = getShardsCount();
  if (cnt < 5) return;
  try {
    const res = await api.apiForgeShards();
    if (res && res.status === 'ok') {
      setShardsCount(Number(res.shards || 0));
      state.serverProAccess = true;
      state.isProMode = true;
      localStorage.setItem('klim_tarot_pro_granted', 'true');
      localStorage.setItem('klim_tarot_pro_mode', 'true');
      updateProDaysUI();
      renderShardsUI();
      if (typeof updateProfileUI === 'function') updateProfileUI();
      syncWithServer();
      sound.playShuffle();
      haptic('success');
      showToast('🎉 5 осколков объединены! Вам начислено +2 дня режима PRO!');
      return;
    }
  } catch (err) {
    showToast(err?.message || 'Нужно минимум 5 Осколков Судьбы.');
    return;
  }
}

function drawWheel(angle = 0) {
  const canvas = document.getElementById('wheel-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const size = canvas.width;
  const center = size / 2;
  const radius = center - 8;
  const numSectors = WHEEL_SECTORS.length;
  const arc = (2 * Math.PI) / numSectors;

  ctx.clearRect(0, 0, size, size);

  ctx.save();
  ctx.translate(center, center);

  // 1. Внешнее золотое руническое кольцо (обод)
  const outerGrad = ctx.createLinearGradient(-radius, -radius, radius, radius);
  outerGrad.addColorStop(0, '#fde047');
  outerGrad.addColorStop(0.25, '#d97706');
  outerGrad.addColorStop(0.5, '#fef08a');
  outerGrad.addColorStop(0.75, '#b45309');
  outerGrad.addColorStop(1, '#eab308');

  ctx.beginPath();
  ctx.arc(0, 0, radius + 4, 0, 2 * Math.PI);
  ctx.fillStyle = '#0b0816';
  ctx.fill();
  ctx.lineWidth = 6;
  ctx.strokeStyle = outerGrad;
  ctx.stroke();

  // 2. Вращающиеся секторы
  ctx.rotate(angle);

  // Смещение, чтобы граница между сектором 7 и 0 была строго на 12 часах (-Math.PI/2)
  const angleOffset = -Math.PI / 2;

  for (let i = 0; i < numSectors; i++) {
    const sec = WHEEL_SECTORS[i];
    const startAngle = angleOffset + i * arc;
    const endAngle = startAngle + arc;

    // Сектор
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, radius - 2, startAngle, endAngle);
    ctx.closePath();

    const secGrad = ctx.createRadialGradient(0, 0, 15, 0, 0, radius);
    secGrad.addColorStop(0, sec.bg1);
    secGrad.addColorStop(1, sec.bg2);
    ctx.fillStyle = secGrad;
    ctx.fill();

    // Золотая граница сектора
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(253, 224, 71, 0.45)';
    ctx.stroke();

    // Текст и иконка (выровнены по радиусу к центру)
    const midAngle = startAngle + arc / 2;
    ctx.save();
    ctx.rotate(midAngle);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
    ctx.shadowBlur = 4;
    ctx.fillStyle = sec.text;
    ctx.font = 'bold 11px sans-serif';
    ctx.fillText(`${sec.icon} ${sec.label}`, radius - 24, 0);
    ctx.restore();
  }

  // 3. Рунические глифы Аркана X по внешнему ободу
  const runes = ['ᚠ', 'ᚢ', 'ᚦ', 'ᚨ', 'ᚱ', 'ᚲ', 'ᚷ', 'ᚹ', 'ᚺ', 'ᚾ', 'ᛁ', 'ᛃ', 'ᛇ', 'ᛈ', 'ᛉ', 'ᛋ'];
  for (let r = 0; r < 16; r++) {
    const rAngle = angleOffset + (r * (Math.PI / 8)) + (Math.PI / 16);
    ctx.save();
    ctx.rotate(rAngle);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fde047';
    ctx.font = '9px serif';
    ctx.shadowColor = 'rgba(253, 224, 71, 0.5)';
    ctx.shadowBlur = 3;
    ctx.fillText(runes[r % runes.length], radius - 7, 0);
    ctx.restore();
  }

  // 4. Драгоценные камни на стыках секторов
  const gemColors = ['#38bdf8', '#facc15', '#c084fc', '#f43f5e', '#3b82f6', '#a855f7', '#10b981', '#06b6d4'];
  for (let g = 0; g < numSectors; g++) {
    const gAngle = angleOffset + g * arc;
    ctx.save();
    ctx.rotate(gAngle);
    ctx.translate(radius - 1, 0);

    // Золотое гнездо камня
    ctx.beginPath();
    ctx.arc(0, 0, 5, 0, 2 * Math.PI);
    ctx.fillStyle = '#d97706';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#fef08a';
    ctx.stroke();

    // Сам кристалл с ярким свечением
    ctx.beginPath();
    ctx.arc(0, 0, 3, 0, 2 * Math.PI);
    ctx.fillStyle = gemColors[g % gemColors.length];
    ctx.shadowColor = gemColors[g % gemColors.length];
    ctx.shadowBlur = 6;
    ctx.fill();

    ctx.restore();
  }

  // Внутреннее тонкое золотое кольцо
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.36, 0, 2 * Math.PI);
  ctx.lineWidth = 2;
  ctx.strokeStyle = outerGrad;
  ctx.stroke();

  ctx.restore();

  // 5. Центральный медальон Аркана X Колеса Фортуны
  ctx.save();
  ctx.translate(center, center);

  const hubGrad = ctx.createRadialGradient(0, 0, 2, 0, 0, 26);
  hubGrad.addColorStop(0, '#fef08a');
  hubGrad.addColorStop(0.35, '#d97706');
  hubGrad.addColorStop(0.75, '#78350f');
  hubGrad.addColorStop(1, '#1c1917');

  ctx.beginPath();
  ctx.arc(0, 0, 25, 0, 2 * Math.PI);
  ctx.fillStyle = hubGrad;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#fde047';
  ctx.shadowColor = 'rgba(253, 224, 71, 0.7)';
  ctx.shadowBlur = 8;
  ctx.stroke();

  // Внутренняя золотая каймa
  ctx.beginPath();
  ctx.arc(0, 0, 21, 0, 2 * Math.PI);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(253, 224, 71, 0.5)';
  ctx.stroke();

  // Римская цифра X (10 Аркан)
  ctx.shadowBlur = 4;
  ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#1c1917';
  ctx.font = 'bold 20px "Cormorant Garamond", "Times New Roman", serif';
  ctx.fillText('X', 0, 1);

  ctx.restore();
}

function checkWheelCooldown() {
  const lastSpin = parseInt(localStorage.getItem('klim_tarot_wheel_last') || '0', 10);
  const now = Date.now();
  const cooldown = 5 * 3600 * 1000;
  const diff = cooldown - (now - lastSpin);

  const spinBtn = document.getElementById('btn-spin-wheel');
  const cdWrap = document.getElementById('wheel-cooldown-wrap');
  const cdTimer = document.getElementById('wheel-cooldown-timer');

  if (diff > 0) {
    if (spinBtn) spinBtn.classList.add('disabled');
    if (cdWrap) cdWrap.classList.remove('hidden');
    const hrs = Math.floor(diff / 3600000);
    const mins = Math.floor((diff % 3600000) / 60000);
    const secs = Math.floor((diff % 60000) / 1000);
    if (cdTimer) {
      cdTimer.textContent = `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return false;
  } else {
    if (spinBtn) spinBtn.classList.remove('disabled');
    if (cdWrap) cdWrap.classList.add('hidden');
    return true;
  }
}

function pickWinningSector() {
  const totalWeight = WHEEL_SECTORS.reduce((sum, s) => sum + (s.weight || 1), 0);
  let r = Math.random() * totalWeight;
  for (let i = 0; i < WHEEL_SECTORS.length; i++) {
    const w = WHEEL_SECTORS[i].weight || 1;
    if (r < w) return i;
    r -= w;
  }
  return 1;
}

async function spinWheel() {
  if (wheelState.isSpinning || !checkWheelCooldown()) return;
  wheelState.isSpinning = true;

  const spinBtn = document.getElementById('btn-spin-wheel');
  if (spinBtn) spinBtn.classList.add('disabled');

  sound.playShuffle();
  haptic('medium');

  let winningIndex = pickWinningSector();
  let serverRes = null;
  try {
    const res = await api.apiSpinWheel();
    if (res && typeof res.sectorIndex === 'number') {
      winningIndex = res.sectorIndex;
      serverRes = res;
    }
  } catch (err) {
    if (err?.status === 429) {
      wheelState.isSpinning = false;
      const cdMs = Number(err.data?.wheelCooldownMs || 300000);
      state.wheelCooldownUntil = Date.now() + cdMs;
      checkWheelCooldown();
      showToast('⏳ Колесо перезаряжается.');
      return;
    }
  }

  const numSectors = WHEEL_SECTORS.length;
  const arc = (2 * Math.PI) / numSectors;

  const jitter = (Math.random() - 0.5) * (arc * 0.35);
  const totalRounds = 6 + Math.floor(Math.random() * 3);
  const curNorm = wheelState.currentAngle % (2 * Math.PI);
  let destOffset = (2 * Math.PI) - ((winningIndex + 0.5) * arc) + jitter;
  destOffset = ((destOffset % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);

  let delta = destOffset - curNorm;
  if (delta < 0) delta += 2 * Math.PI;

  const targetAngle = wheelState.currentAngle + totalRounds * 2 * Math.PI + delta;
  const duration = 4600;
  const startAngle = wheelState.currentAngle;
  const startTime = performance.now();
  let lastSliceIdx = -1;

  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
  }

  function frame(now) {
    const elapsed = now - startTime;
    const progress = Math.min(1, elapsed / duration);
    const eased = easeOutCubic(progress);

    wheelState.currentAngle = startAngle + (targetAngle - startAngle) * eased;
    drawWheel(wheelState.currentAngle);

    const curSlice = Math.floor(wheelState.currentAngle / arc);
    if (curSlice !== lastSliceIdx) {
      lastSliceIdx = curSlice;
      sound.playWheelTick();
      haptic('selection');
    }

    if (progress < 1) {
      requestAnimationFrame(frame);
    } else {
      wheelState.isSpinning = false;
      CloudSync.set('klim_tarot_wheel_last', String(Date.now()));
      if (serverRes) {
        if (typeof serverRes.wheelCooldownMs === 'number') {
          state.wheelCooldownUntil = Date.now() + serverRes.wheelCooldownMs;
        }
        if (serverRes.bonuses) {
          state.bonuses = serverRes.bonuses;
        }
        if (typeof serverRes.shards === 'number') {
          setShardsCount(serverRes.shards);
        }
      }
      checkWheelCooldown();
      const finalSector = serverRes?.sector || WHEEL_SECTORS[winningIndex];
      applyWheelReward(finalSector, serverRes);
    }
  }

  requestAnimationFrame(frame);
}

function applyWheelReward(prize, serverRes = null) {
  sound.playCardPick(0);
  haptic('success');

  if (prize.type === 'shard' || prize.type === 'jackpot') {
    const nextVal = serverRes && typeof serverRes.shards === 'number'
      ? serverRes.shards
      : getShardsCount() + (prize.val || 1);
    setShardsCount(nextVal);
    if ((prize.val || 0) >= 3) {
      showToast(`💎 СУПЕР-ДЖЕКПОТ: +${prize.val} Осколка Судьбы! (Всего: ${nextVal}/5)`);
    } else {
      showToast(`🔮 Вы выиграли: ${prize.label}! (Собрано: ${nextVal}/5)`);
    }
  } else if (prize.type === 'talisman') {
    localStorage.setItem('klim_tarot_item_talisman', String(Date.now() + 86400000));
    showToast('🍀 Вы выиграли Талисман Удачи! Действует 24 часа.');
  } else if (prize.type === 'prediction' || prize.type === 'wisdom') {
    const pred = prize.prediction || pickRandomFortunePrediction();
    showFortuneCookieModal(pred);
  } else if (prize.type === 'feature_shadow') {
    const exp = serverRes?.bonusUntilMs || (Date.now() + 1800000);
    localStorage.setItem('klim_tarot_item_shadow_exp', String(exp));
    localStorage.setItem('klim_tarot_item_shadow', 'true');
    showToast('🌑 Вы выиграли «Теневой Аркан» (Дно колоды) из режима PRO на 30 минут!');
  } else if (prize.type === 'feature_elements') {
    const exp = serverRes?.bonusUntilMs || (Date.now() + 1800000);
    localStorage.setItem('klim_tarot_item_elements_exp', String(exp));
    localStorage.setItem('klim_tarot_item_elements', 'true');
    showToast('🌊 Вы выиграли «Баланс 4 стихий» из режима PRO на 30 минут!');
  }
  renderShardsUI();
}

function initFortuneWheel() {
  renderShardsUI();
  drawWheel(0);
  checkWheelCooldown();
  setInterval(checkWheelCooldown, 1000);
  setInterval(renderShardsUI, 1000); // Динамический обратный отсчет таймеров 30м бонусов

  document.getElementById('btn-spin-wheel')?.addEventListener('click', spinWheel);
  document.getElementById('btn-forge-shards')?.addEventListener('click', forgeShardsAction);
  document.getElementById('btn-profile-forge-shards')?.addEventListener('click', forgeShardsAction);
}

/* ══════════════════════════════════════════════════════════════
   💌 ПРИГЛАШЕНИЕ ДРУЗЕЙ & ЛИДЕРБОРД
   ══════════════════════════════════════════════════════════════ */
const MOCK_LEADERBOARD = [
  { name: 'Klim (Владелец)', user: '@im_klim', count: 18, days: '+36 дн.', badge: '👑 Чемпион' },
  { name: 'Алина Таро', user: '@alina_tarot', count: 11, days: '+22 дн.', badge: '🌟 Мастер' },
  { name: 'Михаил С.', user: '@misha_sky', count: 8, days: '+16 дн.', badge: '✨ Искатель' },
  { name: 'София В.', user: '@sofia_v', count: 5, days: '+10 дн.', badge: '🔮 Практик' },
  { name: 'Даниил', user: '@danya_k', count: 4, days: '+8 дн.', badge: '🌿 Новичок' },
];

function initInviteAndLeaderboard() {
  const uid = getTelegramUserId() || '';
  const refLink = `https://t.me/MysticalTarotKlimBot?start=ref_${uid || 'vip'}`;

  const inputEl = document.getElementById('input-referral-link');
  if (inputEl) inputEl.value = refLink;

  const copyBtn = document.getElementById('btn-copy-link');
  copyBtn?.addEventListener('click', () => {
    sound.playTap();
    haptic('light');
    if (navigator.clipboard) {
      navigator.clipboard.writeText(refLink).then(() => {
        showToast('📋 Ссылка амбассадора скопирована!');
      });
    } else {
      inputEl?.select();
      document.execCommand('copy');
      showToast('📋 Ссылка скопирована!');
    }
  });

  const shareBtn = document.getElementById('btn-share-telegram');
  shareBtn?.addEventListener('click', () => {
    sound.playTap();
    haptic('medium');
    const shareText = '✨ Дарю тебе 24 часа бесплатного PRO-доступа в KLIM TAROT! 78 карт, Карта дня и расклады тут 👇';
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent(shareText)}`;
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(shareUrl);
    } else {
      window.open(shareUrl, '_blank');
    }
  });

  renderInviteCapProgress();
  renderLeaderboard();
}

function renderInviteCapProgress() {
  const rs = state.referralStats || {};
  const maxFriends = Number(rs.proFriendsMax || 5);
  const maxDays = Number(rs.freeDaysMax || 10);
  const friendsUsed = Math.min(maxFriends, Number(rs.proFriendsUsed ?? state.referralCount ?? 0));
  const freeDays = Math.min(maxDays, Number(rs.freeDaysEarned ?? state.referralBonusDays ?? 0));
  const pendingCnt = Number(rs.pendingCount || 0);
  const pct = maxDays > 0 ? Math.min(100, Math.round((freeDays / maxDays) * 100)) : 0;

  const labelEl = document.getElementById('invite-cap-label');
  const friendsEl = document.getElementById('invite-cap-friends');
  const fillEl = document.getElementById('invite-cap-fill');
  const subEl = document.getElementById('invite-cap-sub');

  if (labelEl) {
    labelEl.innerHTML = `Получено <strong>${freeDays} из ${maxDays}</strong> бесплатных дней PRO`;
  }
  if (friendsEl) {
    friendsEl.textContent = `${friendsUsed} / ${maxFriends} друзей`;
  }
  if (fillEl) {
    fillEl.style.width = `${pct}%`;
  }
  if (subEl) {
    const pendingNote = pendingCnt > 0 ? ` · Ожидают 1-го расклада: ${pendingCnt}` : '';
    subEl.textContent = friendsUsed >= maxFriends
      ? `Лимит 10 дней PRO заполнен! С 6-го друга даём +1 Осколок, вращение Колеса и скидку -25%.${pendingNote}`
      : `Бонус начисляется после 1-го расклада или Карты дня друга. Осталось слотов: ${maxFriends - friendsUsed}.${pendingNote}`;
  }
}

function renderLeaderboard() {
  const container = document.getElementById('leaderboard-list');
  if (!container) return;

  const list = (Array.isArray(state.serverLeaderboard) && state.serverLeaderboard.length > 0)
    ? state.serverLeaderboard
    : MOCK_LEADERBOARD;
  const medals = ['🥇', '🥈', '🥉', '4', '5'];
  container.innerHTML = list.map((item, idx) => `
    <div class="leaderboard-item rank-${idx + 1}">
      <div class="leaderboard-left">
        <span class="leaderboard-rank-badge">${medals[idx] || (idx + 1)}</span>
        <div class="leaderboard-info">
          <strong>${escapeHtml(item.name)}</strong>
          <span>${escapeHtml(item.user)} · ${escapeHtml(item.badge)}</span>
        </div>
      </div>
      <div class="leaderboard-right">
        <div class="leaderboard-invited">${item.count} друзей</div>
        <div class="leaderboard-days">${escapeHtml(item.days)} PRO</div>
      </div>
    </div>
  `).join('');
}

initFortuneWheel();
initInviteAndLeaderboard();

document.getElementById('btn-home-pro-action')?.addEventListener('click', () => {
  sound.playTap();
  haptic('light');
  navigateTo('plans');
});

/* ════════════════════════════════════════════════════════════════
   USER PROFILE, RANKS (TITLES), STREAK & CREATOR FEEDBACK
   ════════════════════════════════════════════════════════════════ */

const TAROT_RANKS = [
  {
    id: 1,
    name: 'Искатель Истины',
    tier: 'РАНГ I · НАЧАЛО ПУТИ',
    icon: '🧭',
    minReadings: 0,
    quote: 'Первые шаги к постижению скрытого. Интуиция делает первый вздох.',
    reward: 'Открыт доступ к Карте Дня и мгновенному Оракулу'
  },
  {
    id: 2,
    name: 'Посвящённый',
    tier: 'РАНГ II · ПРОБУЖДЕНИЕ',
    icon: '🔮',
    minReadings: 3,
    quote: 'Интуиция пробуждается, знаки и символы Вселенной говорят с вами.',
    reward: 'Скидка 10% на подписку и +1 осколок Фортуны'
  },
  {
    id: 3,
    name: 'Ученик Оракула',
    tier: 'РАНГ III · СРЕДНИЙ КРУГ',
    icon: '🌙',
    minReadings: 7,
    quote: 'Вам открываются скрытые течения грядущих событий и послания карт.',
    reward: 'Доступ ко всем раскладам на любовь, судьбу и карьеру'
  },
  {
    id: 4,
    name: 'Хранитель Тайн',
    tier: 'РАНГ IV · МАСТЕР ТЕНЕЙ',
    icon: '👁️',
    minReadings: 15,
    quote: 'Глубокое видение арканов, баланса 4 стихий и теневых карт дна колоды.',
    reward: 'Расчёт квинтэссенции и теневой пласт раскладов'
  },
  {
    id: 5,
    name: 'Адепт Таро',
    tier: 'РАНГ V · ВЫСШИЙ СОВЕТ',
    icon: '⚡',
    minReadings: 30,
    quote: 'Мудрость 78 арканов направляет любое ваше жизненное решение.',
    reward: 'Неограниченные персональные темы раскладов'
  },
  {
    id: 6,
    name: 'Верховный Магистр',
    tier: 'РАНГ VI · ВЕЛИКИЙ АРКАНУМ',
    icon: '👑',
    minReadings: 50,
    quote: 'Высшая ступень интуитивного прозрения и владения колодой.',
    reward: 'Золотая аура профиля и статус мастера карт'
  }
];

function getTotalReadingsCount() {
  const saved = parseInt(localStorage.getItem('klim_tarot_total_readings') || '0', 10);
  const hist = (typeof loadHistory === 'function' ? loadHistory() : []).length;
  return Math.max(saved, hist);
}

function getUserRank(count) {
  let rank = TAROT_RANKS[0];
  for (let i = TAROT_RANKS.length - 1; i >= 0; i--) {
    if (count >= TAROT_RANKS[i].minReadings) {
      rank = TAROT_RANKS[i];
      break;
    }
  }
  return rank;
}

function getNextUserRank(count) {
  const current = getUserRank(count);
  const idx = TAROT_RANKS.findIndex((r) => r.id === current.id);
  if (idx >= 0 && idx < TAROT_RANKS.length - 1) {
    return TAROT_RANKS[idx + 1];
  }
  return null;
}

function getDailyStreak() {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const lastActive = localStorage.getItem('klim_tarot_last_active_date');
  let streak = parseInt(localStorage.getItem('klim_tarot_streak_count') || '1', 10);

  if (!lastActive) {
    localStorage.setItem('klim_tarot_last_active_date', today);
    localStorage.setItem('klim_tarot_streak_count', '1');
    return 1;
  }

  if (lastActive === today) {
    return Math.max(1, streak);
  }

  const lastParts = lastActive.split('-').map(Number);
  const lastDate = new Date(lastParts[0], lastParts[1] - 1, lastParts[2]);
  const curDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((curDate - lastDate) / (1000 * 60 * 60 * 24));

  if (diffDays === 1) {
    streak += 1;
  } else if (diffDays > 1) {
    streak = 1;
  }

  localStorage.setItem('klim_tarot_last_active_date', today);
  localStorage.setItem('klim_tarot_streak_count', String(streak));
  return streak;
}

const TAROT_RANKS_V2 = [
  { id: 1, name: 'Искатель Знаков', icon: '⭐', min: 0, req: '< 10 раскл.', desc: 'Первые шаги и знаки карт' },
  { id: 2, name: 'Хранитель Тайн', icon: '🌙', min: 10, req: '10–50 раскл.', desc: 'Интуиция и скрытые течения' },
  { id: 3, name: 'Оракул Эфира', icon: '🔮', min: 50, req: '50–200 раскл.', desc: 'Глубокое видение всех 78 арканов' },
  { id: 4, name: 'Архитектор Судеб', icon: '⚡', min: 200, req: '200–500 раскл.', desc: 'Полное владение энергиями колоды' },
  { id: 5, name: 'Верховный Демиург', icon: '👑', min: 500, req: '500+ раскл.', desc: 'Высшая ступень и создатель пространства' },
];

function calculateUserRank(readingsCount, isOwner) {
  if (isOwner) {
    return {
      current: TAROT_RANKS_V2[4],
      next: null,
      progressPercent: 100,
      timelinePercent: 100,
      remaining: 0,
      text: 'Максимальный ранг достигнут',
      sub: 'Создатель KLIM TAROT · Абсолютная власть'
    };
  }

  let curIdx = 0;
  for (let i = TAROT_RANKS_V2.length - 1; i >= 0; i--) {
    if (readingsCount >= TAROT_RANKS_V2[i].min) {
      curIdx = i;
      break;
    }
  }

  const current = TAROT_RANKS_V2[curIdx];
  const next = curIdx < TAROT_RANKS_V2.length - 1 ? TAROT_RANKS_V2[curIdx + 1] : null;

  let progressPercent = 100;
  let remaining = 0;
  if (next) {
    const span = next.min - current.min;
    const done = Math.max(0, readingsCount - current.min);
    progressPercent = Math.min(100, Math.round((done / Math.max(1, span)) * 100));
    remaining = Math.max(1, next.min - readingsCount);
  }

  const stepPercent = (curIdx / (TAROT_RANKS_V2.length - 1)) * 100;
  const intraPercent = next ? (progressPercent / 100) * (100 / (TAROT_RANKS_V2.length - 1)) : 0;
  const timelinePercent = Math.min(100, Math.round(stepPercent + intraPercent));

  return {
    current,
    next,
    progressPercent,
    timelinePercent,
    remaining,
    text: next ? `${readingsCount} из ${next.min} раскладов` : `${readingsCount} раскладов сделано`,
    sub: next ? `До «${next.name}»: ещё ${remaining}` : 'Высшая ступень достигнута! 👑'
  };
}

function updateProfileUI() {
  if (typeof refreshMatrixQuotaUI === 'function') refreshMatrixQuotaUI();
  const user = getTelegramUser();
  const isOwner = isAppOwner();
  const readingsCount = getTotalReadingsCount();
  const streak = getDailyStreak();
  const shards = parseInt(localStorage.getItem('klim_tarot_shards') || '0', 10);
  const proDays = (typeof getRemainingProDays === 'function') ? getRemainingProDays() : 0;

  // Name, Username & ID (без заглушек User / Путник / Таролог)
  const resolvedUid = user?.id || getTelegramUserId();
  const placeholderSet = new Set(['путник', 'таролог', 'гость', 'без имени', 'user', '@user', 'профиль']);
  const rawFirst = String(user?.first_name || '').trim();
  const cleanFirst = placeholderSet.has(rawFirst.toLowerCase()) ? '' : rawFirst;
  const cleanLast = placeholderSet.has(String(user?.last_name || '').trim().toLowerCase()) ? '' : String(user?.last_name || '').trim();
  const cleanUser = String(user?.username || '').replace(/^@/, '').trim();
  const safeUsername = ['user', 'tarot_user', 'guest'].includes(cleanUser.toLowerCase()) ? '' : cleanUser;

  let displayName = cleanFirst || (isOwner ? 'Клим' : (safeUsername ? `@${safeUsername}` : (resolvedUid ? `Аккаунт #${resolvedUid}` : 'Откройте через бота')));
  if (cleanLast && cleanFirst) displayName += ` ${cleanLast}`;
  const username = safeUsername
    ? `@${safeUsername}`
    : (isOwner ? '@im_klim' : (resolvedUid ? `ID ${resolvedUid}` : 'Сессия не привязана'));
  const uid = resolvedUid ? String(resolvedUid) : '—';

  const nameEl = document.getElementById('profile-user-name');
  if (nameEl) {
    nameEl.textContent = displayName;
    nameEl.classList.toggle('is-long', displayName.length >= 16);
  }

  const userTagEl = document.getElementById('profile-username');
  if (userTagEl) userTagEl.textContent = username;

  const idEl = document.getElementById('profile-user-id');
  if (idEl) idEl.textContent = String(uid);

  const ownerTag = document.getElementById('profile-owner-tag');
  if (ownerTag) {
    if (isOwner) ownerTag.classList.remove('hidden');
    else ownerTag.classList.add('hidden');
  }

  // Avatars
  const avatarImg = document.getElementById('profile-avatar-img');
  const avatarFallback = document.getElementById('profile-avatar-fallback');
  const topbarThumb = document.getElementById('topbar-avatar-thumb');
  const initial = (displayName.trim()[0] || '🔮').toUpperCase();

  if (user?.photo_url) {
    if (avatarImg) {
      avatarImg.src = user.photo_url;
      avatarImg.classList.remove('hidden');
    }
    if (avatarFallback) avatarFallback.classList.add('hidden');
    if (topbarThumb) topbarThumb.innerHTML = `<img src="${user.photo_url}" class="topbar-thumb-img" alt="" />`;
  } else {
    if (avatarImg) avatarImg.classList.add('hidden');
    if (avatarFallback) {
      avatarFallback.textContent = initial;
      avatarFallback.classList.remove('hidden');
    }
    if (topbarThumb) topbarThumb.textContent = initial;
  }

  // 🏆 1. Горизонтальная линейная система рангов («вдоль»)
  const rankInfo = calculateUserRank(readingsCount, isOwner);

  // 🏅 Магическое ожерелье и аура вокруг аватарки по рангу
  const avatarWrapper = document.getElementById('profile-avatar-wrapper');
  if (avatarWrapper) {
    for (let i = 1; i <= 5; i++) {
      avatarWrapper.classList.remove(`rank-necklace-${i}`);
    }
    const curRankId = rankInfo.current.id || 1;
    avatarWrapper.classList.add(`rank-necklace-${curRankId}`);
  }

  const avatarBadge = document.getElementById('profile-avatar-badge');
  if (avatarBadge) {
    avatarBadge.textContent = isOwner ? '👑' : (rankInfo.current.icon || '⚡');
  }

  const pill = document.getElementById('ranks-current-pill');
  if (pill) {
    pill.textContent = `${rankInfo.current.icon} ${rankInfo.current.name}`;
  }

  const lineFill = document.getElementById('ranks-timeline-line-fill');
  if (lineFill) {
    lineFill.style.width = `${rankInfo.timelinePercent}%`;
  }

  const stepsContainer = document.getElementById('ranks-timeline-steps');
  if (stepsContainer) {
    stepsContainer.innerHTML = TAROT_RANKS_V2.map((r) => {
      const isCur = (!isOwner && r.id === rankInfo.current.id);
      const isPast = isOwner || (readingsCount >= r.min && r.id < rankInfo.current.id);
      const isMaxOwner = isOwner && (r.id === 5);
      let stateClass = 'locked';
      if (isCur || isMaxOwner) stateClass = 'current';
      else if (isPast) stateClass = 'unlocked';

      return `
        <div class="rank-step-node ${stateClass}">
          <div class="rank-step-icon-wrap">
            <span class="rank-step-num">${r.id}</span>
            <span>${r.icon}</span>
          </div>
          <span class="rank-step-name">${r.name}</span>
          <span class="rank-step-req">${r.req}</span>
        </div>
      `;
    }).join('');
  }

  const progressLabel = document.getElementById('ranks-progress-label');
  if (progressLabel) progressLabel.textContent = `Прогресс: ${rankInfo.text}`;

  const progressNext = document.getElementById('ranks-progress-next');
  if (progressNext) progressNext.textContent = rankInfo.sub;

  const progressFill = document.getElementById('ranks-progress-fill');
  if (progressFill) progressFill.style.width = `${rankInfo.progressPercent}%`;

  const startLabel = document.getElementById('ranks-start-label');
  if (startLabel) startLabel.textContent = `${rankInfo.current.name} (${rankInfo.current.min})`;

  const targetLabel = document.getElementById('ranks-target-label');
  if (targetLabel) {
    targetLabel.textContent = rankInfo.next ? `${rankInfo.next.name} (${rankInfo.next.min})` : 'Верховный Демиург (500+)';
  }

  // 🔮 2. Осколки Судьбы и Магический Инвентарь
  renderShardsUI();

  // 3. Stats Grid
  const statReadings = document.getElementById('profile-stat-readings');
  if (statReadings) {
    const totalVal = Math.max(readingsCount, Number(state.practiceStats?.total || 0));
    statReadings.textContent = String(totalVal);
  }

  const statStreak = document.getElementById('profile-stat-streak');
  if (statStreak) statStreak.textContent = `${streak} дн.`;

  // 4. Update VIP widget & exact PRO status expiration
  if (typeof updateProDaysUI === 'function') updateProDaysUI();
  renderInviteCapProgress();
  renderTripwireBanner();

  // 5. Render history & tabs in profile
  if (typeof renderHistory === 'function') renderHistory();
}

// Profile & Action button listeners
document.getElementById('btn-topbar-profile')?.addEventListener('click', () => {
  sound.playTap();
  haptic('light');
  navigateTo('profile');
});

document.getElementById('btn-profile-vip-extend')?.addEventListener('click', () => {
  sound.playTap();
  haptic('light');
  navigateTo('plans');
});

document.getElementById('btn-profile-clear-history')?.addEventListener('click', () => {
  sound.playTap();
  haptic('medium');
  localStorage.removeItem('klim_tarot_history');
  state.serverHistory = [];
  state.historyTotal = 0;
  state.historyLocked = 0;
  api.apiClearHistory().catch(() => {});
  updateHistoryCounter();
  renderHistory();
  showToast('История гаданий очищена');
});

document.getElementById('btn-profile-forge-shards')?.addEventListener('click', forgeShardsAction);

let _syncInFlightPromise = null;
let _lastSyncAtMs = 0;

function syncPlansFromServer(plansObj) {
  if (!plansObj || typeof plansObj !== 'object') return;
  Object.entries(plansObj).forEach(([key, srv]) => {
    if (!srv || typeof srv !== 'object') return;
    const days = Number(srv.days || 0);
    PAYMENT_PLANS[key] = {
      name: String(srv.name || PAYMENT_PLANS[key]?.name || key),
      badge: String(srv.badge || PAYMENT_PLANS[key]?.badge || pluralizeDays(days)),
      daysLabel: String(srv.daysLabel || `${pluralizeDays(days)} PRO`),
      days: days || PAYMENT_PLANS[key]?.days || 30,
      rub: Number(srv.price_rub ?? PAYMENT_PLANS[key]?.rub ?? 290),
      stars: Number(srv.price_stars ?? PAYMENT_PLANS[key]?.stars ?? 150),
    };
    const card = document.querySelector(`[data-plan-card="${key}"]`);
    if (card) {
      const nameEl = card.querySelector('.plan-name');
      const tagEl = card.querySelector('.plan-tag');
      if (nameEl) nameEl.textContent = PAYMENT_PLANS[key].name;
      if (tagEl) tagEl.textContent = PAYMENT_PLANS[key].badge;
    }
  });
  if (typeof updatePlanCardsPrices === 'function') updatePlanCardsPrices();
  if (typeof updateCheckoutSheetUI === 'function') updateCheckoutSheetUI();
}

async function syncWithServer(force = false) {
  if (_syncInFlightPromise) return _syncInFlightPromise;
  if (!force && _lastSyncAtMs && Date.now() - _lastSyncAtMs < 1500 && state.serverSynced) return;

  _syncInFlightPromise = (async () => {
    try {
      const data = await api.apiBootstrap();
      if (!data || data.status !== 'ok') return;
      _lastSyncAtMs = Date.now();
      if (data.plans) syncPlansFromServer(data.plans);

      const localUid = Number(getTelegramUserId() || 0);
      const srvUid = Number(data.user?.id || 0);
      // Защита от тихого сброса авторизованного профиля в гостя (id=0) при протухшем initData
      if (localUid > 0 && srvUid === 0) {
        console.warn('[AUTH] bootstrap returned guest uid=0 despite live Telegram uid=', localUid);
        updateProfileUI();
        return;
      }

      state.serverSynced = true;
      if (data.user) {
        if (srvUid > 0) {
          _syncAccountScope(srvUid);
          const placeholderSet = new Set(['путник', 'таролог', 'гость', 'без имени', 'user', '@user']);
          const rawSrvFirst = String(data.user.firstName || '').trim();
          const rawSrvLast = String(data.user.lastName || '').trim();
          const rawSrvUser = String(data.user.username || '').replace(/^@/, '').trim();
          state.serverUser = {
            id: srvUid,
            first_name: placeholderSet.has(rawSrvFirst.toLowerCase()) ? '' : rawSrvFirst,
            last_name: placeholderSet.has(rawSrvLast.toLowerCase()) ? '' : rawSrvLast,
            username: ['user', 'tarot_user', 'guest'].includes(rawSrvUser.toLowerCase()) ? '' : rawSrvUser,
          };
          const refInput = document.getElementById('input-referral-link');
          if (refInput) refInput.value = `https://t.me/MysticalTarotKlimBot?start=ref_${srvUid}`;
        }
        state.isOwner = Boolean(data.user.isOwner);
        state.isForever = Boolean(data.user.isOwner || data.user.isForever);
        state.serverProAccess = Boolean(data.user.isPro);
        state.proDays = Number(data.user.proDays || 0);
        state.proExpiresLabel = data.user.proExpires ? String(data.user.proExpires) : '';
        const srvExpMs = Number(data.user.proExpiresMs || 0);
        if (state.serverProAccess) {
          state.proExpiresAt = srvExpMs > 0 ? srvExpMs : 0;
          CloudSync.set('klim_tarot_pro_days', String(state.proDays));
          if (srvExpMs > 0) {
            CloudSync.set('klim_tarot_pro_exp', String(srvExpMs));
          } else {
            localStorage.removeItem('klim_tarot_pro_exp');
          }
          localStorage.setItem('klim_tarot_pro_granted', 'true');
          state.isProMode = localStorage.getItem('klim_tarot_pro_mode') !== 'false';
        } else {
          localStorage.removeItem('klim_tarot_pro_granted');
          localStorage.removeItem('klim_tarot_pro_exp');
          localStorage.setItem('klim_tarot_pro_days', '0');
          state.proExpiresAt = 0;
          state.isProMode = false;
        }

      if (data.user.bonuses && typeof data.user.bonuses === 'object') {
        state.bonuses = data.user.bonuses;
        if (data.user.bonuses.shadow) {
          localStorage.setItem('klim_tarot_item_shadow_exp', String(data.user.bonuses.shadow));
        } else {
          localStorage.removeItem('klim_tarot_item_shadow_exp');
        }
        if (data.user.bonuses.elements) {
          localStorage.setItem('klim_tarot_item_elements_exp', String(data.user.bonuses.elements));
        } else {
          localStorage.removeItem('klim_tarot_item_elements_exp');
        }
      }

      if (typeof data.user.referralCount === 'number') {
        state.referralCount = data.user.referralCount;
        state.referralBonusDays = Number(data.user.referralBonusDays || 0);
        localStorage.setItem('klim_tarot_ref_count', String(state.referralCount));
        localStorage.setItem('klim_tarot_ref_bonus', String(state.referralBonusDays));
      }
      if (data.user.referralStats && typeof data.user.referralStats === 'object') {
        state.referralStats = data.user.referralStats;
      }
      if (data.user.dailySpreads && typeof data.user.dailySpreads === 'object') {
        state.dailySpreads = data.user.dailySpreads;
      }
      if (data.user.dailyMatrix && typeof data.user.dailyMatrix === 'object') {
        state.dailyMatrix = data.user.dailyMatrix;
      }
      if (typeof refreshMatrixQuotaUI === 'function') refreshMatrixQuotaUI();
      if (data.user.tripwire && typeof data.user.tripwire === 'object') {
        state.tripwire = data.user.tripwire;
      }
      if (data.user.autoPromo && data.user.autoPromo.active) {
        state.autoPromo = data.user.autoPromo;
        if (!paymentUIState.promoCode) {
          paymentUIState.promoCode = data.user.autoPromo.code || 'REFERRAL25';
          paymentUIState.discountPct = Number(data.user.autoPromo.discountPercent || 25);
          const pIn = document.getElementById('plans-promo-input');
          const pSt = document.getElementById('plans-promo-status');
          if (pIn) pIn.value = paymentUIState.promoCode;
          if (pSt) {
            pSt.textContent = `✓ Автоскидка ${paymentUIState.promoCode} (-${paymentUIState.discountPct}%)`;
            pSt.classList.remove('hidden', 'is-error');
          }
          if (typeof updatePlanCardsPrices === 'function') updatePlanCardsPrices();
          if (typeof updateCheckoutSheetUI === 'function') updateCheckoutSheetUI();
        }
      } else {
        state.autoPromo = null;
      }
      if (data.user.practiceStats && typeof data.user.practiceStats === 'object') {
        state.practiceStats = data.user.practiceStats;
      }

      if (typeof data.user.shards === 'number') {
        localStorage.setItem('klim_tarot_shards', String(data.user.shards));
        renderShardsUI();
      }
      if (typeof data.user.wheelCooldownMs === 'number') {
        state.wheelCooldownUntil = Date.now() + data.user.wheelCooldownMs;
      }
      if (data.user.cooldownsMs) {
        Object.entries(data.user.cooldownsMs).forEach(([k, ms]) => {
          state.cooldownUntil[k] = Date.now() + Number(ms || 0);
        });
      }
    }
    if (Array.isArray(data.history)) {
      state.serverHistory = data.history;
      state.historyTotal = Number(data.historyTotal || data.history.length);
      state.historyLocked = Number(data.historyLocked || 0);
    }
    if (Array.isArray(data.leaderboard) && data.leaderboard.length > 0) {
      state.serverLeaderboard = data.leaderboard;
      if (typeof renderLeaderboard === 'function') renderLeaderboard();
    }
    applyDeckStyle(state.deckStyle, false);
    renderInviteCapProgress();
    renderTripwireBanner();
    updateProDaysUI();
    updateProfileUI();
      updateHistoryCounter();
      if (typeof checkWheelCooldown === 'function') checkWheelCooldown();
    } catch (err) {
      console.debug('Server bootstrap (graceful offline fallback):', err?.message || err);
    } finally {
      _syncInFlightPromise = null;
    }
  })();
  return _syncInFlightPromise;
}

/* ════════════════════════════════════════════════════════════════
   💳 ВСТРОЕННАЯ СИСТЕМА ОПЛАТЫ (ЮKassa + Telegram Stars + Промо)
   ════════════════════════════════════════════════════════════════ */

const PAYMENT_PLANS = {
  trial: { name: 'Пробный', badge: '10 дней', daysLabel: '10 дней PRO', days: 10, rub: 99, stars: 50 },
  month: { name: 'Стандарт', badge: '30 дней', daysLabel: '30 дней PRO', days: 30, rub: 290, stars: 150 },
  quarter: { name: 'Квартал', badge: '3 месяца', daysLabel: '90 дней PRO', days: 90, rub: 790, stars: 400 },
  half_year: { name: 'Мастер', badge: '6 месяцев', daysLabel: '180 дней PRO', days: 180, rub: 1390, stars: 700 },
  year: { name: 'Премиум', badge: '1 год', daysLabel: '365 дней PRO', days: 365, rub: 2490, stars: 1250 },
};

const paymentUIState = {
  method: 'rub', // 'rub' | 'stars'
  plan: 'month',
  promoCode: '',
  discountPct: 0,
  isSubmitting: false,
};

function formatPriceNum(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function calcDiscountedPrice(base, pct, isStars) {
  if (!pct || pct <= 0) return base;
  const minVal = isStars ? 1 : 10;
  return Math.max(minVal, Math.round((base * (100 - pct)) / 100));
}

function updatePlanCardsPrices() {
  const isStars = paymentUIState.method === 'stars';
  const pct = paymentUIState.discountPct;

  Object.entries(PAYMENT_PLANS).forEach(([key, plan]) => {
    const base = isStars ? plan.stars : plan.rub;
    const finalVal = calcDiscountedPrice(base, pct, isStars);
    const cur = isStars ? '⭐️' : '₽';

    const priceEl = document.querySelector(`[data-price="${key}"]`);
    if (priceEl) {
      priceEl.innerHTML = `${formatPriceNum(finalVal)} <span class="plan-currency">${cur}</span>`;
    }

    const oldEl = document.querySelector(`[data-old-price="${key}"]`);
    if (oldEl) {
      if (pct > 0 && finalVal < base) {
        oldEl.textContent = `${formatPriceNum(base)} ${cur}`;
        oldEl.classList.remove('hidden');
      } else {
        oldEl.classList.add('hidden');
      }
    }
  });
}

function updateCheckoutSheetUI() {
  const plan = PAYMENT_PLANS[paymentUIState.plan] || PAYMENT_PLANS.month;
  const pct = paymentUIState.discountPct;
  const isStars = paymentUIState.method === 'stars';

  const finalRub = calcDiscountedPrice(plan.rub, pct, false);
  const finalStars = calcDiscountedPrice(plan.stars, pct, true);
  const baseCur = isStars ? plan.stars : plan.rub;
  const finalCur = isStars ? finalStars : finalRub;
  const unit = isStars ? '⭐️' : '₽';

  const titleEl = document.getElementById('checkout-plan-title');
  const daysEl = document.getElementById('checkout-plan-days');
  if (titleEl) titleEl.textContent = plan.name;
  if (daysEl) daysEl.textContent = plan.daysLabel;

  const rubPriceEl = document.getElementById('checkout-price-rub');
  const starsPriceEl = document.getElementById('checkout-price-stars');
  if (rubPriceEl) rubPriceEl.textContent = `${formatPriceNum(finalRub)} ₽`;
  if (starsPriceEl) starsPriceEl.textContent = `${formatPriceNum(finalStars)} ⭐️`;

  document.querySelectorAll('[data-checkout-method]').forEach((card) => {
    card.classList.toggle('active', card.dataset.checkoutMethod === paymentUIState.method);
  });

  const discRow = document.getElementById('checkout-discount-row');
  const discCode = document.getElementById('checkout-discount-code');
  const discVal = document.getElementById('checkout-discount-val');
  const totalOld = document.getElementById('checkout-total-old');
  const totalEl = document.getElementById('checkout-total-price');
  const payLabel = document.getElementById('checkout-pay-label');

  if (discRow && pct > 0) {
    discRow.classList.remove('hidden');
    if (discCode) discCode.textContent = paymentUIState.promoCode;
    if (discVal) discVal.textContent = `-${pct}%`;
  } else if (discRow) {
    discRow.classList.add('hidden');
  }

  if (totalOld) {
    if (pct > 0 && finalCur < baseCur) {
      totalOld.textContent = `${formatPriceNum(baseCur)} ${unit}`;
      totalOld.classList.remove('hidden');
    } else {
      totalOld.classList.add('hidden');
    }
  }

  const formattedTotal = `${formatPriceNum(finalCur)} ${unit}`;
  if (totalEl) totalEl.textContent = formattedTotal;
  if (payLabel && !paymentUIState.isSubmitting) {
    payLabel.textContent = `Оплатить ${formattedTotal}`;
  }
}

function setCheckoutLoading(loading) {
  paymentUIState.isSubmitting = loading;
  const btn = document.getElementById('btn-checkout-pay');
  const spinner = document.getElementById('checkout-pay-spinner');
  const label = document.getElementById('checkout-pay-label');
  if (btn) btn.disabled = loading;
  if (spinner) spinner.classList.toggle('hidden', !loading);
  if (label && loading) {
    label.textContent = 'Создаём счёт…';
  } else if (!loading) {
    updateCheckoutSheetUI();
  }
}

function openCheckoutSheet(planKey) {
  paymentUIState.plan = PAYMENT_PLANS[planKey] ? planKey : 'month';
  trackFunnelStep('paywall_opened', `checkout:${paymentUIState.plan}`);
  const modal = document.getElementById('payment-checkout-modal');
  const stepPay = document.getElementById('checkout-step-pay');
  const stepSuccess = document.getElementById('checkout-step-success');
  if (!modal) return;

  stepPay?.classList.remove('hidden');
  stepSuccess?.classList.add('hidden');
  setCheckoutLoading(false);
  updateCheckoutSheetUI();
  modal.classList.remove('hidden');
}

function closeCheckoutSheet() {
  const modal = document.getElementById('payment-checkout-modal');
  if (modal) modal.classList.add('hidden');
  setCheckoutLoading(false);
}

let _checkoutTimerInterval = null;
let _profileCountdownInterval = null;

function startProfileLiveCountdown() {
  if (_profileCountdownInterval) return;
  _profileCountdownInterval = setInterval(() => {
    const pv = document.getElementById('profile-vip-countdown');
    if (!pv || state.currentView !== 'profile') return;
    if (state.isOwner || state.isForever || !state.proExpiresAt || state.proExpiresAt <= Date.now()) return;
    pv.textContent = `⏳ ${formatProCountdownText(state.proExpiresAt - Date.now())}`;
  }, 1000);
}
startProfileLiveCountdown();

async function confirmPaymentWithServer(plan, invoicePayload = '', opts = {}) {
  const pendingOnly = Boolean(opts?.pendingOnly);
  const prevDays = Math.max(0, Number(getRemainingProDays() === Infinity ? 0 : getRemainingProDays()) || Number(state.proDays || 0));
  const wasProBefore = Boolean(state.serverProAccess || prevDays > 0);
  showToast(pendingOnly ? '⏳ Проверяем статус платежа...' : '⏳ Проверяем подтверждение платежа на сервере...');
  let verified = false;
  let latestStatus = null;
  const maxAttempts = pendingOnly ? 12 : 10;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const statusRes = await api.apiPaymentStatus(invoicePayload);
      latestStatus = statusRes;
      const confirmed = invoicePayload
        ? (statusRes?.invoicePaid === true)
        : (Boolean(statusRes?.isPro) && !wasProBefore);
      if (confirmed) {
        state.serverSynced = true;
        state.serverProAccess = true;
        state.isForever = Boolean(state.isOwner || statusRes.isForever);
        state.proDays = Number(statusRes.proDays || (prevDays + plan.days));
        const paidExpMs = Number(statusRes.proExpiresMs || 0);
        if (paidExpMs > 0) {
          state.proExpiresAt = paidExpMs;
          CloudSync.set('klim_tarot_pro_exp', String(paidExpMs));
        }
        if (statusRes.proExpiresAt) state.proExpiresLabel = String(statusRes.proExpiresAt);
        CloudSync.set('klim_tarot_pro_days', String(state.proDays));
        try { sessionStorage.removeItem('klim_tarot_pending_invoice'); } catch (_) {}
        verified = true;
        break;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  await syncWithServer(true);
  if (verified) {
    showCheckoutSuccess(plan, {
      prevDays,
      addedDays: Number(plan.days || 10),
      totalDays: Math.max(Number(plan.days || 10), Number(state.proDays || 0)),
      expiresMs: Number(state.proExpiresAt || (Date.now() + Number(plan.days || 10) * 86400000)),
      expiresLabel: state.proExpiresLabel || '',
      method: paymentUIState.method,
    });
  } else if (invoicePayload || pendingOnly) {
    haptic('warning');
    showToast('❌ Оплата ещё не подтверждена. Дни PRO не начислены.');
  } else {
    showToast('Платеж проверяется. Обновите экран через несколько секунд.');
  }
}

function showCheckoutSuccess(plan, details = {}) {
  const stepPay = document.getElementById('checkout-step-pay');
  const stepSuccess = document.getElementById('checkout-step-success');
  const subEl = document.getElementById('checkout-success-sub');
  const badgeEl = document.getElementById('checkout-added-badge');
  const counterEl = document.getElementById('checkout-success-counter');
  const timerEl = document.getElementById('checkout-success-timer');

  const addedDays = Number(details.addedDays || plan.days || 10);
  const totalDays = Number(details.totalDays || state.proDays || addedDays);
  const prevDays = Math.min(totalDays, Math.max(0, Number(details.prevDays || 0)));
  const expiresMs = Number(details.expiresMs || state.proExpiresAt || (Date.now() + totalDays * 86400000));
  const methodTxt = details.method === 'stars' ? '⭐️ Telegram Stars' : '💳 Карта РФ / СБП (ЮKassa)';
  const expSuffix = details.expiresLabel ? ` · до ${details.expiresLabel}` : '';

  stepPay?.classList.add('hidden');
  if (stepSuccess) {
    stepSuccess.classList.remove('hidden', 'is-animating');
    void stepSuccess.offsetWidth;
    stepSuccess.classList.add('is-animating');
  }
  if (badgeEl) badgeEl.textContent = `✨ Начислено +${pluralizeDays(addedDays)} PRO`;
  if (subEl) subEl.textContent = `${plan.name} · ${methodTxt}${expSuffix}`;

  if (counterEl) {
    const startVal = prevDays;
    const endVal = totalDays;
    const t0 = performance.now();
    const dur = 850;
    const stepAnim = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      counterEl.textContent = String(Math.round(startVal + (endVal - startVal) * eased));
      if (p < 1) requestAnimationFrame(stepAnim);
    };
    requestAnimationFrame(stepAnim);
  }

  if (_checkoutTimerInterval) {
    clearInterval(_checkoutTimerInterval);
    _checkoutTimerInterval = null;
  }
  const updateTimer = () => {
    if (!timerEl) return;
    if (state.isForever || state.isOwner) {
      timerEl.textContent = '👑 VIP доступ активен';
      return;
    }
    const rem = Math.max(1000, expiresMs - Date.now());
    timerEl.textContent = `⏳ Осталось: ${formatProCountdownText(rem)}`;
  };
  updateTimer();
  _checkoutTimerInterval = setInterval(() => {
    if (!stepSuccess || stepSuccess.classList.contains('hidden')) {
      clearInterval(_checkoutTimerInterval);
      _checkoutTimerInterval = null;
      return;
    }
    updateTimer();
  }, 1000);

  localStorage.setItem('klim_tarot_pro_granted', 'true');
  localStorage.setItem('klim_tarot_pro_mode', 'true');
  state.isProMode = true;
  if (paymentUIState.promoCode === 'FORTUNA25') {
    localStorage.removeItem('klim_tarot_promo_discount');
  }

  sound.playShuffle();
  haptic('success');
  updateProDaysUI();
  updateProModeUI();
  updateProfileUI();
}

async function startInAppPayment() {
  if (paymentUIState.isSubmitting) return;
  const planKey = paymentUIState.plan;
  const method = paymentUIState.method;
  const plan = PAYMENT_PLANS[planKey] || PAYMENT_PLANS.month;

  trackFunnelStep('payment_initiated', `${planKey}:${method}`);
  sound.playTap();
  haptic('medium');
  setCheckoutLoading(true);

  const requestInvoice = () => api.apiCreateInvoice({
    plan: planKey,
    method,
    promoCode: paymentUIState.promoCode,
  });

  try {
    let res;
    try {
      res = await requestInvoice();
    } catch (_) {
      res = await requestInvoice();
    }

    const invPayload = String(res?.invoicePayload || '');
    if (invPayload) {
      try {
        sessionStorage.setItem('klim_tarot_pending_invoice', JSON.stringify({
          payload: invPayload,
          planKey,
          method,
          ts: Date.now(),
        }));
      } catch (_) {}
    }

    if (res?.gateway === 'yookassa_direct' && res?.confirmationUrl) {
      setCheckoutLoading(false);
      if (typeof tg?.openLink === 'function') {
        tg.openLink(res.confirmationUrl);
      } else {
        window.open(res.confirmationUrl, '_blank');
      }
      confirmPaymentWithServer(plan, invPayload, { pendingOnly: true });
      return;
    }

    if (res?.invoiceUrl && typeof tg?.openInvoice === 'function') {
      setCheckoutLoading(false);
      tg.openInvoice(res.invoiceUrl, (status) => {
        if (status === 'paid') {
          confirmPaymentWithServer(plan, invPayload);
        } else if (status === 'pending') {
          confirmPaymentWithServer(plan, invPayload, { pendingOnly: true });
        } else if (status === 'failed') {
          try { sessionStorage.removeItem('klim_tarot_pending_invoice'); } catch (_) {}
          trackFunnelStep('payment_failed', `${planKey}:${method}`);
          haptic('error');
          showToast('❌ Оплата не прошла — средства не списаны, PRO не начислен.');
        } else {
          try { sessionStorage.removeItem('klim_tarot_pending_invoice'); } catch (_) {}
          haptic('light');
          showToast('Оплата отменена. Дни PRO не начислены.');
        }
      });
      return;
    }

    setCheckoutLoading(false);
    haptic('error');
    showToast('Откройте приложение внутри Telegram для оплаты.');
  } catch (err) {
    console.warn('In-app invoice error:', err?.message || err);
    setCheckoutLoading(false);
    haptic('error');
    showToast(err?.message || 'Не удалось открыть счёт. Попробуйте через пару секунд.');
  }
}

function initInAppPayments() {
  // Автоподстановка выигранной скидки 25% из Колеса Фортуны
  const savedPromo = localStorage.getItem('klim_tarot_promo_discount');
  if (savedPromo === '25') {
    paymentUIState.promoCode = 'FORTUNA25';
    paymentUIState.discountPct = 25;
    const promoInput = document.getElementById('plans-promo-input');
    const promoStatus = document.getElementById('plans-promo-status');
    if (promoInput) promoInput.value = 'FORTUNA25';
    if (promoStatus) {
      promoStatus.textContent = '✓ Промокод FORTUNA25 (-25%)';
      promoStatus.classList.remove('hidden', 'is-error');
    }
  }

  // Переключатель валюты на экране тарифов
  document.querySelectorAll('#plans-method-switch .pay-method-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      sound.playTap();
      haptic('light');
      paymentUIState.method = tab.dataset.method === 'stars' ? 'stars' : 'rub';
      document.querySelectorAll('#plans-method-switch .pay-method-tab').forEach((t) => {
        t.classList.toggle('active', t === tab);
      });
      updatePlanCardsPrices();
      updateCheckoutSheetUI();
    });
  });

  // Кнопки выбора тарифа -> открывают шторку оплаты прямо внутри Mini App
  document.querySelectorAll('.btn-plan-select').forEach((btn) => {
    btn.addEventListener('click', () => {
      sound.playTap();
      haptic('medium');
      openCheckoutSheet(btn.dataset.plan || 'month');
    });
  });

  // Применение промокода
  const applyPromo = async () => {
    const input = document.getElementById('plans-promo-input');
    const statusEl = document.getElementById('plans-promo-status');
    const raw = (input?.value || '').trim().toUpperCase();
    sound.playTap();

    if (!raw) {
      paymentUIState.promoCode = '';
      paymentUIState.discountPct = 0;
      statusEl?.classList.add('hidden');
      updatePlanCardsPrices();
      updateCheckoutSheetUI();
      return;
    }

    let pct = 0;
    try {
      const res = await api.apiCheckPromo(raw);
      if (res && typeof res.discountPercent === 'number') {
        pct = res.discountPercent;
      }
    } catch (_) {
      showToast('Не удалось проверить промокод (проверьте интернет)');
    }

    if (pct > 0) {
      paymentUIState.promoCode = raw;
      paymentUIState.discountPct = pct;
      haptic('success');
      if (statusEl) {
        statusEl.textContent = `✓ Промокод ${raw} (-${pct}%)`;
        statusEl.classList.remove('hidden', 'is-error');
      }
    } else {
      paymentUIState.promoCode = '';
      paymentUIState.discountPct = 0;
      haptic('error');
      if (statusEl) {
        statusEl.textContent = 'Промокод не найден';
        statusEl.classList.remove('hidden');
        statusEl.classList.add('is-error');
      }
    }
    updatePlanCardsPrices();
    updateCheckoutSheetUI();
  };

  document.getElementById('btn-plans-promo-apply')?.addEventListener('click', applyPromo);
  document.getElementById('plans-promo-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyPromo();
  });

  // Выбор способа оплаты внутри шторки
  document.querySelectorAll('[data-checkout-method]').forEach((card) => {
    card.addEventListener('click', () => {
      sound.playTap();
      haptic('light');
      paymentUIState.method = card.dataset.checkoutMethod === 'stars' ? 'stars' : 'rub';
      document.querySelectorAll('#plans-method-switch .pay-method-tab').forEach((t) => {
        t.classList.toggle('active', t.dataset.method === paymentUIState.method);
      });
      updatePlanCardsPrices();
      updateCheckoutSheetUI();
    });
  });

  // Закрытие шторки и кнопка оплаты
  document.getElementById('btn-checkout-close')?.addEventListener('click', () => {
    sound.playTap();
    closeCheckoutSheet();
  });
  document.getElementById('checkout-backdrop')?.addEventListener('click', closeCheckoutSheet);
  document.getElementById('btn-checkout-done')?.addEventListener('click', () => {
    sound.playTap();
    closeCheckoutSheet();
    navigateTo('profile');
  });
  document.getElementById('btn-checkout-pay')?.addEventListener('click', startInAppPayment);

  updatePlanCardsPrices();
}

try {
  initInAppPayments();
} catch (err) {
  console.error('initInAppPayments error:', err);
}

// Поддержка скролла колёсиком мыши для горизонтальных лент на ПК
document.querySelectorAll('.featured-carousel, .home-featured-strip, .category-chips, .ranks-timeline-steps').forEach((el) => {
  el.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) {
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    }
  }, { passive: false });
});

function initAiNavigator() {
  const input = document.getElementById('ai-nav-input');
  const sendBtn = document.getElementById('btn-ai-nav-send');
  const chatBox = document.getElementById('ai-nav-messages');
  if (!input || !sendBtn || !chatBox) return;

  const submitQuery = async (overrideText = null) => {
    const q = (overrideText !== null ? String(overrideText) : input.value || '').trim();
    if (!q || sendBtn.disabled) return;
    haptic('selection');
    sendBtn.disabled = true;
    sendBtn.textContent = '…';
    if (overrideText === null) input.value = '';

    const uMsg = document.createElement('div');
    uMsg.className = 'ai-nav-msg is-user';
    uMsg.textContent = q;
    chatBox.appendChild(uMsg);
    chatBox.scrollTop = chatBox.scrollHeight;

    try {
      trackFunnelStep('ai_navigator_used', q.slice(0, 80));
      const res = await api.apiAskNavigator(q);
      const rec = res?.recommendedSpread || { key: 'three_cards', name: '🔮 Три карты', positionsCount: 3 };
      const advice = res?.advice || 'Начните с базового расклада, чтобы отделить факты от сомнений.';
      const reason = res?.reason || '';

      const aMsg = document.createElement('div');
      aMsg.className = 'ai-nav-msg is-ai';
      aMsg.innerHTML = `
        <div class="ai-nav-msg-body">${escapeHtml(advice)}</div>
        ${reason ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:5px;">✦ ${escapeHtml(reason)}</div>` : ''}
        <button type="button" class="ai-nav-rec-btn" data-launch-spread="${escapeHtml(rec.key)}">
          <span>🔮 ${escapeHtml(rec.name)} (${Number(rec.positionsCount || 3)} к.)</span>
          <span>Запустить →</span>
        </button>
      `;
      aMsg.querySelector('.ai-nav-rec-btn')?.addEventListener('click', () => {
        haptic('medium');
        const spreadObj = SPREADS.find((s) => s.key === rec.key) || SPREADS[1] || SPREADS[0];
        if (spreadObj) {
          startDrawSession(spreadObj, { customQuestion: res?.suggestedQuestion || q });
        }
      });
      chatBox.appendChild(aMsg);
      chatBox.scrollTop = chatBox.scrollHeight;
      haptic('success');
    } catch (err) {
      const eMsg = document.createElement('div');
      eMsg.className = 'ai-nav-msg is-ai';
      eMsg.textContent = err?.message || 'Не удалось связаться с навигатором. Выберите расклад во вкладке «Расклады».';
      chatBox.appendChild(eMsg);
      chatBox.scrollTop = chatBox.scrollHeight;
      haptic('error');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Спросить ✦';
    }
  };

  sendBtn.addEventListener('click', () => submitQuery(null));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitQuery(null);
    }
  });
  document.querySelectorAll('#ai-nav-quick-chips [data-nav-q]').forEach((chip) => {
    chip.addEventListener('click', () => {
      haptic('selection');
      submitQuery(chip.dataset.navQ || chip.textContent.trim());
    });
  });
}

async function loadOwnerFunnelAnalytics() {
  const card = document.getElementById('profile-owner-funnel');
  const body = document.getElementById('owner-funnel-body');
  if (!card || !body || !isAppOwner()) return;
  card.classList.remove('hidden');
  try {
    const res = await api.apiGetAdminFunnel(30);
    if (!res || res.status !== 'ok') return;
    const stagesHtml = (res.stages || []).map((st) => {
      const stepPct = st.isCore && st.pctFromPrev !== null ? ` · шаг ${st.pctFromPrev}%` : '';
      return `
        <div class="owner-funnel-row">
          <div class="owner-funnel-meta">
            <span>${escapeHtml(st.label)}</span>
            <strong>${st.users} (${st.pctFromEntry}%${stepPct})</strong>
          </div>
          <div class="owner-funnel-track">
            <div class="owner-funnel-fill" style="width:${Math.min(100, st.pctFromEntry || 0)}%;"></div>
          </div>
        </div>
      `;
    }).join('');
    const exitsHtml = (res.exitPoints || []).length
      ? res.exitPoints.slice(0, 4).map((e) => `• ${escapeHtml(e.label)}: ${e.users} (${e.sharePct}%)`).join('<br/>')
      : 'Отвалы ещё не зафиксированы';
    body.innerHTML = `
      <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;">
        Участников: <strong>${res.totalActors}</strong> · Оплатили: <strong>${res.completedActors}</strong> · Отвалились: <strong>${res.droppedActors}</strong>
      </div>
      ${stagesHtml}
      <div class="owner-exit-list"><strong>🚪 Главные точки выхода:</strong><br/>${exitsHtml}</div>
    `;
  } catch (_) {
    body.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">Не удалось загрузить сводку воронки.</div>';
  }
}

document.getElementById('btn-refresh-funnel')?.addEventListener('click', () => {
  haptic('selection');
  loadOwnerFunnelAnalytics();
});

document.getElementById('btn-draw-open-settings')?.addEventListener('click', () => {
  openSettingsModal();
});

let _clickQueue = [];
let _clickFlushTimer = null;
let _lastClickSig = '';
let _lastClickTs = 0;

function flushClickQueue() {
  if (_clickFlushTimer) {
    clearTimeout(_clickFlushTimer);
    _clickFlushTimer = null;
  }
  if (_clickQueue.length === 0) return;
  const batch = _clickQueue.splice(0, 15);
  try {
    api.apiLogClicks(batch).catch(() => {});
  } catch (_) {}
}

function initReadableClickTracker() {
  document.addEventListener('click', (e) => {
    if (glitchEditState.active) return;
    const target = e.target?.closest?.(
      'button, a[href], [role="button"], .spread-row, .featured-card, .psych-guide-card, .plan-card, .dock-item, .hero-chip, .pickable-card, .tarot-flip-card'
    );
    if (!target) return;

    let label =
      target.dataset?.track ||
      target.getAttribute?.('aria-label') ||
      target.querySelector?.('.spread-row-title, .featured-title, .psych-guide-title, .card-face-name, span')?.textContent ||
      target.textContent ||
      target.id ||
      '';
    label = String(label).replace(/\s+/g, ' ').trim();
    if (!label && target.classList.contains('pickable-card')) label = 'Карта из веера';
    if (!label) return;
    if (label.length > 75) label = label.slice(0, 72) + '...';

    const viewTitle = VIEW_TITLES[state.currentView] || state.currentView || 'Экран';
    const sig = `${viewTitle}|${label}`;
    const now = Date.now();
    if (sig === _lastClickSig && now - _lastClickTs < 450) return;
    _lastClickSig = sig;
    _lastClickTs = now;

    _clickQueue.push({ view: viewTitle, target: label });
    if (_clickQueue.length >= 4) {
      flushClickQueue();
    } else if (!_clickFlushTimer) {
      _clickFlushTimer = setTimeout(flushClickQueue, 1200);
    }
  }, { capture: true, passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushClickQueue();
  });
}

async function waitForTelegramAuthReady(maxWaitMs = 450) {
  const hasAuth = () => Boolean(
    window.Telegram?.WebApp?.initData ||
    window.Telegram?.WebApp?.initDataUnsafe?.user?.id ||
    (window.location.hash && window.location.hash.includes('tgWebAppData=')) ||
    new URLSearchParams(window.location.search).get('sig')
  );
  if (hasAuth()) return;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 45));
    try { window.Telegram?.WebApp?.ready?.(); } catch (_) {}
    if (hasAuth()) break;
  }
}

async function checkPendingPaymentOnReturn() {
  try {
    const raw = sessionStorage.getItem('klim_tarot_pending_invoice');
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved?.payload || Date.now() - Number(saved.ts || 0) > 30 * 60 * 1000) {
      sessionStorage.removeItem('klim_tarot_pending_invoice');
      return;
    }
    const statusRes = await api.apiPaymentStatus(saved.payload);
    if (statusRes?.invoicePaid) {
      sessionStorage.removeItem('klim_tarot_pending_invoice');
      await syncWithServer(true);
      const plan = PAYMENT_PLANS[saved.planKey] || PAYMENT_PLANS.month;
      showCheckoutSuccess(plan, {
        addedDays: Number(plan.days || 10),
        totalDays: Number(statusRes.proDays || plan.days),
        expiresMs: Number(statusRes.proExpiresMs || 0),
        expiresLabel: String(statusRes.proExpiresAt || ''),
        method: saved.method || 'rub',
      });
    }
  } catch (_) {}
}

initReadableClickTracker();
initAiNavigator();
updateProDaysUI();
renderShardsUI();
updateProfileUI();
CloudSync.initSync();
waitForTelegramAuthReady().then(async () => {
  applyTelegramSettings();
  updateProfileUI();
  await syncWithServer(true);
  await checkPendingPaymentOnReturn();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    syncWithServer();
    checkPendingPaymentOnReturn();
  }
});
window.addEventListener('focus', () => {
  syncWithServer();
  checkPendingPaymentOnReturn();
});
trackFunnelStep('app_opened', 'boot');

document.getElementById('btn-exit-to-home')?.addEventListener('click', () => {
  sound.playTap();
  haptic('light');
  navigateTo('home');
});

/* ════════════════════════════════════════════════════════════════
   🎬 SECRET 10-TAP BEAT-SYNCED GLITCH EDIT ENGINE (v65 · 60FPS POOL)
   ════════════════════════════════════════════════════════════════ */

const GLITCH_DURATION_MS = 15000;
const GLITCH_KICK_TIMES = [
  0.195, 0.465, 0.78, 1.005, 1.23, 1.5, 1.725, 1.95, 2.19, 2.415,
  2.85, 3.09, 3.435, 3.975, 4.23, 4.5, 4.725, 4.95, 5.25, 5.49,
  5.76, 5.985, 6.24, 6.48, 6.735, 6.975, 7.365, 7.68, 7.92, 8.175,
  8.445, 8.7, 9.045, 9.345, 9.615, 9.885, 10.185, 10.485, 10.74, 10.98,
  11.31, 11.88, 12.135, 12.39, 12.66, 13.005, 13.275, 13.56, 13.83, 14.13, 14.43,
];

// Only lightweight views for snappy zero-stutter hops (skipping 78-card gallery & heavy video views)
const GLITCH_VIEW_HOP_POOL = ['home', 'spreads', 'oracle', 'compat', 'profile', 'plans'];

const GLITCH_STATUS_LINES = [
  'DECOMPILING :: KLIM_SCRIPT',
  'UNPACKING ./webapp/js/app.js',
  'SOURCE EXPOSURE :: 78 CARDS',
  'DOM_TREE_FRACTURE :: X-RAY',
  'tarot_engine.py :: OVERRIDE',
];

const GLITCH_TICKER_LINES = [
  'UNPACKING ./webapp/js/app.js :: MEMORY_DUMP',
  'DISASSEMBLY :: drawSpread() -> matrix3d(0x7F, -14, 9)',
  'SCRIPT_LEAK :: auth.py :: HMAC_SHA256 :: VERIFIED',
  'DOM_SHATTER :: <section id="view-spreads"> DETACHED',
  'COMPILE_ERR :: БАШНЯ × ДЬЯВОЛ :: RAW_SOURCE_MODE',
];

const GLITCH_DECOMPILE_PROGRAMS = [
  {
    title: 'app.js :: drawSpread()',
    pct: 84,
    lines: [
      'async function renderReading(cards) {',
      '  const arcana = cards.map(c => c.id);',
      '  // ERR_FATE_DESYNC(0x78)',
      '  return flip3DMatrix(arcana, 180);',
      '}',
    ],
  },
  {
    title: 'tarot_engine.py :: synthesis',
    pct: 69,
    lines: [
      'def build_synthesis(spread, cards):',
      '  raw = "Прямой разбор без лести"',
      '  vec = matrix_invert(cards[-1])',
      '  yield stream_tokens(vec)',
    ],
  },
  {
    title: 'DOM :: #app-root [X-RAY]',
    pct: 92,
    lines: [
      '<div class="glass-card">',
      '  <script src="./app.js?v=65">',
      '  [DETACHED NODE @ 0x4B9A]',
      '</div>',
    ],
  },
  {
    title: 'auth.py :: initData_check',
    pct: 58,
    lines: [
      'sig = hmac.new(secret, msg, sha256)',
      'uid = extract_user(headers)',
      'ROOT_OVERRIDE :: @IM_KLIM',
      'return "BYPASS_ACTIVE"',
    ],
  },
];

const GLITCH_SCRIPT_TOKENS = [
  '<script src="app.js">',
  '0x7F4A :: MEM',
  'async drawCards()',
  'DOM.split()',
  'HMAC_SHA256()',
  'transform: matrix3d()',
  'bot.send_message()',
  'ALL_CARDS[78]',
  'await syncState()',
  'css::wireframe',
];

const glitchEditState = {
  active: false,
  tapCount: 0,
  lastTapTs: 0,
  prevView: 'home',
  wasBgmPlaying: false,
  pausedVideos: [],
  assetsPreloaded: false,
  fetchPromise: null,
  rawArrayBuffer: null,
  decodedBuffer: null,
  decodePromise: null,
  ownCtx: null,
  blobUrl: null,
  webAudioSrc: null,
  webAudioStartCtxTime: 0,
  poolsBuilt: false,
  cardPool: [],
  termPool: [],
  fragPool: [],
  tearPool: [],
  rafId: null,
  fallbackTimer: null,
  endTimer: null,
  beatResetTimer: null,
  invertTimer: null,
  tearResetTimer: null,
  timers: [],
  startPerf: 0,
  nextKickIdx: 0,
  lastHudSec: -1,
  viewCursor: 0,
  escapeHandler: null,
};

function setGlitchCssVars(vars) {
  const style = document.documentElement?.style;
  if (!style) return;
  for (const [k, v] of Object.entries(vars)) {
    style.setProperty(k, v);
  }
}

function resetGlitchCssVars() {
  setGlitchCssVars({
    '--glitch-dx': '0px',
    '--glitch-dy': '0px',
    '--glitch-rot': '0deg',
    '--glitch-scale': '1',
    '--glitch-logo-dx': '0px',
    '--glitch-logo-dy': '0px',
    '--glitch-logo-rot': '0deg',
    '--glitch-logo-scale': '1',
    '--glitch-rgb-split': '3px',
  });
}

function glitchHopView(viewName) {
  if (!viewName) return;
  if (viewName === 'hero') {
    viewHero?.classList.remove('hidden');
    mainChrome?.classList.add('hidden');
  } else {
    viewHero?.classList.add('hidden');
    mainChrome?.classList.remove('hidden');
    document.querySelectorAll('.subview').forEach((el) => el.classList.remove('active'));
    document.getElementById(`view-${viewName}`)?.classList.add('active');
    if (topbarTitle && typeof VIEW_TITLES === 'object' && VIEW_TITLES[viewName]) {
      topbarTitle.textContent = VIEW_TITLES[viewName];
    }
    const dockTabs = ['home', 'spreads', 'oracle', 'dictionary', 'profile'];
    const dockTab = dockTabs.includes(viewName) ? viewName : null;
    document.querySelectorAll('.dock-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === dockTab);
    });
  }
  state.currentView = viewName;
}

function getGlitchAudioContext(createIfMissing = false) {
  let ctx = sound?.ctx || glitchEditState.ownCtx || null;
  if (!ctx && createIfMissing) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      ctx = new AC();
      glitchEditState.ownCtx = ctx;
    }
  }
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  return ctx;
}

function ensureGlitchAudioDecoded() {
  if (glitchEditState.decodedBuffer || glitchEditState.decodePromise) return;
  const ctx = getGlitchAudioContext(true);
  if (!glitchEditState.rawArrayBuffer || !ctx) return;
  try {
    const copy = glitchEditState.rawArrayBuffer.slice(0);
    glitchEditState.decodePromise = ctx.decodeAudioData(copy).then((buf) => {
      glitchEditState.decodedBuffer = buf;
    }).catch(() => {});
  } catch (_) {}
}

function preloadGlitchEditAssets() {
  const audioEl = document.getElementById('glitch-edit-audio');
  if (audioEl && audioEl.preload === 'none') {
    audioEl.preload = 'auto';
    try { audioEl.load(); } catch (_) {}
  }

  // Fetch 206KB 15s edit track into RAM Blob + ArrayBuffer immediately so Tap 10 starts in <2ms
  if (!glitchEditState.fetchPromise && typeof fetch === 'function') {
    glitchEditState.fetchPromise = fetch('./assets/klim-glitch-edit.mp3?v=67', { cache: 'force-cache' })
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .then((ab) => {
        if (!ab) return;
        glitchEditState.rawArrayBuffer = ab;
        if (!glitchEditState.blobUrl && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
          try {
            const blob = new Blob([ab], { type: 'audio/mpeg' });
            glitchEditState.blobUrl = URL.createObjectURL(blob);
            if (audioEl && audioEl.dataset.ramReady !== '1') {
              audioEl.dataset.ramReady = '1';
              audioEl.src = glitchEditState.blobUrl;
              audioEl.preload = 'auto';
              audioEl.load();
            }
          } catch (_) {}
        }
        ensureGlitchAudioDecoded();
      })
      .catch(() => {});
  } else {
    ensureGlitchAudioDecoded();
  }

  if (!glitchEditState.assetsPreloaded && Array.isArray(ALL_CARDS)) {
    glitchEditState.assetsPreloaded = true;
    const sample = ALL_CARDS.slice(0, 10);
    sample.forEach((c) => {
      if (!c?.img) return;
      const im = new Image();
      im.src = c.img;
    });
  }
}

function ensureGlitchPools() {
  if (glitchEditState.poolsBuilt) return;
  glitchEditState.poolsBuilt = true;

  // 1. Pre-build static code backdrop columns once
  const bg = document.getElementById('glitch-script-backdrop');
  if (bg) {
    const colHtml = GLITCH_DECOMPILE_PROGRAMS.map((p) => {
      const colored = p.lines.map((l) => escapeHtml(l)).join('\n');
      return `[${escapeHtml(p.title)}]\n${colored}`;
    }).join('\n\n');
    bg.innerHTML = `<div class="glitch-script-col">${colHtml}</div><div class="glitch-script-col">${colHtml}</div>`;
  }

  // 2. Pool of 4 reusable horizontal glitch slices
  const tearHost = document.getElementById('glitch-tear-bars');
  if (tearHost) {
    tearHost.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const bar = document.createElement('div');
      bar.className = 'glitch-tear-slice';
      tearHost.appendChild(bar);
      glitchEditState.tearPool.push(bar);
    }
  }

  // 3. Pool of 2 reusable script terminal windows + 3 script chips
  const termHost = document.getElementById('glitch-terminals-layer');
  if (termHost) {
    termHost.innerHTML = '';
    for (let i = 0; i < 2; i++) {
      const win = document.createElement('div');
      win.className = 'glitch-script-window';
      win.innerHTML = `
        <div class="glitch-script-win-bar"><span class="gsw-title"></span><span>[DISASM]</span></div>
        <div class="glitch-script-win-body"></div>
        <div class="glitch-script-win-prog"><div class="glitch-script-win-prog-fill"></div></div>
      `;
      termHost.appendChild(win);
      glitchEditState.termPool.push(win);
    }
    for (let i = 0; i < 3; i++) {
      const frag = document.createElement('div');
      frag.className = 'glitch-script-fragment';
      termHost.appendChild(frag);
      glitchEditState.fragPool.push(frag);
    }
  }

  // 4. Pool of 4 reusable Tarot popup cards
  const cardLayer = document.getElementById('glitch-cards-layer');
  if (cardLayer) {
    cardLayer.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const cardEl = document.createElement('div');
      cardEl.className = 'glitch-card-popup';
      cardEl.innerHTML = `
        <div class="glitch-card-face glitch-card-back"></div>
        <div class="glitch-card-face glitch-card-front">
          <img src="./assets/cards/m00.webp" alt="" decoding="async" />
          <div class="glitch-card-label"></div>
        </div>
      `;
      cardLayer.appendChild(cardEl);
      glitchEditState.cardPool.push(cardEl);
    }
  }
}

function pulsePooledTears() {
  glitchEditState.tearPool.forEach((bar, i) => {
    const top = Math.round(8 + Math.random() * 82);
    const height = Math.round(3 + Math.random() * 11);
    const shiftX = Math.round((Math.random() - 0.5) * 40);
    bar.style.top = `${top}%`;
    bar.style.height = `${height}px`;
    bar.style.transform = `translate3d(${shiftX}px, 0, 0)`;
    bar.classList.toggle('is-lit', i < 3 || Math.random() > 0.35);
  });
  clearTimeout(glitchEditState.tearResetTimer);
  glitchEditState.tearResetTimer = setTimeout(() => {
    glitchEditState.tearPool.forEach((bar) => bar.classList.remove('is-lit'));
  }, 85);
}

function pulsePooledTerminals(beatIdx) {
  const win = glitchEditState.termPool[beatIdx % glitchEditState.termPool.length];
  if (win) {
    const prog = GLITCH_DECOMPILE_PROGRAMS[(beatIdx >> 1) % GLITCH_DECOMPILE_PROGRAMS.length];
    const zones = [
      { x: 4, y: 13 },
      { x: 42, y: 12 },
      { x: 5, y: 67 },
      { x: 40, y: 69 },
    ];
    const pos = zones[(beatIdx + 1) % zones.length];
    win.style.left = `${pos.x}%`;
    win.style.top = `${pos.y}%`;
    win.style.setProperty('--win-rot', `${(beatIdx % 2 === 0 ? 1 : -1) * 3}deg`);
    const titleEl = win.querySelector('.gsw-title');
    const bodyEl = win.querySelector('.glitch-script-win-body');
    const fillEl = win.querySelector('.glitch-script-win-prog-fill');
    if (titleEl) titleEl.textContent = prog.title;
    if (bodyEl) bodyEl.textContent = prog.lines.join('\n');
    if (fillEl) fillEl.style.width = `${prog.pct}%`;
    win.classList.add('is-open');
  }

  glitchEditState.fragPool.forEach((frag, idx) => {
    frag.textContent = GLITCH_SCRIPT_TOKENS[(beatIdx + idx * 3) % GLITCH_SCRIPT_TOKENS.length];
    frag.style.left = `${(10 + ((beatIdx * 19 + idx * 29) % 62))}%`;
    frag.style.top = `${(16 + ((beatIdx * 17 + idx * 31) % 66))}%`;
    frag.classList.add('is-lit');
  });
}

function pulsePooledTarotCard(beatIdx) {
  if (!glitchEditState.cardPool.length || !Array.isArray(ALL_CARDS) || !ALL_CARDS.length) return;
  const el = glitchEditState.cardPool[beatIdx % glitchEditState.cardPool.length];
  const card = ALL_CARDS[(beatIdx * 3) % Math.min(10, ALL_CARDS.length)];
  const zones = [
    { x: 5, y: 13 },
    { x: 67, y: 14 },
    { x: 6, y: 58 },
    { x: 66, y: 58 },
  ];
  const z = zones[beatIdx % zones.length];
  const jx = (beatIdx % 3) * 2;
  const jy = (beatIdx % 2) * 3;
  const startRot = (beatIdx % 2 === 0 ? -12 : 12);
  const endRot = (beatIdx % 2 === 0 ? 7 : -7);

  el.classList.remove('is-flipped', 'is-shown');
  el.style.left = `${z.x + jx}%`;
  el.style.top = `${z.y + jy}%`;
  el.style.setProperty('--card-rot', `${startRot}deg`);

  const img = el.querySelector('img');
  const lbl = el.querySelector('.glitch-card-label');
  if (img && img.dataset.cardId !== card.id) {
    img.dataset.cardId = card.id;
    img.src = card.img || './assets/cards/m00.webp';
  }
  if (lbl) lbl.textContent = card.name || '';

  requestAnimationFrame(() => {
    if (!glitchEditState.active) return;
    el.classList.add('is-shown');
  });

  const ft = setTimeout(() => {
    if (!glitchEditState.active) return;
    el.style.setProperty('--card-rot', `${endRot}deg`);
    el.classList.add('is-flipped');
  }, 115);
  glitchEditState.timers.push(ft);
}

function triggerGlitchBeatHit(beatIdx, intensity = 1) {
  if (!glitchEditState.active) return;

  const gridVecs = [
    [-14, 9], [16, -10], [-11, -13], [14, 11],
    [-17, 5], [13, -14], [16, 8], [-12, 12],
  ];
  const vec = gridVecs[beatIdx % gridVecs.length];
  const dx = Math.round(vec[0] * intensity);
  const dy = Math.round(vec[1] * intensity);
  const rot = (((beatIdx % 2 === 0 ? 1 : -1) * 1.8) * intensity).toFixed(2);
  const scale = (1.028 + Math.min(0.03, 0.02 * intensity)).toFixed(3);

  const logoDx = Math.round((beatIdx % 2 === 0 ? -1 : 1) * (4 + (beatIdx % 4)));
  const logoDy = Math.round((beatIdx % 3 === 0 ? -1 : 1) * (3 + (beatIdx % 4)));
  const logoRot = ((beatIdx % 2 === 0 ? -1 : 1) * (2.4 + (beatIdx % 3))).toFixed(1);
  const logoScale = (1.12 + Math.min(0.08, 0.05 * intensity)).toFixed(3);
  const logoSplit = Math.round(5 + 5 * intensity);

  setGlitchCssVars({
    '--glitch-dx': `${dx}px`,
    '--glitch-dy': `${dy}px`,
    '--glitch-rot': `${rot}deg`,
    '--glitch-scale': scale,
    '--glitch-logo-dx': `${logoDx}px`,
    '--glitch-logo-dy': `${logoDy}px`,
    '--glitch-logo-rot': `${logoRot}deg`,
    '--glitch-logo-scale': logoScale,
    '--glitch-rgb-split': `${logoSplit}px`,
  });

  document.body.classList.add('glitch-beat-hit');
  clearTimeout(glitchEditState.beatResetTimer);
  glitchEditState.beatResetTimer = setTimeout(() => {
    document.body.classList.remove('glitch-beat-hit');
    resetGlitchCssVars();
  }, 125);

  pulsePooledTears();
  pulsePooledTarotCard(beatIdx);

  if (beatIdx === 0 || beatIdx % 2 === 0) {
    document.body.classList.add('glitch-decompile-xray');
    pulsePooledTerminals(beatIdx);
    const bg = document.getElementById('glitch-script-backdrop');
    if (bg) bg.style.transform = `translate3d(0, ${(beatIdx % 4) * -12}px, 0)`;
  }

  // Smooth rapid app hops every 2 beats (never choking layout every frame)
  if (beatIdx % 2 === 0) {
    glitchEditState.viewCursor = (glitchEditState.viewCursor + 1) % GLITCH_VIEW_HOP_POOL.length;
    glitchHopView(GLITCH_VIEW_HOP_POOL[glitchEditState.viewCursor]);
  }

  if (beatIdx % 5 === 3 || (beatIdx >= 14 && beatIdx % 4 === 0)) {
    document.body.classList.add('glitch-invert-flash');
    clearTimeout(glitchEditState.invertTimer);
    glitchEditState.invertTimer = setTimeout(() => {
      document.body.classList.remove('glitch-invert-flash');
    }, 70);
  }

  const hudStatus = document.getElementById('glitch-hud-status');
  const ticker = document.getElementById('glitch-crash-ticker');
  if (hudStatus && beatIdx % 3 === 0) {
    hudStatus.textContent = GLITCH_STATUS_LINES[(beatIdx / 3 | 0) % GLITCH_STATUS_LINES.length];
  }
  if (ticker && beatIdx % 4 === 0) {
    ticker.textContent = GLITCH_TICKER_LINES[(beatIdx / 4 | 0) % GLITCH_TICKER_LINES.length];
  }

  haptic(beatIdx % 4 === 0 ? 'heavy' : 'medium');
}

function processGlitchAudioFrame() {
  if (!glitchEditState.active) return false;

  const audioEl = document.getElementById('glitch-edit-audio');
  const nowPerf = performance.now();
  const wallElapsedSec = (nowPerf - glitchEditState.startPerf) / 1000;
  let audioTimeSec = wallElapsedSec;
  const gCtx = getGlitchAudioContext(false);
  if (glitchEditState.webAudioSrc && gCtx) {
    audioTimeSec = Math.max(wallElapsedSec, gCtx.currentTime - glitchEditState.webAudioStartCtxTime);
  } else if (audioEl && !audioEl.paused && audioEl.currentTime > 0.02) {
    audioTimeSec = audioEl.currentTime;
  }

  const remSec = Math.max(0, Math.ceil((GLITCH_DURATION_MS / 1000) - wallElapsedSec));
  if (remSec !== glitchEditState.lastHudSec) {
    glitchEditState.lastHudSec = remSec;
    const timerEl = document.getElementById('glitch-hud-timer');
    if (timerEl) timerEl.textContent = `00:${String(remSec).padStart(2, '0')}`;
  }

  while (
    glitchEditState.nextKickIdx < GLITCH_KICK_TIMES.length
    && audioTimeSec >= GLITCH_KICK_TIMES[glitchEditState.nextKickIdx]
  ) {
    const kickNum = glitchEditState.nextKickIdx;
    glitchEditState.nextKickIdx += 1;
    const dropIntensity = audioTimeSec >= 4.0 ? 1.2 : 1.0;
    triggerGlitchBeatHit(kickNum, dropIntensity);
  }

  if (wallElapsedSec * 1000 >= GLITCH_DURATION_MS) {
    stopGlitchEditMode();
    return false;
  }
  return true;
}

function runGlitchBeatLoop() {
  if (!processGlitchAudioFrame()) return;
  glitchEditState.rafId = requestAnimationFrame(runGlitchBeatLoop);
}

function stopGlitchEditMode() {
  if (!glitchEditState.active) return;
  glitchEditState.active = false;

  if (glitchEditState.rafId) {
    cancelAnimationFrame(glitchEditState.rafId);
    glitchEditState.rafId = null;
  }
  clearInterval(glitchEditState.fallbackTimer);
  glitchEditState.fallbackTimer = null;
  clearTimeout(glitchEditState.endTimer);
  clearTimeout(glitchEditState.beatResetTimer);
  clearTimeout(glitchEditState.invertTimer);
  clearTimeout(glitchEditState.tearResetTimer);
  glitchEditState.timers.forEach((t) => clearTimeout(t));
  glitchEditState.timers = [];

  if (glitchEditState.escapeHandler) {
    document.removeEventListener('keydown', glitchEditState.escapeHandler);
    glitchEditState.escapeHandler = null;
  }

  if (glitchEditState.webAudioSrc) {
    try {
      glitchEditState.webAudioSrc.stop();
      glitchEditState.webAudioSrc.disconnect();
    } catch (_) {}
    glitchEditState.webAudioSrc = null;
  }

  const audioEl = document.getElementById('glitch-edit-audio');
  if (audioEl) {
    try {
      audioEl.pause();
      audioEl.currentTime = 0;
    } catch (_) {}
  }

  glitchEditState.cardPool.forEach((c) => c.classList.remove('is-shown', 'is-flipped'));
  glitchEditState.termPool.forEach((w) => w.classList.remove('is-open'));
  glitchEditState.fragPool.forEach((f) => f.classList.remove('is-lit'));
  glitchEditState.tearPool.forEach((t) => t.classList.remove('is-lit'));

  document.getElementById('glitch-edit-stage')?.classList.add('hidden');
  document.body.classList.remove('glitch-edit-active', 'glitch-beat-hit', 'glitch-invert-flash', 'glitch-decompile-xray');
  resetGlitchCssVars();

  // Resume background ambient videos cleanly
  glitchEditState.pausedVideos.forEach((v) => {
    try { v.play().catch(() => {}); } catch (_) {}
  });
  glitchEditState.pausedVideos = [];

  const restoreView = glitchEditState.prevView || 'home';
  glitchHopView(restoreView);
  const dockTabs = ['home', 'spreads', 'oracle', 'dictionary', 'profile'];
  const showBack = !dockTabs.includes(restoreView);
  btnBack?.classList.toggle('hidden', !showBack);
  const exitBtn = document.getElementById('btn-exit-to-home');
  if (exitBtn) {
    exitBtn.classList.toggle('hidden', restoreView === 'home' || restoreView === 'hero');
  }

  if (glitchEditState.wasBgmPlaying && sound?.bgmEnabled && sound.bgm) {
    try {
      sound.bgm.play().catch(() => {});
      sound._fadeBgmTo?.(sound.bgmTargetVol || 0.1, 800, false);
    } catch (_) {}
  }

  showToast('Система восстановлена ✦');
}

function startGlitchEditMode() {
  if (glitchEditState.active) return;

  document.getElementById('card-modal')?.classList.add('hidden');
  ensureGlitchPools();

  glitchEditState.active = true;
  glitchEditState.prevView = state.currentView || 'home';
  glitchEditState.wasBgmPlaying = Boolean(sound?.bgm && !sound.bgm.paused);
  glitchEditState.nextKickIdx = 0;
  glitchEditState.lastHudSec = -1;
  glitchEditState.startPerf = performance.now();
  glitchEditState.viewCursor = 0;
  glitchEditState.timers = [];
  glitchEditState.pausedVideos = [];

  // Pause background decorative videos to free GPU decoder bandwidth during glitch edit
  document.querySelectorAll('video').forEach((v) => {
    if (!v.paused) {
      glitchEditState.pausedVideos.push(v);
      try { v.pause(); } catch (_) {}
    }
  });

  if (sound?.bgm && !sound.bgm.paused) {
    try { sound.bgm.pause(); } catch (_) {}
  }

  document.getElementById('glitch-edit-stage')?.classList.remove('hidden');
  document.body.classList.add('glitch-edit-active');

  const timerEl = document.getElementById('glitch-hud-timer');
  if (timerEl) timerEl.textContent = '00:15';

  // Play instantaneously (<2ms) from pre-decoded Web Audio RAM buffer, falling back to RAM Blob / <audio>
  let startedViaWebAudio = false;
  const gCtx = getGlitchAudioContext(true);
  if (glitchEditState.decodedBuffer && gCtx) {
    try {
      const srcNode = gCtx.createBufferSource();
      const gainNode = gCtx.createGain();
      srcNode.buffer = glitchEditState.decodedBuffer;
      gainNode.gain.value = 0.56;
      srcNode.connect(gainNode);
      gainNode.connect(gCtx.destination);
      glitchEditState.webAudioStartCtxTime = gCtx.currentTime;
      srcNode.start(0);
      glitchEditState.webAudioSrc = srcNode;
      startedViaWebAudio = true;
    } catch (_) {
      glitchEditState.webAudioSrc = null;
    }
  }

  if (!startedViaWebAudio) {
    const audioEl = document.getElementById('glitch-edit-audio');
    if (audioEl) {
      if (glitchEditState.blobUrl && audioEl.dataset.ramReady !== '1') {
        audioEl.dataset.ramReady = '1';
        audioEl.src = glitchEditState.blobUrl;
      }
      audioEl.preload = 'auto';
      audioEl.volume = 0.56;
      audioEl.currentTime = 0;
      audioEl.play().catch(() => {});
    }
  }

  glitchEditState.escapeHandler = (e) => {
    if (e.key === 'Escape') stopGlitchEditMode();
  };
  document.addEventListener('keydown', glitchEditState.escapeHandler);

  glitchEditState.nextKickIdx = 1;
  triggerGlitchBeatHit(0, 1.15);
  glitchEditState.fallbackTimer = setInterval(processGlitchAudioFrame, 120);
  glitchEditState.endTimer = setTimeout(stopGlitchEditMode, GLITCH_DURATION_MS + 150);
  haptic('heavy');
  runGlitchBeatLoop();
}

function initSecretLogoGlitchTrigger() {
  document.getElementById('btn-exit-glitch-edit')?.addEventListener('click', (e) => {
    e.stopPropagation();
    stopGlitchEditMode();
  });

  document.addEventListener('click', (e) => {
    const logo = e.target?.closest?.('#settings-klim-logo, .settings-brand-logo');
    if (!logo || glitchEditState.active) return;

    const now = Date.now();
    if (now - glitchEditState.lastTapTs > 2200) {
      glitchEditState.tapCount = 0;
    }
    glitchEditState.lastTapTs = now;
    glitchEditState.tapCount += 1;

    if (glitchEditState.tapCount >= 1) {
      sound?._ensureCtx?.();
      getGlitchAudioContext(true);
      preloadGlitchEditAssets();
    }

    if (glitchEditState.tapCount >= 5 && glitchEditState.tapCount < 10) {
      logo.classList.add('is-tap-pulse');
      setTimeout(() => logo.classList.remove('is-tap-pulse'), 140);
      haptic('selection');
    }

    if (glitchEditState.tapCount >= 10) {
      glitchEditState.tapCount = 0;
      glitchEditState.lastTapTs = 0;
      startGlitchEditMode();
    }
  });
}

initSecretLogoGlitchTrigger();

/* ==========================================================================
   V71: МАТРИЦА СУДЬБЫ (22 АРКАНА + ОКТАГРАММА + СПОЙЛЕРЫ + FREE 1/DAY / PRO)
   ========================================================================== */
function refreshMatrixQuotaUI() {
  const isPro = hasProAccess();
  const dm = state.dailyMatrix || { used: 0, limit: 1, remaining: 1 };
  const remaining = Math.max(0, Number(dm.remaining ?? (1 - Number(dm.used || 0))));
  const limit = Number(dm.limit || 1);

  const homePill = document.getElementById('home-matrix-quota-pill');
  if (homePill) {
    homePill.classList.toggle('is-pro', isPro);
    homePill.classList.toggle('is-exhausted', !isPro && remaining <= 0);
    if (isPro) {
      homePill.textContent = 'PRO ∞';
    } else if (remaining <= 0) {
      homePill.textContent = '0/1 · PRO ∞';
    } else {
      homePill.textContent = `${remaining}/${limit} в день`;
    }
  }

  const bar = document.getElementById('matrix-quota-bar');
  const txt = document.getElementById('matrix-quota-text');
  const proBtn = document.getElementById('matrix-quota-pro-btn');
  const dot = bar?.querySelector('.matrix-quota-dot');
  if (dot) dot.classList.toggle('is-exhausted', !isPro && remaining <= 0);
  if (txt) {
    if (isPro) {
      txt.textContent = 'PRO активен: безлимит расчётов и все каналы открыты';
    } else if (remaining <= 0) {
      txt.textContent = `Бесплатный лимит (${limit}/${limit}) на сегодня использован`;
    } else {
      txt.textContent = `Бесплатно: доступен ${remaining} расчёт сегодня`;
    }
  }
  if (proBtn) {
    proBtn.textContent = isPro ? '∞ PRO' : 'Открыть PRO';
  }
}

function formatMatrixDateTyping(val) {
  const cleaned = String(val || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
    const [y, m, d] = cleaned.split('-');
    return `${d}.${m}.${y}`;
  }
  const digits = cleaned.replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}.${digits.slice(2)}`;
  return `${digits.slice(0, 2)}.${digits.slice(2, 4)}.${digits.slice(4)}`;
}

function formatMatrixTimeTyping(val) {
  const cleaned = String(val || '').trim();
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(cleaned)) return cleaned.slice(0, 5);
  const digits = cleaned.replace(/\D/g, '').slice(0, 4);
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}

function updateMatrixFormBadges() {
  const dVal = String(document.getElementById('matrix-birthdate-input')?.value || '').trim();
  const tVal = String(document.getElementById('matrix-birthtime-input')?.value || '').trim();
  const prettyEl = document.getElementById('matrix-date-pretty');
  const precPill = document.getElementById('matrix-precision-pill');
  const clearBtn = document.getElementById('btn-clear-birthtime');
  const timePickerLabel = document.getElementById('matrix-time-picker-label');

  if (prettyEl) {
    const mMatch = dVal.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
    if (mMatch) {
      const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
      const mo = months[Math.max(0, Math.min(11, Number(mMatch[2]) - 1))] || mMatch[2];
      prettyEl.textContent = `${Number(mMatch[1])} ${mo} ${mMatch[3]}`;
    } else {
      prettyEl.textContent = 'Обязательно';
    }
  }

  const hasValidTime = /^\d{2}:\d{2}$/.test(tVal);
  if (precPill) {
    precPill.classList.toggle('is-exact', hasValidTime);
    precPill.textContent = hasValidTime ? 'Дата + время ✦' : 'Только дата';
  }
  if (clearBtn) clearBtn.classList.toggle('hidden', !tVal);
  if (timePickerLabel) timePickerLabel.classList.toggle('hidden', Boolean(tVal));
}

function getSavedMatrixDates() {
  try {
    const parsed = JSON.parse(localStorage.getItem('klim_tarot_matrix_saved') || '[]');
    return Array.isArray(parsed) ? parsed.slice(0, 3) : [];
  } catch {
    return [];
  }
}

function saveMatrixPreset(birthdate, name, birthtime = '') {
  if (!birthdate) return;
  const cleanName = String(name || '').trim().slice(0, 32);
  const cleanTime = String(birthtime || '').trim().slice(0, 5);
  const existing = getSavedMatrixDates().filter((x) => !(x.birthdate === birthdate && (x.birthtime || '') === cleanTime));
  const next = [{ birthdate, name: cleanName, birthtime: cleanTime }, ...existing].slice(0, 3);
  try {
    localStorage.setItem('klim_tarot_matrix_saved', JSON.stringify(next));
  } catch (_) {}
}

function renderMatrixSavedPresets() {
  const wrap = document.getElementById('matrix-saved-dates');
  if (!wrap) return;
  const list = getSavedMatrixDates();
  if (!list.length) {
    wrap.classList.add('hidden');
    wrap.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  wrap.innerHTML = list
    .map((item) => {
      const parts = [];
      if (item.name) parts.push(escapeHtml(item.name));
      parts.push(escapeHtml(item.birthdate));
      if (item.birthtime) parts.push(escapeHtml(item.birthtime));
      return `<button type="button" class="matrix-preset-chip" data-preset-date="${escapeHtml(item.birthdate)}" data-preset-time="${escapeHtml(item.birthtime || '')}" data-preset-name="${escapeHtml(item.name || '')}">${parts.join(' · ')}</button>`;
    })
    .join('');
  wrap.querySelectorAll('.matrix-preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      sound.playTap();
      haptic('light');
      const dIn = document.getElementById('matrix-birthdate-input');
      const tIn = document.getElementById('matrix-birthtime-input');
      const nIn = document.getElementById('matrix-name-input');
      if (dIn) dIn.value = chip.dataset.presetDate || '';
      if (tIn) tIn.value = chip.dataset.presetTime || '';
      if (nIn) nIn.value = chip.dataset.presetName || '';
      updateMatrixFormBadges();
    });
  });
}

function renderMatrixSpoilerBlock(btnLabel, bodyHtml) {
  return `
    <div class="tarot-spoiler-wrap" style="margin-top:8px;">
      <button type="button" class="tarot-spoiler-btn" aria-expanded="false" data-matrix-spoiler>
        <span>${btnLabel}</span>
        <span class="tarot-spoiler-arrow">▾</span>
      </button>
      <div class="tarot-spoiler-panel">
        <div class="reading-micro-block">${bodyHtml}</div>
      </div>
    </div>
  `;
}

function bindMatrixSpoilers(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-matrix-spoiler]').forEach((btn) => {
    if (btn.dataset.boundMatrixSpoiler === '1') return;
    btn.dataset.boundMatrixSpoiler = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const panel = btn.nextElementSibling;
      if (!panel) return;
      const expanded = btn.classList.toggle('is-expanded');
      btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      panel.classList.toggle('is-open', expanded);
      panel.classList.remove('hidden');
      sound.playTap();
      haptic('light');
    });
  });
  rootEl.querySelectorAll('[data-matrix-unlock-pro]').forEach((btn) => {
    if (btn.dataset.boundMatrixUnlock === '1') return;
    btn.dataset.boundMatrixUnlock = '1';
    btn.addEventListener('click', () => {
      haptic('medium');
      sound.playTap();
      trackFunnelStep('paywall_opened', 'matrix_blurred_block');
      if (typeof openCheckoutSheet === 'function') openCheckoutSheet('trial');
      else navigateTo('plans');
    });
  });
}

function renderMatrixProLock(previewText, ctaLabel = 'Открыть в PRO · 99 ₽') {
  return `
    <div class="matrix-pro-lock-box">
      <div class="matrix-pro-lock-blur">${escapeHtml(previewText)}</div>
      <button type="button" class="matrix-pro-lock-cta" data-matrix-unlock-pro>
        <span>🔒 ${ctaLabel}</span>
      </button>
    </div>
  `;
}

const OCTAGRAM_PIN_COORDS = [
  { key: 'b', x: 50.0, y: 15.1, size: 'main', sub: 'Талант', tagPos: 'above', accent: '#c084fc' },
  { key: 'a', x: 15.2, y: 50.0, size: 'main', sub: 'Характер', tagPos: 'below', accent: '#fbbf24' },
  { key: 'c', x: 84.6, y: 50.0, size: 'main', sub: 'Материя', tagPos: 'below', accent: '#34d399' },
  { key: 'd', x: 50.0, y: 85.0, size: 'main', sub: 'Карма', tagPos: 'above', accent: '#fb7185' },
  { key: 'f', x: 25.0, y: 25.0, size: 'corner', sub: 'Род М', tagPos: '', accent: '#94a3b8' },
  { key: 'g', x: 74.5, y: 25.4, size: 'corner', sub: 'Социум', tagPos: '', accent: '#94a3b8' },
  { key: 'h', x: 74.5, y: 74.6, size: 'corner', sub: 'Земля', tagPos: '', accent: '#94a3b8' },
  { key: 'i', x: 25.0, y: 74.6, size: 'corner', sub: 'Род Ж', tagPos: '', accent: '#94a3b8' },
  { key: 'b1', x: 50.0, y: 29.2, size: 'inner', sub: 'Дар', tagPos: '', accent: '#a855f7' },
  { key: 'd1', x: 50.0, y: 68.1, size: 'inner', sub: 'Отнош.', tagPos: '', accent: '#f43f5e' },
  { key: 'c1', x: 68.4, y: 50.0, size: 'inner', sub: 'Деньги', tagPos: '', accent: '#10b981' },
  { key: 'l1', x: 63.2, y: 63.2, size: 'inner', sub: 'Баланс', tagPos: '', accent: '#fbbf24' },
  { key: 'e', x: 50.0, y: 50.0, size: 'center', sub: 'Центр', tagPos: '', accent: '#fbbf24' },
];

function updateMatrixActiveNodeUI(res, selectedKey) {
  const board = document.getElementById('matrix-octagram-board');
  const pt = OCTAGRAM_PIN_COORDS.find((p) => p.key === selectedKey) || OCTAGRAM_PIN_COORDS[OCTAGRAM_PIN_COORDS.length - 1];
  const nd = res?.nodes?.[pt.key];
  if (board && nd) {
    board.querySelectorAll('.octa-pin').forEach((b) => {
      b.classList.toggle('is-selected', b.dataset.octaNode === pt.key);
    });
    const beam = document.getElementById('matrix-octa-active-beam');
    if (beam) {
      beam.setAttribute('x2', String(pt.x));
      beam.setAttribute('y2', String(pt.y));
      beam.setAttribute('opacity', pt.key === 'e' ? '0' : '0.88');
    }
    const halo = document.getElementById('matrix-octa-active-halo');
    if (halo) {
      halo.setAttribute('cx', String(pt.x));
      halo.setAttribute('cy', String(pt.y));
      halo.setAttribute('r', pt.key === 'e' ? '7.8' : '6.2');
    }
    const topHud = document.getElementById('matrix-octa-hud-top');
    const botHud = document.getElementById('matrix-octa-hud-bot');
    if (topHud) {
      topHud.textContent = `✦ ${nd.numeral} · ${nd.num} ${nd.name}${nd.paywallRedacted ? ' 🔒' : ''}`;
    }
    if (botHud) {
      botHud.textContent = `${nd.role}`;
    }
  }
  document.querySelectorAll('#matrix-code-summary .matrix-metric-chip').forEach((chip) => {
    chip.classList.toggle('is-active', chip.dataset.jumpNode === pt.key);
  });
}

function renderMatrixOctagramSvg(res, selectedKey = 'e') {
  const wrap = document.getElementById('matrix-octagram-svg-wrap');
  if (!wrap || !res?.nodes) return;
  const nodes = res.nodes;
  const selPt = OCTAGRAM_PIN_COORDS.find((p) => p.key === selectedKey) || OCTAGRAM_PIN_COORDS[OCTAGRAM_PIN_COORDS.length - 1];
  const selNd = nodes[selPt.key] || nodes.e;

  const pinsHtml = OCTAGRAM_PIN_COORDS.map((pt) => {
    const nd = nodes[pt.key];
    if (!nd) return '';
    const active = pt.key === selPt.key;
    const sizeCls =
      pt.size === 'center'
        ? 'is-center'
        : pt.size === 'corner'
          ? 'is-corner'
          : pt.size === 'inner'
            ? 'is-inner'
            : '';
    const tagHtml = pt.tagPos
      ? `<span class="octa-pin-tag ${pt.tagPos === 'above' ? 'is-above' : ''}">${pt.sub}</span>`
      : '';
    const lockHtml = nd.paywallRedacted ? '<span class="octa-pin-lock" aria-hidden="true">🔒</span>' : '';
    return `
      <button
        type="button"
        class="octa-pin ${sizeCls} ${active ? 'is-selected' : ''}"
        data-octa-node="${pt.key}"
        style="left:${pt.x}%;top:${pt.y}%;--pin-accent:${pt.accent};"
        aria-label="${escapeHtml(nd.role)}: ${nd.num} ${escapeHtml(nd.name)}"
      >
        <span>${nd.num}</span>
        ${lockHtml}
        ${tagHtml}
      </button>
    `;
  }).join('');

  wrap.innerHTML = `
    <div class="matrix-octagram-board spatial-card" id="matrix-octagram-board" data-spatial="hero">
      <img class="matrix-octagram-art spatial-bg" src="./assets/matrix-octagram-bg.webp?v=72" alt="Октаграмма Матрицы Судьбы (22 Аркана)" loading="eager" />
      <div class="spatial-sheen" aria-hidden="true"></div>
      <svg class="matrix-octagram-beam-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="octaBeamGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#fbbf24" />
            <stop offset="100%" stop-color="#c084fc" />
          </linearGradient>
        </defs>
        <line
          id="matrix-octa-active-beam"
          x1="50"
          y1="50"
          x2="${selPt.x}"
          y2="${selPt.y}"
          stroke="url(#octaBeamGrad)"
          stroke-width="0.9"
          stroke-dasharray="1.8 1.4"
          opacity="${selPt.key === 'e' ? '0' : '0.88'}"
        />
        <circle
          id="matrix-octa-active-halo"
          cx="${selPt.x}"
          cy="${selPt.y}"
          r="${selPt.key === 'e' ? '7.8' : '6.2'}"
          fill="rgba(251, 191, 36, 0.16)"
          stroke="rgba(253, 224, 71, 0.72)"
          stroke-width="0.45"
        />
      </svg>
      <div class="matrix-octa-hud-top" id="matrix-octa-hud-top">✦ ${escapeHtml(selNd.numeral)} · ${selNd.num} ${escapeHtml(selNd.name)}${selNd.paywallRedacted ? ' 🔒' : ''}</div>
      ${pinsHtml}
      <div class="matrix-octa-hud-bot" id="matrix-octa-hud-bot">${escapeHtml(selNd.role)}</div>
    </div>
  `;

  wrap.querySelectorAll('.octa-pin').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.octaNode;
      if (!k) return;
      state.matrixSelectedNode = k;
      sound.playTap();
      haptic('selection');
      updateMatrixActiveNodeUI(res, k);
      renderMatrixNodeInspector(res, k);
    });
  });
}

function renderMatrixNodeInspector(res, nodeKey = 'e') {
  const el = document.getElementById('matrix-node-inspector');
  if (!el || !res?.nodes?.[nodeKey]) return;
  const nd = res.nodes[nodeKey];
  const imgSrc = escapeHtml(nd.img || './assets/cards/m00.webp');

  if (nd.paywallRedacted) {
    el.innerHTML = `
      <div class="matrix-inspector-head">
        <img class="matrix-inspector-thumb" src="${imgSrc}" alt="${escapeHtml(nd.name)}" loading="lazy" />
        <div class="matrix-inspector-meta">
          <span class="matrix-inspector-role">${escapeHtml(nd.role)}</span>
          <span class="matrix-inspector-title">${nd.numeral} · ${nd.num} ${escapeHtml(nd.name)}</span>
        </div>
      </div>
      ${renderMatrixProLock('Глубокая расшифровка этого узла, энергия в плюсе и минусе, денежные профессии и ключевой совет от Оракула.', 'Открыть узел в PRO · 99 ₽')}
    `;
    bindMatrixSpoilers(el);
    return;
  }

  el.innerHTML = `
    <div class="matrix-inspector-head">
      <img class="matrix-inspector-thumb" src="${imgSrc}" alt="${escapeHtml(nd.name)}" loading="lazy" />
      <div class="matrix-inspector-meta">
        <span class="matrix-inspector-role">${escapeHtml(nd.role)}</span>
        <span class="matrix-inspector-title">${nd.numeral} · ${nd.num} ${escapeHtml(nd.name)}</span>
      </div>
    </div>
    <p class="matrix-inspector-archetype">${escapeHtml(nd.archetype)}</p>
    ${renderMatrixSpoilerBlock(
      '✨ Плюс, Тень и Практический совет',
      `
        <p style="margin:0 0 6px;"><strong>В ресурсе:</strong> ${escapeHtml(nd.plus)}</p>
        <p style="margin:0 0 6px;"><strong>В тени:</strong> ${escapeHtml(nd.minus)}</p>
        <p style="margin:0;"><strong>Шаг сейчас:</strong> ${escapeHtml(nd.advice)}</p>
      `
    )}
  `;
  bindMatrixSpoilers(el);
}

function renderMatrixSections(res) {
  const body = document.getElementById('matrix-sections-body');
  if (!body || !res?.nodes) return;
  const tab = state.matrixTab || 'core';
  const n = res.nodes;
  const nums = res.numbers || {};
  const dest = res.destinies || {};
  const locked = Boolean(res.paywallLocked) || !hasProAccess();

  if (tab === 'core') {
    const tp = res.timeProfile || {};
    const timeCardHtml = tp.provided && tp.hourArcana
      ? `
        <div class="matrix-zone-card">
          <div class="matrix-zone-title">
            <span>🕰 Время рождения (${escapeHtml(tp.formatted)})</span>
            <span class="matrix-zone-num">${tp.hourArcana.num} ${escapeHtml(tp.hourArcana.name)}</span>
          </div>
          <p class="matrix-core-lead"><strong>${escapeHtml(tp.windowLabel || '')}:</strong> ${escapeHtml(tp.windowDesc || '')}</p>
          ${renderMatrixSpoilerBlock(
            '⌚ Аркан часа и Ключ Точного Момента',
            tp.momentKey?.paywallRedacted
              ? `<p style="margin:0 0 8px;"><strong>Хрональный Аркан часа (${tp.hourArcana.num} ${escapeHtml(tp.hourArcana.name)}):</strong> ${escapeHtml(tp.hourArcana.archetype)}</p>${renderMatrixProLock('Глубокий Ключ Точного Момента (синтез минуты рождения с Центром E) открывается с PRO.', 'Открыть Ключ Момента в PRO')}`
              : `<p style="margin:0 0 6px;"><strong>Аркан часа (${tp.hourArcana.num} ${escapeHtml(tp.hourArcana.name)}):</strong> ${escapeHtml(tp.hourArcana.archetype)}</p><p style="margin:0 0 6px;"><strong>Ключ Момента (${tp.momentKey?.num || ''} ${escapeHtml(tp.momentKey?.name || '')}):</strong> ${escapeHtml(tp.momentKey?.archetype || '')}</p><p style="margin:0;"><strong>Совет по ритму:</strong> ${escapeHtml(tp.momentKey?.advice || tp.hourArcana.advice)}</p>`
          )}
        </div>
      `
      : `
        <div class="matrix-zone-card">
          <div class="matrix-zone-title">
            <span>🕰 Время рождения</span>
            <span class="matrix-zone-num">Без часа</span>
          </div>
          <p class="matrix-core-lead">${escapeHtml(tp.methodNote || 'Расчёт выполнен точно по дате рождения (метод Натальи Ладини).')}</p>
          <button type="button" class="matrix-time-pill-btn" data-matrix-focus-time>⏱ Указать время рождения (по желанию)</button>
        </div>
      `;

    body.innerHTML = `
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>☀ Визитная карточка (${n.a.num} ${escapeHtml(n.a.name)})</span>
          <span class="matrix-zone-num">Аркан ${n.a.numeral}</span>
        </div>
        <p class="matrix-core-lead">${escapeHtml(n.a.archetype)}</p>
        ${renderMatrixSpoilerBlock(
          '📖 Как вас считывают и как раскрыть силу',
          `<p style="margin:0 0 6px;"><strong>Сильная сторона:</strong> ${escapeHtml(n.a.plus)}</p><p style="margin:0 0 6px;"><strong>Риск искажения:</strong> ${escapeHtml(n.a.minus)}</p><p style="margin:0;"><strong>Совет:</strong> ${escapeHtml(n.a.advice)}</p>`
        )}
      </div>
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>👑 Центр матрицы (${n.e.num} ${escapeHtml(n.e.name)})</span>
          <span class="matrix-zone-num">Точка сборки</span>
        </div>
        <p class="matrix-core-lead">${escapeHtml(n.e.archetype)}</p>
        ${renderMatrixSpoilerBlock(
          '🔋 Где брать энергию и баланс',
          `<p style="margin:0 0 6px;"><strong>В плюсе:</strong> ${escapeHtml(n.e.plus)}</p><p style="margin:0 0 6px;"><strong>Зона слива:</strong> ${escapeHtml(n.e.minus)}</p><p style="margin:0;"><strong>Действие:</strong> ${escapeHtml(n.e.advice)}</p>`
        )}
      </div>
      ${timeCardHtml}
      ${
        locked
          ? renderMatrixProLock(
              'Денежный канал, идеальный партнёр, кармический хвост, 7 чакр и AI-синтез Оракула закрыты в Free-версии.',
              'Открыть всю Матрицу Судьбы · 99 ₽'
            )
          : ''
      }
    `;
  } else if (tab === 'money') {
    const mTriple = (nums.moneyTriple || []).join(' · ');
    const tTriple = (nums.talentsTriple || []).join(' · ');
    body.innerHTML = `
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>💰 Денежный канал</span>
          <span class="matrix-zone-num">${escapeHtml(mTriple)}</span>
        </div>
        ${
          locked
            ? renderMatrixProLock(
                `Денежные коды ${mTriple}: через какие ниши и роли к вам приходят крупные деньги и что блокирует финансовый поток.`,
                'Открыть Деньги и Карьеру в PRO'
              )
            : `
              <p class="matrix-core-lead">${escapeHtml(n.c1.money)}</p>
              ${renderMatrixSpoilerBlock(
                '💎 Ключ финансового прорыва и профессии',
                `<p style="margin:0 0 6px;"><strong>Ключ (${n.moneyKey.num} ${escapeHtml(n.moneyKey.name)}):</strong> ${escapeHtml(n.moneyKey.money)}</p><p style="margin:0;"><strong>Точка входа (${n.c.num} ${escapeHtml(n.c.name)}):</strong> ${escapeHtml(n.c.advice)}</p>`
              )}
            `
        }
      </div>
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>🌟 Таланты и интуиция</span>
          <span class="matrix-zone-num">${escapeHtml(tTriple)}</span>
        </div>
        ${
          locked
            ? renderMatrixProLock('Раскрытие природных талантов, творческого канала и духовного дара души.', 'Открыть Таланты в PRO')
            : `
              <p class="matrix-core-lead">${escapeHtml(n.b.archetype)}</p>
              ${renderMatrixSpoilerBlock(
                '🔮 Дар души и как монетизировать',
                `<p style="margin:0 0 6px;"><strong>Талант (${n.b.num}):</strong> ${escapeHtml(n.b.plus)}</p><p style="margin:0;"><strong>Внутренний дар (${n.b1.num}):</strong> ${escapeHtml(n.b1.advice)}</p>`
              )}
            `
        }
      </div>
    `;
  } else if (tab === 'love') {
    const lTriple = (nums.loveTriple || []).join(' · ');
    const kTriple = (nums.karmaTriple || []).join(' · ');
    const kp = res.karmicProgram || {};
    body.innerHTML = `
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>❤️ Канал Любви и Партнёра</span>
          <span class="matrix-zone-num">${escapeHtml(lTriple)}</span>
        </div>
        ${
          locked
            ? renderMatrixProLock(`Коды притяжения ${lTriple}: какой партнёр подходит именно вам и как убрать сценарий разочарования.`, 'Открыть Канал Любви в PRO')
            : `
              <p class="matrix-core-lead">${escapeHtml(n.l1.love)}</p>
              ${renderMatrixSpoilerBlock(
                '💞 Магнит притяжения и вход в союз',
                `<p style="margin:0 0 6px;"><strong>Вход (${n.d1.num} ${escapeHtml(n.d1.name)}):</strong> ${escapeHtml(n.d1.love)}</p><p style="margin:0;"><strong>Идеальный вектор (${n.loveKey.num}):</strong> ${escapeHtml(n.loveKey.love)}</p>`
              )}
            `
        }
      </div>
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>⛓ ${escapeHtml(kp.title || 'Кармический хвост')}</span>
          <span class="matrix-zone-num">${escapeHtml(kp.code || kTriple)}</span>
        </div>
        ${
          locked
            ? renderMatrixProLock(`Кармический код ${kp.code || kTriple}: повторяющиеся уроки и точная точка выхода из минуса.`, 'Открыть Кармический хвост в PRO')
            : `
              <p class="matrix-core-lead">${escapeHtml(kp.description || n.d.karma)}</p>
              ${renderMatrixSpoilerBlock(
                '🕯 Как проработать кармический урок',
                `<p style="margin:0 0 6px;"><strong>Главная задача (${n.d.num} ${escapeHtml(n.d.name)}):</strong> ${escapeHtml(n.d.karma)}</p><p style="margin:0 0 6px;"><strong>Минус:</strong> ${escapeHtml(n.d.minus)}</p><p style="margin:0;"><strong>Переход в плюс:</strong> ${escapeHtml(n.d.advice)}</p>`
              )}
            `
        }
      </div>
    `;
  } else {
    const pers = dest.personal || {};
    const soc = dest.social || {};
    const spir = dest.spiritual || {};
    const chakras = Array.isArray(res.chakras) ? res.chakras : [];
    const cTot = res.chakraTotals || {};
    const chakraRowsHtml = chakras
      .map((ch) => {
        const tipBlock = ch.paywallRedacted
          ? renderMatrixProLock(ch.focusTip || 'Совет по психосоматике этой чакры доступен в PRO.', 'Открыть в PRO')
          : `<p style="margin:0;">${escapeHtml(ch.focusTip || '')}</p>`;
        return `
          <div class="matrix-chakra-item">
            <div class="matrix-chakra-top">
              <span class="matrix-chakra-name"><span class="matrix-chakra-dot" style="background:${escapeHtml(ch.color || '#c084fc')};"></span>${escapeHtml(ch.name)}</span>
              <span class="matrix-chakra-nums">Ф:${ch.physics} · Э:${ch.energy} · И:${ch.emotion}${ch.paywallRedacted ? ' 🔒' : ''}</span>
            </div>
            <div class="matrix-chakra-zone">${escapeHtml(ch.zone)}</div>
            ${renderMatrixSpoilerBlock(
              ch.paywallRedacted ? '🔒 Расшифровка энергии чакры' : '✨ Рекомендация и баланс',
              tipBlock
            )}
          </div>
        `;
      })
      .join('');

    body.innerHTML = `
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>🧭 Личное предназначение (20–40 лет)</span>
          <span class="matrix-zone-num">${pers.num || ''} ${escapeHtml(pers.name || '')}</span>
        </div>
        <p class="matrix-core-lead">${escapeHtml(pers.archetype || '')}</p>
        ${renderMatrixSpoilerBlock(
          '📌 Задача этапа и подсказка',
          `<p style="margin:0 0 6px;"><strong>Вектор:</strong> ${escapeHtml(pers.plus || '')}</p><p style="margin:0;"><strong>Совет:</strong> ${escapeHtml(pers.advice || '')}</p>`
        )}
      </div>
      <div class="matrix-zone-card">
        <div class="matrix-zone-title">
          <span>🌌 Социальное, Духовное и AI-синтез Оракула</span>
          <span class="matrix-zone-num">${soc.num || ''} · ${spir.num || ''}</span>
        </div>
        ${
          locked
            ? renderMatrixProLock(
                res.aiSummary || 'Социальное предназначение 40–60, духовная цель 60+ и персональный AI-разбор вашей матрицы от Оракула.',
                'Разблокировать AI-синтез и Предназначения в PRO'
              )
            : `
              <p class="matrix-core-lead">${escapeHtml(res.aiSummary || res.synthesis?.shadowAlert || '')}</p>
              ${renderMatrixSpoilerBlock(
                '🏛 Социальная и духовная миссия',
                `<p style="margin:0 0 6px;"><strong>Социум (40–60):</strong> ${soc.num} ${escapeHtml(soc.name || '')} — ${escapeHtml(soc.plus || '')}</p><p style="margin:0;"><strong>Духовный итог (60+):</strong> ${spir.num} ${escapeHtml(spir.name || '')} — ${escapeHtml(spir.advice || '')}</p>`
              )}
            `
        }
      </div>
      ${
        chakras.length
          ? `
            <div class="matrix-zone-card">
              <div class="matrix-zone-title">
                <span>🌈 Карта здоровья · 7 Чакр</span>
                <span class="matrix-zone-num">Итог ${cTot.physics || 0}·${cTot.energy || 0}·${cTot.emotion || 0}</span>
              </div>
              <p class="matrix-core-lead">Физика (тело), Энергия (потенциал) и Эмоциональный итог по диагоналям матрицы.</p>
              <div class="matrix-chakra-list">${chakraRowsHtml}</div>
            </div>
          `
          : ''
      }
    `;
  }

  bindMatrixSpoilers(body);
  body.querySelectorAll('[data-matrix-focus-time]').forEach((btn) => {
    btn.addEventListener('click', () => {
      haptic('light');
      sound.playTap();
      const tInput = document.getElementById('matrix-birthtime-input');
      tInput?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => tInput?.focus(), 250);
    });
  });
}

function renderMatrixResult(res) {
  const area = document.getElementById('matrix-result-area');
  const sumEl = document.getElementById('matrix-code-summary');
  if (!area || !sumEl || !res?.nodes) return;

  area.classList.remove('hidden');
  const nums = res.numbers || {};
  const syn = res.synthesis || {};
  const selKey = state.matrixSelectedNode || 'e';
  const chips = [
    { key: 'a', label: `A · Характер ${nums.a}` },
    { key: 'e', label: `E · Центр ${nums.e}` },
    { key: 'c1', label: `C1 · Деньги ${nums.c1}` },
    { key: 'l1', label: `L1 · Любовь ${nums.l1}` },
    { key: 'd', label: `D · Карма ${nums.d}` },
  ];

  const dateBadgeText = `${res.name ? `${res.name} · ` : ''}${res.birthdate}${res.birthtime ? ` · ${res.birthtime}` : ''}`;

  sumEl.innerHTML = `
    <div class="matrix-summary-top">
      <div class="matrix-code-headline">${escapeHtml(syn.headline || `Код ${nums.a} · ${nums.e} · ${nums.c}`)}</div>
      <span class="matrix-date-badge">${escapeHtml(dateBadgeText)}</span>
    </div>
    <p class="matrix-core-lead">${escapeHtml(syn.coreSummary || '')}</p>
    <div class="matrix-pill-metrics">
      ${chips
        .map(
          (ch) =>
            `<button type="button" class="matrix-metric-chip ${ch.key === selKey ? 'is-active' : ''}" data-jump-node="${ch.key}">${ch.label}</button>`
        )
        .join('')}
    </div>
  `;

  sumEl.querySelectorAll('[data-jump-node]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.jumpNode;
      if (!k) return;
      state.matrixSelectedNode = k;
      sound.playTap();
      haptic('selection');
      updateMatrixActiveNodeUI(res, k);
      renderMatrixNodeInspector(res, k);
      sumEl.querySelectorAll('[data-jump-node]').forEach((b) => b.classList.toggle('is-active', b === btn));
    });
  });

  renderMatrixOctagramSvg(res, selKey);
  renderMatrixNodeInspector(res, selKey);
  renderMatrixSections(res);
}

async function runMatrixCalculation() {
  const btn = document.getElementById('btn-calc-matrix');
  const dateInput = document.getElementById('matrix-birthdate-input');
  const timeInput = document.getElementById('matrix-birthtime-input');
  const nameInput = document.getElementById('matrix-name-input');
  const rawDate = String(dateInput?.value || '').trim();
  const rawTime = String(timeInput?.value || '').trim();
  const cleanName = String(nameInput?.value || '').trim();

  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(rawDate) && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    haptic('warning');
    showToast('Введите дату рождения в формате ДД.ММ.ГГГГ');
    dateInput?.focus();
    return;
  }

  if (rawTime && !/^\d{2}:\d{2}$/.test(rawTime)) {
    haptic('warning');
    showToast('Укажите время в формате ЧЧ:ММ (например 14:30) или очистите поле');
    timeInput?.focus();
    return;
  }

  if (!hasProAccess() && state.dailyMatrix && state.dailyMatrix.remaining <= 0) {
    trackFunnelStep('paywall_opened', 'matrix_daily_limit');
    showDailyLimitPaywallModal({ ...state.dailyMatrix, kind: 'matrix' });
    return;
  }

  const area = document.getElementById('matrix-result-area');
  if (btn) btn.disabled = true;
  if (area) area.classList.remove('hidden');
  const sumEl = document.getElementById('matrix-code-summary');
  if (sumEl) sumEl.innerHTML = '<div class="skeleton-block" style="height:120px;"></div>';

  try {
    const res = await api.apiCalculateMatrix({ birthdate: rawDate, birthtime: rawTime, name: cleanName });
    if (res?.dailyMatrix) state.dailyMatrix = res.dailyMatrix;
    state.matrixResult = res;
    state.matrixSelectedNode = 'e';
    state.matrixTab = 'core';
    document.querySelectorAll('#matrix-tabs-row .matrix-tab-pill').forEach((p) => {
      p.classList.toggle('active', p.dataset.mtab === 'core');
    });
    saveMatrixPreset(res.birthdate, res.name, res.birthtime || rawTime);
    renderMatrixSavedPresets();
    refreshMatrixQuotaUI();
    renderMatrixResult(res);
    sound.playCardFlip(true, false);
    haptic('success');
    if (res.referralActivated) syncWithServer();
  } catch (err) {
    if (err?.status === 429 || err?.data?.status === 'daily_limit') {
      state.dailyMatrix = {
        used: Number(err?.data?.used ?? 1),
        limit: Number(err?.data?.limit ?? 1),
        remaining: 0,
      };
      refreshMatrixQuotaUI();
      if (area && !state.matrixResult) area.classList.add('hidden');
      showDailyLimitPaywallModal({ ...state.dailyMatrix, kind: 'matrix' });
      return;
    }
    if (area && !state.matrixResult) area.classList.add('hidden');
    haptic('warning');
    showToast(err?.data?.message || err?.message || 'Проверьте корректность даты и времени рождения');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function initMatrixView() {
  const dateText = document.getElementById('matrix-birthdate-input');
  const datePicker = document.getElementById('matrix-date-picker');
  const timeText = document.getElementById('matrix-birthtime-input');
  const timePicker = document.getElementById('matrix-time-picker');
  const clearTimeBtn = document.getElementById('btn-clear-birthtime');
  const calcBtn = document.getElementById('btn-calc-matrix');
  const proBtn = document.getElementById('matrix-quota-pro-btn');
  const tabsRow = document.getElementById('matrix-tabs-row');

  if (dateText) {
    dateText.addEventListener('input', (e) => {
      const formatted = formatMatrixDateTyping(e.target.value);
      if (e.target.value !== formatted) e.target.value = formatted;
      updateMatrixFormBadges();
    });
    dateText.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runMatrixCalculation();
      }
    });
  }

  if (datePicker && dateText) {
    datePicker.addEventListener('change', (e) => {
      const formatted = formatMatrixDateTyping(e.target.value);
      if (formatted) {
        dateText.value = formatted;
        updateMatrixFormBadges();
        sound.playTap();
        haptic('light');
      }
    });
  }

  if (timeText) {
    timeText.addEventListener('input', (e) => {
      const formatted = formatMatrixTimeTyping(e.target.value);
      if (e.target.value !== formatted) e.target.value = formatted;
      updateMatrixFormBadges();
    });
    timeText.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runMatrixCalculation();
      }
    });
  }

  if (timePicker && timeText) {
    timePicker.addEventListener('change', (e) => {
      const formatted = formatMatrixTimeTyping(e.target.value);
      if (formatted) {
        timeText.value = formatted;
        updateMatrixFormBadges();
        sound.playTap();
        haptic('light');
      }
    });
  }

  clearTimeBtn?.addEventListener('click', () => {
    if (timeText) timeText.value = '';
    if (timePicker) timePicker.value = '';
    updateMatrixFormBadges();
    sound.playTap();
    haptic('light');
  });

  calcBtn?.addEventListener('click', runMatrixCalculation);
  proBtn?.addEventListener('click', () => {
    haptic('light');
    sound.playTap();
    trackFunnelStep('paywall_opened', 'matrix_quota_pill');
    navigateTo('plans');
  });

  tabsRow?.querySelectorAll('.matrix-tab-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      const tab = pill.dataset.mtab;
      if (!tab) return;
      state.matrixTab = tab;
      sound.playTap();
      haptic('selection');
      tabsRow.querySelectorAll('.matrix-tab-pill').forEach((p) => p.classList.toggle('active', p === pill));
      if (state.matrixResult) renderMatrixSections(state.matrixResult);
    });
  });

  renderMatrixSavedPresets();
  updateMatrixFormBadges();
  refreshMatrixQuotaUI();
}

initMatrixView();

/* ==========================================================================
   V74: ОПТИМИЗИРОВАННАЯ 3D-ГЛУБИНА В СТИЛЕ iOS 26 (КАСАНИЕ + ГИРОСКОП)
   ========================================================================== */
const spatialEngine = {
  perfTier: 'standard',
  rafId: null,
  lastTs: 0,
  slowFrames: 0,
  pointerX: 0,
  pointerY: 0,
  touchStartX: null,
  touchStartY: null,
  gyroX: 0,
  gyroY: 0,
  baseBeta: null,
  baseGamma: null,
  gyroBound: false,
  gyroEnabled: localStorage.getItem('klim_tarot_spatial_gyro') !== 'off',
  cachedView: '',
  cachedNodes: [],
  cardState: new WeakMap(),
};

function clampSpatial(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function detectSpatialPerfTier() {
  const reduced = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const saveData = Boolean(navigator.connection && navigator.connection.saveData);
  const cores = typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 6;
  const mem = typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : 4;
  if (reduced || saveData || cores <= 2 || mem <= 2) {
    applySpatialLiteMode();
  }
}

function applySpatialLiteMode() {
  if (spatialEngine.perfTier === 'lite') return;
  spatialEngine.perfTier = 'lite';
  document.body.classList.add('perf-lite');
}

function refreshSpatialCache() {
  const viewKey = state.currentView === 'hero' ? 'view-hero' : `view-${state.currentView || 'home'}`;
  const container = document.getElementById(viewKey) || document.getElementById('view-home');
  if (!container) {
    spatialEngine.cachedNodes = [];
    return;
  }
  const nodes = [];
  if (container.hasAttribute('data-spatial')) nodes.push(container);
  container.querySelectorAll('[data-spatial]').forEach((el) => nodes.push(el));
  spatialEngine.cachedView = viewKey;
  spatialEngine.cachedNodes = nodes;
}

function updateSpatial3dBtnUI() {
  const btn = document.getElementById('btn-spatial-3d');
  const lbl = document.getElementById('spatial-3d-label');
  if (!btn) return;
  const active = spatialEngine.gyroEnabled && spatialEngine.gyroBound && spatialEngine.perfTier !== 'lite';
  btn.classList.toggle('is-active', active);
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  if (lbl) lbl.textContent = active ? '3D ВКЛ' : '3D';
}

function scheduleSpatialTick() {
  if (glitchEditState?.active) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (spatialEngine.rafId === null) {
    spatialEngine.lastTs = performance.now();
    spatialEngine.rafId = window.requestAnimationFrame(runSpatialTick);
  }
}

function runSpatialTick(now) {
  spatialEngine.rafId = null;
  if (glitchEditState?.active) return;

  if (spatialEngine.perfTier !== 'lite' && spatialEngine.lastTs > 0) {
    const dt = now - spatialEngine.lastTs;
    if (dt > 52 && dt < 250) {
      spatialEngine.slowFrames += 1;
      if (spatialEngine.slowFrames >= 6) applySpatialLiteMode();
    } else {
      spatialEngine.slowFrames = 0;
    }
  }
  spatialEngine.lastTs = now;

  const expectedView = state.currentView === 'hero' ? 'view-hero' : `view-${state.currentView || 'home'}`;
  if (spatialEngine.cachedView !== expectedView || !spatialEngine.cachedNodes.length) {
    refreshSpatialCache();
  }
  const cards = spatialEngine.cachedNodes;
  if (!cards.length) return;

  const isLite = spatialEngine.perfTier === 'lite';
  const vh = window.innerHeight || 800;
  const halfVh = vh * 0.5;
  let needsMore = false;

  const gyroMult = spatialEngine.gyroEnabled ? 1 : 0;
  const visible = [];
  for (let i = 0; i < cards.length && visible.length < 12; i++) {
    const card = cards[i];
    if (!card.isConnected) continue;
    const rect = card.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || rect.bottom <= -40 || rect.top >= vh + 40) continue;
    const center = rect.top + rect.height * 0.5;
    const normScrollY = clampSpatial((center - halfVh) / (vh * 0.7), -1, 1);
    visible.push({ card, normScrollY });
  }

  for (let i = 0; i < visible.length; i++) {
    const { card, normScrollY } = visible[i];
    if (isLite) {
      card.style.setProperty('--bg-y', `${(-normScrollY * 8).toFixed(1)}px`);
      continue;
    }

    const isHero = card.dataset.spatial === 'hero' || card.dataset.spatial === 'view';
    const targetX = clampSpatial(spatialEngine.gyroX * gyroMult * 0.9 + spatialEngine.pointerX * 0.78, -1.05, 1.05);
    const targetY = clampSpatial(normScrollY * 0.6 + spatialEngine.gyroY * gyroMult * 0.5 + spatialEngine.pointerY * 0.42, -1.1, 1.1);

    const st = spatialEngine.cardState.get(card) || { x: targetX, y: targetY };
    st.x += (targetX - st.x) * 0.22;
    st.y += (targetY - st.y) * 0.22;
    spatialEngine.cardState.set(card, st);

    if (Math.abs(targetX - st.x) > 0.008 || Math.abs(targetY - st.y) > 0.008) {
      needsMore = true;
    }

    const tiltPower = isHero ? 5.2 : 4.2;
    const bgDepth = isHero ? 14 : 9.5;
    const fgDepth = isHero ? 6.5 : 4.5;

    card.style.setProperty('--tilt-x', `${(-st.y * tiltPower).toFixed(2)}deg`);
    card.style.setProperty('--tilt-y', `${(st.x * tiltPower).toFixed(2)}deg`);
    card.style.setProperty('--bg-x', `${(-st.x * bgDepth).toFixed(1)}px`);
    card.style.setProperty('--bg-y', `${(-st.y * (bgDepth + 3)).toFixed(1)}px`);
    card.style.setProperty('--fg-x', `${(st.x * fgDepth).toFixed(1)}px`);
    card.style.setProperty('--fg-y', `${(st.y * fgDepth).toFixed(1)}px`);
    card.style.setProperty('--sheen-x', `${clampSpatial(50 + st.x * 30, 12, 88).toFixed(0)}%`);
    card.style.setProperty('--sheen-y', `${clampSpatial(34 - st.y * 26, 12, 88).toFixed(0)}%`);
    card.style.setProperty('--sheen-opacity', (0.34 + Math.min(0.42, Math.abs(st.x) * 0.28 + Math.abs(st.y) * 0.28)).toFixed(2));
  }

  if (needsMore) {
    spatialEngine.rafId = window.requestAnimationFrame(runSpatialTick);
  }
}

function attachSpatialGyroListener() {
  if (spatialEngine.gyroBound || !window.DeviceOrientationEvent) return;
  spatialEngine.gyroBound = true;
  window.addEventListener(
    'deviceorientation',
    (ev) => {
      if (!spatialEngine.gyroEnabled || spatialEngine.perfTier === 'lite') return;
      if (typeof ev.beta !== 'number' || typeof ev.gamma !== 'number') return;
      if (spatialEngine.baseBeta === null) {
        spatialEngine.baseBeta = ev.beta;
        spatialEngine.baseGamma = ev.gamma;
      }
      spatialEngine.baseBeta += (ev.beta - spatialEngine.baseBeta) * 0.015;
      spatialEngine.baseGamma += (ev.gamma - spatialEngine.baseGamma) * 0.015;
      spatialEngine.gyroX = clampSpatial((ev.gamma - spatialEngine.baseGamma) / 18, -1.05, 1.05);
      spatialEngine.gyroY = clampSpatial((ev.beta - spatialEngine.baseBeta) / 18, -1.05, 1.05);
      scheduleSpatialTick();
    },
    { passive: true }
  );
  updateSpatial3dBtnUI();
}

function handleSpatial3dToggle(e) {
  e?.preventDefault?.();
  e?.stopPropagation?.();
  sound.playTap();
  haptic('medium');

  if (spatialEngine.perfTier === 'lite') {
    spatialEngine.perfTier = 'standard';
    document.body.classList.remove('perf-lite');
  }

  const hasIosGate = Boolean(window.DeviceOrientationEvent && typeof window.DeviceOrientationEvent.requestPermission === 'function');
  if (hasIosGate && !spatialEngine.gyroBound) {
    window.DeviceOrientationEvent.requestPermission()
      .then((perm) => {
        if (perm === 'granted') {
          spatialEngine.gyroEnabled = true;
          spatialEngine.baseBeta = null;
          spatialEngine.baseGamma = null;
          localStorage.setItem('klim_tarot_spatial_gyro', 'on');
          attachSpatialGyroListener();
          updateSpatial3dBtnUI();
          scheduleSpatialTick();
          showToast('✦ 3D-глубина по наклону включена');
          haptic('success');
        } else {
          showToast('Разрешите доступ к датчикам движения для 3D при наклоне');
        }
      })
      .catch(() => {
        showToast('3D-глубина работает при ведении пальцем по экрану');
      });
    return;
  }

  if (!spatialEngine.gyroBound && window.DeviceOrientationEvent) {
    spatialEngine.gyroEnabled = true;
    localStorage.setItem('klim_tarot_spatial_gyro', 'on');
    attachSpatialGyroListener();
  } else {
    spatialEngine.gyroEnabled = !spatialEngine.gyroEnabled;
    localStorage.setItem('klim_tarot_spatial_gyro', spatialEngine.gyroEnabled ? 'on' : 'off');
  }

  spatialEngine.baseBeta = null;
  spatialEngine.baseGamma = null;
  if (!spatialEngine.gyroEnabled) {
    spatialEngine.gyroX = 0;
    spatialEngine.gyroY = 0;
  }
  updateSpatial3dBtnUI();
  scheduleSpatialTick();
  showToast(spatialEngine.gyroEnabled ? '✦ 3D-глубина включена' : '3D-глубина по наклону на паузе');
}

function initSpatialDepth() {
  detectSpatialPerfTier();

  document.getElementById('btn-spatial-3d')?.addEventListener('click', handleSpatial3dToggle);
  document.getElementById('views-container')?.addEventListener('scroll', scheduleSpatialTick, { passive: true });
  window.addEventListener('resize', scheduleSpatialTick, { passive: true });

  if (window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
    window.addEventListener(
      'pointermove',
      (e) => {
        if (spatialEngine.perfTier === 'lite') return;
        const vw = window.innerWidth || 400;
        const vh = window.innerHeight || 800;
        spatialEngine.pointerX = clampSpatial((e.clientX / vw - 0.5) * 1.65, -1, 1);
        spatialEngine.pointerY = clampSpatial((e.clientY / vh - 0.5) * 1.25, -1, 1);
        scheduleSpatialTick();
      },
      { passive: true }
    );
  }

  window.addEventListener(
    'touchstart',
    (e) => {
      if (spatialEngine.perfTier === 'lite') return;
      const t = e.touches && e.touches[0];
      if (!t) return;
      spatialEngine.touchStartX = t.clientX;
      spatialEngine.touchStartY = t.clientY;
    },
    { passive: true }
  );

  window.addEventListener(
    'touchmove',
    (e) => {
      if (spatialEngine.perfTier === 'lite') return;
      const t = e.touches && e.touches[0];
      if (!t) return;
      const vw = window.innerWidth || 400;
      if (spatialEngine.touchStartX === null) spatialEngine.touchStartX = t.clientX;
      if (spatialEngine.touchStartY === null) spatialEngine.touchStartY = t.clientY;
      spatialEngine.pointerX = clampSpatial(((t.clientX - spatialEngine.touchStartX) / vw) * 2.2 + (t.clientX / vw - 0.5) * 0.6, -1, 1);
      spatialEngine.pointerY = clampSpatial((t.clientY - spatialEngine.touchStartY) / 260, -1, 1);
      scheduleSpatialTick();
    },
    { passive: true }
  );

  const resetTouch = () => {
    spatialEngine.touchStartX = null;
    spatialEngine.touchStartY = null;
    spatialEngine.pointerX = 0;
    spatialEngine.pointerY = 0;
    scheduleSpatialTick();
  };
  window.addEventListener('touchend', resetTouch, { passive: true });
  window.addEventListener('touchcancel', resetTouch, { passive: true });

  // Android / browsers without iOS permission prompt connect gyro automatically if enabled
  if (
    window.DeviceOrientationEvent &&
    typeof window.DeviceOrientationEvent.requestPermission !== 'function' &&
    spatialEngine.perfTier !== 'lite'
  ) {
    if (spatialEngine.gyroEnabled) attachSpatialGyroListener();
  }

  refreshSpatialCache();
  updateSpatial3dBtnUI();
  scheduleSpatialTick();
}

initSpatialDepth();
