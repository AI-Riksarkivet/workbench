#!/usr/bin/env bash
# The fast check at the end of an agent's turn: Claude Code's Stop hook (`.claude/settings.json`) runs it in the
# checkout the session works in.
#
# On the files the working tree changed against HEAD (staged or not) and the untracked files git does not ignore:
#   - changed Python: ruff check, ruff format --check, ty check;
#   - changed frontend files: oxlint and rsvelte-fmt --check (oxfmt, and the Svelte files) in their package;
#   - changed frontend source: `vitest related --run` in its package;
#   - changed pytest files, and the test files that import a changed module by name (`from x.y import`, `import x.y`),
#     at most MAX_IMPORTERS of them: run with pytest.
# Never Playwright, never Dagger, never the whole suite. Under one lock per host (`$TMPDIR/workbench-agent-check.lock`,
# so the worktrees of one host check one at a time), within BUDGET seconds in all: a step that would start past it is
# skipped, a step running at it is cut, and both are named.
#
# Silent with exit 0 when nothing changed or every step passed. A failure exits 2 with what failed on stderr, which
# Claude Code shows the agent and keeps it working (the Stop hook contract: exit 2 blocks the stop). A failure the
# agent already was shown once, unchanged, lets it stop (`stop_hook_active` and the same output): what it could not
# fix is then the person's to see, in a message, rather than a loop.
set -uo pipefail

BUDGET=${AGENT_CHECK_BUDGET:-120}
MAX_IMPORTERS=${AGENT_CHECK_MAX_IMPORTERS:-12}
started=$SECONDS

