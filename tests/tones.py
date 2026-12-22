"""The demo's recordings in steady tones: the same people saying the same words, each turn two seconds of its speaker's
own tone, and each word an even share of its turn, so a test knows what is heard at every sample."""

from __future__ import annotations

import io
import math
import struct
import wave
from collections.abc import Sequence

from scripts.seed_demo_corpus import SAMPLE_RATE, Recording, SpokenTurn


#: Each speaker's voice: a fundamental and its overtones' weights, so the two are told apart by ear.
VOICES: dict[str, tuple[float, tuple[float, ...]]] = {"A": (196.0, (1.0, 0.5, 0.25)), "B": (294.0, (1.0, 0.35, 0.15))}
#: How many samples a turn lasts.
TURN = 2 * SAMPLE_RATE


def toned(spoken: Recording) -> Recording:
    """``spoken`` with a tone in place of each voice."""
    turns = [
        SpokenTurn(
            speaker=turn.speaker,
            start=i * TURN,
            end=(i + 1) * TURN,
            words=[
                (word, i * TURN + round(n * TURN / len(turn.words)), i * TURN + round((n + 1) * TURN / len(turn.words)))
                for n, (word, _, _) in enumerate(turn.words)
            ],
        )
        for i, turn in enumerate(spoken.turns)
    ]
    sound = _wav([turn.speaker for turn in turns])
    return spoken.model_copy(update={"turns": turns, "samples": len(turns) * TURN, "sound": sound, "mime": "audio/wav"})


def _wav(speakers: Sequence[str]) -> bytes:
    """A mono 16-bit WAV of one turn per speaker named, each tone pulsed at a syllable's pace and faded at both ends so
    turns do not click."""
    frames = bytearray()
    for speaker in speakers:
        fundamental, overtones = VOICES[speaker]
        norm = sum(overtones)
        for i in range(TURN):
            t = i / SAMPLE_RATE
            tone = sum(weight * math.sin(2 * math.pi * fundamental * (n + 1) * t) for n, weight in enumerate(overtones)) / norm
            syllables = 0.55 + 0.45 * math.sin(2 * math.pi * 4.0 * t) ** 2
            fade = min(1.0, i / 800, (TURN - i) / 800)
            frames += struct.pack("<h", int(12_000 * tone * syllables * fade))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(SAMPLE_RATE)
        out.writeframes(bytes(frames))
    return buf.getvalue()
