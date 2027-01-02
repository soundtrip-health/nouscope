/**
 * QualityTracker — per-channel EEG signal-quality grades over a stored session.
 *
 * The held grade is a port of the Boundless mobile app's signal check
 * (`eeg_signal_quality_service.dart`, story 5.34): a raw grade four times a
 * second from the RMS of the last second, then an asymmetric hold that is quick
 * to improve and slow to drop, so a blink or a jaw clench doesn't show. Keep the
 * two in step. See `docs/algorithms.md` §9, "Signal-quality grades".
 *
 * The hold depends on everything before it, so it can't be worked out from a
 * window at an arbitrary playhead. It is computed once, in order, on a fixed
 * 64-sample grid and then looked up by time: a given time has one grade,
 * whether the playhead played up to it or jumped there.
 *
 * Display only. The grades that weight channels in the analysis come from
 * `EEGManager.signalQuality`, which is neither held nor flat-checked.
 */

const WIN_SAMPLES  = 256   // 1 s of EEG per raw grade
const STEP_SAMPLES = 64    // a raw grade every 0.25 s
const MIN_SAMPLES  = 10    // fewer present in the window than this → poor

const RISE_GRADES  = 6     // 1.5 s: how long a better grade must last to show
const FALL_GRADES  = 20    // 5 s: how long a worse grade must last to show

// RMS limits in µV, after mean subtraction
const RMS_FLAT = 1         // below → nothing is being picked up → poor
const RMS_GOOD = 50        // below → good
const RMS_POOR = 100       // at or above → poor; in between → marginal

const LABELS  = ['good', 'marginal', 'poor']   // index = grade code, best first
const POOR    = 2
const NO_GRADE = -1

/** Raw grade code of one channel over the WIN_SAMPLES grid samples before `end`. */
function rawGrade(grid, channel, end) {
  const nc = grid.nChannels, data = grid._data
  const hi = Math.min(end, grid.length)
  let sum = 0, cnt = 0
  for (let s = Math.max(0, end - WIN_SAMPLES); s < hi; s++) {
    const v = data[s * nc + channel]
    if (!Number.isNaN(v)) { sum += v; cnt++ }
  }
  if (cnt < MIN_SAMPLES) return POOR
  const mean = sum / cnt
  let sq = 0
  for (let s = Math.max(0, end - WIN_SAMPLES); s < hi; s++) {
    const v = data[s * nc + channel]
    if (!Number.isNaN(v)) sq += (v - mean) * (v - mean)
  }
  const rms = Math.sqrt(sq / cnt)
  if (rms < RMS_FLAT || rms >= RMS_POOR) return POOR
  return rms < RMS_GOOD ? 0 : 1
}

export default class QualityTracker {
  constructor(store) {
    this._store = store
    this.reset()
  }

  reset() {
    this._firstEnd = null   // grid sample where the first step's window ends
    this._steps    = 0      // steps graded so far
    this._recent   = null   // per channel: latest raw codes, oldest first, ≤ FALL_GRADES
    this._held     = null   // per channel: held code of every step
  }

  /**
   * Held grade per channel at time t (s). Null for a channel before its first
   * grade, 2.25 s into the EEG.
   * @returns {('good'|'marginal'|'poor'|null)[]}
   */
  heldAt(t) {
    this._sync()
    const nc = this._store.eeg.nChannels
    if (!this._steps) return new Array(nc).fill(null)
    const end = Math.floor(t * this._store.eeg.fs)
    const step = Math.min(this._steps - 1, Math.floor((end - this._firstEnd) / STEP_SAMPLES))
    return this._held.map(h => (step < 0 || h[step] === NO_GRADE ? null : LABELS[h[step]]))
  }

  /**
   * Un-held grade per channel over exactly the 1 s before t. Clamped to the EEG
   * grid's end, since the follow cursor can sit slightly past it.
   * @returns {('good'|'marginal'|'poor')[]}
   */
  rawAt(t) {
    const grid = this._store.eeg
    const end = Math.min(grid.length, Math.floor(t * grid.fs))
    return Array.from({ length: grid.nChannels }, (_, c) => LABELS[rawGrade(grid, c, end)])
  }

  /**
   * Grade every step that has completed since the last call. A step waits until
   * the grid has grown one step past it: channels arrive in separate packets, so
   * at the very edge some aren't written yet, and a grade is never revised.
   */
  _sync() {
    const grid = this._store.eeg
    if (!grid.length) return
    if (this._firstEnd === null) {
      // Start at the first EEG sample, which is not t=0 when the stream came up
      // late: the lead-in is "no grade yet", not a bad signal.
      this._firstEnd = Math.max(0, grid.anchors[0].startOffset) + WIN_SAMPLES
      this._recent = Array.from({ length: grid.nChannels }, () => [])
      this._held   = Array.from({ length: grid.nChannels }, () => [])
    }
    for (;;) {
      const end = this._firstEnd + this._steps * STEP_SAMPLES
      if (end + STEP_SAMPLES > grid.length) return
      for (let c = 0; c < grid.nChannels; c++) {
        const prev = this._steps ? this._held[c][this._steps - 1] : NO_GRADE
        this._held[c].push(hold(this._recent[c], prev, rawGrade(grid, c, end)))
      }
      this._steps++
    }
  }
}

/**
 * Push a raw grade onto `recent` and return the new held grade: up to the worst
 * of the last 1.5 s, or down to the best of the last 5 s.
 */
function hold(recent, held, raw) {
  recent.push(raw)
  if (recent.length > FALL_GRADES) recent.shift()
  if (recent.length < RISE_GRADES) return held

  const worst = Math.max(...recent.slice(-RISE_GRADES))
  if (held === NO_GRADE || worst < held) return worst

  if (recent.length < FALL_GRADES) return held
  return Math.max(held, Math.min(...recent))
}
