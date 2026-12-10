# README demo generator

`record-demo.mjs` regenerates `docs/assets/demo.svg`, the animated terminal recording in the
project README. Everything it shows is real output of FirstBrain code, run on a temporary vault that
holds an entirely fictional history (a developer named Sam building a side project called
`weather-cli`). No model is called.

## Regenerate

Run from the repository root:

```sh
node tools/demo/record-demo.mjs
```

Requirements: Node.js 20.11 or later, Git, the Claude Code CLI on `PATH` (the doctor's adapter
self-check runs `claude --version`; nothing else is asked of it), and network access for `npx` to
fetch `svg-term-cli`. The recording plays for about 41 seconds at 104 x 36 characters; the script
itself runs in well under a minute (about 20 seconds once npx has the package).

Options:

| Option | Effect |
| --- | --- |
| `--out <file.svg>` | Write the SVG somewhere else (default `docs/assets/demo.svg`). |
| `--cast <file.cast>` | Also keep the asciicast v2 recording. |
| `--no-render` | Record only; skip `npx svg-term-cli`. |
| `--keep` | Keep the temporary folder (release build, vault, recording) for inspection. |

The dates in the recording are the three days before the run, so each regeneration shows current
dates. The typing rhythm is deterministic.

## What it does

1. Builds a release from the checkout into a new folder under the system temp directory
   (`scripts/build-release.mjs`).
2. Installs it into a fresh vault there: `install.mjs --mode plan|apply|verify|finalize` with
   `--harness claude`. The installer's transaction and backup roots (`FIRSTBRAIN_TRANSACTION_ROOT`,
   `FIRSTBRAIN_BACKUP_ROOT`) point into the same temporary folder, so nothing is written under
   `<LocalAppData>/FirstBrain`.
3. Seeds three session summaries (`seed.mjs`) through the vault's own
   `persistValidatedSummaryBatch`, the function a Claude Code worker calls after the summary model
   returns. The runtime validates them and writes the daily notes, `memory/threads.md`, and
   `memory/recent-sessions.md` in its journaled transaction. They are persisted directly, not through
   a worker, only because a worker dates its entry with the current clock and the demo needs earlier
   days.
4. Runs the real `/brain-compile` entry point (`brain-claude.mjs compile`). Its single model call
   goes to `model-stub.mjs` through `FIRSTBRAIN_TEST_CLAUDE_EXE`, the adapter's test override, which
   returns a fixed compile result; the runtime validates it and writes the knowledge note, the
   knowledge index, the processed-daily ledger, and the compile state. The stub refuses every other
   request, so a stray summary attempt cannot reach a model.
5. Commits with the vault's real manual checkpoint (`brain-checkpoint.mjs --mode manual`), using the
   fictional Git identity `Sam Example <sam@example.com>`.
6. Captures the demo commands' output in the vault and composes an asciicast v2 recording (typed
   commands, short pauses, a screen clear between the four parts):
   - the vault layout (`tree -a -L 1 --dirsfirst -I .git`);
   - the SessionStart hook: the hook JSON Claude Code sends, then the real
     `brain-claude.mjs hook` run with it on stdin and the injected `additionalContext` (reply
     language, recent sessions, active threads);
   - yesterday's daily note with its validated summary entry;
   - `brain-doctor.mjs --mode verify --harness claude-code` with its health table and
     `VERDICT: HEALTHY`.
7. Renders the recording with `npx --yes svg-term-cli@2.1.1 --window --no-cursor --padding 18`,
   run inside the temporary folder with its own npm cache, so nothing is installed globally or
   cached in the user profile.
8. Deletes the temporary folder, also when a step fails (unless `--keep`).

## What is real and what is presentation

- Executed for real: the release build, the four install stages, summary persistence, the compile
  (except the model, see step 4), the checkpoint, the SessionStart hook, and the doctor. The hook's
  background catch-up worker also runs; it finds no Claude Code session log and records a healthy
  adapter state, which the doctor then reads.
- Presentation helpers: `tree`, `cat`, `cut`, and `jq` are shown as typed commands but rendered by
  the script with exactly what those tools print (the tree layout, the file bytes, the first N
  characters of each line, the raw string value), so none of them needs to be installed. `cut`
  keeps wide lines readable at 104 columns: the daily note's provenance comments and digests are cut
  at 103 characters, and the doctor table keeps its Check and Status columns (its Detail column is up
  to 240 characters wide). The hook's reply-language line is not cut and wraps once, as it would in a
  real 104-column terminal.
- Machine paths are replaced with `~` (the fictional home that holds the vault, `~/brain`) and
  `/tmp`. The script refuses to write a recording that still contains the home directory or the
  user name.
- The doctor is run with `--harness claude-code` because a plain shell has no `CLAUDECODE=1`, and
  `auto` would otherwise select the (disabled) Kilo harness, exactly as `SETUP.md` section 7
  describes for running it outside Claude Code.
- The SVG is post-processed in two small ways (`finishSvg`): svg-term's font list is replaced with
  fonts that are 0.6 em wide (Consolas, first in its default list, is narrower than svg-term's grid
  and shows gaps between words), and the root element gets `role="img"` and an `aria-label`.

## Files

- `record-demo.mjs`: the generator.
- `seed.mjs`: the fictional session summaries and their persistence through the vault runtime.
- `model-stub.mjs`: the Claude Code CLI stand-in used while the vault is prepared and recorded.
