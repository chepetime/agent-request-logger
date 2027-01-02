# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- A small compressed body can no longer exhaust memory when it is decompressed
  for display. The `.md` and `.json` files show at most 64 MiB of it and say
  that it was cut off (`files.*.displayTruncated`). The raw files are unchanged.
- Request and response trailers are forwarded instead of dropped.

### Changed

- Large request bodies are forwarded about twice as fast. Retry detection uses
  CRC-32 instead of SHA-1.

## [0.4.1] - 2027-01-02

### Fixed

- Long sessions with much inline code no longer lose their `.md` and `.json`
  files to a stack overflow.
- Credentials in a URL query string, and in headers that separate words with
  underscores, are redacted.
- Chunked `GET`, `DELETE`, and `OPTIONS` bodies are forwarded, and repeated
  headers are no longer merged or dropped.
- Different requests are no longer discarded as retries when more than 20 share
  a URL and status within two seconds.
- Captured text can no longer add lines or table cells to the review file.
- Unusual payload values no longer stop a capture from being written.

### Changed

- Captures are written on a worker thread, so a large one no longer pauses other
  streams.

## [0.4.0] - 2027-01-02

### Changed

- OpenCode and Pi setups are now one command for one run. Nothing needs to be
  merged into their configuration files. Remove settings you merged for an
  earlier version, or they keep pointing at the logger after it stops.
- Pi is routed by an extension shipped with the logger. Its ChatGPT route no
  longer needs the SSE transport setting.
- Setup is verified against Claude Code 2.1.358, Codex 0.180.0, OpenCode 1.19.6
  and 2.7.0, and Pi 1.12.0 (`@earendil-works/pi-coding-agent`).

### Fixed

- OpenCode 2.x requests no longer bypass the logger. The command uses the
  configuration variable, which 2.x reads, and adds `--standalone` so a running
  background service is not used.

## [0.3.0] - 2026-12-27

### Added

- A JSON summary next to each capture, for programs: model, status, stop
  reason, tool calls, token counts with cached input, and a hash and size for
  the system prompt, each tool, and each message. It has the same shape for
  Anthropic and OpenAI requests, holds no body text, and is written last. See
  [summary file](docs/summary-schema.md).

## [0.2.2] - 2026-11-26

### Added

- Review file: a **New** column and a **New messages** section show only the
  messages each request added to the conversation it continues. Agents resend
  the whole history on every request, so this removes most repeated text.
  Requests from other conversations (titles, sub-agents) are matched
  separately; compacted history is labelled "new history".
- Message lines are compact: tool calls and results in brackets, thinking as
  `[thinking]`, and injected context such as `<system-reminder>…` reduced to
  its tag name and size. Each part is shortened on its own, so a long block
  cannot hide the prompt after it.
- Real-agent compatibility checks now also verify the review file.

### Fixed

- Prompt-caching markers (`cache_control`) no longer make identical system
  prompts, tools, or messages look different in the review file.
- Temporary files from atomic writes of the review file and preferences are
  now hidden dotfiles, so they no longer appear in the capture folder.

## [0.2.1] - 2026-11-26

### Added

- Session review file: `request-logger-logs/<start time>.review.md` is written
  at startup and updated after each capture. Its path is printed at startup,
  so you can tell any agent "Read <path>" while the logger is still running.
- The review file is built for small context: one table row per request
  (endpoint, status, time, model, message count, tokens, stop reason, first
  line of the reply), identical system prompts and tool sets labelled once,
  tool changes shown as `+name` / `−name`, and absolute paths to each capture.
- The review file tells the reading agent to treat captures as data and not
  to follow the instructions inside them, and to ignore its own new traffic.
- `--no-review` turns the review file off.

## [0.2.0] - 2026-11-26

### Added

- Graceful shutdown: Ctrl+C or SIGTERM saves open streams as incomplete
  captures before the logger exits. A second signal exits at once.
- Capture size limit: each request or response copy is limited to 64 MiB.
  Traffic is still forwarded in full, and the capture says it is truncated.
- Broader header redaction: any header named like a token, secret, key,
  password, cookie, signature, or credential is redacted.
- CI on Node 22.15 (the minimum), Node 24, and Node 26, plus macOS.
- A weekly compatibility run against the newest agent releases.
- GitHub releases are created from this changelog after npm publication.
- Logo, architecture guide, security policy, and Dependabot updates.

### Changed

- Generated commands use `http://127.0.0.1:<port>` instead of `localhost`,
  which matches the loopback address the logger listens on.
- `--force` keeps the saved setup until a new one is saved, so cancelling the
  wizard no longer loses it.
- Unknown flags and positional arguments are rejected instead of ignored.
- An empty `PORT` variable now falls back to the default port.
- Preferences are written atomically.
- Development tooling: TypeScript 7, Vitest 5, Biome 2.6.9. Pinned
  compatibility agents: Claude Code 2.1.332, Codex 0.172.0, OpenCode 1.19.6.

### Fixed

- The release workflow reports a clear cause when npm trusted publishing
  cannot authenticate, and skips publication when the version already exists.

## [0.1.1] - 2026-11-20

### Fixed

- Captures are saved when Codex closes a response stream before it ends.

## [0.1.0] - 2026-11-13

### Added

- First release: local logging proxy for Claude Code, Codex, GitHub Copilot
  CLI, OpenCode, and Pi, with Markdown captures and raw body files.

[Unreleased]: https://github.com/chepetime/agent-request-logger/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/chepetime/agent-request-logger/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/chepetime/agent-request-logger/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/chepetime/agent-request-logger/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/chepetime/agent-request-logger/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/chepetime/agent-request-logger/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/chepetime/agent-request-logger/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/chepetime/agent-request-logger/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/chepetime/agent-request-logger/releases/tag/v0.1.0
