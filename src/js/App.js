import BPMManager from './managers/BPMManager'
import AudioManager from './managers/AudioManager'
import EEGManager from './managers/EEGManager'
import EntrainmentManager from './managers/EntrainmentManager'
import ComplexityManager from './managers/ComplexityManager'
import RecordingManager from './managers/RecordingManager'
import SessionStore from './managers/SessionStore'
import AnalysisDisplay from './ui/AnalysisDisplay'
import HelixView from './ui/HelixView'
import InfoPanel from './ui/InfoPanel'
import Scrubber from './ui/Scrubber'
import demoSessionUrl from '../data/demo-session.jsonl.gz?url'

/**
 * App — top-level orchestrator.
 *
 * A Muse EEG/PPG/IMU biometric visualizer. There is one data view, and it is
 * always the scrubbable one: connecting a headset starts an always-on capture
 * into a `SessionStore`, and `AnalysisDisplay` draws that store at whatever time
 * the `Scrubber`'s playhead sits at. Parked at the leading edge it behaves as a
 * live monitor; dragged backwards it replays the session so far. Loading a saved
 * `.jsonl` fills the same store and drives the same panels.
 *
 * Audio playback is optional — loading a local file enables the neural-entrainment
 * analysis (music tempo vs. EEG tempogram). There is no 3D scene.
 */
export default class App {
  //Managers
  static audioManager = null
  static bpmManager = null
  static eegManager = null
  static entrainmentManager = null
  static complexityManager = null
  static recordingManager = null
  static sessionStore = null

  _loadSeq = 0   // bumped per recording load, so a slow demo download can tell it was overtaken

  constructor() {
    const input = document.getElementById('audio-upload')

    // File upload: loads (or replaces) the buffer audio source.
    input.addEventListener('change', (e) => {
      const file = e.target.files[0]
      if (!file) return
      e.target.value = '' // allow re-selecting the same file
      this._loadAudioFile(file)
    })

    // Mic button: toggle live microphone input as the (muted) audio source.
    this._micBtn = document.getElementById('mic-btn')
    this._micBtn.addEventListener('click', () => this._toggleMic())

    this._setupEEG()
    this._setupRecording()
    this._setupAnalysis()

    // Landing/about content — open until a session comes up (_showPanel closes
    // it; the "i" toggle reopens it as an overlay on the data/helix view).
    this._infoPanel = new InfoPanel()
    this._setupDemo()

    // Start the update loop immediately so EEG/bio plots work before (or without) audio.
    this.update()

    if (this._autoSim) this._connectEEG(true)
  }

  /** Lazily create the audio + entrainment managers (idempotent). */
  _ensureAudioInfra() {
    if (!App.audioManager) App.audioManager = new AudioManager()
    if (!App.entrainmentManager) App.entrainmentManager = new EntrainmentManager()
  }

  /**
   * Load a local audio file as the (looping) buffer source, detect its BPM, and
   * play it. Replaces any current source, including live-mic input.
   * @param {File} file — audio File from the upload input
   */
  async _loadAudioFile(file) {
    this._ensureAudioInfra()
    try {
      await App.audioManager.loadAudioBuffer(file)
    } catch (err) {
      console.error('Audio load failed:', err)
      return
    }

    if (!App.bpmManager) App.bpmManager = new BPMManager()
    await App.bpmManager.detectBPM(App.audioManager.audio.buffer)

    App.audioManager.play()
    this._setupPauseBtn()
    this._updateMicButton()
  }

  /** Toggle live microphone input as the (muted, analysis-only) audio source. */
  async _toggleMic() {
    this._ensureAudioInfra()
    const am = App.audioManager

    if (am.isMic) {
      am.stopMic()
    } else {
      this._micBtn.disabled = true
      try {
        await am.startMic()
      } catch (err) {
        // Permission denied or no device — leave the current source untouched.
        console.error('Microphone access failed:', err)
        this._micBtn.disabled = false
        return
      }
      this._micBtn.disabled = false
      // Live input can't be paused — hide the buffer pause button while mic is on.
      if (this._pauseBtn) this._pauseBtn.hidden = true
    }
    this._updateMicButton()
  }

