/**
 * RecordingManager
 *
 * Captures raw Muse EEG / PPG / IMU packets — plus nouscope's derived metrics
 * (band powers, heart rate, entrainment, MSE, music tempo) — into a JSONL file.
 *
 * Raw sensor records mirror the **native muse-js reading shape** so the files
 * are byte-compatible with the tested `eeg-recorder` analysis pipeline
 * (`eeg-recorder/analysis/utils.py`, `refs/eeg.py`). Those tools key off the
 * packet `index` / `sequenceId` and the per-packet `samples` array to
 * reconstruct the timeline, so we store whole readings rather than decimated
 * per-sample rows.
 *
 * Record types (one JSON object per line):
 *   meta    — { type, startedAt, app, device, deviceInfo, electrodeNames, sampleRates, audioBpm }
 *   eeg     — { type, index, electrode, timestamp, t, samples:[12 µV] }     @ ~21 packets/s ×4 ch
 *   ppg     — { type, index, ppgChannel, timestamp, t, samples:[6] }         @ ~11 packets/s ×3 ch
 *   accel   — { type, sequenceId, t, samples:[{x,y,z}×3] }                   @ ~17 packets/s
 *   gyro    — { type, sequenceId, t, samples:[{x,y,z}×3] }                   @ ~17 packets/s
 *   bands   — { type, t, delta, theta, alpha, beta, gamma }                  @ ~2  Hz
 *   hr      — { type, t, bpm }                                               @ ~1  Hz
 *   entrain — { type, t, idx }                                               @ ~2  Hz
 *   mse     — { type, t, curve:[…], complexity }                             @ ~0.2 Hz
 *   music   — { type, t, bpm }                                               on track load / BPM change
 *
 * `t` is milliseconds since recording started, on every record type. Raw
 * sensor records also carry the native muse-js `index`/`sequenceId`/
 * `timestamp` fields the analysis tools key off for reconstruction — `t` is
 * only there so SessionStore can anchor a raw stream to the same absolute
 * clock the derived records use, since the native counter has no absolute
 * reference of its own (see `SessionStore._anchorStream`).
 *
 * Persistence — two modes, chosen at start():
 *   • stream  — File System Access API (Chrome/Edge). Lines accumulate in a
 *               small pending buffer, are flushed to a long-lived writable
 *               stream every FLUSH_INTERVAL_MS, and the buffer is cleared each
 *               flush. RAM stays bounded regardless of session length, and data
 *               is streamed to disk incrementally instead of being held until
 *               Stop. The file is finalized on stop().
 *   • memory  — fallback when the API is unavailable. Lines are batched in RAM
 *               and downloaded as a Blob on stop() (legacy behaviour).
 *
 * Pressing ⏺ does not start collecting data — capture is already running, and
 * has been since the headset connected. It starts *saving* it, and the file it
 * writes begins at the start of the captured session, not at the button press.
 * The pre-record part of the file is not a retained copy of the original lines
 * (a byte-capped copy is what used to make long sessions unsaveable, #17): it
 * is rebuilt on demand from `SessionStore`, which holds the whole session
 * anyway, via `headProvider` (→ `SessionStore.exportJsonl`). `start()` writes
 * the header, then that export in chunks (yielding between them so the live
 * pipeline keeps up), then the live stream continues into the same file. So
 * `t = 0` in the file is always the moment capture began, however long ago.
 */

// Flush cadence for the streaming path. Short enough that a crash loses at most
// a few seconds of data; long enough that disk writes stay batched and cheap.
const FLUSH_INTERVAL_MS = 4000

export default class RecordingManager {
  isRecording  = false
  startedAtMs  = 0     // wall-clock ms since epoch at start — for file naming
  sampleCount  = 0     // total JSONL lines recorded (for UI display)

  // Optional live sink: called with every record object as it is produced, so a
  // consumer (e.g. SessionStore, powering the Analysis tab) can build a
  // scrubbable timeline in parallel with — and independent of — the JSONL file.
  // `captureActive` lets records flow to the sink even when not writing a file,
  // so the Analysis tab shows live Muse data (DVR) without an explicit recording.
  onRecord      = null
  captureActive = false

