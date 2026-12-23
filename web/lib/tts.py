#!/usr/bin/env python3
"""Synthesize one narration clip per scene and join them, reporting exact timings.

stdin:  {"voice": str | null, "lang": str, "gap": float, "scenes": [str, ...]}
        With no voice, only the timings are estimated and no audio is written.
stdout: {"duration": float,
         "scenes": [{"start": float, "end": float, "words": [{"text", "start", "end"}]}]}
"""
import asyncio
import json
import os
import ssl
import subprocess
import sys
import tempfile
import wave

import numpy as np

SR = 48000
STALL_SECONDS = 8
ATTEMPTS = 6
CHARS_PER_SECOND = {"th": 14, "en": 15, "zh": 4.8, "ja": 6.5}


def trust_custom_ca():
    """edge-tts only trusts certifi; honour SSL_CERT_FILE for networks with their own CA."""
    if os.environ.get("SSL_CERT_FILE"):
        import edge_tts.communicate as communicate

        if hasattr(communicate, "SSL_CTX"):
            communicate.SSL_CTX = ssl.create_default_context()


async def synthesize(text, voice):
    import edge_tts

    audio, words = bytearray(), []
    stream = edge_tts.Communicate(text, voice, boundary="WordBoundary").stream()
    while True:
        try:
            chunk = await asyncio.wait_for(anext(stream), STALL_SECONDS)
        except StopAsyncIteration:
            break
        if chunk["type"] == "audio":
            audio += chunk["data"]
        elif chunk["type"] == "WordBoundary":
            start = chunk["offset"] / 1e7
            words.append({"text": chunk["text"], "start": start, "end": start + chunk["duration"] / 1e7})
    if len(audio) < 512:
        raise RuntimeError("the speech service returned no audio")
    return bytes(audio), words


async def synthesize_with_retry(text, voice):
    """The free service sometimes stalls or drops a connection; a new one usually works."""
    for attempt in range(ATTEMPTS):
        try:
            return await synthesize(text, voice)
        except Exception as exc:
            print(f"attempt {attempt + 1}: {type(exc).__name__}: {exc}", file=sys.stderr)
            if attempt == ATTEMPTS - 1:
                raise
            await asyncio.sleep(1)


def decode(mp3):
    with tempfile.NamedTemporaryFile(suffix=".mp3") as f:
        f.write(mp3)
        f.flush()
        raw = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", f.name, "-f", "s16le", "-ar", str(SR), "-ac", "2", "-"],
            check=True, stdout=subprocess.PIPE,
        ).stdout
    return np.frombuffer(raw, dtype=np.int16).reshape(-1, 2)


async def main():
    job, out_wav = json.load(sys.stdin), sys.argv[1]
    texts, gap = job["scenes"], job.get("gap", 0.35)
    clips = []
    if job.get("voice"):
        trust_custom_ca()
        for mp3, words in await asyncio.gather(*(synthesize_with_retry(t, job["voice"]) for t in texts)):
            pcm = decode(mp3)
            if words:  # drop the long tail of silence the service appends
                pcm = pcm[: int((words[-1]["end"] + 0.12) * SR)]
            clips.append((pcm, words))
    else:
        cps = CHARS_PER_SECOND[job["lang"]]
        clips = [(np.zeros((int(max(2.0, len(t) / cps) * SR), 2), np.int16), []) for t in texts]

    pieces, scenes, cursor = [], [], 0
    for i, (pcm, words) in enumerate(clips):
        start = cursor / SR
        scenes.append({
            "start": start,
            "end": start + len(pcm) / SR,
            "words": [{**w, "start": w["start"] + start, "end": w["end"] + start} for w in words],
        })
        pieces.append(pcm)
        cursor += len(pcm)
        if i < len(clips) - 1:
            pad = np.zeros((int(gap * SR), 2), np.int16)
            pieces.append(pad)
            cursor += len(pad)
    if job.get("voice"):
        with wave.open(out_wav, "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes(np.concatenate(pieces).tobytes())
    print(json.dumps({"duration": cursor / SR, "scenes": scenes}))


asyncio.run(main())
