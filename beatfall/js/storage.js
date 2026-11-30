/* =========================================================================
   storage.js — settings and personal bests, kept in localStorage.

   Every access is wrapped: a private window, a browser set to block site
   data, or a cleared profile all throw or come back empty, and none of that
   should stop the game from running.
   ========================================================================= */

const KEY = 'beatfall.v1';

export const DEFAULT_SETTINGS = {
  speed: 5,        // 1..12, higher = notes fall faster
  offset: 0,       // milliseconds; negative if the player hits late
  music: 70,       // 0..100
  sfx: 45,         // 0..100
  noFail: false,
  autoplay: false,
  fx: true,
};

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function write(state) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

const state = read() || {};

export const settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
// Guard against a hand-edited or older payload.
settings.speed = clampInt(settings.speed, 1, 12, DEFAULT_SETTINGS.speed);
settings.offset = clampInt(settings.offset, -200, 200, 0);
settings.music = clampInt(settings.music, 0, 100, DEFAULT_SETTINGS.music);
settings.sfx = clampInt(settings.sfx, 0, 100, DEFAULT_SETTINGS.sfx);

const scores = state.scores && typeof state.scores === 'object' ? state.scores : {};

function clampInt(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

export function saveSettings() {
  write({ settings, scores });
}

function key(songId, difficulty) {
  return `${songId}:${difficulty}`;
}

export function bestFor(songId, difficulty) {
  return scores[key(songId, difficulty)] || null;
}

/**
 * Store a result if it beats the stored one.
 * @returns {boolean} true when this run set a new record
 */
export function recordResult(result) {
  if (result.how !== 'finished') return false;
  const k = key(result.songId, result.difficulty);
  const prev = scores[k];
  const better = !prev || result.score > prev.score;
  if (better) {
    scores[k] = {
      score: result.score,
      accuracy: result.accuracy,
      grade: result.grade.letter,
      maxCombo: result.maxCombo,
      fullCombo: result.fullCombo,
      allPerfect: result.allPerfect,
      at: Date.now(),
    };
    write({ settings, scores });
  }
  return better;
}

export function clearScores() {
  for (const k of Object.keys(scores)) delete scores[k];
  write({ settings, scores });
}
