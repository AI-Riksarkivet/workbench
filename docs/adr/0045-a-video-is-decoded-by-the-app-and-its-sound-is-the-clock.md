# 0045. A video is decoded by the app, drawn from a ring of textures, and its sound is the clock (2026-12-11)

**Status:** accepted. Source: the row WB-153 (#72); the owner chose path A′ and approved mediabunny (MPL-2.0) in its
comments, on the measurements recorded there.

## Context

The labeling canvas drew a video's frames from a hidden `<video>` element: each frame the element presented was copied
into the image stage's texture (#65). The element knows times, not frames. A step was a seek to the middle of the next
frame at the declared rate, a keyframe matched the playhead within half a frame, and which frame a paused element
shows for a time is the browser's choice. For a file with B-frames, an edit list or uneven frame times, the frame an
annotator labelled could be one off with nothing saying so, and stepping back was a seek that decoded a whole group of
pictures each time.

The design (`docs/design/renderer.md` §4, as first written) split the work in two: the element while playing (an
external texture, no copy) and WebCodecs while paused, with a hand-over between two clocks. The owner's measurements
on #72 replaced it with one path, A′: WebAudio shifts pitch at 0.5× and 2× while `<audio>` keeps it (1005-1014 Hz for
a 1 kHz tone); the app's own decoder drew the exact frame in every probe at 0.5× and 1×; `getSample` from mediabunny's
own decoder took 80 ms at 1080p and 230-300 ms at 4K, a warm decoder 6-7 ms a frame.

## Decision

- **One path draws a video: the app's own.** mediabunny (`mediabunny`, pinned exactly; MPL-2.0, unmodified, named in
  `NOTICE`) reads the file's sample table from the signed link by byte ranges, one group of pictures at a time. A
  WebCodecs `VideoDecoder` decodes it. Each frame decoded is copied once into a ring of textures on the image stage
  (`PictureStage.frameSlot`, `writeFrameSlot`, `showFrameSlot`) and its `VideoFrame` closed in the same callback. The
  stage draws from the ring playing and paused. There is no external texture and no hand-over.
- **A frame is copied the browser's way** (`copyExternalImageToTexture` into an `rgba8unorm` slot), whatever its format,
  colour space or place in memory, and the decoder is fed no more than 20 MiB of frames an animation frame, each frame
  counting its bytes in the ring and 1 MiB: a refill after an open or a long jump is spread over several (measured on the
  owner's 720 × 576 H.264 4:2:2 film before any bound, in Chromium's trace: 84 copies, 138 MiB, in one animation frame, which took up to 87
  ms; `docs/design/renderer.md` §4.2 holds why bytes and not frames). Copying an I420 or NV12 frame's planes (`VideoFrame.copyTo`
  and `r8unorm` textures the picture's shader converts) was built, measured and taken out (owner, 2026-12-12): on a
  software decoder's 4K frame on an NVIDIA GPU in Chromium 159 the browser's copy took about 17 ms and the planes about
  2.6 ms, but the owner's corpus is H.264 4:2:2, which the planes never take. It is the measured option for when 4K
  matters; importing the frame as an external texture and drawing it once into the slot is the other, not measured.
- **A hidden `<audio>` playing the same file is the sound and the clock**, its pitch kept at every rate
  (`preservesPitch`). While playing, the frame drawn is the one the clock names: a clock that runs at the wall clock
  times the rate and is pulled toward the element's reading (taking a jump past 0.25 s at once, never stepping back),
  less the output's latency, and never before where playing began (`SmoothedClock`). A pause stops it, and playing
  again starts it where the element was put. While playing, the ring's window follows the clock's frame, not the frame
  last drawn: a decoder that falls behind draws the latest frame it has before the clock's, and is wanted at the
  clock's frame, so it catches up instead of holding the picture still.
