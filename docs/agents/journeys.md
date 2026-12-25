# The critical user journeys

What a person must always be able to do in the workbench: each a journey whose breaking would wake someone (#130). Each browser test that walks one ends its title with `@journey-<name>`:

```bash
make app-e2e GREP=@journey          # every journey
make app-e2e GREP=@journey-send     # one of them
```

Run the set after a change that could touch any of them. The full suite stays the gate.

A journey's outcome is checked at two points, where the person acts and where the act must also show, so a page that only
says it worked fails. A test tagged here is changed with the journey in mind; a journey that changes is changed here in
the same commit.

| Journey | Tag | How it goes wrong | Checked at |
| --- | --- | --- | --- |
| Sign in and stay signed in | `sign-in` | a reload loses the session; another tab signs out | the account menu names the person, and a protected read answers |
| Find a dataset and open it | `open` | a source does not answer in time | the list, and the dataset's first panel |
| Search a dataset and open a result | `search` | the search fails or is refused | the results' count, and the item shown |
| Play a recording or a film | `play` | the media is not played, or not under the strict content policy | the playhead's time, and what is drawn |
| Explore a table nothing describes | `table` | a view is drawn from the wrong columns | the page's rows, and the view set up on them |
| Send items to a project | `send` | the project's classes cannot mark them; the projects cannot be read; the send fails after the project is made | what the dialog says, and the project's items |
| Label an item and submit it | `label` | an unclassed region is submitted; another person's work is not seen | the canvas after a reload, and the item on another person's screens |
| Review: accept, or send back | `review` | a proposal nobody settled is accepted | the item's state, and the note as it stands on the item |
| Label many items in the grid | `bulk` | a label lands on another revision than the one read | the grid's row after a reload, and what each save carried |
| Publish a project to the lakehouse | `publish` | a publish fails part way | the project's state, and the lineage read back |
| Export accepted labels to S3 | `export` | an item is unsettled, or there is no store, and nothing says so | what the export says it wrote, and the project's record of it |
| Share a saved view by its link | `share` | the reader may not read the dataset | the panels the link opens, and the owner's list elsewhere |
| Ask a dataset a question | `query` | an answer is cut or refused without saying so | the rows answered, and the read as Load times lists it |
| Label with a model's help | `assist` | a proposal is saved as a person's work; the endpoint fails and reads as empty | the proposals' model, version and score, and what is kept after Keep all, Remove all and undo |
| Describe a dataset | `describe` | a table is explored by the wrong role | what the editor saved, and the dataset explored by it |
| Give a person access, and only that | `access` | a refusal tells that a project exists; the last owner is removed | the list of who has access, and what the door refuses |

The browser suite runs against stand-in services: that the lakehouse holds what a publish wrote is `make dev-live-suite`'s
to prove, and a new release is walked by hand on the development cluster before its row closes.
