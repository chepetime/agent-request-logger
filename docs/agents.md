# Agent setup

Choose your agent and provider in the logger, then run the command it prints.
No agent configuration files need editing: each command applies to that one run.
Install and authenticate the agent separately. Use bash or zsh for the generated
commands.

| Agent              | Provider choices                           | What the command sets                                |
| ------------------ | ------------------------------------------ | ---------------------------------------------------- |
| Claude Code        | Anthropic API or Claude subscription       | An environment override; tool search remains on      |
| Codex              | OpenAI API key or ChatGPT subscription     | A configuration flag                                 |
| GitHub Copilot CLI | GitHub subscription                        | An API URL environment override                      |
| OpenCode           | Anthropic or OpenAI API key                | `OPENCODE_CONFIG_CONTENT`                            |
| Pi                 | Anthropic, OpenAI, or ChatGPT subscription | An extension shipped with the logger, loaded by `-e` |

OpenCode's OpenAI route expects an API key; its ChatGPT subscription route is
not covered. The logger runs `opencode --version` and adds `--standalone` for
2.x, whose background service would otherwise send requests past the logger. If
your terminals use different OpenCode versions, check that the flag matches.

Pi logs only the provider you chose. If it starts on another one, switch with
`/model`.

If an earlier version had you merge settings into `opencode.json`, Pi's
`models.json`, or Pi's `settings.json`, remove them: they still point at the
logger after it stops.

## Custom providers

Every agent offers **Custom base URL**. Enter an HTTP or HTTPS address,
including a port or path prefix if needed, and select OpenAI, Anthropic,
or raw capture rendering. Configure authentication in the agent; URLs with
credentials, query parameters, or fragments are rejected.

The rendering choice controls how the logger displays captures. It does not
translate requests between protocols. The endpoint must accept the format
the agent actually sends.

Pi custom setups and OpenCode's OpenAI-compatible custom setup require a model
ID. The wizard tries an unauthenticated `/v1/models` listing; you can choose a
listed model or enter one manually. Manual entry also works when discovery is
unavailable or requires authentication.

OpenCode uses a temporary provider for its custom OpenAI route. Pi's command
registers your model for that run and selects it.

## Troubleshooting

**No captures:** Start the agent after applying the printed command. Check the
selected provider and log directory. Connectivity checks and token-counting
requests pass through without capture. Some agents use WebSockets; those
requests receive HTTP 426 because this proxy captures HTTP only.

**Upstream connection fails:** Check the scheme, host, port, path prefix,
credentials, and model ID. Connection failures return HTTP 502 with a request
ID; console diagnostics identify the operation and underlying cause. Use
`--debug` to include stacks.

**Agent cannot connect:** Generated commands use `127.0.0.1`, the address
the logger listens on. If you wrote `localhost` by hand, your system may
resolve it to IPv6 `::1`; use `127.0.0.1` instead.

**Many identical requests:** An agent may be retrying an upstream failure.
The logger forwards the responses but limits identical model captures to
20 per two-second window. It does not retry requests itself.

**Unexpected output:** The complete request and response stream remain in
the Markdown capture, and separate files preserve the original body bytes.
A provider-specific field may be visible there even if it has no dedicated
summary section.

## Limits and verification

This is a local inspection tool, not a production telemetry proxy. A copy of
each request and response body is kept in memory until the response ends.
Each copy stops at 64 MiB; the traffic itself is never cut, and the capture
says when it is truncated. Ctrl+C saves open streams as incomplete captures.

Pinned real-agent checks exercise six API-key routes against a local provider
with dummy credentials. They verify routing and captures, not live provider
acceptance. Copilot and subscription logins require manual checks with real
accounts. See [testing](testing.md) for the distinction.

Return to [installation and usage](../README.md).
