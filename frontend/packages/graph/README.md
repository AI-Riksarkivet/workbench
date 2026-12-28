# @workbench/graph

A graph of nodes and the relationships between them, drawn with WebGPU: laid out in groups, panned, zoomed, its nodes
selected, moved, narrowed to and, where you can answer it, expanded and walked between. It draws what you hand it and
tells you what the reader picks. It knows nothing of where a graph comes from, and fetches nothing.

```svelte
<script lang="ts">
	import { GraphState, GraphView, type GraphPart } from '@workbench/graph';

	const letters: GraphPart = {
		nodes: { length: 3, id: ['a', 'b', 'c'], name: ['Alpha', 'Beta', 'Gamma'], type: ['', '', ''] },
		edges: { length: 2, source: ['a', 'b'], target: ['b', 'c'] },
	};
	const graph = new GraphState();
	graph.open(letters);
</script>

<div class="relative h-96"><GraphView {graph} /></div>
```

The code here is that of the example, a page and the small server it asks: `frontend/examples/graph/src` (with nodes in
memory, `suite/Suite.svelte`) and `examples/graph/app.py`.

## What it needs

- Svelte 5, Vite 8 (its shaders are found by `import.meta.glob`) and Tailwind 4.
- `@ui-kit/core`, the design system its buttons, menus and colours are, with the peers that asks for: `bits-ui` and
  `@internationalized/date`. It is marked an optional peer only because no registry has it: the graph does not build
  without it.
- `@lucide/svelte`, its icons, installed by name: the design system brings one for itself, which yours need not find.
- `apache-arrow`, one copy, your app's, where you read a graph with `@workbench/graph/arrow`; not else.
- `@workbench/gpu`, `@workbench/arrow` and `@workbench/keys`, beside it in this workspace.
- In the sheet Tailwind builds, after Tailwind itself: `@ui-kit/core/styles.css`, then `@workbench/graph/styles.css`.
- The design system's `appearance.start()` where your page can be dark: the graph takes light or dark from it. A page that
  never calls it gets the light graph.
- A browser with WebGPU. Without it the graph says why (`instead` puts your own words there).
- A parent with a position and a height: the graph fills it. `GraphAside` stands beside the graph where the two share a
  container (`@container`) that is wide enough, else under it.

**What is not solved yet.** The packages are source, in no registry: they are used from a checkout of this workspace. The
workspace's root patches two of their dependencies (`patches/README.md`), which an install outside it does not: without
`apache-arrow`'s, a page whose content security policy lacks `'unsafe-eval'` cannot build an Arrow answer; without
`typegpu`'s, each shader logs a warning. Copy the two patches into an app of your own, and keep the versions they name.

## The graph

A `GraphPart` is a graph, or a part of one, as columns, an entry a node or a relationship:

