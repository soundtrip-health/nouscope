#!/usr/bin/env python3
"""Crop a Nouscope .jsonl recording to a time range (standard library only).

    python crop_recording.py in.jsonl out.jsonl --start 2:30 [--end 5:00]

Times are seconds or M:SS from the start of the recording. Either path may end
in .gz. Kept records are shifted so the new file starts at t=0, and the header's
`startedAt` moves with them. Packet counters and device timestamps are left as
recorded: readers place packets by counter relative to the first one in the file.

The music tempo in effect at the cut is carried over to t=0, since it is only
logged when it changes.
"""
import argparse
import gzip
import json
from datetime import datetime, timedelta
from pathlib import Path


def parse_time(text: str) -> float:
    """'150', '2:30' or '1:02:30' -> milliseconds."""
    seconds = 0.0
    for part in text.split(":"):
        seconds = seconds * 60 + float(part)
    if not 0 <= seconds < float("inf"):
        raise ValueError(text)
    return seconds * 1000


def crop(lines, start_ms: float, end_ms: float):
    """Yield the cropped records."""
    music = None
    started = False
    for line in lines:
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue  # torn line from an interrupted recording; readers skip it too
        if rec["type"] == "meta":
            if rec.get("startedAt"):
                t0 = datetime.fromisoformat(rec["startedAt"].replace("Z", "+00:00"))
                t0 += timedelta(milliseconds=start_ms)
                rec["startedAt"] = t0.isoformat(timespec="milliseconds").replace("+00:00", "Z")
            yield rec
            continue
        if "t" not in rec:
            raise SystemExit("This recording's raw packets have no `t` (older format); cannot crop it.")
        if rec["t"] < start_ms:
            if rec["type"] == "music":
                music = rec
            continue
        if rec["t"] >= end_ms:
            continue
        if not started:
            started = True
            if music:
                yield {**music, "t": 0}
        rec["t"] = round(rec["t"] - start_ms, 1)
        yield rec


def open_text(path: Path, mode: str):
    opener = gzip.open if path.suffix == ".gz" else open
    return opener(path, mode + "t", encoding="utf-8", newline="\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument("--start", type=parse_time, default=0.0, help="keep from here (default: the beginning)")
    ap.add_argument("--end", type=parse_time, default=float("inf"), help="keep up to here (default: the end)")
    args = ap.parse_args()
    if args.end <= args.start:
        ap.error("--end must be after --start")
    if args.output.exists() and args.output.samefile(args.input):
        ap.error("output must be a different file from input")

    with open_text(args.input, "r") as src:
        records = list(crop(src, args.start, args.end))
    times = [r["t"] for r in records if "t" in r]
    if not times:
        ap.error("nothing left in that time range")
    with open_text(args.output, "w") as dst:
        for rec in records:
            dst.write(json.dumps(rec, separators=(",", ":"), ensure_ascii=False) + "\n")
    print(f"{args.output}: {len(records)} records, {max(times) / 1000:.1f} s")


if __name__ == "__main__":
    main()