  /** Reflect the current mic state in the mic button + pause button visibility. */
  _updateMicButton() {
    if (!this._micBtn) return
    const active = !!App.audioManager?.isMic
    this._micBtn.classList.toggle('active', active)
    this._micBtn.title = active ? 'Stop microphone input' : 'Use microphone as audio source'
    // Restore the pause button when a buffer source is (again) active.
    if (!active && this._pauseBtn && App.audioManager?.source === 'buffer') {
      this._pauseBtn.hidden = false
    }
  }

  /** Wire up EEG connect/disconnect UI and create the EEGManager instance. */
  _setupEEG() {
    App.eegManager = new EEGManager()
    App.complexityManager = new ComplexityManager()

    const controls    = document.getElementById('eeg-controls')
    const btn         = document.getElementById('eeg-connect')
    const batteryEl   = document.getElementById('eeg-status')
    const batteryFill = batteryEl.querySelector('.battery-fill')
    this._hrDisplay   = document.getElementById('heart-rate')

    const updateBattery = (level) => {
      // level: 0–100 or null (disconnected)
      // Vertical battery: fill grows upward inside body (body: y=2.5, height=19, inner max=17)
      const maxH    = 17
      const fillH   = level != null ? Math.round(maxH * level / 100) : 0
      batteryFill.setAttribute('height', fillH)
      batteryFill.setAttribute('y', (21 - fillH).toFixed(1))
      batteryEl.dataset.level = level != null ? level : ''
      batteryEl.title = level != null ? `Battery: ${level}%` : 'Battery'
      // Color: green ≥50, yellow 20–49, red <20, gray when disconnected
      batteryEl.dataset.state = level == null ? 'off'
        : level >= 50 ? 'good'
        : level >= 20 ? 'warn'
        : 'low'
    }
    updateBattery(null)

    controls.style.display = 'flex'

    App.eegManager.onBatteryLevel = (level) => updateBattery(level)

    App.eegManager.onDisconnected = () => {
      btn.textContent = 'Connect EEG'
      btn.disabled = false
      this._demoBtn.disabled = false
      updateBattery(null)
      // Keep it visible/clickable while a recording is in flight — otherwise a
      // disconnect (BT dropout, or just clicking "Disconnect EEG" mid-recording)
      // hides the only way to stop and download it until the user reconnects.
      if (this._recordBtn && !App.recordingManager?.isRecording) this._recordBtn.hidden = true
      // Stop feeding the store, but keep the captured session on screen: the
      // panel stays up so the user can scrub back through what was recorded.
      App.recordingManager?.disableCapture()
      this._scrubber?.stopFollowing()
      if (App.sessionStore.isEmpty()) this._hidePanel()
    }

    this._setupSimulator()

    this._connectBtn = btn
    btn.addEventListener('click', () => {
      if (App.eegManager.isConnected) App.eegManager.disconnect()
      else this._connectEEG(this._simulate)
    })
  }

  /**
   * The data simulator is a developer option with no UI: `?sim` in the URL makes
   * `Connect EEG` stream synthetic Muse packets through the real pipeline instead
   * of talking to Web Bluetooth, which is what makes the bio panels developable
   * and debuggable without a headset. `?sim=auto` connects on load — handy for
   * screenshots and automated checks, and safe because the simulator needs no
   * user gesture.
   */
  _setupSimulator() {
    const param = new URLSearchParams(location.search).get('sim')
    this._simulate = param !== null
    // Deferred to the end of the constructor: _connectEEG needs the recording
    // manager and analysis wiring that _setupRecording/_setupAnalysis install.
    this._autoSim = param === 'auto'
  }

  /**
   * Connect the EEG pipeline to a real headset or to the simulator, then bring
   * up the live data view and start the always-on capture that backs the
   * timeline.
   * @param {boolean} simulate
   */
  async _connectEEG(simulate) {
    const btn = this._connectBtn
    btn.textContent = 'Connecting...'
    btn.disabled = true
    try {
      await App.eegManager.connect({ simulate })
    } catch (err) {
      console.error('EEG connect failed:', err)
      btn.textContent = 'Connect EEG'
      btn.disabled = false
      return
    }
    this._demoBtn.disabled = true   // the demo would replace the live session
    btn.textContent = simulate ? 'Disconnect Sim' : 'Disconnect EEG'
    btn.disabled = false
    if (this._recordBtn) this._recordBtn.hidden = false

    // Begin the always-on capture into the SessionStore. Nothing is written to
    // disk yet — this is what the panels draw from, and what ⏺ later flushes.
    this._startLiveCapture()
    this._showPanel({ follow: true })
  }