# The Stop hook's input: whether the agent is already going on because of this hook, and the directory the session
# works in, whose checkout is the one checked (a session in a worktree checks that worktree).
input=$(cat 2>/dev/null || true)
again=false hook_cwd=""
if [[ -n $input ]]; then
	{
		read -r again
		read -r hook_cwd
	} < <(python3 -c 'import json, sys
d = json.loads(sys.stdin.read() or "{}")
print("true" if d.get("stop_hook_active") else "false")
print(d.get("cwd") or "")' <<<"$input" 2>/dev/null || printf 'false\n\n')
fi

root=""
[[ -n $hook_cwd ]] && root=$(git -C "$hook_cwd" rev-parse --show-toplevel 2>/dev/null)
[[ -z $root ]] && root=$(git -C "${CLAUDE_PROJECT_DIR:-$PWD}" rev-parse --show-toplevel 2>/dev/null)
[[ -n $root ]] || exit 0
cd "$root" || exit 0

mapfile -d '' -t changed < <(
	{
		git diff -z --name-only --diff-filter=d HEAD --
		git ls-files -z --others --exclude-standard
	} | sort -zu
)
((${#changed[@]})) || exit 0

lock=${TMPDIR:-/tmp}/workbench-agent-check.lock
# The failures this checkout's agent was shown last, by their digest.
last=${TMPDIR:-/tmp}/workbench-agent-check.$(sha256sum <<<"$root" | cut -c1-16).last
exec 9>"$lock"
if ! flock -w "$BUDGET" 9; then
	printf '{"systemMessage": "agent check: skipped, another check held the lock for %ss"}\n' "$BUDGET"
	exit 0
fi

failures=""
# What identifies the failures from one run to the next: each failed step's name and its output with what changes
# between runs of the same failure taken out (durations, temporary paths, addresses); of pytest, its FAILED and ERROR
# lines alone.
signature=""
skipped=()

left() { echo $((BUDGET - (SECONDS - started))); }

# step NAME DIR CMD...: run CMD in DIR within what is left of the budget; a failure's output is kept.
step() {
	local name=$1 dir=$2
	shift 2
	local remaining
	remaining=$(left)
	if ((remaining <= 0)); then
		skipped+=("$name")
		return
	fi
	local out status
	out=$(cd "$dir" && timeout --kill-after=5 "$remaining" "$@" 2>&1)
	status=$?
	if ((status == 124 || status == 137)); then
		skipped+=("$name (cut at the ${BUDGET}s cap)")
	elif ((status != 0)); then
		failures+=$'\n'"### ${name} failed (exit ${status})"$'\n'"$(tail -n 80 <<<"$out")"$'\n'
		local stable=$out
		[[ $name == pytest ]] && stable=$(grep -E '^(FAILED|ERROR) ' <<<"$out")
		signature+="${name}"$'\n'"$(sed -E 's/[0-9]+(\.[0-9]+)?(ms|s)\b//g; s#/tmp/[^ :]*##g; s/0x[0-9a-fA-F]+//g' <<<"$stable")"$'\n'
	fi
}

py=() py_tests=() modules=()
declare -A front_lint front_src
for file in "${changed[@]}"; do
	[[ -f $file ]] || continue
	case $file in
	*.py)
		py+=("$file")
		case ${file##*/} in test_*.py | *_test.py) py_tests+=("$file") ;; esac
		# packages/<p>/src/<a>/<b>.py and services/<s>/src/<a>/<b>.py are the module <a>.<b>.
		if [[ $file =~ ^(packages|services)/[^/]+/src/(.+)\.py$ ]]; then
			module=${BASH_REMATCH[2]//\//.}
			modules+=("${module%.__init__}")
		fi
		;;
	frontend/*)
		# The package a file belongs to: frontend/app, or frontend/packages/<name>.
		if [[ $file =~ ^frontend/(app|packages/[^/]+)/(.+)$ ]]; then
			package=frontend/${BASH_REMATCH[1]} inner=${BASH_REMATCH[2]}
			case $inner in
			*.ts | *.js | *.svelte)
				front_lint[$package]+="${inner}"$'\n'
				case $inner in *.test.ts | e2e/* | perf/*) ;; src/* | *.svelte.ts) front_src[$package]+="${inner}"$'\n' ;; esac
				;;
			esac
		fi
		;;
	esac
done

uvrun=(env -u VIRTUAL_ENV uv run --frozen --quiet)
if ((${#py[@]})); then
	step "ruff check" . "${uvrun[@]}" ruff check "${py[@]}"
	step "ruff format --check" . "${uvrun[@]}" ruff format --check "${py[@]}"
	step "ty check" . "${uvrun[@]}" ty check "${py[@]}"
fi

for package in "${!front_lint[@]}"; do
	mapfile -t files < <(printf '%s' "${front_lint[$package]}")
	step "oxlint ($package)" "$package" bunx oxlint "${files[@]}"
	step "rsvelte-fmt --check ($package)" "$package" bunx rsvelte-fmt --check "${files[@]}"
done
for package in "${!front_src[@]}"; do
	mapfile -t files < <(printf '%s' "${front_src[$package]}")
	step "vitest related ($package)" "$package" bunx vitest related --run --passWithNoTests "${files[@]}"
done

if ((${#modules[@]})); then
	pattern=$(printf '%s\n' "${modules[@]}" | sed 's/\./\\./g' | paste -sd'|')
	mapfile -t importers < <(
		git grep -lE "^\s*(from|import) (${pattern})(\s|$|\.)" -- 'packages/*/tests/*.py' 'services/*/tests/*.py' 'tests/*.py' 2>/dev/null |
			grep -E '/test_[^/]*\.py$'
	)
	if ((${#importers[@]} > MAX_IMPORTERS)); then
		skipped+=("the ${#importers[@]} test files importing a changed module (more than ${MAX_IMPORTERS}; run them yourself)")
	else
		py_tests+=("${importers[@]}")
	fi
fi
if ((${#py_tests[@]})); then
	mapfile -t py_tests < <(printf '%s\n' "${py_tests[@]}" | sort -u)
	step "pytest" . "${uvrun[@]}" pytest -q -x -m "not e2e" -p no:cacheprovider -n 4 --dist loadgroup "${py_tests[@]}"
fi

note=""
((${#skipped[@]})) && note="Not checked: $(printf '%s; ' "${skipped[@]}")"

if [[ -z $failures ]]; then
	rm -f "$last"
	[[ -n $note ]] && printf '{"systemMessage": "agent check: %s"}\n' "${note//\"/\'}"
	exit 0
fi

digest=$(sha256sum <<<"$signature" | cut -c1-64)
if $again && [[ -f $last && $(cat "$last") == "$digest" ]]; then
	rm -f "$last"
	printf '{"systemMessage": "agent check: the same failures remain after the agent was shown them; see the transcript"}\n'
	exit 0
fi
echo "$digest" >"$last"
{
	echo "The agent check (scripts/agent_check.sh) failed on the files this turn changed. Fix these before you stop:"
	echo "$failures"
	[[ -n $note ]] && echo "$note"
} >&2
exit 2
