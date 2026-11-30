/* =========================================================================
   game.js — clock, judgement and rendering.

   The only clock that matters is the audio clock. Frame time is used for
   nothing but animation lifetimes, because a dropped frame must never move
   a note relative to the music.
   ========================================================================= */

import { JUDGE, MISS_WINDOW, judgeFor, comboMultiplier, noteValue, gradeFor, difficultyById } from './chart.js';

export const LANE_COLORS = ['#22d3ee', '#a78bfa', '#f472b6', '#fbbf24'];
/**
 * Lanes are bound by KeyboardEvent.code so the physical D/F/J/K positions work
 * on any layout. Some sources — remote desktops, IMEs, injected events — send
 * no `code` at all, so `key` is kept as a fallback.
 */
export const LANE_KEYS = [
  { codes: ['KeyD', 'ArrowLeft'],  keys: ['d', 'arrowleft'] },
  { codes: ['KeyF', 'ArrowDown'],  keys: ['f', 'arrowdown'] },
  { codes: ['KeyJ', 'ArrowUp'],    keys: ['j', 'arrowup'] },
  { codes: ['KeyK', 'ArrowRight'], keys: ['k', 'arrowright'] },
];

const FONT = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const LIFE_MAX = 100;
const HOLD_TICK_GRACE = 0.12;   // release this early and the hold still counts
const COUNT_IN_BEATS = 4;

/** Scroll-speed setting (1..12) -> seconds a note spends on screen. */
export function travelTimeFor(speed) {
  return 1.9 * Math.pow(0.875, speed - 1);
}

export class Game {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {AudioEngine} audio
   * @param {object} settings  live settings object (read every frame)
   */
  constructor(canvas, audio, settings) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.audio = audio;
    this.settings = settings;

    this.state = 'idle';   // idle | countdown | playing | paused | finished | failed
    this.song = null;
    this.chart = null;
    this.notes = [];

    this.onEnd = () => {};

    this.dpr = 1;
    this.view = { w: 0, h: 0 };
    this._raf = null;

    // audio-clock <-> performance-clock bridge, refreshed every frame
    this._clockAudio = 0;
    this._clockPerf = 0;

    this.effects = [];
    this.popups = [];
    this.laneFlash = [0, 0, 0, 0];
    this.laneHeld = [false, false, false, false];
    this.pointerLane = new Map();
    this.pulse = 0;