  /** Bring up the data panel and start the scrubber over the current store. */
  _showPanel({ follow = false } = {}) {
    this._infoPanel?.close()
    document.body.classList.add('analysis-mode')
    this._helixToggle.hidden = false
    this._helixPaletteBtn.hidden = !this._helixMode
    if (this._helixMode) {
      // Helix stays the selected mode across sessions; route straight to it.
      this._helixView.setVisible(true)
    } else {
      this._analysisPanel.hidden = false
      if (!this._analysisDisplay._inited) this._analysisDisplay.init()
      this._analysisDisplay.resize()
    }
    this._scrubber.setStore(App.sessionStore)
    this._scrubber.setActive(true, follow ? { follow: true } : { atStart: true })
    this._scrubber.resize()   // #scrubber just became visible; size the ribbon canvas now
  }

  _hidePanel() {
    document.body.classList.remove('analysis-mode')
    this._analysisPanel.hidden = true
    this._helixView.setVisible(false)
    this._helixToggle.hidden = true
    this._helixPaletteBtn.hidden = true
    this._scrubber.setActive(false)
    // Back to an empty page — bring the landing content back up.
    this._infoPanel?.open()
  }

  /**
   * Swap between the panel grid and the 3D helix view. Both render the same
   * SessionStore at the same Scrubber cursor — only the renderer changes. The
   * hidden renderer's WebGL contexts are released (browsers cap live contexts
   * at ~16, and the panel grid alone holds 5) and recreated on the way back.
   */
  _setHelixMode(on) {
    if (on === this._helixMode) return
    this._helixMode = on
    this._helixToggle.classList.toggle('active', on)
    this._helixPaletteBtn.hidden = !on
    if (on) {
      this._analysisDisplay.suspend()   // free its contexts before THREE's comes up
      this._analysisPanel.hidden = true
      this._helixView.setVisible(true)
    } else {
      this._helixView.setVisible(false)
      this._analysisDisplay.resume()
      // resume() is gated on a real suspend — cover the path where helix mode
      // was active before the panel grid ever created its contexts.
      if (!this._analysisDisplay._inited) this._analysisDisplay.init()
      this._analysisPanel.hidden = false
      this._analysisDisplay.resize()
    }
    this._scrubber.refresh()
  }
  /** Free this view's WebGL contexts and stop its transport loop so the Multi-Track tab can use them (see index.js). */
  suspendAnalysis() {
    if (!this._analysisDisplay) return
    // Also stop the scrubber's render loop: freeing the GL contexts stops the
    // line panels drawing, but the loop keeps rebuilding the 2D quality
    // ribbon/ticks against the now-hidden tab. Capture into SessionStore is
    // driven by App.update(), not this loop, so nothing stops filling the
    // timeline — we're only pausing the drawing. Remember whether it was
    // running so resumeAnalysis() restarts it only when appropriate.
    this._scrubberWasActive = this._scrubber.isActive()
    if (this._scrubberWasActive) this._scrubber.setActive(false)
    this._analysisDisplay.suspend()
    this._helixView.suspend()
  }

  /** Recreate this view's WebGL contexts and restart its transport after the Multi-Track tab is hidden (see index.js). */
  resumeAnalysis() {
    if (!this._analysisDisplay) return
    // Recreate GL first so the loop's first renderAt has live contexts. Only
    // the active mode's renderer comes back — the other stays suspended.
    if (this._helixMode) this._helixView.resume()
    else this._analysisDisplay.resume()
    if (this._scrubberWasActive) {
      // No opts: preserve cursor + follow-state. If it was following the live
      // edge, the loop's first frame re-snaps to the grown edge on its own.
      this._scrubber.setActive(true)
      this._scrubberWasActive = false
    }
  }

