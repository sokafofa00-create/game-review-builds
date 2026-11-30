/* =========================================================================
   main.js — screens, settings and the glue around the play field.
   ========================================================================= */

import { AudioEngine } from './audio.js';
import { SONGS, renderSong } from './songs.js';
import { buildChart, DIFFICULTIES } from './chart.js';
import { Game, travelTimeFor } from './game.js';
import { settings, saveSettings, bestFor, recordResult, clearScores } from './storage.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const canvas = $('#stage');
const audio = new AudioEngine();
const game = new Game(canvas, audio, settings);

let selectedSong = SONGS[0];
let selectedDiff = 'normal';
let lastResult = null;

const renderedCache = new Map();
const chartCache = new Map();

function rendered(song) {
  if (!renderedCache.has(song.id)) renderedCache.set(song.id, renderSong(song));
  return renderedCache.get(song.id);
}

function chartFor(song, diffId) {
  const key = `${song.id}:${diffId}`;
  if (!chartCache.has(key)) chartCache.set(key, buildChart(song, rendered(song), diffId));
  return chartCache.get(key);
}

/* ------------------------------------------------------------------ screens */

const BASE_SCREENS = ['#screen-menu', '#screen-result'];
const MODALS = ['#screen-howto', '#screen-settings', '#screen-calibrate', '#screen-pause', '#screen-gate'];

function setBase(id) {
  for (const s of BASE_SCREENS) $(s).hidden = s !== id;
}

function openModal(id) {
  $(id).hidden = false;
}

function closeModal(id) {
  $(id).hidden = true;
}

function anyModalOpen() {
  return MODALS.some((m) => !$(m).hidden);
}

/* ------------------------------------------------------------- song select */

function buildSongList() {
  const list = $('#songlist');
  list.innerHTML = '';
  for (const song of SONGS) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'song-item';
    btn.style.setProperty('--accent', song.accent);
    btn.setAttribute('aria-selected', String(song.id === selectedSong.id));
    btn.dataset.songId = song.id;
    btn.innerHTML =
      `<span class="song-swatch"></span>` +
      `<span><span class="song-name"></span><span class="song-sub"></span></span>` +
      `<span class="song-bpm">${song.bpm} BPM</span>`;
    btn.querySelector('.song-name').textContent = song.title;
    btn.querySelector('.song-sub').textContent =
      `${song.artist} · ${formatTime(rendered(song).duration)}`;
    btn.addEventListener('click', () => selectSong(song));
    li.appendChild(btn);
    list.appendChild(li);
  }
}

function selectSong(song) {
  selectedSong = song;
  for (const btn of $$('.song-item')) {
    btn.setAttribute('aria-selected', String(btn.dataset.songId === song.id));
  }
  renderDetail();
  renderDifficulties();
  renderBest();
}

function renderDetail() {
  const song = selectedSong;
  const el = $('#song-detail');
  el.style.setProperty('--accent', song.accent);
  const chart = chartFor(song, selectedDiff);
  el.innerHTML = '<h3></h3><p class="meta"></p><p class="blurb"></p>';
  el.querySelector('h3').textContent = song.title;
  el.querySelector('.meta').textContent =
    `${song.bpm} BPM · ${formatTime(rendered(song).duration)} · ` +
    `${chart.stats.count} notes · ${chart.stats.nps.toFixed(1)}/s` +
    (chart.stats.holds ? ` · ${chart.stats.holds} holds` : '');
  el.querySelector('.blurb').textContent = song.blurb;
  $('.detail-panel').style.setProperty('--accent', song.accent);
}

function renderDifficulties() {
  const wrap = $('#difficulty-picker');
  wrap.innerHTML = '';
  for (const d of DIFFICULTIES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'diff-btn';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(d.id === selectedDiff));
    btn.style.setProperty('--dcolor', d.color);
    btn.innerHTML = `<span class="d-name">${d.name}</span><span class="d-lv"></span>`;
    btn.querySelector('.d-lv').textContent = selectedSong.levels[d.id];
    btn.addEventListener('click', () => {
      selectedDiff = d.id;
      renderDifficulties();
      renderDetail();
      renderBest();
    });
    wrap.appendChild(btn);
  }
}