| Columns | Hold                                                                                                                                                                                                                            |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nodes` | `length`; `id`, a text of its own for each; `name`; `type`, empty for none; optional `weight`, how much each stands for, which the package carries for you and does not draw                                                    |
| `edges` | `length`; `source` and `target`, the ids of its two ends; optional `type`, a word for the relationship (`WORKS_AT` is read as "works at"); `description`, what it says; `weight`, how many it stands for, 1 where none is given |

Several types, or several things said, are lines of one text. An edge to a node that is not there, or from a node to
itself, is not drawn. Two edges with the same ends, type and description are one, whichever answer brought them.

`graph.open(part)` lays the part out as it draws it, which holds the page for up to a second at 2,000 nodes. Await
`graph.arrange(part)` first, and a part of more than 200 nodes is laid out in a worker meanwhile, which a content security
policy lets start with `worker-src blob:`.

From Arrow: `@workbench/graph/arrow` reads the same columns off the two tables of an answer, `nodesOf(rows)` and
`edgesOf(rows)`, each a `Rows` of `@workbench/arrow` (its store decodes the bytes). `nodesOf(rows, 'mentions')` takes the
weight from another column.

## The graph's state

`GraphState` is the graph drawn and what the reader did to it. Make one a graph, and keep it where it should outlive the
view. Two on a page share nothing.

- `open(part)` starts afresh on a graph, laid out for the shape of its view. Open one before its view stands, and `measure`
  is yours to set until then: the size the view will have. `GraphView` sets it for as long as it is there.
- `lay(part, did)` puts another in its place as a step, which `did` says in words.
- `selected` is the node selected, yours to read and to set; `select(id)` selects one as a step.
- `toggle(id)` expands a node, or collapses it where it is expanded; `expansionOf(id)` says which. `narrow(id)` shows it and
  its neighbours alone, `narrow(null)` everything again. `startPath(id)` then `pathTo(id)` asks for paths, `follow(i)`
  follows another of those found, `closePaths()` lets them go. `move(id, by)`, `back()` and `forward()` are what they say.
  Each is the reader's own step, for a control of yours.
- `shown` is the part drawn now; `neighboursOf(shown, id)` lists what a node relates to there.
- `beside` answers a function that gives back what stood beside the drawing (a detail, a list), so that Back does too. Where an answer
  takes a while and the reader goes on, take `standing()` as it is asked for and hand it to `lay(part, did, stood)`.

A step back gives back the whole view: what was drawn and where, the node selected, the path followed, the type shown alone.

### What it can ask

`new GraphState(source)` takes what grows the graph. Each function is optional, and what cannot be asked is not offered:
no button, no entry in a node's menu, no key.

- `expand({ id, shown, limit }, signal)` answers the neighbours of `id` that are not among `shown`, at most `limit`, the
  most related first: a `part` of them and their edges, and `more`, how many are left out. At most 100 an expansion, and
  2,000 nodes in all.
- `paths({ from, to }, signal)` answers the shortest paths between two nodes: the `part` they run through, the `routes`
  (each the ids along it, the most related first), and what the search came to: `total`, `steps`, `mostSteps` it looks
  within, and `cut`, why it stopped short, or null.

```ts
const source: GraphSource = {
	expand: ({ id, shown, limit }, signal) =>
		answer<Grown>('/near', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: Number(id), shown: shown.map(Number), limit }),
			signal,
		}),
	paths: ({ from, to }, signal) =>
		answer<FoundPaths>(`/paths?${new URLSearchParams({ start: from, end: to })}`, { signal }),
};
```

The signal gives up a read whose answer is not waited for any more. An error thrown is said over the graph, by its
`message` or by the view's `failed(error)`.

## The view

- `pick`: what pressing a node, or Enter on it, does beside selecting it: `run(id)`, and what that is in words for the list
  of keys, `does` ("Select it, and show its letters"). `graph.selected` is the node by then; the same one picked again is
  told again. Without it a node is selected, and no more.
- `onhover(id)`: the node under the pointer, null for none.
- `group`: what can be done with several nodes together: its `label`, optionally a `title(what)` in a sentence, and
  `run(ids, what)`. It is offered while the graph is narrowed to a node and its neighbours, which `what` then says.
  Without it nothing is offered there.
- `onfollow(ids, what)`: the paths asked for were found and the first is followed: the nodes along it, in order.
- `look(type)` answers what a type is called (`name`), and optionally its `icon` (one of `TYPE_ICONS`) and its `colour`.
  Without it a type is called by its own words. A type without a colour takes the next of seven, in the order the types
  were met; those past them are grey.
- `weighed(weight)`: the words for what all that joins two nodes weighs, empty for nothing worth saying.
- `acts`: more entries for a node's menu, each a `title`, an optional `icon` and `run(id)`. `legend`: whether the types are listed at the foot.
- `searched`: your page has a search of its own beside the graph. Where your data holds more nodes than are drawn, only that
  finds a path's other end: hand it to `graph.pathTo(id, name)` while `graph.pathFrom` is set, and the graph says so.
- `over`: what lies over the graph, there for as long as one is drawn.
- `what` names this graph where a page has two, `empty` is said while nothing is drawn, and `instead` stands in its place in
  a browser that cannot draw it.

`new GraphState(source, types)` with one `TypesMet` in several states gives a type one colour in all of them;
`new TypesMet(hue)` gives the types you know a hue (0 to 6) of their own.

## Beside it

Each is a component over the same state:

| Component         | Is                                             | Takes                                                                                                                                                                                                                                                                          |
| ----------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GraphAside`      | what is said of a node, with a button to close | `title`; `onclose()`; its content; optional `facts`, a word or two each; `behind`, whether another is being read in its place; `closes`, what its button closes, `title` where not given                                                                                       |
| `GraphActs`       | a node's acts as buttons                       | `graph`; `id`, the node, of which nothing is shown while it is not drawn                                                                                                                                                                                                       |
| `GraphNeighbours` | what a node relates to, a line each            | `heading`; `neighbours`, as `neighboursOf` answers them, each with an `icon` and a CSS `color` where you have them; `onpick(neighbour)`; optional `more`, how many are not listed; `group`, what can be done with those listed together (as the view's, called by the heading) |
| `GraphPaths`      | the paths found, one of them followed          | `graph`; optional `onfollow(ids, what)`, told when the reader follows another. It shows nothing while `graph.paths` is null                                                                                                                                                    |

```svelte
{#if graph.paths}
	<GraphPaths {graph} />
{:else if picked && related}
	<GraphAside
		title={graph.nameOf(picked.id)}
		facts={[look(picked.type).name]}
		onclose={() => (graph.selected = null)}
	>
		<GraphActs {graph} id={picked.id} />
		<GraphNeighbours
			heading="Related here"
			neighbours={related.neighbours.map((each) => ({ ...each, icon: look(each.type).icon }))}
			onpick={({ id }) => graph.select(id)}
		/>
	</GraphAside>
{/if}
```

`@workbench/graph/words` says a relationship in words. The keys are `graphKeys(graph, pick.does)`, a table of what each
does, for a list of shortcuts of yours; the view works them itself.
`@workbench/graph/test-hooks` has a page you test tell what its graph drew (`installTestHooks`, `__graphDrawn()`); no
other page does.