  /** Wire up the record button + download-on-stop flow. */
  _setupRecording() {
    App.recordingManager = new RecordingManager()

    const btn     = document.getElementById('bio-record')
    const timeEl  = document.getElementById('bio-record-time')
    this._recordBtn    = btn
    this._recordTimeEl = timeEl

    btn.addEventListener('click', async () => {
      const rm = App.recordingManager
      if (rm.isRecording) {
        btn.disabled = true
        const blob = await rm.stop()
        // Stream mode writes straight to disk and returns null; memory-mode
        // fallback returns a Blob the browser must download.
        if (blob) this._downloadRecording(blob, rm.startedAtMs)
        btn.disabled = false
        btn.classList.remove('active')
        btn.title = 'Record raw data to JSONL'
        timeEl.hidden = true
        // Catch up on a hide the disconnect handler deferred while this recording
        // was in flight (see onDisconnected in _setupEEG).
        if (!App.eegManager?.isConnected) btn.hidden = true
      } else {
        const eeg = App.eegManager
        const started = await rm.start({
          device:     eeg?.deviceName,
          deviceInfo: eeg?.deviceInfo,
          channels:   ['TP9', 'AF7', 'AF8', 'TP10'],
          audioBpm:   App.bpmManager?.bpmValue || null,
        })
        if (!started) return   // user cancelled the save-file picker
        btn.classList.add('active')
        btn.title = 'Stop recording'
        timeEl.hidden = false
      }
    })
  }

  /** Wire the data panel: session store, renderer, scrubber, recording file load. */
  _setupAnalysis() {
    App.sessionStore = new SessionStore()
    // Every produced record flows into the scrubbable timeline as it is recorded…
    App.recordingManager.onRecord = (obj) => App.sessionStore.ingest(obj)
    // …and the store is what ⏺ reads back to put the whole captured session at
    // the front of the file, however long it has been running (#17).
    App.recordingManager.headProvider = () =>
      App.sessionStore.exportJsonl({ epochMs: App.recordingManager.startedAtMs })

    this._analysisDisplay = new AnalysisDisplay()
    this._helixView = new HelixView()
    this._helixMode = false
    // Fan out to both renderers: AnalysisDisplay no-ops while suspended, and
    // HelixView only caches (store, cursor) — its own rAF loop draws.
    this._scrubber = new Scrubber((store, cursor) => {
      this._analysisDisplay.renderAt(store, cursor)
      this._helixView.renderAt(store, cursor)
    })
    this._scrubber.attach()
    this._scrubber.setStore(App.sessionStore)
    this._scrubberWasActive = false   // set by suspendAnalysis() to restore the loop on return



    this._analysisPanel = document.getElementById('analysis-panel')
    this._helixToggle = document.getElementById('helix-toggle')
    this._helixToggle.addEventListener('click', () => this._setHelixMode(!this._helixMode))
    // Palette cycler — only shown while the helix is up; label = active palette.
    this._helixPaletteBtn = document.getElementById('helix-palette')
    this._helixPaletteBtn.textContent = this._helixView.paletteName
    this._helixPaletteBtn.addEventListener('click', () => {
      this._helixPaletteBtn.textContent = this._helixView.cyclePalette()
    })

    const recInput = document.getElementById('recording-upload')
    recInput.addEventListener('change', (e) => {
      const file = e.target.files[0]
      if (!file) return
      e.target.value = ''
      this._loadRecordingFile(file)
    })

    this._lastAudioTapMs = 0

    // Keep canvas drawing buffers matched to their on-screen size (crisp graphs).
    window.addEventListener('resize', () => {
      if (!document.body.classList.contains('analysis-mode')) return
      if (this._helixMode) this._helixView.resize()
      else this._analysisDisplay.resize()
      this._scrubber.resize()
      this._scrubber.refresh()
    })
  }

