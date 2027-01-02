# Agent notes

- Before running any agent CLI, even `--help`, read
  [isolation](docs/testing.md#isolation): use a temporary HOME and XDG
  directories.
- Look up a package version with `npm view <pkg> dist-tags.latest`. The full tag
  list of some agents is very long.
- To try an agent by hand, use `pnpm probe`; see
  [testing](docs/testing.md#try-an-agent-by-hand). Do not write a new script.
- In gateway tests, `await gateway.flush()` before you count or read capture
  files.
- After a push, wait for CI with `pnpm ci:wait`.
- Chain scripted edits and checks with `&&` (or `set -e`), so a failed edit
  stops the run.
- [Source layout](docs/architecture.md) and [releases](docs/releases.md).
