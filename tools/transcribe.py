#!/usr/bin/env python3
"""
Lightweight offline word-level transcriber for Vektor Studio (Ryzen 3 5300U / 8 GB RAM).
Optimized for Indonesian streamers (Bahasa Indonesia + ID/EN gaming slang code-switching)
using faster-whisper int8 on CPU.
"""
import argparse
import json
import re
import sys
from faster_whisper import WhisperModel

ID_SLANG_PROMPT = (
    "Halo guys, woy gila kocak banget sumpah, ngakak parah, anjay anjir buset astaga waduh, "
    "bang bro cuk bocil, gokil, mati nih tolong kabur, gg clutch nt noob, wkwk apaan sih lah hah."
)

ID_EMPHASIS_WORDS = {
    "anjir", "anjay", "anj", "gila", "kocak", "ngakak", "woy", "woi", "buset", "buseh",
    "astaga", "astagfirullah", "sumpah", "parah", "gokil", "waduh", "apaan", "mati",
    "tolong", "kabur", "aduh", "anjrit", "anjing", "bangsat", "cok", "cuk", "jancok",
    "clutch", "gg", "wtf", "bro", "bruh", "bocil", "menang", "kalah", "hancur", "meledak",
    "no", "way", "what", "wait", "hah", "lah", "kok", "kaget", "serius", "bohong",
}


def is_emphasis_word(word: str) -> bool:
    clean = re.sub(r"[^a-zA-Z0-9]", "", word).lower()
    if clean in ID_EMPHASIS_WORDS:
        return True
    if word.endswith("!") or word.endswith("?"):
        return True
    if len(clean) >= 3 and word.isupper():
        return True
    return False


ATOMIC_LABEL_PREFIXES = {
    "room", "door", "key", "floor", "level", "unit", "apt", "suite", "gate",
    "cell", "ward", "hall", "cam", "camera", "tape", "log", "file", "rule",
    "step", "part", "ep", "episode", "chapter", "scene", "day", "night",
    "shift", "no", "number", "#",
}
ATOMIC_TIME_UNIT_SUFFIXES = {
    "am", "pm", "wib", "wita", "wit", "km/h", "mph", "fps", "hz", "db", "ms",
    "sec", "min", "hr", "hrs", "hour", "hours", "day", "days", "night", "nights",
    "percent",
}


def is_atomic_pair(prev_word: str, next_word: str) -> bool:
    p = re.sub(r"[^a-zA-Z0-9:#]", "", prev_word or "").lower()
    n = re.sub(r"[^a-zA-Z0-9:#/]", "", next_word or "").lower()
    if not p or not n:
        return False
    if re.fullmatch(r"\d+(:\d{2})?", p) and n in ATOMIC_TIME_UNIT_SUFFIXES:
        return True
    if p in ATOMIC_LABEL_PREFIXES and re.fullmatch(r"#?\d+[a-z]?", n):
        return True
    return False


def group_words_into_cues(words, max_words=4, max_chars=26, max_gap=0.48):
    cues = []
    buf = []
    for w in words:
        text = (w["word"] or "").strip()
        if not text:
            continue
        item = {
            "word": text,
            "startSec": round(float(w["startSec"]), 3),
            "endSec": round(float(w["endSec"]), 3),
            "emphasis": bool(w.get("emphasis", False)),
        }
        if buf:
            gap = item["startSec"] - buf[-1]["endSec"]
            joined_len = sum(len(x["word"]) + 1 for x in buf) + len(text)
            ends_punct = buf[-1]["word"][-1:] in ".!?"
            atomic = is_atomic_pair(buf[-1]["word"], text)
            should_break = (len(buf) >= max_words or joined_len > max_chars or gap > max_gap or ends_punct)
            if should_break:
                if atomic and not ends_punct and gap <= max_gap:
                    if len(buf) > 1:
                        carry = buf.pop()
                        cues.append({
                            "id": f"cap_{len(cues) + 1}",
                            "startSec": round(buf[0]["startSec"], 3),
                            "endSec": round(max(buf[-1]["endSec"], buf[0]["startSec"] + 0.14), 3),
                            "text": " ".join(x["word"] for x in buf),
                            "words": buf,
                        })
                        buf = [carry]
                else:
                    cues.append({
                        "id": f"cap_{len(cues) + 1}",
                        "startSec": round(buf[0]["startSec"], 3),
                        "endSec": round(max(buf[-1]["endSec"], buf[0]["startSec"] + 0.14), 3),
                        "text": " ".join(x["word"] for x in buf),
                        "words": buf,
                    })
                    buf = []
        buf.append(item)
    if buf:
        cues.append({
            "id": f"cap_{len(cues) + 1}",
            "startSec": round(buf[0]["startSec"], 3),
            "endSec": round(max(buf[-1]["endSec"], buf[0]["startSec"] + 0.14), 3),
            "text": " ".join(x["word"] for x in buf),
            "words": buf,
        })
    return cues


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio_path")
    ap.add_argument("--model", default="small", choices=["tiny", "base", "small"])
    ap.add_argument("--max-words", type=int, default=4)
    ap.add_argument("--language", default="id", help="ISO language code (default 'id' for Indonesian; pass 'auto' to auto-detect)")
    args = ap.parse_args()

    model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=4)
    lang = None if args.language in (None, "", "auto") else args.language
    prompt = ID_SLANG_PROMPT if lang in ("id", None) else None

    segments, info = model.transcribe(
        args.audio_path,
        word_timestamps=True,
        vad_filter=True,
        language=lang,
        initial_prompt=prompt,
    )

    all_words = []
    for seg in segments:
        if not seg.words:
            continue
        for w in seg.words:
            txt = (w.word or "").strip()
            if not txt:
                continue
            all_words.append({
                "word": txt,
                "startSec": float(w.start),
                "endSec": float(w.end),
                "emphasis": is_emphasis_word(txt),
            })

    cues = group_words_into_cues(all_words, max_words=max(1, args.max_words))
    out = {
        "language": getattr(info, "language", lang),
        "durationSec": round(float(getattr(info, "duration", 0.0)), 3),
        "wordCount": len(all_words),
        "cues": cues,
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