  /** Begin an always-on live capture into the SessionStore (DVR). */
  _startLiveCapture() {
    const store = App.sessionStore
    // Preserve a prior live session across a brief disconnect/reconnect by
    // continuing to append, rather than wiping the reviewable timeline the
    // disconnect handler deliberately kept. Start fresh in any other case
    // (first connect, or re-arming live after a loaded file).
    const resume = store.source === 'live' && !store.isEmpty()
    if (resume) store.continueLive()
    else store.startLive()
    // Clear any loaded-file label — this is now a live/DVR session.
    const label = document.getElementById('scrub-session-label')
    if (label) label.textContent = ''
    App.recordingManager.enableCapture({ resume })
    const eeg = App.eegManager
    this._specTapIdx     = eeg?.spectrumSampleCount ?? 0
    this._specLoTapIdx   = eeg?.spectrumLoSampleCount ?? 0
    // Time of the previous tap. Seeded to the capture epoch, not null: the first
    // tap's columns were produced between capture start and now, so they must be
    // spread across that span. Leaving it null stamps them all at "now", which
    // piles a whole tab-was-backgrounded backlog onto a single output pixel.
    this._specTapT       = store.liveElapsed()
    this._specLoTapT     = this._specTapT
    this._lastAudioTapMs = 0
    this._scrubber?.setStore(App.sessionStore)
    this._scrubber?.refresh()
  }

  /**
   * Copy new spectrogram / audio-tempogram columns from the live managers into
   * the store (the JSONL stream carries no spectrogram columns). Called each
   * frame while live capture is active.
   */
  _tapLiveColumns() {
    const eeg = App.eegManager
    if (!eeg?.isConnected) return
    const store = App.sessionStore
    const t = store.liveElapsed()

    this._tapSpec(store, 'main', eeg.spectrumDisplay, eeg.spectrumSampleCount, '_specTapIdx', '_specTapT', t)
    this._tapSpec(store, 'lo', eeg.spectrumLoDisplay, eeg.spectrumLoSampleCount, '_specLoTapIdx', '_specLoTapT', t)

    const now = performance.now()
    if (now - this._lastAudioTapMs > 500) {
      const at = App.entrainmentManager?.audioTempogram
      if (at) store.addSpecColumn('audio', t, at)
      this._lastAudioTapMs = now
    }
  }

  /**
   * Copy the newly-available columns of one spectrogram buffer into the store,
   * spreading their timestamps evenly from the previous tap up to `t`. When
   * several columns arrive in a single frame (backgrounded tab, GC pause,
   * catch-up), stamping them all with the same `t` would collapse them onto one
   * output pixel in AnalysisDisplay and desync from the counter-based EEG trace;
   * interpolating keeps them spaced at roughly their true production times.
   */
  _tapSpec(store, kind, buf, count, idxKey, tKey, t) {
    const avail = Math.min(count - this[idxKey], buf.length)
    if (avail <= 0) return
    const prevT = this[tKey] ?? t
    const start = buf.length - avail
    for (let k = 0; k < avail; k++) {
      const frac = avail === 1 ? 1 : (k + 1) / avail
      store.addSpecColumn(kind, prevT + (t - prevT) * frac, buf[start + k])
    }
    this[idxKey] = count
    this[tKey] = t
  }

  /** Wire the landing card's demo button, for visitors with no headset or file. */
  _setupDemo() {
    this._demoBtn = document.getElementById('demo-btn')
    this._demoStatus = document.getElementById('demo-status')
    this._demoHint = this._demoStatus.textContent
    this._demoBtn.addEventListener('click', () => this._loadDemo())
  }

  /**
   * Fetch the bundled demo session and play it through the same path as a file
   * the user loads. Nothing on screen changes until the download succeeds, and
   * it is dropped if a headset or another recording came up in the meantime.
   */
  async _loadDemo() {
    const seq = this._loadSeq
    this._demoBtn.disabled = true
    this._demoStatus.textContent = 'Loading…'
    try {
      const text = await fetchGzipText(demoSessionUrl)
      this._demoStatus.textContent = this._demoHint
      if (!App.eegManager.isConnected && seq === this._loadSeq) {
        await this._loadRecordingFile(new File([text], 'Demo session'))
        this._scrubber.play()
      }
    } catch (err) {
      console.error('Demo load failed:', err)
      this._demoStatus.textContent = 'Could not load the demo. Please try again.'
    } finally {
      this._demoBtn.disabled = App.eegManager.isConnected
    }
  }

