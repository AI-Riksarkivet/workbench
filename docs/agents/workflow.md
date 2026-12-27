# The skills and the workbench's own rules

The steps from idea to release are the skills of the `agent-skills` plugin (`addyosmani/agent-skills`, MIT), in the order
`CLAUDE.md` § Workflow names. `.claude/settings.json` turns it on for this repository. The skills are written for any
project; where one says otherwise than this repository does, this repository's rule holds.

## Which skill

| The work | Read |
| --- | --- |
| Any change | `incremental-implementation`, `test-driven-development` with `testing-python`, then `code-simplification` on what was written |
| A screen | `svelte-core-bestpractices` and the design system's `DESIGN.md`; `accessibility-engineering` where a control is new |
| A door or a package's surface | `api-and-interface-design`, with `fastapi` for a door |
| Sign-in, authorization, a source, a link, what a person types | `security-and-hardening` |
| A read that is slow or large, a canvas | `performance-optimization`: measured first, by the readings of `docs/PERFORMANCE.md` |
| What Lance, Svelte or another tool does | `source-driven-development`: its documentation or a measurement, cited |
| A choice hard to go back on | `doubt-driven-development`, then `documentation-and-adrs` |
| Traces, metrics, logs, alerts | `observability-and-instrumentation`, with `otel` |
| Something broke | `debugging-and-error-recovery` |
| Taking something out | `deprecation-and-migration`, with no time in which old and new both stand |
| CI, images, the chart | `ci-cd-and-automation`, with `dagger` and `dockerfile` |
| A commit | `git-workflow-and-versioning`, with `CLAUDE.md` § Git |

The two reviewers of a change read `code-review-and-quality` and `review.md`; the one for standards and security reads
`security-and-hardening` too, the one for the spec and usability `accessibility-engineering` where a person sees the change.

`frontend-ui-engineering` is turned off here (`.claude/settings.json`): it designs for a phone first, and how a screen looks
and works is the design system's to say.

## Where this repository holds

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
| A test pyramid, 80% unit tests | Integration tests through real collaborators (`CLAUDE.md` § Engineering principles, `testing-python`) |
| A layout tried on a phone or from 320 px up | A web app for computer screens: tried at 1440 px and wider, and a panel at any width the dock gives it |
| `npm` and `npx` in every example | `bun` and `bunx`, `uv run` for Python, and `make` targets for what has one |
| Settings in `.env` files | Settings by the chart, every credential a mounted file |
| Feature flags, staged rollouts, a deprecation period | None before production: change the thing and move every consumer in the same commit |
| `CONSTRAINTS.md` holds the quality bar | `CLAUDE.md`, the lint rules, the chart's refusals and the gates hold it |
| A changelog and version tags | Conventional Commits, and the helm revision named on each row |
| Interview one question at a time | Several at once through the multi-question tool, each with a recommendation (owner) |

The commands `/spec`, `/plan`, `/build`, `/test`, `/review` and `/ship` start the same skills, and only a person can type
them.