  // Source of the file's pre-record part: called once at start() while capture
  // is active, must return an iterable of newline-terminated JSONL chunk texts
  // covering the session captured so far (App points it at
  // `SessionStore.exportJsonl`). Without it, the file begins at the button press.
  headProvider  = null

  /**
   * Begin forwarding records to `onRecord`, independent of disk recording. The
   * epoch stamped here is the session's true t=0 — the origin every record's `t`
   * is measured from, and the point a later `start()` makes the file begin at.
   *
   * `resume` re-arms capture after a brief headset dropout without disturbing
   * the epoch, so the session either side of the outage stays one continuous
   * timeline.
   */
  enableCapture({ resume = false } = {}) {
    this.captureActive = true
    if (resume && this._epochPerf) return
    this._epochPerf    = performance.now()
    this._epochMs      = Date.now()
  }

  /** Stop forwarding records. The session stays on screen (and in the store). */
  disableCapture() {
    this.captureActive = false
  }

  _mode        = 'memory' // 'stream' | 'memory'
  _pending     = []       // pre-stringified lines awaiting flush
  _lines       = []       // memory-mode: flushed chunks (joined on stop)
  _epochPerf   = 0        // performance.now() at the start of the captured session
  _epochMs     = 0        // Date.now() at the start of the captured session

  _headDone    = Promise.resolve()  // settles when the pre-record export is fully queued
  _headPending = false              // true while it is — pending lines wait behind it

  _fileHandle  = null     // FileSystemFileHandle (stream mode)
  _writable    = null     // FileSystemWritableFileStream (stream mode)
  _flushTimer  = null
  _writeChain  = Promise.resolve()  // serializes writes so they never overlap