  /** Load a saved .jsonl recording into the store and show it in the panel. */
  async _loadRecordingFile(file) {
    this._loadSeq++
    // Don't mix a live recording with a loaded file.
    if (App.recordingManager?.isRecording) {
      const blob = await App.recordingManager.stop()
      if (blob) this._downloadRecording(blob, App.recordingManager.startedAtMs)
      if (this._recordBtn) { this._recordBtn.classList.remove('active'); this._recordBtn.hidden = !App.eegManager?.isConnected }
      if (this._recordTimeEl) this._recordTimeEl.hidden = true
    }
    // Pause live/DVR capture so it doesn't overwrite the loaded file.
    App.recordingManager?.disableCapture()
    let text
    try { text = await file.text() } catch (err) { console.error('Recording read failed:', err); return }
    try {
      const { records, duration } = App.sessionStore.loadFromText(text)
      console.log(`Loaded recording: ${records} records, ${duration.toFixed(1)} s`)
    } catch (err) {
      console.error('Recording parse failed:', err)
      return
    }
    // Show the filename + recording date in the scrubber so the loaded session
    // isn't anonymous — the user can tell which file they're reviewing.
    const label = document.getElementById('scrub-session-label')
    if (label) {
      const ts = App.sessionStore.meta?.startedAt
      const when = ts ? new Date(ts).toLocaleString() : 'unknown date'
      label.textContent = `${file.name} — ${when}`
    }
    this._showPanel({ follow: false })
  }

  /** Trigger a browser download of the JSONL blob. */
  _downloadRecording(blob, startedAtMs) {
    const ts    = new Date(startedAtMs).toISOString().replace(/[:.]/g, '-').replace('Z', '')
    const url   = URL.createObjectURL(blob)
    const a     = document.createElement('a')
    a.href      = url
    a.download  = `nouscope-${ts}.jsonl`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  /** Show the pause button and wire its click handler (idempotent). */
  _setupPauseBtn() {
    if (this._pauseBtn) {
      this._pauseBtn.textContent = '⏸'
      return
    }
    this._pauseBtn = document.getElementById('pause-btn')
    this._pauseBtn.addEventListener('click', () => {
      if (App.audioManager.isPlaying) {
        App.audioManager.pause()
        this._pauseBtn.textContent = '▶'
      } else {
        App.audioManager.play()
        this._pauseBtn.textContent = '⏸'
      }
    })
    this._pauseBtn.hidden = false
  }

  /** Main update loop — called every animation frame. */
  update() {
    requestAnimationFrame(() => this.update())

    App.eegManager?.update(performance.now())

    if (this._hrDisplay && App.eegManager?.isConnected) {
      const hr = App.eegManager.heartRate
      this._hrDisplay.textContent = hr > 0 ? `♥ ${Math.round(hr)} bpm` : ''
    }

    App.audioManager?.update()
    App.entrainmentManager?.update(performance.now())
    App.complexityManager?.update(performance.now())

    // Feed the scrubbable session with spectrogram/tempogram columns while the
    // live/DVR capture is active (raw + derived records flow via the record hooks).
    if (App.recordingManager?.captureActive) this._tapLiveColumns()

    // Record-time readout (updates ~once per second is plenty; cheap per-frame)
    if (this._recordTimeEl && App.recordingManager?.isRecording) {
      const s = Math.floor(App.recordingManager.elapsedMs() / 1000)
      const mm = Math.floor(s / 60).toString().padStart(2, '0')
      const ss = (s % 60).toString().padStart(2, '0')
      this._recordTimeEl.textContent = `${mm}:${ss}`
    }
  }
}

/**
 * Fetch a gzipped text asset. Some servers label `.gz` files with
 * `Content-Encoding: gzip`, in which case the browser has already unpacked the
 * body, so go by the gzip magic bytes rather than the file name.
 */
async function fetchGzipText(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const blob = await res.blob()
  const magic = new Uint8Array(await blob.slice(0, 2).arrayBuffer())
  if (magic[0] !== 0x1f || magic[1] !== 0x8b) return blob.text()
  return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text()
}