    this._resize = this._resize.bind(this);
    this._frame = this._frame.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);

    this._observer = new ResizeObserver(this._resize);
    this._observer.observe(canvas);
    this._resize();
  }

  /* ------------------------------------------------------------- geometry */

  _resize() {
    // A hidden or collapsed surface measures zero; a floor keeps the derived
    // layout usable instead of poisoning it with a 0-wide play field.
    const w = Math.max(240, Math.floor(this.canvas.clientWidth || window.innerWidth));
    const h = Math.max(320, Math.floor(this.canvas.clientHeight || window.innerHeight));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.floor(w * this.dpr);
    this.canvas.height = Math.floor(h * this.dpr);
    this.view.w = w;
    this.view.h = h;

    const laneW = Math.max(46, Math.min((w * 0.88) / 4, h * 0.17, 132));
    this.lane = {
      w: laneW,
      x0: Math.round((w - laneW * 4) / 2),
      judgeY: Math.round(h - Math.min(Math.max(h * 0.15, 84), 170)),
    };
  }

  laneAt(clientX) {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left - this.lane.x0;
    if (x < 0 || x >= this.lane.w * 4) {
      // Outside the field, split the screen into four anyway so a thumb
      // anywhere along the bottom still plays.
      const rel = (clientX - rect.left) / Math.max(rect.width, 1);
      return Math.min(3, Math.max(0, Math.floor(rel * 4)));
    }
    return Math.min(3, Math.floor(x / this.lane.w));
  }

  /* ---------------------------------------------------------------- clock */

  /** Song position in seconds for a given audio-clock time. */
  songTimeAt(audioTime) {
    return audioTime - this.audioStart - this.audio.latency + this.settings.offset / 1000;
  }

  get songTime() {
    return this.songTimeAt(this.audio.now);
  }

  /** Song position at the instant a DOM event was generated. */
  songTimeOfEvent(ev) {
    const nowPerf = performance.now();
    let perf = ev && typeof ev.timeStamp === 'number' ? ev.timeStamp : nowPerf;
    if (!(perf > 0) || perf > nowPerf + 50) perf = nowPerf;
    return this.songTimeAt(this._clockAudio + (perf - this._clockPerf) / 1000);
  }

  /* ------------------------------------------------------------ lifecycle */

  start(song, rendered, chart) {
    this.song = song;
    this.rendered = rendered;
    this.chart = chart;
    this.diff = difficultyById(chart.difficulty);

    this.notes = chart.notes.map((n) => ({
      t: n.t, lane: n.lane, hold: n.hold, part: n.part,
      state: 'idle', judge: null, error: 0, holdEnd: n.t + n.hold,
    }));

    this.score = 0;
    this.raw = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.life = LIFE_MAX;
    this.counts = { PERFECT: 0, GREAT: 0, GOOD: 0, MISS: 0 };
    this.errorSum = 0;
    this.errorCount = 0;
    this.holdBreaks = 0;
    this.effects.length = 0;
    this.popups.length = 0;
    this.pulse = 0;
    this.laneHeld = [false, false, false, false];
    this.laneFlash = [0, 0, 0, 0];
    this._lastCombo = -1;
    this._comboAt = 0;
    this.pointerLane.clear();

    const leadIn = Math.max(COUNT_IN_BEATS * chart.secPerBeat, travelTimeFor(this.settings.speed) + 0.7, 2.2);
    this.audioStart = this.audio.now + leadIn;
    this.leadIn = leadIn;
    this.state = 'countdown';

    this.audio.playTimeline(rendered.events, this.audioStart, 0);
    this._bindInput();
    this._clockAudio = this.audio.now;
    this._clockPerf = performance.now();
    this._loop();
  }

  pause() {
    if (this.state !== 'playing' && this.state !== 'countdown') return false;
    this.pausedAt = Math.max(0, this.songTime);
    this.state = 'paused';
    this.audio.stopTimeline();
    // Pausing lets go of every key, so a hold in progress cannot be carried
    // across. Its head already scored; the tail bonus is forfeited rather than
    // awarded for free when the clock restarts.
    for (const n of this.notes) if (n.state === 'holding') n.state = 'done';
    for (let i = 0; i < 4; i++) this.laneHeld[i] = false;
    this.pointerLane.clear();
    return true;
  }

  resume() {
    if (this.state !== 'paused') return;
    // Rewind a beat so the player is not dropped straight onto a note.
    const from = Math.max(0, this.pausedAt - this.chart.secPerBeat * 2);
    const leadIn = Math.max(1.6, travelTimeFor(this.settings.speed) + 0.5);
    this.audioStart = this.audio.now + leadIn - from;

    this.state = 'playing';
    this.audio.playTimeline(this.rendered.events, this.audioStart, from);
    this._clockAudio = this.audio.now;
    this._clockPerf = performance.now();
    this._loop();
  }

  stop() {
    this.state = 'idle';
    this.audio.stopTimeline();
    this._unbindInput();
    if (this._raf !== null) cancelAnimationFrame(this._raf);
    this._raf = null;
  }

  destroy() {
    this.stop();
    this._observer.disconnect();
  }

  _loop() {
    if (this._raf !== null) cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(this._frame);
  }

  /* ---------------------------------------------------------------- input */

  _bindInput() {
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    window.addEventListener('pointerup', this._onPointerUp);
    window.addEventListener('pointercancel', this._onPointerUp);
  }

  _unbindInput() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('pointercancel', this._onPointerUp);
  }

  _laneForEvent(ev) {
    if (ev.code) {
      for (let i = 0; i < LANE_KEYS.length; i++) if (LANE_KEYS[i].codes.includes(ev.code)) return i;
      return -1;
    }
    const key = (ev.key || '').toLowerCase();
    if (!key) return -1;
    for (let i = 0; i < LANE_KEYS.length; i++) if (LANE_KEYS[i].keys.includes(key)) return i;
    return -1;
  }

  _onKeyDown(ev) {
    if (ev.repeat) return;
    const lane = this._laneForEvent(ev);
    if (lane < 0) return;
    ev.preventDefault();
    if (this.laneHeld[lane]) return;
    this.laneHeld[lane] = true;
    this._press(lane, this.songTimeOfEvent(ev));
  }

  _onKeyUp(ev) {
    const lane = this._laneForEvent(ev);
    if (lane < 0) return;
    ev.preventDefault();
    this.laneHeld[lane] = false;
    this._release(lane, this.songTimeOfEvent(ev));
  }

  _onPointerDown(ev) {
    if (this.state !== 'playing' && this.state !== 'countdown') return;
    const lane = this.laneAt(ev.clientX);
    this.pointerLane.set(ev.pointerId, lane);
    if (this.laneHeld[lane]) return;
    this.laneHeld[lane] = true;
    this._press(lane, this.songTimeOfEvent(ev));
  }

  _onPointerUp(ev) {
    const lane = this.pointerLane.get(ev.pointerId);
    if (lane === undefined) return;
    this.pointerLane.delete(ev.pointerId);
    if ([...this.pointerLane.values()].includes(lane)) return; // another finger holds it
    this.laneHeld[lane] = false;
    this._release(lane, this.songTimeOfEvent(ev));
  }

  /* ------------------------------------------------------------ judgement */

  _press(lane, at) {
    this.laneFlash[lane] = performance.now() / 1000;
    if (this.state !== 'playing') return;
    if (this.settings.autoplay) return;

    let best = null;
    let bestErr = Infinity;
    for (const n of this.notes) {
      if (n.lane !== lane || n.state !== 'idle') continue;
      if (n.t > at + MISS_WINDOW) break;             // notes are time-ordered
      const err = at - n.t;
      if (Math.abs(err) > MISS_WINDOW) continue;
      if (Math.abs(err) < Math.abs(bestErr)) { best = n; bestErr = err; }
    }
    if (!best) return;
    this._resolve(best, bestErr);
  }

  _release(lane, at) {
    if (this.state !== 'playing') return;
    for (const n of this.notes) {
      if (n.lane !== lane || n.state !== 'holding') continue;
      if (at >= n.holdEnd - HOLD_TICK_GRACE) this._completeHold(n);
      else this._breakHold(n);
      return;
    }
  }

  _resolve(note, error) {
    const judge = judgeFor(error);
    note.judge = judge;
    note.error = error;

    if (judge === JUDGE.MISS) {
      this._registerMiss(note);
      note.state = 'done';
      return;
    }

    this.counts[judge.id]++;
    this.errorSum += error;
    this.errorCount++;
    this.raw += noteValue(judge, this.combo);
    this.combo++;
    this.maxCombo = Math.max(this.maxCombo, this.combo);
    this.life = Math.min(LIFE_MAX, this.life + judge.life);
    // Second Wind: every 50 combo restores 8% of the life gauge
    if (this.combo > 0 && this.combo % 50 === 0) {
      this.life = Math.min(LIFE_MAX, this.life + LIFE_MAX * 0.08);
      this._popup('SECOND WIND', '#7dffb0', 0);
    }

    this.audio.hitSfx(judge === JUDGE.PERFECT ? 1 : judge === JUDGE.GREAT ? 0.5 : 0);
    this._burst(note.lane, judge);
    this._popup(judge.id, judge.color, error);

    note.state = note.hold > 0 ? 'holding' : 'done';
  }

  _completeHold(note) {
    note.state = 'done';
    this.raw += JUDGE.PERFECT.value * 0.5 * comboMultiplier(this.combo);
    this.life = Math.min(LIFE_MAX, this.life + 0.5);
    this._burst(note.lane, JUDGE.PERFECT);
    this.audio.hitSfx(1);
  }

  _breakHold(note) {
    note.state = 'done';
    this.holdBreaks++;
    this.combo = 0;
    this.life = Math.max(0, this.life - 2.5);
    this._popup('BREAK', JUDGE.GOOD.color, 0);
  }

  _registerMiss(note) {
    this.counts.MISS++;
    this.combo = 0;
    this.life = Math.max(0, this.life + JUDGE.MISS.life);
    this.audio.missSfx();
    this._popup('MISS', JUDGE.MISS.color, 0);
  }

  /* ---------------------------------------------------------------- frame */

  _frame() {
    this._raf = null;
    if (this.state === 'paused' || this.state === 'idle') return;

    this._clockAudio = this.audio.now;
    this._clockPerf = performance.now();
    const t = this.songTime;

    if (this.state === 'countdown' && t >= 0) this.state = 'playing';

    if (this.state === 'playing') {
      this._update(t);
    }
    this._draw(t);

    if (this.state !== 'finished' && this.state !== 'failed') this._loop();
  }

  _update(t) {
    if (this.settings.autoplay) this._autoplay(t);

    for (const n of this.notes) {
      if (n.t - t > MISS_WINDOW) break;
      if (n.state === 'idle' && t > n.t + MISS_WINDOW) {
        this._registerMiss(n);
        n.state = 'done';
      } else if (n.state === 'holding' && t >= n.holdEnd) {
        this._completeHold(n);
      }
    }

    this.score = Math.round((this.raw / this.chart.maxScore) * 1000000);

    if (this.life <= 0 && !this.settings.noFail) {
      this._finish('failed');
      return;
    }
    if (t > this.chart.duration + 1.6) this._finish('finished');
  }

  _autoplay(t) {
    for (const n of this.notes) {
      if (n.t > t) break;
      if (n.state === 'idle') {
        this.laneFlash[n.lane] = performance.now() / 1000;
        const judge = JUDGE.PERFECT;
        n.judge = judge;
        this.counts.PERFECT++;
        this.errorCount++;
        this.raw += noteValue(judge, this.combo);
        this.combo++;
        this.maxCombo = Math.max(this.maxCombo, this.combo);
        this.life = Math.min(LIFE_MAX, this.life + judge.life);
        this.audio.hitSfx(1);
        this._burst(n.lane, judge);
        this._popup(judge.id, judge.color, 0);
        n.state = n.hold > 0 ? 'holding' : 'done';
      }
    }
  }

  _finish(how) {
    this.state = how;
    this.audio.stopTimeline();
    this._unbindInput();
    this.onEnd(this.result(how));
  }

  result(how = this.state) {
    const total = this.chart.notes.length;
    const weighted =
      this.counts.PERFECT * JUDGE.PERFECT.weight +
      this.counts.GREAT * JUDGE.GREAT.weight +
      this.counts.GOOD * JUDGE.GOOD.weight;
    const accuracy = total > 0 ? (weighted / total) * 100 : 0;
    // Every note must actually have been judged: "no misses" is not the same
    // as a full combo if the run ended with notes still on the board.
    const judged = this.counts.PERFECT + this.counts.GREAT + this.counts.GOOD + this.counts.MISS;
    const fullCombo = how === 'finished' && judged === total &&
      this.counts.MISS === 0 && this.holdBreaks === 0;
    return {
      how,
      songId: this.song.id,
      songTitle: this.song.title,
      difficulty: this.chart.difficulty,
      score: Math.max(0, Math.round((this.raw / this.chart.maxScore) * 1000000)),
      accuracy,
      grade: gradeFor(accuracy),
      counts: { ...this.counts },
      maxCombo: this.maxCombo,
      holdBreaks: this.holdBreaks,
      totalNotes: total,
      meanError: this.errorCount ? (this.errorSum / this.errorCount) * 1000 : 0,
      fullCombo,
      allPerfect: fullCombo && this.counts.GREAT === 0 && this.counts.GOOD === 0,
    };
  }

  /* -------------------------------------------------------------- effects */

  _burst(lane, judge) {
    const now = performance.now() / 1000;
    const x = this.lane.x0 + (lane + 0.5) * this.lane.w;
    const y = this.lane.judgeY;
    this.effects.push({ kind: 'ring', x, y, born: now, life: 0.36, color: judge.color });
    const n = judge === JUDGE.PERFECT ? 9 : judge === JUDGE.GREAT ? 6 : 3;
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.3;
      const sp = 120 + Math.random() * 210;
      this.effects.push({
        kind: 'spark', x, y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        born: now, life: 0.3 + Math.random() * 0.35,
        color: Math.random() < 0.5 ? judge.color : LANE_COLORS[lane],
        size: 1.6 + Math.random() * 2.4,
      });
    }
    if (this.effects.length > 420) this.effects.splice(0, this.effects.length - 420);
  }

  _popup(text, color, error) {
    this.popups.push({
      text, color, error,
      born: performance.now() / 1000,
      life: 0.62,
    });
    if (this.popups.length > 8) this.popups.shift();
  }

  /* --------------------------------------------------------------- render */

  _draw(t) {
    const g = this.ctx;
    const { w, h } = this.view;
    const { x0, w: lw, judgeY } = this.lane;
    const fieldW = lw * 4;
    const now = performance.now() / 1000;
    const beat = t / this.chart.secPerBeat;
    const pps = judgeY / travelTimeFor(this.settings.speed);

    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    this._drawBackground(g, w, h, beat, now);

    // -------- field
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(6,5,16,0.20)');
    grad.addColorStop(0.75, 'rgba(6,5,16,0.72)');
    grad.addColorStop(1, 'rgba(6,5,16,0.9)');
    g.fillStyle = grad;
    g.fillRect(x0, 0, fieldW, h);

    g.strokeStyle = 'rgba(160,140,255,0.22)';
    g.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const x = x0 + i * lw + 0.5;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
    }

    // -------- beat lines
    const firstBeat = Math.floor(beat);
    for (let b = firstBeat; b < firstBeat + 40; b++) {
      if (b < 0) continue;
      const y = judgeY - (b * this.chart.secPerBeat - t) * pps;
      if (y < -4) break;
      if (y > judgeY + 2) continue;
      const bar = b % 4 === 0;
      g.strokeStyle = bar ? 'rgba(190,170,255,0.30)' : 'rgba(160,140,255,0.11)';
      g.lineWidth = bar ? 2 : 1;
      g.beginPath(); g.moveTo(x0, y); g.lineTo(x0 + fieldW, y); g.stroke();
    }

    // -------- lane press glow
    for (let i = 0; i < 4; i++) {
      const held = this.laneHeld[i];
      const since = now - this.laneFlash[i];
      const a = held ? 0.16 : Math.max(0, 0.22 - since * 1.5);
      if (a <= 0.002) continue;
      const lg = g.createLinearGradient(0, judgeY - h * 0.3, 0, judgeY);
      lg.addColorStop(0, 'rgba(0,0,0,0)');
      lg.addColorStop(1, hexA(LANE_COLORS[i], a));
      g.fillStyle = lg;
      g.fillRect(x0 + i * lw + 1, judgeY - h * 0.3, lw - 2, h * 0.3);
    }

    this._drawNotes(g, t, pps);
    this._drawReceptors(g, now);
    this._drawEffects(g, now);
    this._drawHud(g, w, h, t, now);

    if (this.state === 'countdown') this._drawCountdown(g, w, h, t);
  }

  _drawBackground(g, w, h, beat, now) {
    const { judgeY } = this.lane;
    const sky = g.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, '#0a0818');
    sky.addColorStop(0.55, '#150f2e');
    sky.addColorStop(1, '#2a1044');
    g.fillStyle = sky;
    g.fillRect(0, 0, w, h);

    if (!this.settings.fx) return;

    // Beat pulse, driven by the music clock rather than by frames.
    const phase = beat - Math.floor(beat);
    const pulse = Math.max(0, 1 - phase) ** 3;
    const horizon = judgeY + 8;

    const glow = g.createRadialGradient(w / 2, horizon, 0, w / 2, horizon, Math.max(w, h) * 0.75);
    glow.addColorStop(0, `rgba(255,45,149,${0.1 + pulse * 0.16})`);
    glow.addColorStop(0.45, 'rgba(90,40,160,0.06)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = glow;
    g.fillRect(0, 0, w, h);

    // Perspective floor below the judgement line.
    g.save();
    g.beginPath(); g.rect(0, horizon, w, h - horizon); g.clip();
    g.strokeStyle = `rgba(120,220,255,${0.13 + pulse * 0.1})`;
    g.lineWidth = 1;
    const depth = h - horizon;
    const scroll = (beat * 0.25) % 1;
    for (let i = 0; i < 14; i++) {
      const k = (i + scroll) / 14;
      const y = horizon + depth * k * k;
      if (y > h) break;
      g.globalAlpha = Math.min(1, k * 2.2);
      g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke();
    }
    g.globalAlpha = 1;
    for (let i = -9; i <= 9; i++) {
      const x = w / 2 + i * (w / 7);
      g.beginPath();
      g.moveTo(w / 2 + i * 10, horizon);
      g.lineTo(x, h);
      g.stroke();
    }
    g.restore();
  }

  _drawNotes(g, t, pps) {
    const { x0, w: lw, judgeY } = this.lane;
    const noteH = Math.max(12, Math.min(lw * 0.3, 26));
    const pad = Math.max(4, lw * 0.09);

    for (const n of this.notes) {
      if (n.state === 'done') continue;
      const headY = judgeY - (n.t - t) * pps;
      const tailY = n.hold > 0 ? judgeY - (n.holdEnd - t) * pps : headY;
      if (tailY > judgeY + noteH * 2) continue;      // fully past the line
      if (headY < -noteH * 2) break;                 // still far off the top

      const x = x0 + n.lane * lw + pad;
      const width = lw - pad * 2;
      const color = LANE_COLORS[n.lane];
      const held = n.state === 'holding';

      if (n.hold > 0) {
        const top = Math.min(tailY, judgeY);
        const bottom = Math.min(held ? judgeY : headY, judgeY + noteH);
        const body = g.createLinearGradient(0, top, 0, bottom);
        body.addColorStop(0, hexA(color, held ? 0.5 : 0.3));
        body.addColorStop(1, hexA(color, held ? 0.85 : 0.55));
        g.fillStyle = body;
        roundRect(g, x + width * 0.16, top, width * 0.68, Math.max(2, bottom - top), width * 0.2);
        g.fill();
        g.strokeStyle = hexA(color, held ? 0.9 : 0.55);
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(x + width * 0.5, top);
        g.lineTo(x + width * 0.5, bottom);
        g.stroke();
        // tail cap
        if (tailY > -noteH) {
          g.fillStyle = hexA(color, 0.75);
          roundRect(g, x + width * 0.1, tailY - noteH * 0.22, width * 0.8, noteH * 0.44, 4);
          g.fill();
        }
      }

      if (!held) {
        g.save();
        g.shadowColor = color;
        g.shadowBlur = 16;
        const face = g.createLinearGradient(0, headY - noteH / 2, 0, headY + noteH / 2);
        face.addColorStop(0, '#ffffff');
        face.addColorStop(0.35, color);
        face.addColorStop(1, shade(color, -0.35));
        g.fillStyle = face;
        roundRect(g, x, headY - noteH / 2, width, noteH, Math.min(7, noteH / 2));
        g.fill();
        g.restore();
        g.strokeStyle = 'rgba(255,255,255,0.55)';
        g.lineWidth = 1;
        roundRect(g, x + 0.5, headY - noteH / 2 + 0.5, width - 1, noteH - 1, Math.min(7, noteH / 2));
        g.stroke();
      }
    }
  }

  _drawReceptors(g, now) {
    const { x0, w: lw, judgeY } = this.lane;
    const fieldW = lw * 4;
    const pad = Math.max(4, lw * 0.09);
    const rh = Math.max(14, Math.min(lw * 0.32, 28));

    // judgement line
    const line = g.createLinearGradient(x0, 0, x0 + fieldW, 0);
    line.addColorStop(0, 'rgba(255,255,255,0.08)');
    line.addColorStop(0.5, 'rgba(255,255,255,0.7)');
    line.addColorStop(1, 'rgba(255,255,255,0.08)');
    g.fillStyle = line;
    g.fillRect(x0, judgeY - 1, fieldW, 2);

    for (let i = 0; i < 4; i++) {
      const x = x0 + i * lw + pad;
      const width = lw - pad * 2;
      const since = now - this.laneFlash[i];
      const hot = this.laneHeld[i] ? 1 : Math.max(0, 1 - since * 5);
      const color = LANE_COLORS[i];

      g.save();
      if (hot > 0.02) { g.shadowColor = color; g.shadowBlur = 10 + hot * 22; }
      g.fillStyle = hexA(color, 0.1 + hot * 0.45);
      roundRect(g, x, judgeY - rh / 2, width, rh, Math.min(7, rh / 2));
      g.fill();
      g.strokeStyle = hexA(color, 0.55 + hot * 0.45);
      g.lineWidth = 2;
      roundRect(g, x, judgeY - rh / 2, width, rh, Math.min(7, rh / 2));
      g.stroke();
      g.restore();
    }
  }

  _drawEffects(g, now) {
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const e = this.effects[i];
      const k = (now - e.born) / e.life;   // wall-clock, so a throttled tab
      if (k >= 1 || k < 0) {               // cannot freeze an effect on screen
        this.effects.splice(i, 1);
        continue;
      }
      if (e.kind === 'ring') {
        const r = 8 + k * this.lane.w * 0.75;
        g.strokeStyle = hexA(e.color, (1 - k) * 0.85);
        g.lineWidth = 3 * (1 - k) + 0.6;
        g.beginPath();
        g.ellipse(e.x, e.y, r, r * 0.42, 0, 0, Math.PI * 2);
        g.stroke();
      } else {
        const dt = k * e.life;
        const x = e.x + e.vx * dt;
        const y = e.y + e.vy * dt + 420 * dt * dt;
        g.fillStyle = hexA(e.color, (1 - k) * 0.95);
        g.beginPath();
        g.arc(x, y, e.size * (1 - k * 0.6), 0, Math.PI * 2);
        g.fill();
      }
    }
  }

  _drawHud(g, w, h, t, now) {
    const { x0, w: lw, judgeY } = this.lane;
    const fieldW = lw * 4;
    const small = Math.max(11, Math.min(13, w / 40));

    // ---- progress
    const p = Math.max(0, Math.min(1, t / this.chart.duration));
    g.fillStyle = 'rgba(255,255,255,0.09)';
    g.fillRect(0, 0, w, 4);
    const pg = g.createLinearGradient(0, 0, w, 0);
    pg.addColorStop(0, '#7bffb2');
    pg.addColorStop(0.5, '#00e5ff');
    pg.addColorStop(1, '#ff2d95');
    g.fillStyle = pg;
    g.fillRect(0, 0, w * p, 4);

    // ---- score + title
    g.textAlign = 'right';
    g.textBaseline = 'top';
    g.font = `700 ${Math.max(20, Math.min(30, w / 22))}px ${MONO}`;
    g.fillStyle = '#ffffff';
    g.fillText(String(this.score).padStart(7, '0'), w - 14, 14);

    g.font = `600 ${small}px ${FONT}`;
    g.fillStyle = 'rgba(220,214,255,0.72)';
    const acc = this._liveAccuracy();
    g.fillText(`${acc.toFixed(2)}%`, w - 14, 14 + Math.max(24, Math.min(34, w / 19)));

    g.textAlign = 'left';
    g.font = `700 ${small}px ${FONT}`;
    g.fillStyle = 'rgba(220,214,255,0.72)';
    g.fillText(this.song.title.toUpperCase(), 14, 14);
    g.font = `600 ${small - 1}px ${FONT}`;
    g.fillStyle = 'rgba(220,214,255,0.42)';
    g.fillText(`${this.chart.difficulty.toUpperCase()} · ${this.chart.bpm} BPM`, 14, 16 + small + 4);

    // ---- life gauge
    const gaugeH = Math.min(h * 0.36, 260);
    const gy = judgeY - gaugeH - 20;
    const gx = Math.max(8, x0 - 22);
    g.fillStyle = 'rgba(255,255,255,0.08)';
    roundRect(g, gx, gy, 8, gaugeH, 4); g.fill();
    const lifeK = this.life / LIFE_MAX;
    const lg = g.createLinearGradient(0, gy + gaugeH, 0, gy);
    lg.addColorStop(0, lifeK < 0.25 ? '#ff5d6c' : '#00e5ff');
    lg.addColorStop(1, lifeK < 0.25 ? '#ff8fa3' : '#7bffb2');
    g.fillStyle = lg;
    const fh = gaugeH * lifeK;
    roundRect(g, gx, gy + gaugeH - fh, 8, Math.max(0.001, fh), 4); g.fill();

    // ---- combo
    if (this.combo >= 3) {
      if (this._lastCombo !== this.combo) { this._comboAt = now; this._lastCombo = this.combo; }
      const age = Math.min(1, (now - this._comboAt) * 6);
      const scale = 1 + (1 - age) * 0.16;
      g.save();
      g.translate(x0 + fieldW / 2, judgeY - Math.min(h * 0.30, 230));
      g.scale(scale, scale);
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = `800 ${Math.max(34, Math.min(60, lw * 0.95))}px ${MONO}`;
      g.shadowColor = 'rgba(0,229,255,0.75)';
      g.shadowBlur = 20;
      g.fillStyle = '#ffffff';
      g.fillText(String(this.combo), 0, 0);
      g.shadowBlur = 0;
      g.font = `700 ${small}px ${FONT}`;
      g.fillStyle = 'rgba(200,195,240,0.8)';
      g.fillText('COMBO', 0, Math.max(26, lw * 0.6));
      g.restore();
    }

    // ---- judgement popups
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const pp = this.popups[i];
      const k = (now - pp.born) / pp.life;
      if (k >= 1 || k < 0) { this.popups.splice(i, 1); continue; }
      const y = judgeY - 62 - k * 26;
      g.globalAlpha = Math.min(1, (1 - k) * 1.8);
      g.font = `800 ${Math.max(17, Math.min(26, lw * 0.42))}px ${FONT}`;
      g.fillStyle = pp.color;
      g.fillText(pp.text, x0 + fieldW / 2, y);
      if (pp.error && pp.text !== 'MISS') {
        g.font = `600 ${small}px ${MONO}`;
        g.fillStyle = 'rgba(220,214,255,0.55)';
        g.fillText(`${pp.error > 0 ? '+' : ''}${Math.round(pp.error * 1000)} ms`, x0 + fieldW / 2, y + 20);
      }
      g.globalAlpha = 1;
      break; // only the newest popup is drawn
    }

    if (this.settings.autoplay) {
      g.textAlign = 'center';
      g.font = `700 ${small}px ${FONT}`;
      g.fillStyle = 'rgba(255,209,102,0.85)';
      g.fillText('AUTOPLAY', x0 + fieldW / 2, 14);
    }
  }

  _liveAccuracy() {
    const done = this.counts.PERFECT + this.counts.GREAT + this.counts.GOOD + this.counts.MISS;
    if (!done) return 100;
    const weighted =
      this.counts.PERFECT * JUDGE.PERFECT.weight +
      this.counts.GREAT * JUDGE.GREAT.weight +
      this.counts.GOOD * JUDGE.GOOD.weight;
    return (weighted / done) * 100;
  }

  _drawCountdown(g, w, h, t) {
    const remaining = -t;
    const beats = Math.ceil(remaining / this.chart.secPerBeat);
    const label = beats > 4 ? 'READY' : beats > 0 ? String(Math.min(4, beats)) : 'GO';
    const phase = 1 - (remaining / this.chart.secPerBeat - Math.floor(remaining / this.chart.secPerBeat));
    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.globalAlpha = 0.35 + 0.65 * (1 - phase);
    g.font = `800 ${Math.max(48, Math.min(120, w / 7))}px ${FONT}`;
    g.shadowColor = 'rgba(0,229,255,0.8)';
    g.shadowBlur = 26;
    g.fillStyle = '#ffffff';
    g.fillText(label, w / 2, h * 0.38);
    g.restore();
  }
}

/* ------------------------------------------------------------------ utils */

function roundRect(g, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, a))})`;
}

function shade(hex, amount) {
  const n = parseInt(hex.slice(1), 16);
  const f = (c) => Math.max(0, Math.min(255, Math.round(c + 255 * amount)));
  return `rgb(${f((n >> 16) & 255)},${f((n >> 8) & 255)},${f(n & 255)})`;
}