function renderBest() {
  const best = bestFor(selectedSong.id, selectedDiff);
  const el = $('#best-score');
  if (!best) {
    el.textContent = 'No score yet on this chart.';
    return;
  }
  const badge = best.allPerfect ? ' · ALL PERFECT' : best.fullCombo ? ' · FULL COMBO' : '';
  el.innerHTML =
    `BEST <b>${best.score.toLocaleString('en-US')}</b> · ` +
    `${best.accuracy.toFixed(2)}% · <span class="grade">${best.grade}</span>${badge}`;
}

function formatTime(seconds) {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* -------------------------------------------------------------------- play */

async function play() {
  const ok = await audio.init().catch(() => false);
  if (!ok) { openModal('#screen-gate'); return; }
  applyVolumes();
  for (const m of MODALS) closeModal(m);
  setBase(null);
  game.onEnd = handleEnd;
  game.start(selectedSong, rendered(selectedSong), chartFor(selectedSong, selectedDiff));
}

function quitToMenu() {
  game.stop();
  for (const m of MODALS) closeModal(m);
  setBase('#screen-menu');
  renderBest();
}

function handleEnd(result) {
  lastResult = result;
  const isRecord = recordResult(result);
  showResult(result, isRecord);
}

function showResult(result, isRecord) {
  const failed = result.how === 'failed';
  $('#result-song').textContent =
    `${result.songTitle} · ${result.difficulty.toUpperCase()}` + (failed ? ' · FAILED' : '');

  const grade = failed ? { letter: 'F', color: '#ff5d6c' } : result.grade;
  const letter = $('#result-grade-letter');
  letter.textContent = grade.letter;
  letter.style.setProperty('--gcolor', grade.color);

  $('#result-score').textContent = result.score.toLocaleString('en-US');
  $('#result-acc').textContent = `${result.accuracy.toFixed(2)}% accuracy`;

  const badge = $('#result-badge');
  const badgeText = result.allPerfect ? 'ALL PERFECT' : result.fullCombo ? 'FULL COMBO' : '';
  badge.hidden = !badgeText;
  badge.textContent = badgeText;

  $('#r-perfect').textContent = result.counts.PERFECT;
  $('#r-great').textContent = result.counts.GREAT;
  $('#r-good').textContent = result.counts.GOOD;
  $('#r-miss').textContent = result.counts.MISS;
  $('#r-combo').textContent = `${result.maxCombo} / ${result.totalNotes}`;
  $('#r-error').textContent = `${result.meanError >= 0 ? '+' : ''}${result.meanError.toFixed(0)} ms`;
  $('#result-record').hidden = !isRecord;

  setBase('#screen-result');
}

/* ---------------------------------------------------------------- settings */

function applyVolumes() {
  audio.setMusicVolume(settings.music / 100);
  audio.setSfxVolume(settings.sfx / 100);
}

function syncSettingsUi() {
  $('#set-speed').value = settings.speed;
  $('#out-speed').textContent = `${settings.speed} · ${travelTimeFor(settings.speed).toFixed(2)}s`;
  $('#set-offset').value = settings.offset;
  $('#out-offset').textContent = `${settings.offset > 0 ? '+' : ''}${settings.offset} ms`;
  $('#set-music').value = settings.music;
  $('#out-music').textContent = `${settings.music}%`;
  $('#set-sfx').value = settings.sfx;
  $('#out-sfx').textContent = `${settings.sfx}%`;
  $('#set-nofail').checked = settings.noFail;
  $('#set-autoplay').checked = settings.autoplay;
  $('#set-fx').checked = settings.fx;
}

function wireSettings() {
  const bind = (sel, prop, transform = Number) => {
    $(sel).addEventListener('input', (e) => {
      settings[prop] = transform(e.target.value);
      syncSettingsUi();
      applyVolumes();
      saveSettings();
    });
  };
  bind('#set-speed', 'speed');
  bind('#set-offset', 'offset');
  bind('#set-music', 'music');
  bind('#set-sfx', 'sfx');
  for (const [sel, prop] of [['#set-nofail', 'noFail'], ['#set-autoplay', 'autoplay'], ['#set-fx', 'fx']]) {
    $(sel).addEventListener('change', (e) => {
      settings[prop] = e.target.checked;
      saveSettings();
    });
  }
  $('#btn-reset-scores').addEventListener('click', () => {
    clearScores();
    renderBest();
    $('#btn-reset-scores').textContent = 'Scores erased';
    setTimeout(() => { $('#btn-reset-scores').textContent = 'Erase local scores'; }, 1600);
  });
}

/* ------------------------------------------------------------- calibration */

const cal = {
  active: false,
  taps: [],
  interval: 0.5,
  total: 20,
  warmup: 4,
  scheduled: 0,
  start: 0,
  raf: null,
  clockAudio: 0,
  clockPerf: 0,
  lastPulse: -1,
};

async function startCalibration() {
  const ok = await audio.init().catch(() => false);
  if (!ok) { openModal('#screen-gate'); return; }
  applyVolumes();
  if (settings.sfx < 20) audio.setSfxVolume(0.45);

  cal.active = true;
  cal.taps = [];
  cal.scheduled = 0;
  cal.lastPulse = -1;
  cal.start = audio.now + 1.2;
  cal.suggestion = null;
  $('#btn-cal-apply').disabled = true;
  $('#cal-readout').textContent = 'Listen for the count-in…';
  // Calibration is opened from Settings; leaving that panel up stacks two
  // translucent modals on top of each other.
  cal.cameFromSettings = !$('#screen-settings').hidden;
  closeModal('#screen-settings');
  openModal('#screen-calibrate');
  $('#cal-beat').focus();
  calFrame();
}

function calFrame() {
  if (!cal.active) return;
  cal.clockAudio = audio.now;
  cal.clockPerf = performance.now();

  while (cal.scheduled < cal.total && cal.start + cal.scheduled * cal.interval < cal.clockAudio + 0.3) {
    audio.tick(Math.max(cal.start + cal.scheduled * cal.interval, cal.clockAudio + 0.01), cal.scheduled % 4 === 0);
    cal.scheduled++;
  }

  const elapsed = cal.clockAudio - audio.latency - cal.start;
  const idx = Math.round(elapsed / cal.interval);
  const dist = Math.abs(elapsed - idx * cal.interval);
  const pad = $('#cal-beat');
  if (dist < 0.09 && idx >= 0 && idx !== cal.lastPulse) {
    cal.lastPulse = idx;
    pad.classList.add('pulse');
    setTimeout(() => pad.classList.remove('pulse'), 90);
  }

  if (elapsed > (cal.total - 1) * cal.interval + 0.6) {
    finishCalibration();
    return;
  }
  cal.raf = requestAnimationFrame(calFrame);
}

function calTap(ev) {
  if (!cal.active) return;
  const nowPerf = performance.now();
  let perf = ev && typeof ev.timeStamp === 'number' && ev.timeStamp > 0 && ev.timeStamp <= nowPerf + 50
    ? ev.timeStamp : nowPerf;
  const tapAudio = cal.clockAudio + (perf - cal.clockPerf) / 1000;

  const rel = tapAudio - audio.latency - cal.start;
  const idx = Math.round(rel / cal.interval);
  if (idx < 0 || idx >= cal.total) return;
  const error = rel - idx * cal.interval;
  if (Math.abs(error) > cal.interval * 0.5) return;

  if (idx >= cal.warmup) cal.taps.push(error);
  const need = cal.total - cal.warmup;
  $('#cal-readout').textContent = idx < cal.warmup
    ? 'Counting in…'
    : `${cal.taps.length} / ${need} taps`;
}

function finishCalibration() {
  cal.active = false;
  if (cal.raf) cancelAnimationFrame(cal.raf);
  cal.raf = null;
  applyVolumes();

  if (cal.taps.length < 5) {
    $('#cal-readout').textContent = 'Not enough taps — try again.';
    $('#btn-cal-apply').disabled = true;
    return;
  }
  const sorted = [...cal.taps].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const suggestion = Math.max(-200, Math.min(200, Math.round(-median * 1000)));
  cal.suggestion = suggestion;
  const spread = (sorted[sorted.length - 1] - sorted[0]) * 1000;
  $('#cal-readout').textContent =
    `You hit ${median >= 0 ? 'late' : 'early'} by ${Math.abs(median * 1000).toFixed(0)} ms ` +
    `(spread ${spread.toFixed(0)} ms). Suggested offset ${suggestion > 0 ? '+' : ''}${suggestion} ms.`;
  $('#btn-cal-apply').disabled = false;
}

function stopCalibration() {
  cal.active = false;
  if (cal.raf) cancelAnimationFrame(cal.raf);
  cal.raf = null;
  applyVolumes();
  closeModal('#screen-calibrate');
  if (cal.cameFromSettings) {
    syncSettingsUi();
    openModal('#screen-settings');
  }
}

/* ------------------------------------------------------------------ wiring */

function wire() {
  $('#btn-play').addEventListener('click', play);
  $('#btn-settings').addEventListener('click', () => { syncSettingsUi(); openModal('#screen-settings'); });
  $('#btn-howto').addEventListener('click', () => openModal('#screen-howto'));
  for (const btn of $$('.modal-close')) {
    btn.addEventListener('click', (e) => closeModal('#' + e.target.closest('.screen').id));
  }

  $('#btn-calibrate').addEventListener('click', startCalibration);
  $('#btn-cal-cancel').addEventListener('click', stopCalibration);
  $('#btn-cal-apply').addEventListener('click', () => {
    if (cal.suggestion === null || cal.suggestion === undefined) return;
    settings.offset = cal.suggestion;
    saveSettings();
    stopCalibration();
    syncSettingsUi();
  });
  const pad = $('#cal-beat');
  pad.addEventListener('pointerdown', calTap);
  pad.addEventListener('keydown', (e) => {
    const code = keyId(e);
    if (code === 'Space' || code === 'Enter') { e.preventDefault(); calTap(e); }
  });

  $('#btn-resume').addEventListener('click', resumeGame);
  $('#btn-retry').addEventListener('click', () => { closeModal('#screen-pause'); play(); });
  $('#btn-quit').addEventListener('click', quitToMenu);
  $('#btn-result-retry').addEventListener('click', play);
  $('#btn-result-back').addEventListener('click', quitToMenu);
  $('#btn-gate').addEventListener('click', async () => {
    const ok = await audio.init().catch(() => false);
    if (ok) { closeModal('#screen-gate'); applyVolumes(); }
  });

  window.addEventListener('keydown', onGlobalKey);

  // A hidden tab delivers no animation frames while Web Audio keeps playing,
  // so the run would silently desync. Pause from the event itself — the frame
  // loop that would otherwise show the panel has already stopped.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && pauseGame()) openModal('#screen-pause');
  });
  window.addEventListener('blur', () => {
    if (pauseGame()) openModal('#screen-pause');
  });
}

