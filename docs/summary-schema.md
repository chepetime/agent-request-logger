# Summary file

Every capture has a small JSON summary, `<capture>.json`, for programs that
want the facts of a request without reading Markdown. It holds no body text,
no header values except the content encoding, and no query string. It does
hold model names, message roles, and tool names.

The file is written last and appears whole, so its presence means that the
other files of the capture are ready. A capture without it was interrupted.

## Reading rules

- Check `schemaVersion` first. It is `1`. It changes when a field is removed
  or gets another meaning; new fields can appear without a change.
- `null` means unknown: not reported, not decoded, or cut off. It never means
  zero. A `0` was reported as zero, and `[]` means that there were none.
- Anthropic and OpenAI captures have the same fields with the same meaning.

## Fields

| Field                               | Meaning                                                                                                  |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `schemaVersion`                     | `1`                                                                                                      |
| `requestId`                         | The ID in the file names and in diagnostics                                                              |
| `startedAt`, `durationMs`           | When the request arrived (ISO 8601, UTC), and the time until the response ended                          |
| `agent`, `provider`                 | The agent's name, and the host name the request went to                                                  |
| `protocol`                          | `anthropic`, `openai`, or `raw`. Bodies of `raw` captures are not interpreted                            |
| `model`                             | The model the request asked for                                                                          |
| `method`, `path`, `status`          | The HTTP request without its query string, and the response status                                       |
| `stopReason`                        | Why the model stopped, in the provider's own words                                                       |
| `tokens`                            | See [Tokens](#tokens)                                                                                    |
| `system`                            | `hash` and `bytes` of the system prompt; `null` when a decoded request has none                          |
| `tools`                             | `name`, `hash`, and `bytes` of each tool offered                                                         |
| `messages`                          | `role`, `hash`, and `bytes` of each message. An item without a role has its type here                    |
| `toolCalls`                         | The name of each tool the model called, in order                                                         |
| `requestDecoded`, `responseDecoded` | Whether the body could be read. When false, the fields taken from it are `null`                          |
| `incomplete`                        | The connection closed before the response ended                                                          |
| `files.request`, `files.response`   | `name` in the same folder, `encoding` and `bytes` of the saved body, `truncated`, and `displayTruncated` |
| `files.markdown`                    | Name of the Markdown capture                                                                             |

`truncated` means that the body exceeded the capture limit and only its
beginning was saved. A truncated request is not decoded.

`displayTruncated` means that the body expanded past the display limit (the
capture limit, 64 MiB) when it was decompressed. The summary and the `.md` file
read only that beginning, so the same rules apply as for a truncated body. The
saved file is not affected.

Chat Completions sends the system prompt as a message, so `system` is `null`
and the prompt is a message with the role `system` or `developer`.

When a response is incomplete or truncated, `toolCalls` lists only the calls
that arrived.

## Hashes and sizes

A hash is the first 12 hexadecimal digits of a SHA-256 over the part's JSON.
Prompt-caching markers (`cache_control`) are left out, because they move on
every request. Equal hashes mean equal content; use them to find what a
request added, or whether a prompt changed. A hash of short, predictable text
can be guessed, so do not publish these files.

`bytes` is the size of the part's JSON in UTF-8.

## Tokens

| Field           | Meaning                                                                    |
| --------------- | -------------------------------------------------------------------------- |
| `input`         | Everything the model read, cached or not                                   |
| `cachedRead`    | The part of `input` read from the cache                                    |
| `cacheWrite`    | The part of `input` written to the cache                                   |
| `uncachedInput` | The part of `input` that was neither read from the cache nor written to it |
| `output`        | Everything the model wrote                                                 |

Providers count differently, and the summary evens that out:

- Anthropic's `input_tokens` leaves out cached tokens. It is `uncachedInput`
  here, and `input` is the sum of the three parts. If one part was not
  reported, `input` is `null`.
- OpenAI's input count already includes cached tokens, so it is `input` here.
  If the provider does not report cache writes, `cacheWrite` is `null` and any
  written tokens are inside `uncachedInput`.
- A stream that was cut before its stop reason has no final `output`, so that
  is `null`.
