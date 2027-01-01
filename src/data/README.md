# Demo session

`demo-session.jsonl.gz` is the recording behind the landing card's
**▶ Watch a demo session** button: 3.8 minutes of EEG, PPG and IMU from a Muse
headset, recorded with Nouscope on 2027-01-01 (format: `docs/algorithms.md` §8).
Music (about 122 BPM) plays throughout. The audio is not included. The first
2:30 of the original session, while the headset settled, has been cropped off.

Bob Dougherty is both the recorder and the subject, and released it into the **public domain**,
so it is not covered by the repository's MIT license and may be used freely.

It is the one recording that belongs in git. Other recordings are personal
biometric data: see "Privacy and data classification" in `docs/architecture.md`.

To replace it:

```bash
python3 analysis/crop_recording.py recording.jsonl cropped.jsonl --start 2:30
gzip -9 -n -c cropped.jsonl > src/data/demo-session.jsonl.gz
```