- **Paused, the playhead is a frame of the file's table, not a time.** A frame is (its presentation time as an integer
  in the track's resolution, its decode order). A step goes to the frame beside the shown one in presentation order, a
  seek to the frame a time falls in, and the clock is put a quarter of the way into the frame shown, so playing again
  starts on it. A label's time is the unit of the item's declared base whose start is nearest the frame's start
  (`atUnit`, #95).
- **Feeding follows fixed rules** (`packages/timeline/src/film/feed.ts`, `decoder.ts`): go on past the wanted frame until it comes
  out; cross into the next group, never stop at a group's end; never flush on a step, only once when the file's last
  sample is fed; no chunk while the decoder's queue holds 4, resumed on its `dequeue`; restart at the wanted frame's
  keyframe otherwise, a keyframe the browser can start from (mediabunny's `verifyKeyPackets`: an open group's
  keyframe is not one), and the group before it when the wanted frame leads its keyframe; at most 2 restarts for one
  frame, after which the file keeps the element's path. A decoder found closed is made again. A chunk's timestamp is
  its frame's time in the track's own units, so outputs are matched to frames exactly, oldest first among frames
  sharing one.
- **The ring is bounded in bytes**, 256 MiB by default (32 frames at 1080p and 8 at 4K), a third of it behind the playhead,
  so stepping back is a lookup. A frame outside the window is closed without a copy, and so is a frame an edit list
  trims. A frame larger than the GPU's texture side is refused when the file is opened. Paused, a long jump shows only
  a frame within 3 frames of its target, else the old frame stays, with a spinner after 400 ms, gone once playing.
- **The demuxer's reads outlive the link.** Each read takes the link the app's media links loader serves now, which
  signs a new one before the old one lapses; a read the viewer refuses all the same (401, 403, 410) has a fresh link
  signed once, shared by every read waiting, and is sent again on it.
- **A file the app cannot draw exactly keeps the element's path, and says so** ("Frames are approximate for this
  video: <reason>", the library's own words in its tooltip): a format other than MP4, MOV, WebM or Matroska, no video
  track, a codec `VideoDecoder.isConfigSupported` refuses, a timeline of several edits, a picture its file turns,
  frames larger than the GPU's textures, or a failure later (the decoder's error, a read that cannot be signed again,
  a frame that does not come out), from which the element's path goes on at the frame shown. Where the element cannot
  decode the picture either (HEVC in Chromium without a platform decoder), the stage says the picture cannot be shown,
  and why, and the sound plays. Every opening is bounded (30 s).
- **The two readers' zeros are not compared at run time.** The element and mediabunny each apply the file's edit
  list; the suite holds them to FFmpeg's times on every test film (`film.spec.ts`), and a file whose timeline either
  reader doubts keeps the element's path.
- **The explorer's player keeps the element's path** for now: it labels nothing, and this row is the labeling canvas's.

## Consequences

- With a sample table, nothing assumes a rate: the 25 fps fallback, the middle-of-frame seek and the half-frame
  tolerance are not used on a decoded file. They remain only on the element's path.
- The app reads the same file twice, once for the sound and once for the frames; the second is byte ranges of the
  sample table and the groups it decodes, by the app's own byte source (`packages/timeline/src/film/byte-source.ts`): a read
  nothing held or on its way covers starts its own closed-range request at once, a read-ahead follows a film read on
  from one place, and 24 MiB of recent ranges are held (`docs/design/renderer.md` §4.1).
- Every video's frames cost one copy each, playing too. The owner's measurements put that well inside a frame at 1080p.
  At 4K on a software decoder the browser's copy was the bound (measured on an NVIDIA GPU, Chromium 159, 2026-12-11):
  about 17 ms a frame, so at 2× the page drew 112 animation frames in 5 s and a cold step's p95 was 354 ms; copied as
  planes it drew 300 and 206 ms (`docs/design/renderer.md` §4.2 holds the readings). 4K is not the corpus's, and those
  are its numbers until it is. The ring stays at 256 MiB: 8 frames at 4K.
- Smoothness while playing (frames skipped and missed, the share drawn on the element's frame, the clock's error) is
  read on a real GPU, never held by the suite: it moves with the animation-frame rate and the host's load. The suite
  holds that a frame the clock named and the ring held is the one drawn, at the clock's own moment.
- mediabunny's warnings and errors are its own log; the app silences its console output and reads them as reasons
  (`film.ts`), so the console stays clean and a doubted file falls back by name.
