# The demo's recordings

Three short Swedish recordings of two people taking turns, which `scripts/seed_demo_corpus.py` writes as the demo
dataset `recordings`: each a FLAC file (one channel, 16 bits, 16,000 samples a second), and `recordings.json`, which
says who speaks each word and between which samples.

The lines are invented for this repository. They were said on 2026-12-22 by a synthetic voice, Piper's
[`sv_SE-nst-medium`](https://huggingface.co/rhasspy/piper-voices) (the voice's files are under the MIT licence; it was
trained from scratch by KBLab on Språkbanken's NST recordings, which are CC0), with `piper-tts` 1.9.2, which is not part
of this repository. One voice says both parts: B is said slower and played 6/5 as fast, so that its pitch and the size
of its mouth are another's. Each turn lies at -21 dBFS RMS, with 0.4 s between turns and 0.3 s before the first and after
the last. A word's samples are the voice's own durations of its sounds, not a recognizer's guess.
