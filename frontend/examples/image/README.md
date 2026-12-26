# Labels on a picture of your own

Two pages that are not the workbench, made of `@workbench/image` alone: one draws and changes labels, one only shows them. They
are static files, with no server behind them, and there to be read and copied.

You need [bun](https://bun.sh), and a current Chrome or Edge on a machine with a GPU. From the root of this repository:

```sh
bun --cwd=frontend install
cd frontend/examples/image
bun run build && bun x vite preview --port 8092
```

Open <http://127.0.0.1:8092>. Press "Draw a boat" and drag a box round the small one; drag a corner of a box to change it.
"Draw a quay" takes a corner a press and closes at Enter. "Pan" moves the picture once you are closer.
"Only look" is the other page. Nothing is saved: a reload starts afresh.

- `src/harbour.ts`: the labels, and the Arrow table the viewer takes.
- `src/Look.svelte`: two pictures shown, one from its address and one from bytes; "Change places" hands each
  viewer the other's picture and labels.
- `src/App.svelte`: the page that draws. It holds the labels, and is told of each one drawn, changed or removed.
- `public/`: the pictures, drawn for this.

`frontend/packages/image/README.md` says what the package takes and gives.