  /**
   * Begin recording. In stream mode this prompts for a save location (requires
   * a user gesture — call from a click handler). Writes a meta header followed
   * by everything captured since `enableCapture()` (from `headProvider`), then
   * keeps streaming. Resolves as soon as recording is armed — the pre-record
   * export may still be writing in the background (see `_writeHead`); `stop()`
   * waits for it.
   *
   * @param {object} [meta] — { device, deviceInfo, channels, audioBpm }
   * @returns {Promise<boolean>} true if recording started, false if the user
   *   cancelled the file picker.
   */
  async start(meta = {}) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '')

    // Prefer streaming to disk so RAM stays bounded for long sessions.
    if (typeof window !== 'undefined' && window.showSaveFilePicker) {
      try {
        this._fileHandle = await window.showSaveFilePicker({
          suggestedName: `nouscope-${ts}.jsonl`,
          types: [{
            description: 'JSON Lines',
            accept: { 'application/x-ndjson': ['.jsonl'] },
          }],
        })
        this._writable = await this._fileHandle.createWritable()
        this._mode = 'stream'
      } catch (err) {
        // AbortError → user dismissed the picker; treat as "don't record".
        if (err?.name === 'AbortError') return false
        console.warn('File System Access unavailable, recording to memory:', err)
        this._mode = 'memory'
      }
    } else {
      this._mode = 'memory'
    }

    this._lines      = []
    this._writeChain = Promise.resolve()
    this.sampleCount = 0

    // With capture running, the file spans the whole captured session; its epoch
    // is when capture began, not when the button was pressed. Without capture
    // (a saved file is loaded for review), the recording starts here.
    if (!this.captureActive) {
      this._epochPerf = performance.now()
      this._epochMs   = Date.now()
    }
    this.startedAtMs = this._epochMs

    const header = JSON.stringify({
      type: 'meta',
      startedAt: new Date(this.startedAtMs).toISOString(),
      app: 'nouscope',
      device: meta.device ?? null,
      deviceInfo: meta.deviceInfo ?? null,
      electrodeNames: meta.channels ?? ['TP9', 'AF7', 'AF8', 'TP10'],
      sampleRates: { eeg: 256, ppg: 64, imu: 52 },
      audioBpm: meta.audioBpm ?? null,
    })

    // Arm recording, then ask for the pre-record export in the same synchronous
    // step: every record produced up to here is in the store (its `onRecord`
    // fan-out runs before the recording check in `_push`), and every record from
    // here on queues in `_pending` — so the two parts of the file meet without a
    // gap or an overlap. `_pending` is held back until the export has been
    // fully queued (see `_flush`), which keeps the file in order.
    this._pending = []
    this.isRecording = true
    const head = this.captureActive ? this.headProvider?.() : null
    this._headDone = this._writeHead(header + '\n', head)

    // The periodic flush is a no-op while the export is still being queued, so
    // it is safe to start right away; the first real tick lands after it.
    if (this._mode === 'stream') {
      this._flushTimer = setInterval(() => { this._flush() }, FLUSH_INTERVAL_MS)
    }
    return true
  }

  /**
   * Queue the header and the pre-record export, one chunk at a time, yielding
   * to the event loop between chunks (a disk write in stream mode, a macrotask
   * in memory mode) so an hour-long export — a few seconds of serialization —
   * doesn't stall the Bluetooth pipeline for its whole duration. Live records
   * arriving meanwhile accumulate in `_pending`, behind the export.
   */
  async _writeHead(header, head) {
    this._headPending = true
    try {
      await this._enqueue(header)
      if (!head) return
      for (const text of head) {
        this.sampleCount += countLines(text)
        await this._enqueue(text)
        if (this._mode !== 'stream') await new Promise(r => setTimeout(r, 0))
      }
    } catch (err) {
      console.error('Recording: pre-record export failed:', err)
    } finally {
      this._headPending = false
    }
  }

  /**
   * Stop recording, flush any pending lines, and finalize the file.
   *
   * @returns {Promise<Blob|null>} a JSONL Blob in memory mode (caller triggers
   *   the download), or null in stream mode (the file is already on disk).
   */
  async stop() {
    this.isRecording = false
    if (this._flushTimer) { clearInterval(this._flushTimer); this._flushTimer = null }

    // Let the pre-record export finish queuing (a stop during it must still
    // yield a complete file), queue the final batch, then wait for the whole
    // write chain to settle before closing — so no tail is lost.
    await this._headDone
    await this._flush()

    if (this._mode === 'stream') {
      try { await this._writable?.close() } catch (err) { console.error('Recording close failed:', err) }
      this._writable   = null
      this._fileHandle = null
      return null
    }

    const content = this._lines.join('')
    return new Blob([content], { type: 'application/x-ndjson' })
  }

  /**
   * Length of the data written to the file so far, in ms — which is the elapsed
   * time since capture began, not since the button was pressed, because the
   * pre-record export put the earlier part of the session in the file too.
   */
  elapsedMs() {
    return this.isRecording ? performance.now() - this._epochPerf : 0
  }

  // ── Raw sensor hooks — store native muse-js readings verbatim ──────────────
  // (cheap no-ops when !isRecording)
  //
  // Each also carries `t` (ms since capture epoch, same clock as the derived
  // hooks below) alongside its native index/sequenceId counter. The counter
  // alone can't anchor a stream on load: it has no absolute reference, so
  // SessionStore used to fall back to "first sample in the file = t=0" — fine
  // when the file starts at the session start, but wrong for any file whose
  // raw data begins partway in (a recording started from a loaded file, or an
  // older byte-capped recording), since the surviving first sample is then not
  // the session's real start. `t` gives SessionStore the same absolute clock
  // the derived records already use, so raw and derived streams stay aligned.

  /** @param {{index, electrode, timestamp, samples:number[]}} reading */
  recordEeg(reading) {
    if (!this.isRecording && !this.captureActive) return
    this._push({
      type: 'eeg',
      index: reading.index,
      electrode: reading.electrode,
      timestamp: reading.timestamp,
      t: this._t(),
      samples: reading.samples,
    })
  }

  /** @param {{index, ppgChannel, timestamp, samples:number[]}} reading */
  recordPpg(reading) {
    if (!this.isRecording && !this.captureActive) return
    this._push({
      type: 'ppg',
      index: reading.index,
      ppgChannel: reading.ppgChannel,
      timestamp: reading.timestamp,
      t: this._t(),
      samples: reading.samples,
    })
  }

  /** @param {{sequenceId, samples:{x,y,z}[]}} reading */
  recordAccel(reading) {
    if (!this.isRecording && !this.captureActive) return
    this._push({ type: 'accel', sequenceId: reading.sequenceId, t: this._t(), samples: reading.samples })
  }

  /** @param {{sequenceId, samples:{x,y,z}[]}} reading */
  recordGyro(reading) {
    if (!this.isRecording && !this.captureActive) return
    this._push({ type: 'gyro', sequenceId: reading.sequenceId, t: this._t(), samples: reading.samples })
  }

  // ── Derived-metric hooks ───────────────────────────────────────────────────

  recordBands(bp) {
    if (!this.isRecording && !this.captureActive) return
    this._push({
      type: 'bands', t: this._t(),
      delta: bp.delta, theta: bp.theta, alpha: bp.alpha, beta: bp.beta, gamma: bp.gamma,
    })
  }

  recordHr(bpm) {
    if (!this.isRecording && !this.captureActive) return
    this._push({ type: 'hr', t: this._t(), bpm })
  }

  recordEntrain(idx) {
    if (!this.isRecording && !this.captureActive) return
    this._push({ type: 'entrain', t: this._t(), idx })
  }

  recordMse(curve, complexity) {
    if (!this.isRecording && !this.captureActive) return
    this._push({
      type: 'mse', t: this._t(),
      curve: Array.from(curve).map(v => +v.toFixed(4)),
      complexity: +complexity.toFixed(4),
    })
  }

  recordMusicTempo(bpm) {
    if (!this.isRecording && !this.captureActive) return
    this._push({ type: 'music', t: this._t(), bpm: +bpm.toFixed(2) })
  }

  // ── Internal ────────────────────────────────────────────────────────────────

  _t() {
    return +(performance.now() - this._epochPerf).toFixed(1)
  }

  _push(obj) {
    // Fan out to the live/DVR sink only while capture is active. Gating on
    // captureActive (not just "always") is essential: when a saved file is loaded
    // for review, capture is disabled but the user may still press ⏺ to record a
    // fresh file — those live records must NOT leak into the loaded session's
    // store, whose counter state would mis-place them and corrupt the timeline.
    if (this.captureActive) this.onRecord?.(obj)
    if (!this.isRecording && !this.captureActive) return

    if (this.isRecording) {
      this._pending.push(JSON.stringify(obj))
      this.sampleCount++
    }
  }

  /**
   * Flush pending lines: append them to the disk stream (stream mode) or to the
   * in-memory buffer, then clear the pending buffer to free RAM. Held off while
   * the pre-record export is still being queued, so the file stays in order.
   *
   * @returns {Promise} resolves when every queued write (including this one) is done.
   */
  _flush() {
    if (this._headPending || this._pending.length === 0) return this._writeChain

    const chunk = this._pending.join('\n') + '\n'
    this._pending = []   // free RAM immediately; new records accumulate fresh
    return this._enqueue(chunk)
  }

  /**
   * Append one text chunk to the file. Writes go on a single serialized promise
   * chain so concurrent producers (export loop, timer tick, stop()) never
   * overlap on the writable stream.
   */
  _enqueue(text) {
    this._writeChain = this._writeChain.then(async () => {
      try {
        if (this._mode === 'stream' && this._writable) {
          await this._writable.write(text)
        } else {
          this._lines.push(text)
        }
      } catch (err) {
        console.error('Recording flush failed:', err)
      }
    })
    return this._writeChain
  }
}

function countLines(text) {
  let n = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++
  return n
}