function pauseGame() {
  if (cal.active) return false;
  return game.pause();
}

function resumeGame() {
  closeModal('#screen-pause');
  game.resume();
}

/** KeyboardEvent.code, with a `key` fallback for sources that omit it. */
function keyId(e) {
  if (e.code) return e.code;
  const k = (e.key || '').toLowerCase();
  return { escape: 'Escape', r: 'KeyR', enter: 'Enter', ' ': 'Space', spacebar: 'Space' }[k] || '';
}

function onGlobalKey(e) {
  const code = keyId(e);
  if (code === 'Space' && cal.active) { e.preventDefault(); calTap(e); return; }

  if (code === 'Escape') {
    e.preventDefault();
    if (cal.active) { stopCalibration(); return; }
    if (!$('#screen-pause').hidden) { resumeGame(); return; }
    for (const m of MODALS) if (!$(m).hidden) { closeModal(m); return; }
    if (pauseGame()) openModal('#screen-pause');
    return;
  }

  if (code === 'KeyR' && !anyModalOpen() && game.state !== 'idle') {
    e.preventDefault();
    play();
    return;
  }

  if ((code === 'Enter' || code === 'Space') && !anyModalOpen()) {
    if (!$('#screen-menu').hidden) { e.preventDefault(); play(); }
    else if (!$('#screen-result').hidden) { e.preventDefault(); quitToMenu(); }
  }
}

/* -------------------------------------------------------------------- boot */

buildSongList();
selectSong(SONGS[0]);
syncSettingsUi();
wireSettings();
wire();
setBase('#screen-menu');

// Expose a little state for debugging and for automated smoke tests.
window.BEATFALL = { game, audio, settings, cal, SONGS, chartFor, rendered, play, quitToMenu };
