# Nouscope — Algorithm & Signal Processing Guide

This document explains the key algorithms that drive Nouscope: how raw biometric signals (and an optional audio track) are processed into the numbers rendered in the bio-data panel — which is itself the visualization. There is one data view: `AnalysisDisplay` renders a stored session timeline at the scrubber's playhead, so the same panels serve as a live monitor (playhead at the leading edge) and as a post-hoc review surface (playhead anywhere else). Intended for developers (human or AI) modifying the internals.

A second, independent tab — Multi-Track (§12) — reviews several loaded `.jsonl` recordings side by side; it is file-review only (no live EEG) and shares no code, DOM, or CSS with the view described in §1–§11, which remains exactly the original single-session app.

---

## Table of Contents

1. [Audio FFT & Spectral-Flux Novelty](#1-audio-fft--spectral-flux-novelty)
2. [BPM Detection](#2-bpm-detection)
3. [EEG Spectral Band Powers](#3-eeg-spectral-band-powers)
4. [PPG Heart Rate Detection](#4-ppg-heart-rate-detection)
4b. [Beat-Locked Pulse Phase — Harmonic Separation](#4b-beat-locked-pulse-phase--accelerometer-conditioned-harmonic-separation)
5. [IMU Head Pose Estimation](#5-imu-head-pose-estimation)
6. [EEG Spectrogram Display](#6-eeg-spectrogram-display)
7. [EEG–Music Entrainment Index](#6--eegmusic-entrainment-index)
8. [EEG Complexity — Multiscale Entropy](#7--eeg-complexity--multiscale-entropy)
9. [Session Recording — JSONL Export](#8--session-recording--jsonl-export)
10. [The Data View — Timeline Reconstruction & Scrubbing](#9--the-data-view--timeline-reconstruction--scrubbing)
11. [Muse Data Simulator](#10--muse-data-simulator)
12. [Helix View](#11--helix-view)
13. [The Multi-Track Tab — Independent File Review](#12--the-multi-track-tab--independent-file-review)

---

## 1. Audio FFT & Spectral-Flux Novelty

**File:** `src/js/managers/AudioManager.js`

Audio is optional. When a local file is loaded and playing, its only job is to feed the EEG–music entrainment analysis (Section §6). `AudioManager` does no frequency-band extraction — the former `low`/`mid`/`high` bands, per-band gains, and `normalizeValue` have been removed.

Three.js wraps the Web Audio API's `AnalyserNode`. The analyser runs an FFT of size 1024, yielding 512 magnitude bins. Each frame, `collectAudioData()` copies the current bins into `frequencyArray` via `getFrequencyData()` (unsigned bytes, 0–255).

`_sampleNovelty()` then computes a **half-wave rectified spectral flux** from successive FFT frames:

```js
flux = Σ max(0, currentMag[i] - prevMagnitudes[i])   for i = 0..511
```

Each novelty sample is pushed with a timestamp into a ring buffer (`noveltyRing`, `NOVELTY_RING_LEN = 768` ≈ 12.8 s at 60 fps). `EntrainmentManager` resamples this ring to a uniform grid for its audio tempogram; the full derivation is in [Section §6, Stage 1](#6--eegmusic-entrainment-index).

`AudioManager.update()` runs `collectAudioData()` + `_sampleNovelty()` every frame while playing.

### Novelty source: file or live microphone

The novelty curve can be driven by either of two mutually-exclusive sources, selected by `AudioManager.source` (`'buffer'` | `'mic'`):

- **`'buffer'`** — a decoded local file, played (looped) via `THREE.Audio`; magnitudes read from the `THREE.AudioAnalyser` (`getFrequencyData()`).
- **`'mic'`** — live microphone input. `getUserMedia({ audio })` (with `echoCancellation`/`noiseSuppression`/`autoGainControl` disabled so the spectrum is unmodified) feeds a `MediaStreamAudioSourceNode → AnalyserNode`. The analyser is **not** connected to the context destination, so capture is silent (analysis only, no feedback). Magnitudes are read with `getByteFrequencyData()`.

Both paths yield 0–255 byte magnitudes over the same 512 bins, so `_sampleNovelty()` and everything downstream (tempogram, entrainment index) are identical regardless of source. BPM detection is skipped for the live-mic source — there is no finite buffer to analyze, and the entrainment index derives its own tempograms and does not require it.

---

## 2. BPM Detection

**File:** `src/js/managers/BPMManager.js`

BPM is detected once at startup by passing the fully decoded `AudioBuffer` to `web-audio-beat-detector`'s `guess()`. This runs offline (not in real time) and returns a single BPM estimate. Detection falls back to **120 BPM** if `guess()` throws.

The result is stored via `setBPM()` on `bpmValue` and passed to any active recording (`App.recordingManager?.recordMusicTempo(bpm)`). It surfaces in the recording as the `music` record and the `audioBpm` field of the `meta` header line (Section §8). No beat events are dispatched and there is no beat-interval timer — the value exists purely as tempo metadata for offline analysis.

---

## 3. EEG Spectral Band Powers

**File:** `src/js/managers/EEGManager.js`, `_processEEGSample()` / `_computeBandPower()`

### Overview

Band power estimation follows a simplified fBOSC (frequency-specific Bayesian Oscillation-Suppression Criterion) approach (Seymour et al. 2022, *European Journal of Neuroscience*). The key improvement over a plain DFT is **aperiodic (1/f) background normalization**: each band's power is divided by the expected power under the fitted aperiodic model before the final relative normalization. This means a genuinely elevated oscillation (e.g. a strong alpha peak) contributes proportionally more than a band that simply happens to sit at a lower frequency in the 1/f slope.

### Stage 1 — Per-channel buffer management

muse-js delivers EEG samples via `zipSamples()`, synchronizing the four electrode channels (TP9, AF7, AF8, TP10) into aligned packets. Each channel is maintained in its own rolling 256-sample analysis buffer (`_chBuffers[4]`). NaN samples are replaced with 0. Spectral analysis is triggered every 128 new samples (~0.5 s at 256 Hz), giving 50% overlap between consecutive windows.

### Stage 2 — Per-channel spectral estimation

Band power is estimated differently for delta vs. all higher bands:

**Delta (1–4 Hz) — sparse Hann-windowed DFT:**
```
w[n] = 0.5 - 0.5·cos(2π·n / (N-1))          (Hann window)
DFT power at bin k = |Σ signal[n]·w[n]·e^(-j·2π·k·n/N)|²
delta = DFT[1] + DFT[2] + DFT[3]             (bins 1, 2, 3 Hz)
```
Twiddle factors (`w[n]·cos(…)`, `w[n]·sin(…)`) are precomputed at construction time, so the hot-path only performs multiply-accumulate operations.

**Theta, Alpha, Beta, Gamma — Morlet wavelet instantaneous power:**

The Morlet wavelet at frequency `f` (following BOSC_tf.m):
```
σ = τ / (2π·f)                    (temporal std dev; τ = wavenumber)
A = 1 / sqrt(σ·√π)                (amplitude normalization)
ψ(t) = A · exp(-t²/2σ²) · exp(i·2π·f·t)
```
Window: ±3σ samples (truncated from the ±3.6σ used in BOSC_tf to keep kernels within the 256-sample buffer). Theta uses a reduced wavenumber (τ=4 instead of 6) to keep the kernel short enough for a useful number of valid samples; the broader spectral smearing is acceptable for the wide 4–8 Hz band.

| Band  | τ  | Center freq | σ (s) | Kernel half-width (samples) | Valid samples |
|-------|----|-------------|-------|-----------------------------|---------------|
| theta | 4  | 6 Hz        | 0.106 | 82                          | 92            |
| alpha | 6  | 10 Hz       | 0.095 | 74                          | 108           |
| beta  | 6  | 20 Hz       | 0.048 | 37                          | 182           |
| gamma | 6  | 40 Hz       | 0.024 | 19                          | 218           |

Power is computed as the mean `|W(t)|²` over all valid (edge-free) samples in the window:
```
power_band = mean( re(t)² + im(t)² )   for t ∈ [halfWin … N-1-halfWin]
```

### Stage 3 — Quality-weighted channel aggregation

Each channel is assigned a weight based on its signal quality (updated ~4× per second):

| Quality | RMS (µV) | Base weight |
|---------|----------|-------------|
| good    | < 50     | 1.0         |
| marginal | 50–100  | `marginalChannelWeight` (default 0.5) |
| poor    | > 100    | 0.0         |

Up to 2 channels may be **dropped** (excluded entirely) based on `badChannelThreshold`:
- `'poor'` (default): only channels rated 'poor' are drop candidates
- `'marginal'`: channels rated 'poor' or 'marginal' are candidates

The worst-rated candidates are dropped first; at least 2 channels are always retained. Remaining channels are averaged using the quality weights, normalised to sum 1.

### Stage 4 — Aperiodic background model (BOSC_bgfit style)

Every `APERIODIC_UPDATE_INTERVAL = 10` windows (~5 s), the background model is refit from the quality-weighted average wavelet powers at 6, 10, 20, 40 Hz. A log-log OLS regression gives:

```
log₁₀(P_expected) = a + b · log₁₀(f)
```

The **first** refit uses instant adoption (`smooth = 1.0`) so the model immediately matches the actual signal scale rather than slowly converging from the dummy prior. Subsequent refits use EMA smoothing (`AP_SMOOTH = 0.3`) for stability. The initial model is `{a: 0, b: -1.5}` (generic 1/f^1.5 prior).

### Stage 5 — Aperiodic normalization → relative output

Each band's power is divided by the expected aperiodic power at its representative frequency. Only the bands in `EEGManager.normalizeBands` participate in the normalisation sum; bands outside the set are zeroed out:

```
norm_band = raw_band / 10^(a + b · log₁₀(f_center))   [for active bands only]
norm_band = 0                                            [for inactive bands]

Representative frequencies: delta→2 Hz, theta→6, alpha→10, beta→20, gamma→40
```

`normalizeBands` is a fixed `Set` on `EEGManager`, defaulting to `{theta, alpha, beta, gamma}`. **Delta is excluded by default** because its large, movement-prone power would otherwise swamp the higher bands and consume a disproportionate share of the normalised total. Edit this set to change which bands appear in the EEG Bands panel.

If the active bands sum to zero (e.g. before any real signal), the output falls back to an equal-weight split across the active bands so it stays meaningful.

This preserves sustained brain-state information: a genuinely elevated oscillation (e.g. strong alpha during eyes-closed) receives a proportionally larger share after 1/f correction, and this persists for as long as the state holds — there is no adaptive baseline that would suppress sustained changes back to zero.

Before the model has converged (`AP_MIN_REFITS = 3` refits, ≈ 15 s), `bandPower` is held at zero to suppress spurious EEG influence during warm-up.

### Stage 6 — Temporal smoothing

Two layers of smoothing prevent the discrete ~2 Hz analysis windows from producing staircase jumps in the EEG Bands panel:

1. **Source EMA** (`EEGManager`): After aperiodic normalization, each band is EMA-smoothed in place before storing to `bandPower`:
   ```
   bandPower[band] += BAND_SMOOTH * (result[band] - bandPower[band])
   ```
   `BAND_SMOOTH = 0.35` at ~2 Hz update rate gives a ~1.5 s settling time, matching the perceptual timescale of EEG state changes.

2. **Display lerp** (`BioDataDisplay`): The band power plot maintains `_bandSmoothed[5]` and lerps toward `bandPower` each frame:
   ```
   _bandSmoothed[i] += BAND_LERP * (target[i] - _bandSmoothed[i])
   ```
   `BAND_LERP = 0.08` at 60 fps gives ~0.5 s to 90%, producing smooth curves in the EEG Bands panel instead of staircase jumps.

The two layers compose: the source EMA prevents wild jumps in the target, while the per-frame display lerp smoothly tracks that target at display refresh rate.

---

## 4. PPG Heart Rate Detection

**File:** `src/js/managers/EEGManager.js`, `_processPPGSample()` / `_runMSPTD()` / `update()`

The Muse's infrared PPG sensor (channel 1) streams raw photodiode counts at 64 Hz. The pipeline converts these into a heart rate in BPM and a smooth 0–1 pulse oscillator using the **MSPTDfast v2** algorithm (port of `msptdpcref_beat_detector.m`).

### Stage 1 — IIR bandpass filter

Two cascaded first-order IIR filters isolate the cardiac band (30–210 BPM = 0.5–3.5 Hz):

**High-pass at 0.5 Hz** — removes slow DC drift and baseline wander:
```
α_HP = 1 / (1 + 2π·0.5/64) ≈ 0.953
hp[n] = α_HP · (hp[n-1] + raw[n] - raw[n-1])
```

**Low-pass at 3.5 Hz** — removes high-frequency motion artifacts:
```
α_LP = (2π·3.5/64) / (1 + 2π·3.5/64) ≈ 0.255
lp[n] = (1 - α_LP) · lp[n-1] + α_LP · hp[n]
```

Filtered samples accumulate in a rolling 6-second ring buffer (384 samples at 64 Hz). The MSPTDfast batch detector is re-run every `PPG_RUN_STEP = 64` new samples (~1 s).

### Stage 2 — MSPTDfast v2 batch peak detection

When triggered, the full 6-second buffer is processed in a batch:

**Downsample** — the buffer is decimated by `DS_FACTOR = 3` to ~21 Hz before scalogram analysis. The bandpass already prevents aliasing.

**Detrend** — a best-fit linear trend is subtracted from the downsampled signal (mirrors MATLAB `detrend`), removing any residual DC offset.

**Multi-scale Local Maxima Scalogram (LMS)** — for each scale `k = 1…λ_max`, a binary matrix `mMax[k][i]` is set to 1 if sample `i` is a local maximum at scale `k` (i.e. `x[i] > x[i-k]` and `x[i] > x[i+k]`). The maximum scale is capped to plausible heart rates (≥ `HR_MIN/60` Hz), excluding physiologically impossible slow periods.

**Optimal scale λ** — the scale with the highest row-sum (most detections) is selected as `λ_max`. This is the scale that best matches the dominant periodicity in the signal.

**Peak intersection** — columns where all rows `0…λ_max` agree (every scale marks a local maximum) are declared peaks. This intersection step is the key insight of MSPTD: only true cardiac peaks survive consistently across all scales, while noise peaks appear only at one or a few scales.

**Refine to original resolution** — each downsampled peak index is mapped back to the 64 Hz buffer (multiply by `DS_FACTOR`), then a local search within ±`REFINE_TOL = 4` samples finds the true maximum. A 300 ms refractory period (19 samples) is then enforced to eliminate duplicates.

### Stage 3 — IBI → heart rate

IBIs are computed from all consecutive peak pairs in the 6-second window:
```
IBI = (peaks[i] - peaks[i-1]) / 64
```

Only IBIs corresponding to 30–200 BPM are kept. The **median** IBI across all valid pairs is used (not the mean) for robustness against outliers:
```
heartRate = round(60 / median(ibis))
```

The median must average the two middle values on an **even-length** list. A 6 s
window usually yields an even number of IBIs, and an earlier version took
`sorted[n/2]` — the upper middle — which biases IBI up and the reported BPM down
by ~1 bpm at rest, more as beat-to-beat variability grows.

> **Known limitation — motion artifact.** MSPTD locks onto the *dominant*
> periodicity in the window, and the first-order 0.5–3.5 Hz bandpass barely
> discriminates within its own passband (gain ratio 1.3 Hz : 0.8 Hz is only
> **1.04**). So a body-sway or gait artifact around 0.8 Hz that exceeds roughly
> 2× the pulse amplitude captures the estimate, and the reported rate collapses
> toward the artifact rate (~48 bpm) regardless of the true HR. Verified against
> synthetic PPG at known rates: clean signal is exact from 42–140 bpm; with a
> 0.8 Hz artifact at 2× pulse amplitude, every rate from 55–110 bpm reports
> 45–53 bpm. An independent `scipy.find_peaks` detector fails identically, so
> this is the **filter**, not the peak detector. Sharpening to a 2nd-order
> Butterworth 0.7–3.5 Hz roughly doubles the tolerable artifact amplitude but
> does not fix the strong-motion case; a real fix needs accelerometer-referenced
> adaptive filtering (the IMU is already subscribed) or an explicit
> motion-gated reject. §4b's `PulseTracker` is exactly that fix for the
> *stored* stream (the helix's pulse): its joint fit with lagged accelerometer
> regressors keeps the fundamental on the true rate through the same 0.8 Hz /
> 2.5× artifact (synthetic check: 0.19 rad mean phase error with the
> accelerometer vs 1.4 rad and a collapse to 0.8 Hz without it). The live
> `heartRate` readout still comes from MSPTD.

### Stage 4 — Heartbeat oscillator

`EEGManager.update(now)` is called every animation frame. It advances a phase variable at the current heart rate frequency:
```
heartPhase += (heartRate / 60) · 2π · dt
s = (sin(heartPhase) + 1) / 2          // 0–1 sine
heartPulse = s³                         // cubing sharpens the systolic peak
```

The cube transform produces a waveform that spikes sharply (simulating the fast systolic peak) and decays slowly (diastolic phase), matching the physiological shape of a PPG waveform.

This oscillator free-runs at the last detected *rate*; it is never re-aligned
to the beats themselves, so its phase drifts off the real pulse between
detections. It is used only for the live `heartPulse` field. The helix view's
pulse comes from §4b instead, which locks phase to the observed cycles.

---

## 4b. Beat-Locked Pulse Phase — Accelerometer-Conditioned Harmonic Separation

**File:** `src/js/managers/PulseTracker.js` — owned by `SessionStore`, exposed
as `SessionStore.pulseAt(t) → { phase, hz, w } | null`. Consumer: §11 Stage 5.

A closed-form, training-free take on *Physically-Constrained Harmonic
Separation* (PCHS — Fraihi, Karrakchou & Ghogho, arXiv:2606.30156, 2026),
which formulates HR estimation from wrist PPG as analysis-by-synthesis: the
signal is explained by a physics-guided harmonic generator (fundamental f₀
with K harmonics) plus a motion residual, with the accelerometer *conditioning*
the artifact separation rather than regressing vital signs, and a per-window
reliability weight. The paper learns its conditioning with a three-stream CNN
+ FiLM and its residual with a convolutional head; here both are replaced by a
linear ridge regression on lagged accelerometer channels, fitted **jointly**
with the harmonics by weighted least squares. That keeps a whole window's fit
at ~2 ms of plain JS, needs no model, and preserves the properties that
matter for a visual pulse: the cardiac component is forced into the physical
band, the motion model can only explain what the accelerometer predicts, and
the two are orthogonalized by the joint solve (the paper's `L_orth`).

What it outputs is a **phase**, not a rate: `phase` is the cardiac phase at
`t` with `0 ≡ systolic peak` (cumulative within the local spline segment, so
callers wrap it), `hz` the instantaneous rate, `w ∈ [0, 1]` the fit
reliability. Everything is a pure function of the stored `ppg`/`accel`
streams at absolute times — scrub-correct at ● LIVE, dragged back, and on
loaded `.jsonl` files — and per-slot results are cached lazily, so seeking
anywhere costs at most a handful of fits.

### Stage 1 — Window and preprocessing

Fits live on a `HOP_S = 1` s grid; slot `i` fits the window ending at
`t_i = i·HOP_S`, `WIN_S = 8` s long (shorter down to `MIN_WIN_S = 4` s at the
session start; nothing before 4 s). A slot is computed only once the PPG grid
holds one packet past `t_i`, so it is never cached against a half-arrived
tail. The PPG (raw infrared, 64 Hz) is decimated 2:1 to `FIT_FS = 32` Hz
(pair averages; a pair with a NaN is missing). More than `MAX_NAN_FRAC = 25 %`
missing → the slot is invalid (`w = 0`). Otherwise:

```
x  ← forward-fill NaNs
x  ← x − movingAverage(x, ±BASELINE_HALF = 24 samples ≈ ±0.75 s)   // baseline b(t): drift + respiration
w_n = missing ? 0 : RAMP_W0 + (1 − RAMP_W0)·n/(N−1)                // RAMP_W0 = 0.25: recent cycles dominate
x  ← x / weightedRMS(x)                                             // unit variance, as in the paper
```

Every column of the regression below (and `x`) is multiplied by `√w_n`, so
the normal equations solve a weighted LS. The ramp matters because the phase
is read out at the window's *end*: a rate drifting across the window biases
an end-phase far less when the last few cycles carry most of the weight.

### Stage 2 — Motion regressors (the accelerometer conditioning)

The 52 Hz accelerometer is linearly resampled onto the fit grid; channels
`x, y, z` and the rotation-invariant magnitude `|a|` (`ACC_CHANNELS = 4`)
are each baseline-removed like `x` and scaled to unit RMS, then lagged by
`ACC_LAGS = {−4, −2, 0, +2, +4}` samples (±125 ms, edge-clamped) → `M = 20`
regressors `G` (N×M). Fewer than `MIN_ACC_FRAC = 75 %` valid accel samples
(or no accel stream) → `M = 0` and the fit runs on the harmonic model alone.
A ridge `RIDGE·N = 0.02·N` on the `G` block keeps the system well posed
(lags of one axis are highly collinear).

### Stage 3 — Harmonic model and f₀ search (analysis-by-synthesis)

The cardiac component is `K = 3` harmonics with free amplitude and phase:

```
h(n) = Σ_{k=1..K}  a_k cos(k·θ_n) + b_k sin(k·θ_n),   θ_n = 2π·f₀·τ_n,  τ_n = (2n + 0.5)/64 s
```

(the paper's `A_k/k · sin(kθ)` with a shared phase is relaxed to per-harmonic
phases — real PPG harmonics are not phase-aligned; the *frequencies* stay
locked to integer multiples of f₀, which is the physical constraint that
matters). `f₀ ∈ [F_MIN, F_MAX] = [0.5, 3.0]` Hz (30–180 bpm).

**Stage A — search.** The motion model is projected out once
(`x_r = x − G·(GᵀG + λI)⁻¹Gᵀx`), then for every candidate f₀ on a
`F_COARSE = 0.02` Hz grid the six harmonic columns `H(f₀)` are fitted to `x_r`
(a 6×6 solve; columns are generated by a rotation recurrence, no per-sample
trig) and the weighted residual energy `E(f₀) = |x_r|² − βᵀHᵀx_r` recorded;
the minimum is refined on a `F_FINE = 0.002` Hz grid over `±F_FINE_SPAN =
0.03` Hz. The harmonic structure disambiguates octaves by itself: a
candidate at f₀/2 captures only the true fundamental, one at 2f₀ only the
second harmonic, so the true f₀ has the lowest residual whenever any harmonic
energy exists.

**Stage B — joint solve.** At the chosen f₀, `[H | G]` (6 + M columns) is
fitted to `x` in one system, ridge on the `G` block only. The final
amplitudes, phase and reliability all come from this joint fit — this is
where the separation is orthogonal rather than sequential (motion regressors
cannot keep cardiac energy the harmonics explain better, and vice versa).

### Stage 4 — Reliability

With `P_h = |Hβ_H|²`, `P_g = |Gβ_G|²`, `P_r = |x − Hβ_H − Gβ_G|²`:

```
w = P_h / (P_h + P_r + MOTION_PENALTY·P_g),   MOTION_PENALTY = 0.3
```

— the cardiac model's share of the window, with the power the accelerometer
had to explain counting partly against it (a window that needed a large
motion model is one whose cardiac phase is less certain). Clean simulated
PPG scores ≈ 0.9; a 2.5× 0.8 Hz sway artifact ≈ 0.35–0.45; the paper's
learned log-variance head plays the same role.

### Stage 5 — Systolic phase readout

**End-phase refinement.** f₀ is a whole-window estimate, but the phase is
needed at the window's *end*, and a rate drifting across the window
(respiratory sinus arrhythmia) makes a single-f₀ fit lag there. So with the
joint fit's motion part removed (`x − Gβ_G`), the harmonic amplitudes/phases
are re-fitted at the same f₀ over only the last `PHASE_WIN_S = 3` s (a 6×6
solve); the read-out below uses those coefficients, so it follows the most
recent cycles. (In-app check against the simulator, whose rate swings ±4 bpm
with a 20 s period: worst-case error at true peaks 0.8 → 0.6 rad.)

The synthesized cycle `y(φ) = PPG_SIGN · Σ_k a_k cos kφ + b_k sin kφ` is
scanned over 128 points for its maximum `φ*` (`PPG_SIGN = +1`: raw infrared
rises at systole, the same peak convention §4's MSPTD detects on). The slot's
phase is the model phase at the window end relative to that peak:

```
phase_i = wrap2π( 2π·f₀·(t_i − t_start) − φ* )
```

so `phase ≡ 0 (mod 2π)` exactly at systolic peaks.

### Stage 6 — Soft lock and inter-slot spline

A slot with `w ≥ W_ANCHOR = 0.5` is an **anchor**: its own fitted phase and
rate stand. A weaker slot starts from the last anchor within `LOOKBACK = 6`
slots integrated forward at the anchor's rate, and moves toward its own fit
by `gain = smoothstep(W_FLOOR = 0.2, W_ANCHOR, w)`:

```
held   = wrap2π( phase_r + 2π·f₀_r·(t_i − t_r) )
phase  = wrap2π( held + gain · wrapπ(phase_i − held) )
hz     = f₀_r + gain·(f₀_i − f₀_r)
```

— a confidence-weighted phase-locked loop. An artifact stretch holds its
course instead of jumping, and the hand-back to clean fits is gradual; a
hard threshold would flip between two disagreeing phase bases as `w` wavers
around it (which is what it did before the soft lock: 1.4 rad live-edge
corrections vs 0.5 rad after). With no anchor in reach the slot's own values
are used as they are (an invalid slot gives `w = 0`), and amplitude is gated
on `w` downstream.

Between slots `i` and `i+1` the phase is a cubic Hermite spline: end values
are the two slot phases, `phase_{i+1}` unwrapped to the 2π multiple nearest
the rate prediction `phase_i + π·(hz_i + hz_{i+1})·HOP_S`; end slopes are
`2π·hz_i`, `2π·hz_{i+1}`. `hz` and `w` interpolate linearly. This is C¹
smooth everywhere and locked to the observed beats — versus §4's oscillator,
which is only ever rate-correct. At the live edge (slot `i+1` not yet
computable — the newest fit trails the cursor by up to `EDGE_LOOKBACK = 3`
slots) the phase is extrapolated from slot `i` at its rate; when the next fit
lands, the spline replaces the extrapolation, a correction the helix absorbs
(§11 Stage 5).

Synthetic check (HR ramping 60→78 bpm with respiratory sinus arrhythmia,
20 s of 0.8 Hz sway at 2.5× pulse amplitude coupled into the PPG): mean
|phase error| at true peaks 0.20 rad clean / 0.19 rad in motion (1.38 rad in
motion with the accelerometer withheld — the fundamental then locks to the
0.8 Hz sway, §4's known failure); max spline rate deviation 0.12 Hz; ~1.7 ms
per fit.

### Constants

| Constant | Value | Role |
|---|---|---|
| `HOP_S` / `WIN_S` / `MIN_WIN_S` | 1 / 8 / 4 s | Fit grid, window, shortest start-up window |
| `FIT_FS` | 32 Hz | PPG analysis rate (2:1 decimation) |
| `F_MIN` / `F_MAX` | 0.5 / 3.0 Hz | Physical band for f₀ |
| `F_COARSE` / `F_FINE` / `F_FINE_SPAN` | 0.02 / 0.002 / ±0.03 Hz | Two-stage f₀ grid |
| `K` | 3 | Harmonics |
| `BASELINE_HALF` | 24 samples | ±0.75 s moving-average baseline |
| `ACC_LAGS` / `ACC_CHANNELS` | {−4,−2,0,2,4} / 4 | Motion regressors: 5 lags × (x, y, z, \|a\|) |
| `RIDGE` | 0.02·N | Ridge on the motion block |
| `RAMP_W0` | 0.25 | Row weight at window start |
| `PHASE_WIN_S` | 3 s | End-phase refinement span (f₀ fixed) |
| `MAX_NAN_FRAC` / `MIN_ACC_FRAC` | 0.25 / 0.75 | Coverage gates |
| `MOTION_PENALTY` | 0.3 | Motion power counted against reliability |
| `W_ANCHOR` / `W_FLOOR` | 0.5 / 0.2 | Soft-lock anchor threshold and correction-gain floor |
| `LOOKBACK` / `EDGE_LOOKBACK` | 6 / 3 slots | Anchor search; live-edge lag tolerance |
| `PPG_SIGN` | +1 | Systole = raw-infrared maximum |

### Deviations from the paper

Kept: harmonic generator with bounded f₀ and K = 3; 8 s windows; accelerometer
as artifact conditioner (not a vitals regressor); joint/orthogonal separation;
reliability-weighted readout. Replaced: the learned CNN/FiLM conditioning and
residual head → linear lagged-accelerometer regression; the correlation +
multi-resolution STFT loss → weighted least squares; the temporal
total-variation prior on f₀ → the soft lock across slots (per-slot fits are
kept order-independent so any slot can be computed in isolation, which is
what makes lazy per-slot caching and scrub-correctness possible). Not
implemented: respiratory-rate readout; the time-varying `f₀(t)`, `g(t)` within
a window (the ramp weighting stands in for it at the readout point).

### Graceful degradation

No PPG → `pulseAt` null; PPG but no accel → harmonic model only (the §4
artifact limitation returns, but reliability still drops on artifacts);
gaps → missing rows carry zero weight, >25 % missing invalidates the slot
(`w = 0`, phase held from the last anchor); first 4 s of a session → null.

### References

- Fraihi N., Karrakchou O., Ghogho M. (2026). *Physically-Constrained Harmonic
  Separation for Robust Heart and Respiratory Rate Estimation from Wrist
  Photoplethysmography.* arXiv:2606.30156.
- Reiss A. et al. (2019). *Deep PPG: Large-Scale Heart Rate Estimation with
  Convolutional Neural Networks* (PPG-DaLiA), Sensors 19(14).

---

## 5. IMU Head Pose Estimation

**File:** `src/js/managers/EEGManager.js`, `_processAccel()`

The Muse accelerometer delivers packets of 3 samples at ~52 Hz. Each packet is first averaged across its samples, then fed into an **exponential moving average** (EMA) with α=0.08:

```
smooth[n] = (1 - 0.08) · smooth[n-1] + 0.08 · raw[n]
```

The low α value (0.08) means the filter has a long time constant (~12 sample periods ≈ 0.23 s), passing only slow deliberate head movements and rejecting vibration and transient jerk.

Angles are derived from the gravity vector using standard tilt equations:
```
pitch = atan2(-ax, √(ay² + az²))   // forward/backward nod (rotation around X)
roll  = atan2(ay, az)               // left/right side tilt (rotation around Z)
```

Both are in radians. At rest (headset upright), pitch ≈ 0 and roll ≈ 0. The initial EMA state is `{ x:0, y:0, z:1 }` (gravity pointing down), so the filter converges to actual orientation within a second or two of connection.

---

## 6. EEG Spectrogram Display

**Files:** `src/js/managers/EEGManager.js` (`_computeSpectrum()`, `_computeSpectrumLo()`), `src/js/ui/BioDataDisplay.js` (`_updateSpectrum()`, `_updateSpectrumLo()`)

### Overview

A scrolling time–frequency heatmap of EEG power, computed alongside the band power pipeline (Section 3). Each column represents one 256-sample analysis window (~0.5 s at 256 Hz, 50% overlap), covering 1–50 Hz at 1 Hz resolution. The display uses a viridis colormap on log₁₀-scaled power with auto-ranging. A second hi-resolution panel covers 0.5–8.0 Hz at 0.1 Hz resolution (using a separate 2560-sample / 10 s window) to reveal sub-Hz beat entrainment and delta/theta dynamics.

### Stage 1 — Hann-windowed DFT (bins 1–50)

The same precomputed Hann-weighted twiddle factors used for delta band power (Section 3, Stage 2) are extended to cover all 50 bins:

```
w[n] = 0.5 - 0.5·cos(2π·n / (N-1))          (Hann window, N=256)
power[k] = |Σ sig[n]·w[n]·e^(-j·2π·k·n/N)|²   for k = 1…50
```

Twiddle factors (`w[n]·cos(…)`, `w[n]·sin(…)`) for all 50 bins are precomputed at construction time alongside the wavelet kernels, so the hot-path performs only multiply-accumulate operations.

### Stage 2 — Quality-weighted channel average

Per-bin power is averaged across EEG channels using the same quality weights as band power (Section 3, Stage 3). Dropped channels (weight = 0) are skipped entirely.

### Stage 3 — Log power & display buffer

Power values are stored as `log₁₀(power + 1e-10)` in a rolling buffer of `Float32Array(50)` columns (up to 280 columns ≈ 140 s of history). A monotonic `spectrumSampleCount` counter enables the same read-index pattern used by the other display buffers.

The hi-res low-frequency spectrogram uses a separate 2560-sample (10 s) per-channel rolling buffer and its own set of 76 Hann-weighted DFT twiddle factors (0.5–8.0 Hz at 0.1 Hz steps). It stores `Float32Array(76)` columns in `_specLoDisplay` with its own `spectrumLoSampleCount` counter. Quality-weighted averaging applies. ~1.2 MB of precomputed kernels (76 bins × 2560 samples × 2 components × 4 bytes).

### Stage 4 — Heatmap rendering (AnalysisDisplay)

The columns produced above are not drawn as they arrive. Each frame `App._tapLiveColumns()` copies newly-available columns out of `_specDisplay`/`_specLoDisplay` into `SessionStore` (timestamped, and spread across the interval since the previous tap so a burst of catch-up columns doesn't collapse onto one pixel), and `AnalysisDisplay` blits the columns falling inside the panel's window. Rendering is therefore identical whether the columns came from the live pipeline or were recomputed from a loaded file's EEG (see §9). Both panels are plain 2D `<canvas>` (not WebGL):

1. **Auto-scale:** the shared `specColumnsScale` policy — floor = 5th percentile, ceiling = 90th percentile of the values visible in the window, so a single artifact column can't blow the range out the way a raw min/max would. EEG values are additionally clamped to `SPEC_LOG_CAP = 8.2` (≈ 200 µV amplitude, derived from Hann-DFT power ≈ A² × N²/16) to prevent headset-removal or other implausible transients from anchoring the scale. Minimum dynamic range of 2 decades.
2. **Blit:** the whole window is painted into a single `ImageData` — one stored column per output pixel, nearest in time — and blitted once, using the viridis colormap LUT (256 entries, piecewise-linear from 9 key stops). Frequency axis labels are HTML elements alongside each canvas.
3. **Empty stretches stay black:** a column is only painted at a pixel within `SPEC_NEAREST_TOLERANCE` (1.5) column-spacings of that pixel's time, so a window reaching back before the session began doesn't smear its oldest column across the gap.

**Full spectrogram** (`#an-spec-canvas`, 280×86 native px): bins 8–50 Hz (43 bins), 2 px/bin vertically. Sourced from `_specDisplay` (256-sample DFT, 1 Hz resolution). Axis labels: 50, 8 Hz.

**Delta/theta zoom** (`#an-spec-lo-canvas`, 280×76 native px): 0.5–8.0 Hz at 0.1 Hz resolution (76 bins), 1 px/bin vertically. Sourced from a dedicated `_specLoDisplay` buffer computed from a 2560-sample (10 s) Hann-windowed DFT with precomputed twiddle factors for 76 fractional-Hz bins. First column appears after 10 s of data accumulation. Separate auto-scaling to maximise contrast for sub-Hz beat entrainment dynamics. Axis labels: 8, 4, 0.5 Hz.

The `image-rendering: pixelated` CSS property ensures bins render with sharp edges when CSS-scaled.

### Viridis colormap

The colormap is a 256-entry RGB lookup table precomputed at module load from 9 piecewise-linear stops approximating matplotlib's viridis:

| Normalized value | Color |
|-----------------|-------|
| 0.0 | dark purple (68, 1, 84) |
| 0.25 | blue (59, 82, 139) |
| 0.5 | teal (33, 145, 140) |
| 0.75 | green (122, 209, 81) |
| 1.0 | yellow (253, 231, 37) |

Low power → purple/blue, high power → green/yellow.

### Future: Multitaper spectral estimation

The current implementation uses a single Hann window, which provides ~-31 dB sidelobe suppression — adequate for a visualization panel. For lower-variance estimates suitable for research-grade analysis, a **multitaper** approach using Discrete Prolate Spheroidal Sequences (DPSS / Slepian tapers) could replace the Hann window:

1. **Pre-generate DPSS tapers** in Python using `scipy.signal.windows.dpss(N=256, NW=3)` and export as a JSON array (JavaScript lacks a native DPSS generator).
2. **Compute K individual spectra** by multiplying the signal by each of the `K = 2·NW - 1 = 5` tapers, then taking the DFT of each.
3. **Average the K power spectra** to produce the final multitaper estimate.

The rendering pipeline (Stages 4–5) would remain unchanged — only the spectral estimation (Stages 1–2) would be swapped. The main tradeoff is shipping a ~30 KB JSON taper file and `K×` more DFT computation per window (5× at NW=3), which is still negligible at the 2 Hz update rate.

Reference: Thomson, D. J. (1982). "Spectrum estimation and harmonic analysis." *Proceedings of the IEEE*, 70(9), 1055–1096.

---

## §6 — EEG–Music Entrainment Index

Measures how strongly the listener's neural rhythms mirror the music's beat structure, following the methodologies of Nozaradan et al. (2012) and Stober et al. (2016).

**Files:** `src/js/managers/EntrainmentManager.js`, `src/js/managers/AudioManager.js` (novelty curve)

### Stage 1: Audio Spectral-Flux Novelty Curve

Each render frame (~60 Hz), compute the **half-wave rectified spectral flux** from the AudioAnalyser's FFT magnitude data:

```
flux = Σ max(0, currentMag[i] - prevMag[i])   for i = 0..511
```

- Uses the existing 1024-point FFT (512 magnitude bins, 0–255 uint8)
- Captures note onsets and rhythmic events more clearly than raw amplitude
- Stored with timestamp in a ring buffer (768 entries ≈ 12.8 s at 60 fps)

Reference: Grosche & Müller (2011). "Extracting predominant local pulse information from music recordings." *IEEE TASLP*.

### Stage 2: Audio Tempogram

At ~2 Hz update rate:

1. **Resample** the variable-rate novelty ring buffer to a uniform 64 Hz grid via linear interpolation
2. **Hann-windowed DFT** over an 8-second window (512 samples) at 0.5–5.0 Hz in 0.1 Hz steps (46 bins)
3. Output: **power spectrum** (re² + im²) per bin — the audio tempogram

| Constant | Value | Rationale |
|---|---|---|
| `NOVELTY_FS` | 64 Hz | Resample grid; Nyquist well above 5 Hz ceiling |
| `TEMPO_WIN_SAMP` | 512 | 8 s × 64 Hz (Stober §4.1 tempo window) |
| `RHYTHM_MIN_HZ` | 0.5 | 30 BPM — lower musical tempo bound |
| `RHYTHM_MAX_HZ` | 5.0 | 300 BPM — upper musical tempo bound |
| `RHYTHM_STEP_HZ` | 0.1 | 6 BPM resolution at ~60 BPM |
| `RHYTHM_NUM_BINS` | 46 | `(5.0 − 0.5) / 0.1 + 1` |

DFT kernels (46 pairs of Hann-weighted cosine/sine arrays, length 512) are precomputed at construction.

### Stage 3: EEG Novelty Curve and Tempogram

Following Stober et al. (2016) §3.2:

1. **Channel aggregation**: quality-weighted average of the 4 Muse EEG channels (weights: good=1.0, marginal=0.5, poor=0.0), using the most recent 2048 samples (8 s at 256 Hz) from `EEGManager._chBuffersLong`
2. **Mean subtraction**: subtract a centered 0.5 s (128-sample) moving average to attenuate drift and center the signal around zero. Computed via prefix sum for O(N) efficiency.
3. **Hann-windowed DFT** at the same 46 frequency bins (0.5–5.0 Hz), using separate precomputed kernels of length 2048

| Constant | Value | Rationale |
|---|---|---|
| `EEG_AVG_WIN` | 128 | 0.5 s moving-average window at 256 Hz (Stober §3.2) |
| `EEG_TEMPO_BUF` | 2048 | 8 s at 256 Hz |

EEG kernels (46 pairs, length 2048) precomputed at construction (~752 KB).

### Stage 4: Entrainment Index

Inspired by Nozaradan et al. (2012) — tests whether beat-related frequencies are **selectively enhanced** in the EEG tempogram relative to non-beat frequencies:

1. **Z-score normalize** both tempograms independently: `z[i] = (x[i] − μ) / σ`
2. **Identify beat peaks** in audio: bins where `audioZ[i] > 0.5` (z-score threshold)
3. **Compute contrast**: `mean(eegZ[beatPeaks]) − mean(eegZ[nonPeaks])`
4. **Sigmoid mapping**: `sigmoid = 1 / (1 + exp(−2.0 × contrast))`
5. **Rescale to [0, 1]**: `index = max(0, 2 × (sigmoid − 0.5))` — maps no-entrainment (contrast ≤ 0) to 0

| Constant | Value | Rationale |
|---|---|---|
| `PEAK_Z_THRESH` | 0.5 | z-score threshold for beat frequency identification |
| `SIGMOID_K` | 2.0 | Sigmoid steepness |
| `ENTRAIN_EMA` | 0.15 | Output EMA smoothing (~3 s settling at 2 Hz) |

### Stage 5: Integration and Display

- **Output**: the smoothed index is exposed as `entrainment` and logged to the `entrain` JSONL record (Section §8)
- **Audio tempogram heatmap**: scrolling viridis heatmap in `#spec-audio-canvas` (46 bins × 1 px/bin, same auto-scaling as EEG spectrograms)
- **Entrainment meter**: horizontal bar in bio-panel showing percentage fill

### Graceful Degradation

- Audio only (no EEG): audio tempogram displays, entrainment stays 0
- EEG only (no audio): EEG tempogram computed, entrainment stays 0
- Both missing: all outputs zero/null
- Track swap or EEG disconnect: entrainment decays to 0 via EMA

### References

- Nozaradan, S., Peretz, I., & Mouraux, A. (2012). Selective neuronal entrainment to the beat and meter embedded in a musical rhythm. *J. Neurosci.*, 32(49), 17572–17581.
- Stober, S., Prätzlich, T., & Müller, M. (2016). Brain beats: Tempo extraction from EEG data. *Proc. ISMIR*, 276–282.
- Grosche, P. & Müller, M. (2011). Extracting predominant local pulse information from music recordings. *IEEE TASLP*, 19(6), 1688–1701.

---

## §7 — EEG Complexity — Multiscale Entropy

**File:** `src/js/managers/ComplexityManager.js`

Multiscale entropy (MSE) characterises the complexity of a time series by
computing Sample Entropy (SampEn) at multiple temporal scales after
coarse-graining. A flat, low curve indicates a highly regular signal (e.g.
seizure activity, deep anesthesia); a curve that rises with scale indicates
rich cross-scale temporal structure — so-called "healthy" complexity.

### Stage 1 — Quality-weighted channel aggregation

- Source: `EEGManager._chBuffersLong` (2560-sample = 10 s per-channel buffers)
- Window: last **`WIN_SAMPLES = 2048`** samples (8 s at 256 Hz)
- Weights: `good=1.0`, `marginal=0.5`, `poor=0.0` (same convention as EntrainmentManager)
- Output: `Float32Array(2048)` of the weighted channel average

### Stage 2 — Tolerance r from full-signal σ

- `r = TOL_COEF · σ` with `TOL_COEF = 0.15` (Richman & Moorman, 2000 default)
- `σ` computed once on the aggregated window; r is **not** recomputed per scale
  so values at different scales remain on a common axis

### Stage 3 — Coarse-graining at τ ∈ SCALES

For each scale τ ∈ `SCALES = [1, 3, 5, 7, 9]`:

```
y[j] = (1/τ) · Σₖ₌₀^(τ-1)  x[j·τ + k],   j = 0 … ⌊N/τ⌋-1
```

Odd scales widen the temporal range beyond the original 1..6 convention while
keeping per-scale cost manageable. τ = 1 returns the original signal (no copy).
τ = 9 reduces the 2048-sample window to 227 samples — still within SampEn's
usable range for m=2.

### Stage 4 — Sample Entropy (m=2)

```
SampEn(m, r, N) = -ln( A / B )
  B = # pairs (i, j), i ≠ j, with Chebyshev distance ≤ r over m points
  A = # pairs (i, j), i ≠ j, with Chebyshev distance ≤ r over m+1 points
```

- `m = EMBED_DIM = 2` — standard choice, balances resolution vs. data requirement
- Self-matches (i = j) excluded → unlike ApEn, no log(1) bias
- Early exit on any dimension mismatch keeps the naïve O(N²·m) loop tolerable
- `B = 0` or `A = 0` → returns 0 (undefined log); caller treats as "insufficient data"

### Stage 5 — Output

- Each scale's raw SampEn is written directly to `mseCurve[i]` on each update;
  there is no temporal smoothing, so steps in the plot reflect real 0.2 Hz
  recomputations
- `complexity` = mean of the curve — a convenient scalar summary

### Update cadence

- `UPDATE_INTERVAL_MS = 5000` (rate-limited to 0.2 Hz)
- At scale 1, N = 2048, inner loop ≈ 2M iterations. Scale 9 → ~25K.
  Total cost per update ~2–3M comparisons, runs synchronously in a few tens of ms
- If this causes visible hitches on slower machines, move to a Web Worker (the
  entire computation takes one `buf` copy + scalar outputs, so worker transfer is cheap)

### Constants

| Constant | Value | Purpose |
|---|---|---|
| `SCALES` | `[1, 3, 5, 7, 9]` | Coarse-graining scales (τ values) |
| `NUM_SCALES` | 5 | `SCALES.length` |
| `EMBED_DIM` | 2 | SampEn embedding dimension m |
| `TOL_COEF` | 0.15 | r = TOL_COEF · σ |
| `WIN_SAMPLES` | 2048 | Samples per update (8 s at 256 Hz) |
| `UPDATE_INTERVAL_MS` | 5000 | Minimum interval between updates |

### Display

- `#mse-canvas` (200 × 75 px) in `#bio-panel`: 5-line rolling timeseries (one line
  per τ ∈ `SCALES`), violet→amber color gradient across scales. Raw values — no
  smoothing — so the plot renders as a staircase, each step = one recomputation.
  Rolling window `MSE_ROLL = 1800` (~30 s at 60 fps) shows ~6 MSE update cycles.
  Y-axis fixed to `MSE_Y_MAX = 2.5` (SampEn rarely exceeds this in practice).
- Per-scale legend (`#mse-val-0`…`#mse-val-4`) shows the latest SampEn value for
  each τ.
- `#bio-mse-value`: scalar `complexity` (mean of all scales) to 2 decimals
- Logged to the `mse` JSONL record (per-scale `curve` + scalar `complexity`, Section §8)

### References

- Costa, M., Goldberger, A. L., & Peng, C.-K. (2002). Multiscale entropy analysis of complex physiologic time series. *Physical Review Letters*, 89(6), 068102.
- Richman, J. S., & Moorman, J. R. (2000). Physiological time-series analysis using approximate entropy and sample entropy. *Am. J. Physiol. Heart Circ. Physiol.*, 278(6), H2039–H2049.

---

## §8 — Session Recording — JSONL Export

**File:** `src/js/managers/RecordingManager.js`

Captures **raw Muse sensor packets** plus nouscope's derived metrics into JSON
Lines (JSONL) format. Raw sensor records preserve the native muse-js reading
shape (packet `index` / `sequenceId` + per-packet `samples` array), so files are
byte-compatible with the tested `eeg-recorder` analysis pipeline
(`eeg-recorder/analysis/utils.py`, `refs/eeg.py`), which reconstructs the
timeline from packet indices.

### Capture vs. recording — and the pre-record export

Data collection does not begin when ⏺ is pressed. It begins when the headset
connects: `enableCapture()` stamps the session epoch and starts fanning every
record out to the `onRecord` sink, which feeds `SessionStore` (§9). The store
is the only copy of the captured session — there is no separate retained
buffer of serialized lines.

Pressing ⏺ therefore starts *saving*, not *collecting*. `start()` arms
recording and, in the same synchronous step, asks `headProvider` (App points it
at `SessionStore.exportJsonl`) for the session captured so far; it writes the
`meta` header, then that export chunk by chunk, then the live records that have
been queuing in `_pending` meanwhile (`_flush` is held off until the export is
fully queued, so the file stays in order). **`t = 0` in a saved file is the
moment capture began, not the moment the button was pressed** — everything on
screen when the user decided to record is in the file, however long the
session has been running. `meta.startedAt` and the filename timestamp are
likewise the capture epoch, and a second recording started later in the
session again spans the whole session.

`exportJsonl` walks the store in 1 s buckets and re-cuts each raw grid into
native-size packets (12/6/3 samples), handing every packet back the exact
`index`/`sequenceId` the original carried: within an anchor segment (one per
live (re)connect, kept in `GriddedStream.anchors`) grid position `p` came from
unwrapped counter `seqStart + (p − startOffset) / samplesPerPacket`, so the
16-bit value is that modulo 2¹⁶. The live native packets appended after the
export thus continue one unbroken counter sequence, and neither loader can
tell where the seam is. A packet is emitted only when all its samples are
present, so dropouts stay dropouts. Not reproduced (nothing reads them): the
native `timestamp`, PPG channels other than infrared, the FPz/AUX electrodes.
Serializing an hour (~500 k lines, ~75 MB) takes under a second; the writer
still yields between chunks so the Bluetooth pipeline never stalls.

Until this replaced it, the pre-record part came from a retained copy of the
original lines capped at 64 MB (`BACKLOG_MAX_BYTES`), which silently dropped
its oldest lines after roughly an hour and left the session unsaveable in
full (issue #17). `enableCapture({resume: true})` re-arms capture after a
brief headset dropout without disturbing the epoch, so the session either
side of the outage stays one continuous timeline.

### Record types

| Type | Rate | Fields | Source |
|---|---|---|---|
| `meta` | 1× at start | `startedAt`, `app`, `device`, `deviceInfo`, `electrodeNames`, `sampleRates`, `audioBpm` | `start()` |
| `eeg` | ~21 packets/s ×4 ch | `index, electrode, timestamp, samples:[12 µV]` | raw `eegReadings` sub |
| `ppg` | ~11 packets/s ×3 ch | `index, ppgChannel, timestamp, samples:[6]` | `ppgReadings` sub |
| `accel` | ~17 packets/s | `sequenceId, samples:[{x,y,z}×3]` | `accelerometerData` sub |
| `gyro` | ~17 packets/s | `sequenceId, samples:[{x,y,z}×3]` | `gyroscopeData` sub |
| `bands` | ~2 Hz | `t, delta, theta, alpha, beta, gamma` (post-EMA) | `EEGManager._computeBandPower` |
| `hr` | ~1 Hz | `t, bpm` (from MSPTDfast) | `EEGManager._runMSPTD` |
| `entrain` | ~2 Hz | `t, idx` (smoothed) | `EntrainmentManager.update` |
| `mse` | ~0.2 Hz | `t, curve, complexity` | `ComplexityManager.update` |
| `music` | on track load / BPM change | `t, bpm` | `BPMManager.setBPM` |

- **Raw sensor records** store the native muse-js `index`/`sequenceId`/
  `timestamp` fields the analysis tools use to rebuild the timeline, plus `t`
  (see §9, `_anchorStream`) to place the stream on the derived records' clock.
  Recording whole readings (rather than the decimated per-sample rows used
  previously) is what makes the files analysis-compatible.
- **Derived records carry `t`** = milliseconds since the capture epoch (one
  decimal place) — see the capture note above.
- Each path rides on its own data stream — no synchronous "tick" — so cadences
  reflect true per-packet arrival times.
- EEG raw packets come from a **dedicated `eegReadings` subscription** added
  alongside the `zipSamples` stream that feeds the band-power pipeline; PPG
  records **every channel** (not just the infrared channel used for HR).

### Persistence — periodic flush + RAM clearing

Two modes, selected at `start()`:

- **stream** (File System Access API; Chrome/Edge): `start()` prompts for a save
  location (requires the record-button click as the user gesture) and opens a
  long-lived `FileSystemWritableFileStream`. Records accumulate in a small
  `_pending` buffer; a `setInterval` flush (`FLUSH_INTERVAL_MS = 4000`) writes
  the batch to the stream and **clears `_pending`**, so RAM stays bounded
  regardless of session length and data is streamed to disk incrementally
  instead of held until Stop. Flushes are serialized via a `_flushing` guard so
  `write()` calls never overlap. `stop()` drains the buffer and `close()`s the
  stream — no download needed.
- **memory** (fallback when the API is unavailable, or the user dismisses the
  picker → recording simply doesn't start): flushed chunks accumulate in
  `_lines` and `stop()` returns a `Blob` the browser downloads as
  `nouscope-<iso>.jsonl`.

### Design choices

- **Hook pattern**: each data path calls `App.recordingManager?.recordX(...)`
  directly; with neither capture nor recording active the call is a no-op (early
  `isRecording`/`captureActive` check) — one optional chain + one branch per packet.
- **Pre-serialization**: `JSON.stringify(obj)` runs at record time, so a flush
  is just `pending.join('\n')` — no deep walk over an accumulated object graph.
- **Crash resilience**: in stream mode at most `FLUSH_INTERVAL_MS` of data is
  in RAM; everything older has been written to the disk stream. (Note: the
  File System Access API commits the swap file to the target on `close()`; an
  abrupt crash leaves a recoverable swap file rather than auto-finalizing.)

### Memory profile

- Stream mode: the file-write path is bounded — only the last ≤4 s of records
  plus a one-batch write buffer are resident.
- Capture itself holds nothing beyond `SessionStore` (§9, ~21 MB/hour): the
  pre-record part of a file is generated from the store at ⏺ time, a chunk at
  a time, not kept as serialized lines.
- Memory fallback: flushed chunks accumulate in `_lines` for the whole recording;
  a full hour is on the order of tens of MB. Prefer stream mode for long sessions.

### UI

- `⏺ ` button in `#eeg-controls` (visible only when EEG is connected).
- Active state: red border + pulsing outline animation.
- Elapsed time (`MM:SS`) next to the button is `elapsedMs()` — the **length of the
  data in the file**, i.e. time since the capture epoch, not since the click. It
  jumps to the buffered duration the moment recording starts, which is the visible
  confirmation that the captured session went into the file.
- Click to start (prompts for file in stream mode); click again to stop.

---

## §9 — Offline Phase-Locking Entrainment (ITC/PLV)

**Files:** `analysis/entrainment.py`, `analysis/entrainment_plotting.py`,
`analysis/nouscope_entrainment.py`, `analysis/test_entrainment.py`

The realtime `EntrainmentManager` (§6) and the offline tempogram
(`utils.eeg_tempogram_timeseries`) are **power-based** — they compare tempogram
*magnitude*. Slow-wave power rises under both drowsiness and genuine entrainment,
so power cannot separate them. This offline pipeline measures **phase
consistency** instead: does the brain hold a stable timing offset relative to the
musical beat grid? It needs no reference audio — it runs against the *nominal*
beat ladder from `meta.audioBpm` and re-runs unchanged when the exact tempo lands
(only `fundamental_hz` changes). Reuses `utils.py` for loading, gridding,
quality-weighting, and gap handling.

### Stage 0 — Sample-clock QC (`verify_sample_clock`)

`utils.py` reconstructs the EEG timeline as `index × 12 / 256`, i.e. it *assumes*
exactly 256 Hz. Phase error accumulates linearly, so a wrong rate slides the EEG
out of alignment with the beat over a 20-min run. The device `timestamp` is
unusable (float32-mangled — its long-baseline span implies ~10⁷ s for a 27-min
file). Instead we cross-check the index-derived EEG duration against the
`performance.now()`-based derived streams (`bands`/`hr`/`mse`/`entrain`):
`effective_fs = n_eeg_samples / real_duration`. Measured on the three sessions:
**256.03–256.05 Hz (+130…+200 ppm)** — well within tolerance and ~100× smaller
than the 122-vs-124 bpm tempo uncertainty. The corrected `effective_fs` feeds all
downstream phase math. Precision is ~±150 ppm (start/stop offset); sub-100 ppm
calibration needs alignment to the reference audio.

### Stage 1 — Quality-weighted signal (`quality_weighted_signal`)

Collapse the 4-channel EEG to one signal using `utils._quality_weights` (drop up
to 2 worst channels; good=1.0, marginal=0.5) resolved per signal-quality window
and applied per sample. Samples are NaN where a weighted channel is missing or all
channels are poor. ≤50 ms gaps are then interpolated (`interpolate_short_gaps`,
`GAP_MAX=13`); longer gaps stay NaN and are skipped.

### Stage 2 — Narrowband analytic phase (`morlet_analytic`)

Complex Morlet wavelet at each ladder frequency (`N_CYCLES_FILTER=6`),
energy-normalised, applied per contiguous non-NaN segment via `fftconvolve`
(edges NaN). Returns the complex analytic signal — `angle` = instantaneous phase,
`abs` = amplitude.

### Stage 3 — Phase-locking value (`_plv_power_series`)

Reference beat-grid oscillator `ψ(t) = 2π·f₀·t` (using the corrected `effective_fs`).
Relative phase `Δ(t) = angle(z) − ψ`; over a sliding window,
**`PLV = |mean(exp(iΔ))|`** (1 = perfectly locked, ~0 = random). Window length =
`PLV_WIN_CYCLES=8` cycles, clipped to [6, 30] s; common eval grid `EVAL_HOP_S=2` s;
a window needs ≥`MIN_VALID_FRAC=0.5` valid samples. Band power = mean `|z|²` on the
same window (the power view for the discriminator).

### Beat ladder

Multiples of the beat `f₀ = audioBpm/60` (nominal 2.067 Hz at 124 bpm):
×4 (16th), ×3 (triplet), ×2 (8th), ×1 (beat), ×½ (in-2), ×⅓ (in-3), ×⅙ (phrase).

### Null floor — pre-music quiet baseline (`_baseline_floor`)

**Not a Fourier/circular-shift surrogate.** For a steady-state frequency-tagging
design those fail: phase-scramble keeps the beat-frequency line locked (floor ≈ 1.0,
explains the effect away) and a global circular shift is a constant phase offset
that PLV is invariant to. The valid null is the **pre-music quiet segment** — PLV
there is finite-window bias + endogenous rhythm with no stimulus, so entrainment =
PLV *rising above baseline* during music. Frequency specificity (PLV peaks at the
ladder, not at neighbours) is the second axis, via the off-ladder scan. `test_entrainment.py` validates detection, frequency
specificity, and tempo-mismatch erosion on synthetic signals.

### Views

- **Discriminator** (`segments`): per-rung PLV and power over pre / music / post
  windows (nominal 0–2 / 2–22 / 22–end min — assumed; recordings carry no onset
  marker). The money plot: power up in quiet-drowsy *and* music, PLV up only in music.
- **Ladder matrix**: PLV(rung, time) heatmap.
- **Ring-down** (`_fit_ringdown`): fit `A·exp(-(t-t₀)/τ)+C` to the beat-rung PLV
  after the music offset — persistence τ vs step drop.
- **Off-ladder scan** (`_off_ladder_scan`): PLV on a fine 0.3–8 Hz grid over the
  music segment; flags peaks above the broadband (median+MAD) floor not on a rung
  (e.g. ~5 Hz endogenous theta, Wollman 2020).
- **Bistable meter**: in-2 (½×) vs in-3 (⅓×) PLV over time — competition/switching,
  per subject (never averaged).

Constants live at the top of `entrainment.py`. Output figure:
`data/session{n}.entrainment.png`. N=3 → per-subject case studies, not group stats.

### References

- Nozaradan, S., Peretz, I., et al. (2012). Tagging the neuronal entrainment to beat and meter. *J. Neurosci.*
- Stober, S., et al. (2016). Brain Beats.
- Wollman, I., et al. (2020). Neural entrainment to ~5 Hz endogenous theta.
- Kaneshiro, B., et al. (2020). Stimulus-response correlation (SRC), natural music. *NeuroImage.* (SRC pending audio.)

---

## §9 — The Data View — Timeline Reconstruction & Scrubbing

There is **one data view**, and it is always the scrubbable one. Connecting a
headset starts an always-on capture into a `SessionStore`; `AnalysisDisplay` draws
that store at whatever time the `Scrubber`'s playhead sits at. Parked at the
leading edge (● LIVE) it behaves exactly as a live monitor; dragged backwards it
replays the session so far. Loading a saved `.jsonl` fills the same store and
drives the same panels. There is no separate live renderer and no live/analysis
tab switch — an earlier design had both, and the two renderers drifted.

- `src/js/managers/SessionStore.js` — the stored, queryable session timeline.
- `src/js/ui/AnalysisDisplay.js` — the random-access, windowed renderer.
- `src/js/ui/Scrubber.js` — the transport (playhead, play, speed, LIVE).

### One schema, two producers

The JSONL record types (§8) are the ingestion schema. `SessionStore.ingest(record)`
consumes them from either source:

- **Live / DVR** — while EEG is connected, `RecordingManager.captureActive` is
  on, so every record it produces flows to its `onRecord` sink (pointed at
  `SessionStore.ingest`) **independent of disk recording** — the panel reflects
  the live session with no explicit ⏺. Pressing ⏺ additionally writes the JSONL
  file, beginning with the store's own export of the session so far
  (`exportJsonl`, §8). `SessionStore.startLive()` stamps a capture epoch used
  for derived-record and column times.
- **File** — `SessionStore.loadFromText(text)` parses a saved `nouscope-*.jsonl`
  into the same records. The landing card's demo button takes this path too, with
  a recording bundled in the build (`src/data/`), and starts playing at once.

### Raw-stream reconstruction (JS port of `analysis/utils.py`)

Raw sensor streams are placed on a regular per-stream grid from their native 16-bit
muse-js counters — a direct port of the offline Python pipeline:

- `_unwrap(state, key, raw)` mirrors `_unwrap_counter` (utils.py:73): a backward
  jump > ½·2¹⁶ counts as one wrap. We reconstruct time from the counter, **not**
  the `timestamp` field (which is float32-quantized at the recordings' magnitude).
- Each packet occupies a contiguous block at grid sample
  `(unwrapped − seqStart) × samplesPerPacket` (EEG 12/pkt @256 Hz, PPG 6/pkt
  @64 Hz, accel/gyro 3/pkt @52 Hz). This equals `round(t·fs)` exactly, matching
  `packets_to_grid` (utils.py:221). Earlier packets win on overlap; unwritten
  slots stay `NaN` so dropouts remain visible. EEG electrodes are written
  independently per channel (partial packet-groups still display).

Each raw record also carries `t` (ms since the capture epoch — the same clock
`bands/hr/mse/entrain/music` use), and `_anchorStream` uses it to place the
stream's first sample at its real absolute offset rather than at a local
`t=0`. A file whose raw data starts partway into the session — a recording
started from a loaded file, or one made by the earlier byte-capped recorder
(§8), which dropped its oldest lines across every record type — needs its raw
streams to land at that same real offset, not at a fresh `t=0`; otherwise raw
and derived data end up on two different timelines (raw showing content
shifted to the start of playback, derived correctly positioned later, with a
dead gap and a frozen tail in between). Each anchor is also remembered in
`GriddedStream.anchors`, which is how `exportJsonl` (§8) gives re-cut packets
their original counters back.
Recordings made before raw records carried `t` fall back to anchoring at each
stream's own first sample, same as `analysis/utils.py` still does (the Python
pipeline never gained this fix) — fine for an untrimmed file, where "first
sample" and "true session start" coincide anyway. Cross-checked the JS/Python
reconstructions against each other on `session1.jsonl`: identical duration and
per-stream record counts, 0% NaN EEG.

Buffers are growable segmented `Float32Array`s (~21 MB/hour, EEG-dominated) — the
whole session is held in RAM.

Each stream also maintains a **min/max mip pyramid** (`GriddedStream._syncMips`):
level 0 buckets groups of 8 raw samples into `[min,max]`, and each level above
groups 8 buckets from the level below (bucket sizes 8, 64, 512, 4096 samples).
Levels are extended lazily and incrementally — each level is folded from the one
below it, not from raw data, so the total build cost across all levels is a small
constant multiple of the raw sample count, and a call when nothing new has arrived
is a no-op. This exists purely for the Analysis tab's windowed rendering below: it
lets a wide window (e.g. **All** on a long session) decimate to `OUT_N` display
columns by touching a bounded number of coarse buckets instead of every raw sample.

### Spectrograms

The JSONL carries no spectrogram columns, only the raw EEG they derive from.
For the **live/DVR** path, `App._tapLiveColumns()` copies new main/low spectrogram
columns straight from `EEGManager.spectrumDisplay`/`spectrumLoDisplay` (already
computed for the live panel) into the store each frame, plus audio-tempogram
columns from `EntrainmentManager.audioTempogram` at ~2 Hz. For the **file** path,
`SessionStore.computeSpectrograms()` recomputes the main (1–50 Hz @1 Hz, 256-sample
window) and low (0.5–8 Hz @0.1 Hz, 2560-sample window) spectrograms with a sliding
Hann-DFT at a 128-sample hop (~2 cols/s), matching the live layout (§6). The channel
average is **quality-weighted** (good=1.0, marginal=0.5, poor=0.0) like the live
EEGManager path, using each channel's whole-signal RMS against the §3/§6 thresholds
(good<50, marginal<100 µV) — so a railing channel doesn't smear the recomputed
spectrogram the way the live view never showed it; an all-poor session falls back to
an equal-weight mean. Bin counts (50 main / 76 low) are imported from `bioRender` so
the recompute and the render can't drift. The audio tempogram cannot be reconstructed
offline (no audio is stored), so it is empty for loaded files.

### Per-panel time windows

`AnalysisDisplay.renderAt(store, cursor)` clears and redraws every panel from the
store on each seek/frame (no scroll/append). Each panel draws **its own fixed-width
window ending at the playhead**, `[cursor − PANEL_WINDOWS[panel], cursor]`:

| Panel | Window | Why |
|---|---|---|
| EEG | 2 s | individual deflections legible |
| PPG | 6 s | matches the MSPTD analysis window |
| IMU | 4 s | |
| EEG bands | 5 s | ~10 records at the 2 Hz update rate |
| Complexity (MSE) | 30 s | ~6 update cycles at 0.2 Hz |
| Spectrogram / Delta-theta / Audio tempo | 70 s | 140 columns at ~2 columns/s |

A single window shared across every panel — which an earlier design forced via a
scrubber-level width selector — is wrong in both directions: the 2 s span that
makes EEG readable shows a single MSE step and half a breath of PPG, while the
70 s span the spectrograms need turns the EEG trace into a solid block. The values
above reproduce the spans the old live scrolling panel had, which were tuned
against user feedback. (The audio tempogram scrolled far faster live — a column
per animation frame — which was an artifact of its polling rate rather than a
choice; it is pinned to the other two heatmaps so all three share one time axis.)
They live in `PANEL_WINDOWS` in `bioRender.js`.

Because a window may reach back before `t = 0`, `GriddedStream.envelope` maps the
window onto the output columns **as requested**, guarding each sample/bucket index
against the data bounds, rather than clamping the span to the samples that exist —
clamping would silently stretch the little data there is across the whole canvas.
Out-of-data columns come back as zeros.

### Windowed rendering

- **Line plots** (EEG/PPG/IMU/bands/MSE) reuse `WebglLineRoll`, refreshed whole
  each frame by adding exactly the roll's capacity of points via the batched
  `addPoints`. The roll's `x = a_position.x − uShift` shader has `uShift` re-set to
  `shift` before each draw so a full-capacity batch spans clip space.
  Raw signals are **min/max-decimated** into `OUT_N` buckets (2 points per bucket)
  so spikes survive long windows; derived series are step/hold-sampled. EEG and IMU
  decimate via `GriddedStream.envelope`, which sources from the mip pyramid above
  once the window is wide enough for a coarse level to still give ≥2 buckets per
  output column, falling back to scanning raw samples directly for anything
  narrower — this is what keeps scrubbing/playing from re-scanning the whole
  window every frame. The band y-scale is a **stable session-wide running max**
  (`SessionStore.bandsScale`), not per-window, so it doesn't jump while scrubbing.
  PPG is stored **raw** (big DC + drift), so `_renderPPG` detrends it (subtract a
  ~1 s centred moving average) and scales by a robust (~95th-pct) AC peak so
  heartbeats fill the panel; above `PPG_RAW_SAMPLE_CAP` (~5 min at 64 Hz) it
  detrends a bounded-size mip-decimated proxy instead of every raw sample, since
  the moving average only needs the same slow DC drift, which the proxy still
  carries.
- **Band smoothing** — band powers arrive at ~2 Hz, so resampling them onto ~280
  pixels of a 5 s window gives a coarse staircase. `_renderBands` applies a one-pole
  low-pass **across pixels**, with `alpha = 1 − exp(−dt / BAND_SMOOTH_TAU)` derived
  from the per-pixel time step. `BAND_SMOOTH_TAU = 0.21 s` is the time constant of
  the per-frame lerp the old live panel used, so the curve reads the same. The whole
  window is recomputed from scratch every frame, so the filter is warmed up for
  `5 × BAND_SMOOTH_TAU` before `t0` (unplotted) rather than seeded cold right at the
  visible left edge — a cold seed's accumulated smoothing depends on how many pixels
  a sample sits from *that frame's* `t0`, which shrinks as the window rolls forward,
  so the same real sample would visibly snap toward its raw value right before
  scrolling off the left edge. The warm-up converges to the same steady value
  regardless of frame, so the trace no longer depends on where the window is cut.
- **Resolution** — `AnalysisDisplay.resize()` sizes each canvas's drawing buffer to
  its on-screen size × devicePixelRatio (capped 2×) and updates the GL viewport, so
  the fullscreen grid isn't upscaling 280-px buffers. Called on panel-show and
  window resize.
- **Spectrograms** build the whole window into one `ImageData` and blit it once,
  one stored column per output pixel (nearest column in time, within
  `SPEC_NEAREST_TOLERANCE` column-spacings) — resolution- and zoom-independent.
  Auto-scaling uses the shared `specColumnsScale` policy (floor = 5th percentile,
  ceiling = 90th percentile, EEG values clamped to `SPEC_LOG_CAP`), so a single
  artifact column can't wash the window out. The percentile is computed from a
  **bounded, strided sample** of the window's columns (capped at
  `SPEC_SCALE_SAMPLE_CAP` values) rather than every bin of every column, so a
  window with thousands of columns doesn't sort a six-figure array every frame.
  Shared draw primitives (viridis LUT, EEG scales, per-panel windows,
  `paintSpecColumn`, `specColumnsScale`) live in `src/js/ui/bioRender.js`.
- **Scalar readouts** (HR, band/MSE legends, entrainment meter, quality dots) are
  sampled at the playhead `cursor` via `store.sampleAt` / `store.qualityAt` (the
  held grade, see *Signal-quality grades* below). Each
  also gets its **window average over the same window its own panel draws** (HR over
  the PPG window, bands over the bands window, and so on) via
  `SessionStore.windowMean` — binary-searches to the window start (same as
  `specColumns()`, so cost scales with the window's record count, not the whole
  session), and takes a list of per-record accessors so multiple fields off one
  series (5 bands, or MSE's aggregate + 5 τ-scales) cost a single pass. Headline
  scalars (HR, MSE complexity, entrainment) show `avg X` next to the instant value;
  the per-item legend rows show just the average number. Band legend rows are hidden
  for bands absent from `EEGManager.normalizeBands` (delta, by default), whose values
  are zeroed at the source. These derived series are low-rate (≤2 Hz, unlike raw EEG),
  so this needs no throttling the way the quality ribbon does.

### Signal-quality grades

`QualityTracker` (owned by `SessionStore`) grades each EEG channel for display. It
is a port of the Boundless mobile app's signal check
(`eeg_signal_quality_service.dart`, story 5.34); keep the constants in step.

**Raw grade**, every 64 samples (0.25 s) over the last 256 samples (1 s), from the
RMS after mean subtraction, NaN samples skipped:

| RMS (µV) | Grade |
|----------|-------|
| < 1 (flat: nothing picked up) | poor |
| 1 to < 50 | good |
| 50 to < 100 | marginal |
| ≥ 100, or fewer than 10 samples present | poor |

**Held grade**, per channel — quick to improve, slow to drop:

```
recent = last 20 raw grades
fewer than 6 grades so far          → no grade yet (neutral dot, blank ribbon)
worst(last 6)  better than held     → held = worst(last 6)    # 1.5 s to rise
best(last 20)  worse  than held     → held = best(last 20)    # 5 s to fall
```

The 1 s RMS window adds to both. The first grade comes 2.25 s into the EEG; after
loud noise ends, a channel turns good about 2.25 s later; and an artifact leaves
the window a second after it ends, so a loud one longer than about 4 s does lower
the grade.

The held grade depends on everything before it, so it is computed once, in order,
on a fixed grid starting at the first EEG sample, and looked up by time. It is
extended lazily by whichever query comes next (same pattern as `_scanGaps`), and
scrubbing to a time gives the same grade as playing up to it. A step is graded
only once the grid has grown a further step past it: channels arrive in separate
packets, and a stored grade is never revised.

| Consumer | Grade |
|----------|-------|
| Quality dots, scrubber/track ribbons | held — `qualityAt(t)` |
| Helix ghosting (§11 Stage 3) | raw — `rawQualityAt(t)` |
| Band power, spectrogram, entrainment, MSE weights | `EEGManager.signalQuality` (§3): raw, no flat check |

### Scrubber

`Scrubber` owns exactly one piece of view state: the playhead cursor, in seconds
from the session start. How much history each panel shows around it is the
renderer's business (`PANEL_WINDOWS`, above), not the scrubber's. A
`requestAnimationFrame` loop advances the cursor at `speed × realtime` while
playing, snaps it to the growing leading edge while **following** (● LIVE — shown
only for a live session, hidden for loaded files), and otherwise renders only when
dirty (seek, new data). On headset disconnect the panel stays up and
`stopFollowing()` parks the playhead so the captured session remains scrubbable.

**Timeline ribbon + ticks** — `#scrub-timeline` wraps the plain progress track
(`#scrub-track`) with two more layers so a seek target is visible before you seek:

- A **quality ribbon** (`#scrub-ribbon`, a `<canvas>`) — `SessionStore.qualityRibbon(outN)`
  samples `qualityAt(t)` at `outN` (300) evenly-spaced points across the whole
  session, returning **one array per EEG channel** rather than collapsing to a
  single worst-of-4 value (an earlier version did that; it made one bad electrode
  look like the whole signal had dropped out). Painted as 4 stacked rows
  (TP9/AF7/AF8/TP10, top→bottom — the same channel order as `EEG_OFFSETS`/
  `EEG_TOKENS` everywhere else), each a flat good/marginal/poor color band.
- **Event ticks** (`#scrub-ticks`) — one absolutely-positioned hairline per `store.music`
  record (BPM changes) and per `SessionStore.gaps()` interval (a real dropout: every
  EEG channel simultaneously NaN for ≥1 s, as opposed to one noisy channel — scanned
  incrementally in `_scanGaps`, same pattern as `bandsScale()`), positioned by a
  `left: X%` style.

Both are rebuilt in `_renderTimeline`, but **throttled**, not rebuilt every frame:
a loaded file has a fixed duration and builds once; a live/DVR session re-samples
at most once a second as it grows. Rebuilding on every animation frame would
reintroduce the same per-frame-cost problem the line plots had before their mip-
pyramid fix.

Click/drag anywhere on `#scrub-timeline` (track, ribbon, or ticks — not just the
8px track) to seek; Space toggles play, ←/→ step, Home/End jump to start/live.

**Hover-time preview** (`#scrub-hover-time`) — a floating pill that tracks the
pointer on hover *and* during an active drag, showing what a click there would
seek to before it's committed. Positioned/updated purely from pointer events
(`_showHoverTime`, `Scrubber.js`) — no store queries, no render-loop involvement,
so it can't reintroduce the per-frame-cost concerns above. Clamped by its own
measured width so it can't overflow past the timeline's left/right edges.

---

## §10 — Muse Data Simulator

**File:** `src/js/managers/SimulatedMuse.js`

A drop-in stand-in for muse-js `MuseClient`, so the UI can be developed, debugged
and screenshotted with no hardware present. It exposes the same observables
`EEGManager` subscribes to (`eegReadings`, `ppgReadings`, `accelerometerData`,
`gyroscopeData`, `telemetryData`, `connectionStatus`) and emits packets in the
**native muse-js reading shape**, so everything downstream — `zipSamples`, band
powers, spectrograms, MSPTD heart rate, MSE, entrainment, the JSONL recorder, the
`SessionStore` — runs unchanged and unaware of the difference.

Activated by `EEGManager.connect({ simulate: true })`. It is a **developer option
with no UI**: `?sim` in the URL makes the existing `Connect EEG` button stream
synthetic data instead of talking to Web Bluetooth, and `?sim=auto` connects on
load (safe, because the simulator needs no user gesture, unlike Web Bluetooth).

### Signals

Each is chosen to exercise a specific panel:

- **EEG** (µV, 4 ch) — 1/f background from a Paul Kellet pink-noise filter, plus a
  10 Hz alpha rhythm whose envelope waxes and wanes on a ~20 s cycle (posterior
  weighted: strongest at TP9/TP10), steady theta/beta/gamma, a slow baseline drift,
  a **2 Hz (120 BPM) component** so the EEG tempogram and entrainment index have a
  real periodicity to find, and periodic eye-blink artifacts (Gaussian, ~70 µV,
  every ~4.7 s) coupled almost entirely to the frontal electrodes AF7/AF8. Total RMS
  lands comfortably under the 50 µV `good` signal-quality threshold.
- **PPG** — the raw infrared DC level a real Muse reports (~370 000) with a cardiac
  ripple (systolic peak + dicrotic notch), respiratory baseline sway, and respiratory
  sinus arrhythmia modulating the rate around 62 BPM. All three channels (ambient,
  infrared, red) are emitted, as on the device.
- **IMU** — gravity vector plus a slow two-frequency head sway; the gyro reads its
  derivative.
- **Telemetry** — battery draining slowly from 86%.

### Packet timing

Packets are generated from an **absolute sample index**, not from wall-clock deltas,
so the signal is continuous across timer jitter. A `setInterval` pump emits however
many whole packets of each stream are due by the elapsed time; a tab backgrounded
for minutes produces a burst of catch-up packets, capped at `MAX_CATCHUP_PACKETS`
(64) per tick per stream. The resulting jump in `index` is exactly the packet loss
`SessionStore` already renders as a gap. All four electrodes of an EEG packet share
one `index` and `timestamp`, which is what `zipSamples` groups on.

---

## §11 — Helix View

**Files:** `src/js/ui/HelixView.js`; three query methods on `src/js/managers/SessionStore.js` (`headPoseAt`, `pulseAt` — §4b's `PulseTracker` — and `complexityAt`)

An artistic, scrub-correct 3D rendering of the same session timeline the panel
grid draws — not a second data source. The last `PANEL_WINDOWS.helix` seconds
of raw EEG are laid along a helical form, one ribbon strand per electrode,
braided 90° apart around the helix axis; newest data sits at the head and time
extrudes away at constant speed. By default the form **faces the viewer** —
the axis points at the camera (`FACE_TILT_X = π/2` base tilt), so the newest
samples read as a circle of raw waveform up front; tilting the head swings it
toward the side (profile) view, and both the pose offset and any accumulated
gyro spin always settle back to that face-on default (Stage 4). Recency is
emphasized — older coils fade, thin, and recede with perspective while the
newest few seconds glow (Stage 6). Behind the form, slowly swirling
palette-tinted clouds fill the frame, their swirl loosely following the EEG's
multiscale entropy (Stage 8), with a palette-tinted particle field drifting
through them (Stage 7); clouds, motes and strands all breathe on a
beat-locked heartbeat (Stage 5). Toggled by the `◉ Helix` button in `#eeg-controls`; it
replaces the `AnalysisDisplay` panel grid but shares the same `SessionStore`,
`Scrubber`, and cursor, so it works identically at ● LIVE, scrubbed back, and
on loaded `.jsonl` files.

**Frozen-history principle**: every visual quantity — spiral tightness, EEG
displacement, pose, pulse phase — is a pure function of an absolute time `t`,
never of live manager state or of "how much has been drawn so far." Because a
segment's shape depends only on `t`, a segment drawn once during live capture
never re-shapes as later data arrives; scrubbing back re-evaluates the same
functions at earlier `t` and gets the same picture the live view showed at the
time. This is also why `headPose` and `heartPulse` — live-only fields on
`EEGManager` — can't be reused here: replaying history needs their value *at
each past t*, so `SessionStore` gained `headPoseAt(t)` and `pulseAt(t)`, and
reuses `complexityAt(t)` (§7) to re-derive them from the stored `accel`/`ppg`
streams instead.

### Stage 1 — Sampling window

`WINDOW_S = PANEL_WINDOWS.helix = 60` s of history per strand, decimated by
`HELIX_STRIDE = 4` (256 Hz → `HELIX_FS = 64` Hz effective) for
`N = WINDOW_S · HELIX_FS = 3840` points per strand (plain stride-4 pick, not
min/max decimation — a spike-fidelity tweak noted as future work). The window
end is `t1 = min(cursor, store.eeg.durationS())`, the same clamp-to-written-data
reasoning as the envelope tail clamp (§9): without it, the helix head would be
a blank stub while following live, since `cursor` can run slightly ahead of
the counter-reconstructed EEG grid.

### Stage 2 — Tightness mapping (frozen history)

Each point's spiral tightness is set by MSE complexity *at that point's own
time*, so history never re-shapes:

```
n(t) = clamp(complexityAt(t) / MSE_Y_MAX, 0, 1)
```

`complexityAt(t)` (new `SessionStore` method) linearly interpolates
`complexity` between the two `store.mse` records straddling `t` and
clamp-holds at the nearest edge value outside the recorded range; before any
MSE has arrived, `n = DEFAULT_N = 0.4` (mid-tightness).

From `n`, three quantities follow, computed per-sample for `i = 0…N-1` at
`t_i = t1 - (N-1-i)/HELIX_FS`:

- **Vertical position** — constant speed regardless of `n`; only the turning
  rate below varies:
  ```
  y(a) = HELIX_HEIGHT/2 - a · (HELIX_HEIGHT / WINDOW_S)     // a = age = t1 - t
  ```
  `HELIX_HEIGHT = 6.0` world units spans the full 60 s window.
- **Turn rate** — turns/second, higher complexity opens the coil:
  ```
  f(n) = TURNS_CALM - n · (TURNS_CALM - TURNS_OPEN)
  ```
  `TURNS_CALM = 0.28`, `TURNS_OPEN = 0.12` turns/s — 16.8 turns across the
  window at `n=0` down to 7.2 turns at `n=1`.
- **Radius**:
  ```
  r(n) = R_MIN + n · (R_MAX - R_MIN)          // R_MIN = 0.6, R_MAX = 1.6
  ```

**θ is integrated anchored at the head**, not the tail: `θ_head = 0` at the
newest sample (`i = N-1`), walking backward through age with
`θ_{i-1} = θ_i - 2π·f(n(t_i))·dt` (`dt = 1/HELIX_FS`). Anchoring at the head
rather than integrating forward from the tail is what makes the newest point
angularly stable while scrubbing or following live — a tail-anchored
integration would rotate the entire visible coil every time the window
advanced. Per-sample `n(t)` is computed with a single O(N) merge-walk over the
time-sorted `store.mse` array (points are generated in time order, so this
avoids a per-sample binary search). Strand `k` (TP9/AF7/AF8/TP10) adds a fixed
phase offset `k·π/2`, producing the 90°-braided appearance.

### Stage 3 — EEG radial displacement & quality ghosting

Each strand's raw EEG (`store.eeg.channelSlice`, stride-4 decimated) displaces
its centerline radially:

```
eegNorm = clamp(µV / EEG_SCALE, -1.5, 1.5)     // EEG_SCALE = 200 µV, from §3/§6
displaced = center + aRadial · eegNorm · EEG_GAIN      // EEG_GAIN = 0.70
```

A `NaN` sample (pre-session, a gap, or disconnect) forces `eegNorm = 0` and
alpha to 0 — the strand is simply invisible over that stretch rather than
snapping to a spike, so a session "grows" visibly from nothing and fades
across a dropout instead of spiking.

Per-channel raw signal quality (`store.rawQualityAt(t)`, §9) maps to an opacity
weight — `good = 1.0`, `marginal = 0.5`, `poor = 0` (same convention as
`EntrainmentManager`/`ComplexityManager`) — multiplied into the fragment
alpha. Quality is cached at one value per second per channel
(`_qualityWeights`), recomputed only when `floor(cursor·2)` changes, since
`rawQualityAt` costs a 1 s RMS scan and would otherwise run `N` times per
rebuild. The raw grade is used rather than the held one so that the ghosting
falls on the bad samples themselves, not seconds after them.

### Stage 4 — Head pose (from stored accelerometer)

`headPoseAt(t)` re-derives the same tilt angles as §5's live pipeline —
`pitch = atan2(-x, √(y²+z²))`, `roll = atan2(y, z)` — but from a **0.5 s
trailing mean** of the stored accelerometer (`store.accel`, last 26 samples at
`IMU_FS = 52`) rather than a running EMA, since scrub playback has no filter
state to carry forward from one query to the next; the short trailing window
plays the same "reject vibration/jerk, keep slow head movement" role §5's
`ACC_ALPHA = 0.08` EMA does live. Returns `null` when the window has no
samples of any axis.

`HelixView` eases the inner group's rotation toward this target every frame
rather than snapping to it. The target is an **offset from the face-on base
tilt**, so a neutral head shows the circle end-on and tilting swings toward
the profile view — with `POSE_GAIN = 2.0`, ~45° of head pitch
(`π/2 / POSE_GAIN`) reaches the full side view. The offset is measured not
from absolute gravity but from a **slowly-adapting neutral-pose baseline**
(`poseRef`, EMA with `POSE_REF_TAU = 6 s`): a headset worn at an angle, or a
tilt the user holds, relaxes back to the face-on view over ~6 s instead of
parking the form off-axis indefinitely, while transient head movement still
swings the view immediately (the baseline barely moves within `POSE_TAU`):

```
poseRef += (pose - poseRef) · (1 - exp(-dt / POSE_REF_TAU))
target   = { rotX: FACE_TILT_X + (pitch - poseRef.pitch) · POSE_GAIN,
             rotZ: (roll - poseRef.roll) · POSE_GAIN }
rotation += (target - rotation) · (1 - exp(-dt / POSE_TAU))     // POSE_TAU = 0.25 s
```

A `null` pose (no accel data) eases the rotation back toward the face-on
neutral rather than special-cased. On top of pose, an always-on **idle spin**
(`IDLE_SPIN_RAD_S = 0.05` rad/s, about the helix's own axis — in-plane
rotation when face-on) keeps the form presentationally alive even with a
static head.

**Sharp head rotations send the form spinning.** Two damped spin velocities
live on an *outer* group in screen space: a rapid head turn (gyro **z**, the
yaw axis when upright) spins it left/right about screen-y, and a quick nod
(gyro **y**) tumbles it up/down about screen-x. Only sharp movement counts —
a gyro mean below `SPIN_THRESH_DPS = 100` dps imparts nothing, so slow head
motion never drifts the form. Impulses integrate over **session time
traversed** (`dCur = clamp(Δcursor, 0, 0.1)`), not wall-clock time, so a
paused playhead parked on a sharp movement can't wind the spin up without
bound and replay reproduces the same kick; the wind-down runs on wall-clock
`dt` like the idle spin:

```
spinVel = (spinVel + gate(gyro) · SPIN_GAIN · dCur) · exp(-dt / SPIN_DAMP_TAU)
rotation += spinVel · dt        // per axis: gyro-z → screen-y, gyro-y → screen-x
```

`SPIN_GAIN = 0.05` rad/s per degree of sharp rotation, `SPIN_DAMP_TAU = 2.0` s.
Since an exponentially damped velocity `v₀` sweeps a total angle of `v₀ · τ`,
a brisk ~60–90° head movement (`v₀ ≈ 3–4.5` rad/s) carries the form through at
least one full revolution before winding down. Each gyro channel is the mean
over the 0.25 s before the cursor (0 if none).

**Settling back after a spin.** Only the spin *velocity* decays above — the
accumulated rotation would otherwise leave the form stranded at whatever
angle the spin ended on. Once the remaining spin speed
(`|velX| + |velY|`) drops below `SPIN_SETTLE_VEL = 0.3` rad/s, a return
spring eases each outer-group axis toward its **nearest multiple of 2π**
(identity orientation via the shortest arc, ≤ π):

```
rotation += (round(rotation / 2π) · 2π - rotation) · (1 - exp(-dt / SPIN_RETURN_TAU))
```

`SPIN_RETURN_TAU = 1.2` s. Together with the pose baseline above, this
guarantees the view always comes back to the face-on default a few seconds
after any amount of head movement.

### Stage 5 — Heartbeat pulse propagation

The pulse phase comes from `SessionStore.pulseAt(cursor)` — §4b's
accelerometer-conditioned harmonic fit of the stored PPG, which returns
`{ phase, hz, w }` with `phase ≡ 0 (mod 2π)` at systolic peaks, C¹-smooth
between fits and locked to the observed beats. It is cursor-derived, so the
pulse **freezes when playback pauses** — scrub-correct, same as everything
else in this view. Three view-side steps make it read as one clean beat:

- **Reliability gate.** Pulse amplitude is `PULSE_AMP · gain`, with `gain`
  eased over `PULSE_GAIN_TAU = 1 s` toward `smoothstep(PULSE_W_LO = 0.25,
  PULSE_W_HI = 0.55, w)`: a clean fit pulses at full depth, a motion-artifact
  stretch fades the pulse out rather than letting it jitter, and no PPG at
  all (`pulseAt` null) fades it to zero.
- **Jump absorber.** During continuous playback (cursor step <
  `PULSE_SEEK_S = 0.25` s) any discontinuity in the phase source beyond what
  the rate predicts over the step — in practice the live edge, when the next
  fit lands and replaces the extrapolation — is folded into an offset that
  decays with `PULSE_JUMP_TAU = 1.5 s`, so the visible pulse bends rather than
  skips. A seek resets the offset: the phase snaps to the new position.
- **One waveform everywhere.** Strands, motes and clouds all use the same
  cubed-cosine shape, `s = (cos φ + 1)/2`, `pulse = s³` (sharp systolic rise,
  slow diastolic decay), so the whole scene breathes together.

The strand fragment shader propagates it down the helix from the newest
point:

```
ph    = uPulsePhase − (age / PULSE_VEL) · uOmega     // age = seconds since the head
s     = (cos(ph) + 1) / 2
pulse = s³ · uPulseAmp
```

`uOmega = 2π · hz`; `PULSE_VEL = 20.0` seconds-of-helix-age traversed per
second of phase — at a resting 60 bpm (1 Hz) that puts one full wavelength
every 20 s of age, so roughly 3 bands are visible across the 60 s window at
once.

### Stage 6 — Rendering split & rebuild throttle

Work is split between an infrequent CPU pass and a per-frame GPU pass:

- **CPU, throttled to cursor movement** (`_rebuild`): integrates the
  centerline (θ/y/r per Stage 2), radial and finite-difference tangent
  vectors, normalized EEG value and quality weight (Stage 3) into the dynamic
  `BufferAttributes` (`position`, `aRadial`, `aTangent`, `aData`). It reruns
  only when `|cursor - _builtCursor| > REBUILD_EPS_S = 0.08` s — about 12 Hz
  while following live, instantly on any seek, and never while paused. A full
  rebuild of all 4 strands (3840 points each) measures ≈0.5–1.5 ms, so no
  incremental/ring-shift update is needed for v1 (noted as the escape hatch if
  a slower device needs it). The static `aStatic` attribute (`side`, `age`)
  is written once at strand creation — index `i` always means the same age in
  this right-anchored window, so it never changes.
- **GPU, every frame**: the vertex shader applies the EEG radial displacement
  and expands the centerline into a camera-facing ribbon
  (`± HALF_WIDTH · normalize(cross(tangent, viewDir))`, `HALF_WIDTH = 0.03`,
  tapered thinner toward the tail); the fragment shader draws the traveling
  pulse (Stage 5), softens the ribbon edges, and modulates brightness by EEG
  magnitude and quality (Stage 3).

**Recency emphasis** — the newest data is the subject; history recedes but
stays legible, and regains prominence when the form swings to the profile
view:

- *Age fade*: fragment alpha × `mix(1, FADE_MIN, smoothstep(0, 0.9, age/60))`
  (`FADE_MIN = 0.15`) — the oldest coils sit at 15 % opacity.
- *Head glow*: brightness + `HEAD_GLOW · smoothstep(HEAD_GLOW_S, 0, age)`
  (`HEAD_GLOW = 0.35`, `HEAD_GLOW_S = 4 s`) lifts the newest few seconds.
- *Width taper*: the ribbon taper runs `TAIL_TAPER = 0.3` → 1.0 over age
  (was 0.6 → 1.0).
- *Perspective*: the camera is wide and close (FOV 60°, `z = 7.2` vs the
  original 45°/`z = 9`), so in the face-on view the oldest coils — farthest
  from the camera along the axis — render ~2.4× smaller than the head.

Blending is additive (`THREE.AdditiveBlending`, `depthWrite: false` — no
sorting needed) and assumes the near-black `--color-bg` (`#000000`): strands
and pulses brighten where they overlap instead of occluding each other.

Strand colors come from a themed palette rather than the panel grid's
per-channel `EEG_TOKENS`: each palette (`PALETTES` in `HelixView.js` —
Aurora, Ember, Violet, Ocean, Moon) is a family of four close-hue colors, one
per electrode in TP9/AF7/AF8/TP10 order, related enough to read as one form
under additive blending but varied enough to follow a single strand. The
palette button next to `◉ Helix` cycles them live (uniform update only, no
rebuild); the choice persists per browser in `localStorage`
(`nouscope-helix-palette`).

`HelixView` owns its own `requestAnimationFrame` loop, started by
`setVisible(true)` and stopped when hidden — the `Scrubber`'s own loop skips
frames when nothing is dirty (e.g. while paused), which would freeze the pose
easing and idle spin along with it. `renderAt(store, cursor)`, called from the
same scrubber fan-out that feeds `AnalysisDisplay`, only caches the store and
cursor; all per-frame work happens inside `_frame`.

### Stage 7 — Particle backdrop

A field of `PARTICLE_COUNT = 1400` soft additive motes (`THREE.Points`, one
draw call) fills the space behind and around the helix. It sits directly on
the scene — a fixed field the helix rotates *within*, not something that
swings with head pose. The entire animation is a pure function of each
mote's static attributes (`position`, `aSeed`) and a `uTime` uniform, so the
CPU cost per frame is one uniform write:

- **Drift**: constant `PARTICLE_DRIFT = 0.3` world-units/s toward the viewer
  — the same direction time flows along the helix — wrapping in the vertex
  shader between `PARTICLE_FAR = −24` and `PARTICLE_NEAR = +5` (world z),
  with a gentle seeded per-mote x/y sway. Alpha fades in over the 6 units
  after the far plane and out over the 4 units before the near plane, so
  motes never pop.
- **Twinkle**: seeded sinusoidal brightness (0.1–1.0) at 0.3–1.5 rad/s.
- **Heartbeat breathing**: the same reliability-gated cubed-cosine pulse
  value the strands use at the cursor (Stage 5) is passed as `uPulse` — motes
  brighten ~50 % at each systole, and sit at their base level when there's no
  reliable pulse. This is the one data-driven quantity in the field; drift and
  twinkle run on wall-clock time like the idle spin (presentational, not
  scrub-tied).
- **Color**: each mote mixes between the first and last colors of the active
  strand palette (`uColorA`/`uColorB`, updated live by the palette button).

Point size attenuates with view depth (clamped), scaled by the device pixel
ratio; the sprite is a radial `smoothstep` disc. `frustumCulled = false`
(the shader wraps z past the static positions' bounds).

### Stage 8 — Cloud backdrop

Behind everything, a fullscreen field of slowly swirling clouds — the
backdrop the motes drift through. It is rendered off-screen into a
`WebGLRenderTarget` at `CLOUD_RES = 0.4` × the canvas's CSS size (clouds are
smooth, so the linear upsample is invisible and the fill cost stays small on
integrated GPUs) and blitted as the first draw of the main scene (no depth),
with the additive strands and motes composited over it.

**Form.** Quilez-style domain-warped fbm over 3-D value noise (quintic
interpolation, 5 octaves, time as the third axis so the field evolves rather
than scrolls, keeping coordinates bounded):

```
q = R · (fbm(p, t) , fbm(p + o₁, t))            − 0.5
r = R · (fbm(p + warp·q + o₂, t), fbm(p + warp·q + o₃, t)) − 0.5
f = fbm(p + warp·r, t)
```

where `R` is a rotation by `ang = swirlRange · 2·(fbm_low(p·0.3, t·0.02) − 0.5)`
— a large-scale, slowly evolving rotation field applied to the warp
direction. That rotation is what turns drifting bands into eddies: with
`ang ≈ 0` the warp merely stretches the field; as the angle range grows the
warp curls around the low-frequency noise's extrema.

**Entropy coupling.** `n = clamp(complexityAt(cursor) / MSE_Y_MAX, 0, 1)`
(the same normalization Stage 2 uses), eased over `CLOUD_SWIRL_TAU = 5 s` —
"loosely coupled": the form drifts toward a new regime instead of snapping
with each 5 s MSE update. Every shape parameter is a `mix` on the eased `n`,
so the coupling is continuous:

| Parameter | calm (n = 0) | complex (n = 1) | Effect |
|---|---|---|---|
| horizontal stretch `p.x ×` | 0.55 | 1.0 | long laminar bands → isotropic curls |
| warp amplitude | 1.0 | 2.8 | gentle drift → strong folding |
| swirl angle range | ±0.5 rad | ±3.4 rad | bands → tight eddies |
| octave gain | 0.46 | 0.58 | soft → rough fine detail |
| pace (cloud-s per wall-s) | `CLOUD_PACE_CALM = 0.7` | `CLOUD_PACE_OPEN = 1.4` | slower → livelier |

Cloud time is accumulated on the CPU (`cloudT += dt·pace(n)`) so a changing
pace never jumps the field. It runs on the wall clock like the idle spin —
presentational; only its *shape* is data-tied.

**Heartbeat.** The Stage 5 pulse is applied twice: a brightness lift of
`CLOUD_PULSE_LIFT = 0.22` at systole, and a radial dilation of the sampling
coordinates by `CLOUD_PULSE_DILATE = 0.03` from the screen center — the whole
field breathes outward on each beat. Because the pulse source is beat-locked
and reliability-gated, this reads as a clean breath rather than a flicker.

**Tone.** Density `body = smoothstep(0.28, 0.80, f)` tinted with the
palette's second color (×0.42), `bright = smoothstep(0.55, 0.95, f)` blending
toward the first (×0.55), plus a highlight in the fourth color where the warp
is strongest (`|r|`, ×0.22). A radial darkening (×0.35 at the center) keeps
the helix the subject, and a soft vignette fades the corners. Colors follow
the palette button live.

### View toggle & context budget

`◉ Helix` swaps the panel grid for the helix view in place — same store,
scrubber, and cursor throughout. Because `AnalysisDisplay` alone holds 5 WebGL2
contexts and browsers cap live contexts at roughly 8–16 total (§12's per-track
panel cap hits the same ceiling from a different direction), the hidden
renderer's contexts are suspended while the other is shown: `suspend()`
disposes the renderer, forces context loss, and replaces the canvas with a
clone (a lost WebGL context can never be revived on the same canvas) — the
same pattern `AnalysisDisplay.suspend()`/`resume()` already used. `resume()`
recreates the GL state lazily the next time that view is shown.

### Constants

| Constant | Value | Role |
|---|---|---|
| `HELIX_STRIDE` | 4 | EEG decimation, 256 → 64 Hz |
| `HELIX_HEIGHT` | 6.0 | World units spanned by the 60 s window |
| `R_MIN` / `R_MAX` | 0.6 / 1.6 | Radius at `n=0` / `n=1` |
| `TURNS_CALM` / `TURNS_OPEN` | 0.28 / 0.12 turns/s | Turn rate at `n=0` / `n=1` |
| `DEFAULT_N` | 0.4 | Normalized complexity before any MSE exists |
| `EEG_GAIN` | 0.70 | World units of radial deflection per `EEG_SCALE` µV |
| `HALF_WIDTH` | 0.03 | Ribbon half-width, world units |
| `BASE_OPACITY` | 0.85 | Base fragment alpha before quality/pulse |
| `POSE_GAIN` | 2.0 | Head pitch/roll offset → form rotation |
| `POSE_TAU` | 0.25 s | Easing time constant toward target pose |
| `POSE_REF_TAU` | 6.0 s | Neutral-pose baseline adaptation |
| `IDLE_SPIN_RAD_S` | 0.05 rad/s | Always-on presentational spin |
| `SPIN_THRESH_DPS` | 100 dps | Gyro gate below which head motion imparts no spin |
| `SPIN_GAIN` | 0.05 | Degrees of sharp rotation → rad/s of spin velocity |
| `SPIN_DAMP_TAU` | 2.0 s | Spin velocity decay |
| `SPIN_SETTLE_VEL` | 0.3 rad/s | Remaining spin below which the return spring engages |
| `SPIN_RETURN_TAU` | 1.2 s | Easing back to face-on after a spin |
| `PULSE_VEL` | 20.0 | Seconds-of-helix-age traversed per second of phase |
| `PULSE_AMP` | 0.5 | Brightness modulation depth |
| `FADE_MIN` | 0.15 | Strand alpha multiplier at the oldest sample |
| `TAIL_TAPER` | 0.3 | Ribbon width multiplier at the oldest sample |
| `HEAD_GLOW` / `HEAD_GLOW_S` | 0.35 / 4 s | Brightness lift at the head and its span |
| `PARTICLE_COUNT` | 1400 | Backdrop motes |
| `PARTICLE_SPREAD` | 9 | x/y half-extent of the particle field |
| `PARTICLE_NEAR` / `PARTICLE_FAR` | +5 / −24 | z wrap planes of the drift |
| `PARTICLE_DRIFT` | 0.3 | World units/s toward the viewer |
| `PULSE_W_LO` / `PULSE_W_HI` | 0.25 / 0.55 | Reliability range over which pulse amplitude ramps 0 → 1 |
| `PULSE_GAIN_TAU` | 1.0 s | Pulse amplitude easing |
| `PULSE_JUMP_TAU` / `PULSE_SEEK_S` | 1.5 s / 0.25 s | Phase-jump absorber decay; cursor step that counts as a seek |
| `CLOUD_RES` | 0.4 | Cloud render-target scale vs CSS size |
| `CLOUD_SWIRL_TAU` | 5.0 s | Entropy → swirl easing |
| `CLOUD_PACE_CALM` / `CLOUD_PACE_OPEN` | 0.7 / 1.4 | Cloud time rate at n = 0 / 1 |
| `CLOUD_PULSE_LIFT` / `CLOUD_PULSE_DILATE` | 0.22 / 0.03 | Cloud brightness lift / radial dilation at systole |
| `REBUILD_EPS_S` | 0.08 s | Cursor movement that triggers a CPU rebuild |

These are isolated aesthetic knobs — tuning them never touches the structural
formulas above.

### Graceful degradation

All fall out of the design above rather than being special-cased: no MSE yet
→ `DEFAULT_N` mid-tightness; `NaN` EEG (pre-session, a gap, or disconnect) →
invisible, so a strand visibly grows as the session lengthens and fades across
a dropout rather than spiking; no PPG, or a fit too unreliable (motion
artifact) → the pulse gain eases to 0: flat strand brightness, and clouds and
motes stop breathing but keep swirling, drifting and twinkling; no MSE yet →
clouds sit at the `DEFAULT_N` mid-swirl; no
accel → rotation eases toward neutral instead of a stale pose (and the pulse
fit runs without its motion model); loaded `.jsonl`
files take the identical path, since every quantity is derived from
store + cursor with no live-manager dependency.

### Cross-references

- §4b (`PulseTracker`) for the beat-locked phase, rate and reliability
  `pulseAt` supplies to Stage 5; §4 for the live oscillator's cubed pulse
  shape this view's shaders share (cosine form, peak at phase 0).
- §7 (MSE) for the `complexity` scalar Stage 2 and Stage 8 both normalize by
  `MSE_Y_MAX`.
- §5 (IMU/head pose) for the atan2 tilt formulas `headPoseAt` re-derives from
  stored accelerometer data.

---

## §12 — The Multi-Track Tab — Independent File Review

A second tab (`Session` / `Multi-Track` switcher at the top of the page) for
reviewing several loaded `.jsonl` recordings side by side, GarageBand-style: a
vertical stack of tracks, each its own quality ribbon + graphs, all scrubbed by
one shared master transport. It is a **separate, independent feature** from
the single-session view documented above — **file-review only, no live EEG
connection** (an explicit product decision: this tab never touches
`EEGManager`/`RecordingManager`/`AudioManager`), and shares no DOM ids, no
CSS classes, and no runtime state with §1–§11's view. Switching tabs only
toggles which `<main>` is visible; the original tab's live connection (if any)
keeps running underneath exactly as it always has.

- `src/js/MultiTrackApp.js` — the tab's orchestrator: a `TrackManager` + a
  `MultiTrackScrubber` + the `↑ Add track` file input. No managers, no
  recording, no audio.
- `src/js/ui/Track.js` — one loaded recording: a `SessionStore` plus the
  `MultiTrackDisplay` that draws it, plus its own header (label, an
  in-place "↑ Replace" button, link/offset, graph-select menu) and timeline
  strip (quality ribbon + event ticks).
- `src/js/ui/TrackManager.js` — owns the track stack: mounting, `maxDuration()`,
  focus (for keyboard routing to an unlinked track).
- `src/js/ui/MultiTrackDisplay.js` — sibling of `AnalysisDisplay`, scoped to a
  cloned `#mt-track-lane-template` instance per track (rather than the
  original's page-global `an-*` ids) so N tracks can each own an independent
  set of canvases/readouts.
- `src/js/ui/MultiTrackScrubber.js` — sibling of `Scrubber`, the master
  transport; its own `mt-scrub-*` ids so nothing collides with the original
  tab's `#scrub-*` ids.
- `src/js/ui/timelineDecor.js` — quality-ribbon/event-tick painters shared by
  every track's timeline strip (not tab-specific; a plain, stateless module).
- `src/scss/includes/_multitrack.scss` — every rule is `mt-`-prefixed (aside
  from the `an-*` canvas/readout classes `MultiTrackDisplay` queries and pure
  color-utility classes like `.glyph-*`/`.quality-dot`/`.scrub-*`, none of
  which carry any override in `base.scss` that could leak either direction).
  `main[hidden] { display: none }` also lives here: `reset.scss`'s
  `main { display: block }` is an author rule that beats the `[hidden]`
  attribute's UA default regardless of specificity — harmless with the
  original single `<main>` (never toggled), but would otherwise leave whichever
  tab's `<main>` is "hidden" still rendered full-size underneath the visible one.

### Multi-track model

Each `Track` pairs one `SessionStore` with one `MultiTrackDisplay`. A track's
rendered time is its **effective cursor**:

```
effectiveCursor = track.linked
  ? clamp(masterCursor + track.offsetSeconds, 0, track.duration())
  : track.ownCursor
```

`offsetSeconds` lets recordings started at different real times line up on one
shared timeline. Unlinking a track (the 🔗/⛓️‍💥 button in its header) freely
scrubs it via `ownCursor`, ignoring the master entirely until re-linked — its
timeline strip still shares the master's coordinate frame, so the offset stays
visible even while unlinked.

**Per-track timeline strip**: `timelineDecor.js` paints each track's own
ribbon+ticks in the strip's shared `[0, masterDuration]` coordinate frame — a
track's local time `t` lands at position `t − offsetSeconds`, the inverse of
the `effectiveCursor` formula above — so a track's data visibly shifts
left/right as its offset changes. Clicking a track's own strip seeks the
**master** cursor if linked, or the track's own `ownCursor` if unlinked
(`frac × masterDuration + offsetSeconds`, inverting the same transform).
A `TrackManager.focusedTrack` (set by clicking anywhere in a track's row, or
cleared by clicking outside any track) lets the master's ←/→ keyboard
shortcuts redirect to an unlinked track's own cursor; the focused track is
visibly marked with an accent-colored edge + ring (`.mt-track.focused` in
`_multitrack.scss`).

### Graph-select menu — per-track panel cap

Each track's header has a "☰ graphs" pop-out (a native `<details>`/`<summary>`,
needing no hand-rolled outside-click JS) listing all 8 panels as checkboxes,
capped at **4 enabled per track** (`Track.js: MAX_PANELS`) — enforced in the
change handler, not just visually; past the cap, the remaining checkboxes
disable themselves until one is unchecked.

The cap exists because each *line-plot* panel (EEG, bands, MSE, PPG, IMU — the
3 spectrograms are 2D canvases and don't count) holds its own **WebGL
context**, and browsers cap live contexts at roughly 8–16 total; several
tracks each showing all 5 line panels would blow past that.
`MultiTrackDisplay` allocates a panel's context **lazily**, only the first
time it's enabled (`_ensurePanel(key)`), and frees it the moment it's
disabled — deleting the `WebglLineRoll`'s GPU buffers/program and calling
`gl.getExtension('WEBGL_lose_context').loseContext()` (`_disposePanel(key)`).
`renderAt`/`resize` skip any panel key absent from the enabled set. New tracks
default to `{eeg, bands, spec}` (`Track.js: DEFAULT_PANELS`), leaving one slot
free for the user to fill.

### Master transport

`MultiTrackScrubber` owns exactly one piece of view state: the master
playhead cursor. Duration is supplied by a `setDurationSource` callback
(`TrackManager.maxDuration()` — the longest track), and there is no live-edge
concept in this tab (`setLiveDurationSource` always resolves to `null`, so
"● LIVE" stays hidden — this tab has no live track to follow). A
`requestAnimationFrame` loop advances the cursor at `speed × realtime` while
playing and otherwise renders only when dirty (seek, or a track's own
`ownCursor`/`offsetSeconds`/`linked` changing — those call `markDirty()` since
they don't move the master cursor but still need a redraw). Each render calls
one `onFrame(cursor)` callback, fanning out to every track's
`renderAt`/`renderTimeline`.
