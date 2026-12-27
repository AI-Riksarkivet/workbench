# The skills and the workbench's own rules

The steps from idea to release are the skills of the `agent-skills` plugin (`addyosmani/agent-skills`, MIT), in the order
`CLAUDE.md` § Workflow names. `.claude/settings.json` turns it on for this repository. The skills are written for any
project; where one says otherwise than this repository does, this repository's rule holds:

| A skill says | Here |
| --- | --- |
| A spec is `SPEC.md`, a change to it `SPEC-<change>.md` | An issue titled `Spec: …` (`issue-tracker.md`) |
| A plan is `tasks/plan.md`, its tasks `tasks/todo.md` | Rows: sub-issues of the spec, in the map's order. A design that outlives the row is in `docs/design/` |
| An intent or an idea may be saved in `docs/intent/` or `docs/ideas/` | It is a comment on the spec, or nowhere |
| `/build` stops after each task, or commits each task by itself | A row is worked to its end and lands as one reviewed commit |
| Feature branches and pull requests | Straight to `main`, after the review and the gates |
| One reviewer, five axes, `Critical` to `Nit` | Two reviewers, HIGH, MEDIUM or LOW, held to the bar in `review.md`; every one is fixed |
| `/ship` asks three personas for a go or no-go | The two reviewers, the gates and the live read-back are that decision; undoing a release is a further commit, deployed the same way |
| Chrome DevTools MCP | `playwright-cli`, and Playwright for what stays as a test |
| A test pyramid with mostly unit tests | Integration tests through real collaborators (`CLAUDE.md` § Engineering principles, `testing-python`) |
| `CONSTRAINTS.md` holds the quality bar | `CLAUDE.md`, the lint rules, the chart's refusals and the gates hold it |
| A changelog and version tags | Conventional Commits, and the helm revision named on each row |
| Interview one question at a time | Several at once through the multi-question tool, each with a recommendation (owner) |

The commands `/spec`, `/plan`, `/build`, `/test`, `/review` and `/ship` start the same skills, and only a person can type
them.
