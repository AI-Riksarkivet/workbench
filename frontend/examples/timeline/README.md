# A time line of your own

Three pages that are not the workbench, made of `@workbench/timeline` alone: one draws and changes marks on a recording,
one only shows two recordings with theirs, and one shows two films frame by frame, and marks them. They are static files,
with no server behind them, and there to be read and copied.

You need [bun](https://bun.sh), and a current Chrome or Edge on a machine with a GPU. From the root of this repository:

```sh
bun --cwd=frontend install
cd frontend/examples/timeline
bun run build && bun x vite preview --port 8093
```

Open <http://127.0.0.1:8093>. Press "Mark a bell" and drag along the waveform; drag a mark's edge or its body to change it.
A cue is a moment: one press marks it. "Only look" and "A film" are the other pages. Nothing is saved: a reload starts
afresh.

- `src/harbour.ts`: the marks, the Arrow table the time line takes, and how the files of a recording's sound are fetched.
- `src/Look.svelte`: a time line and no more. It says what is pointed at, above its lane, and what is heard now, and changes recordings.
- `src/App.svelte`: the page that draws. It holds the marks, and is told of each one drawn, changed or removed. Locked, it
  declines each selection, and nothing is changed.
- `src/Film.svelte`: a film's picture, a time line that plays it and marks it, and buttons of the page's own on both.
- `public/`: the sounds and the films, all made up, with the waveforms and the spectrograms drawn under them.
  `scripts/make_timeline_example.py` made them all, once: it shows one way to work out a waveform and a spectrogram.

`frontend/packages/timeline/README.md` says what the package takes and gives.
