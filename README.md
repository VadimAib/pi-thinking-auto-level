# Automatic thinking-level selection for Pi — per request, not per prompt.

Pi picks a thinking level once per prompt. This extension picks one **before every request** the
agent makes: the first request after your message, each follow-up after tool results, and retries.
The decision comes from a small local model, so there are no API keys, no rate limits, and no
network round trips.

```bash
pi install npm:pi-thinking-auto-level
pi --model auto/effort
```

## Why per request

A turn is not one difficulty. "Refactor the router and add tests" starts hard, but the request that
follows `read src/router.ts` only needs to read a file, and the one after `edit` needs to keep
going. A level fixed at the start of the turn pays for reasoning you do not need, or starves the
step that does.

| | Level chosen | What happens |
|---|---|---|
| `user` | local classifier | the prompt is rated minimal / low / medium / high |
| `continuation` | rules | read-only tool results step down one level, edits and failures hold |
| `retry` | previous attempt | the retry keeps the level that failed |
| `direct` | config | compaction and extension calls use `directLevel` |

The model never changes, only the thinking level, so the prompt cache survives.

## How it compares

| Solution | Approach | Per request | Multilingual | Local |
|---|---|---|---|---|
| `@narumitw/pi-auto-thinking` | regex, once per turn | ❌ | ❌ | ❌ |
| `pi-auto-thinking` (aesisify) | LLM over an API | ❌ | ✅ | ❌ |
| `pi-adaptive-thinking` | the model calls a tool itself | ❌ | — | ❌ |
| `pi-effort` | min/max aliases | ❌ | — | ❌ |
| `@reasoning-router/pi` | virtual model + paid Jev | ✅ | ✅ | ❌ |
| **pi-thinking-auto-level** | **virtual model + local model** | ✅ | ✅ | ✅ |

## Install

```bash
pi install npm:pi-thinking-auto-level
```

That is all. On the first session the extension points new sessions at the virtual model by writing
`defaultProvider` / `defaultModel` into `settings.json` — **only if `defaultModel` is not already
set**. An existing choice is never overwritten, and `pi --model <anything>` still wins over the
default.

Restart pi (or pick **Auto (thinking level)** in `/model`) to activate the current session. Set
`"autoActivate": false` in the extension config to keep model selection fully manual.

The first run downloads the classifier (Gemma-3-1B, 769 MB, Q4_K_M) into `~/.pi/agent/` and loads
it in-process through [node-llama-cpp](https://github.com/withcatai/node-llama-cpp). No compiler is
needed: prebuilt binaries cover `win-x64`, `win-x64-cuda`, `win-x64-vulkan`, `win-arm64`, Linux and
macOS.

To try it without installing:

```bash
pi -e npm:pi-thinking-auto-level --model auto/effort
```

On npm 12 and later, `npm` prints an `install-scripts` warning while installing this package. It
refers to the install scripts of `node-llama-cpp`, which downloads its prebuilt binaries. Pi installs
package dependencies itself, and the classifier works with the default settings; approving the
scripts with `npm install-scripts approve node-llama-cpp` only silences the warning.

## Benchmark

A 20-prompt set spanning two languages, reference answers from `deepseek-v4.1-flash`. Measured on a
GTX 1050 Ti 4 GB through node-llama-cpp (Vulkan, 27 layers on the GPU).

| Model | Size | Exact | Within ±1 | Median | p90 |
|---|---|---|---|---|---|
| **Gemma-3-1B** | 769 MB | **65%** | **100%** | **~200 ms** | 2.7 s |
| Phi-4-mini | 2376 MB | 65% | 70% | 1394 ms | 3276 ms |
| Qwen3-0.6B | 378 MB | 55% | 95% | 164 ms | 248 ms |
| Qwen3-1.7B | 1056 MB | 30% | 95% | 475 ms | 943 ms |
| Gemma-3-270M | 241 MB | 30% | 65% | 56 ms | 70 ms |

- **Gemma-3-1B** is the default: best accuracy, and every miss is off by exactly one level.
- **Qwen3-1.7B** rates almost everything `medium` — not recommended.
- **Phi-4-mini** ignores the instruction (it explains instead of answering) and refuses some prompts.

The classifier prompt is a single user turn ending in `Answer:`. Gemma-3-1B ignores a system turn
here and starts answering the task instead of classifying it; putting the instructions in the user
turn fixed that and cut the median latency from ~2.7 s to ~200 ms.

## Configuration

`$PI_CODING_AGENT_DIR/pi-thinking-auto-level.json`, default `~/.pi/agent/pi-thinking-auto-level.json`.
Missing or invalid files fall back to the defaults below.

```json
{
  "classifier": {
    "mode": "embedded",
    "model": "gemma3-1b",
    "timeoutMs": 2500,
    "models": {
      "gemma3-1b": {
        "repo": "unsloth/gemma-3-1b-it-GGUF",
        "file": "gemma-3-1b-it-Q4_K_M.gguf",
        "family": "gemma3"
      },
      "qwen3-0.6b": {
        "repo": "unsloth/Qwen3-0.6B-GGUF",
        "file": "Qwen3-0.6B-Q4_K_M.gguf",
        "family": "qwen3"
      }
    }
  },
  "minLevel": "minimal",
  "maxLevel": "high",
  "directLevel": "low",
  "downshiftContinuations": true,
  "showStatus": true,
  "followModelSwitch": true
}
```

| Key | Meaning |
|---|---|
| `classifier.mode` | `embedded` (node-llama-cpp in-process) or `http` (OpenAI-compatible endpoint) |
| `classifier.model` | key into `classifier.models` |
| `classifier.timeoutMs` | give up and fall back after this long |
| `classifier.gpuLayers` | layers to offload; defaults to `"auto"` |
| `minLevel` / `maxLevel` | bounds for every decision |
| `directLevel` | level for compaction and extension calls |
| `downshiftContinuations` | step down after read-only tool results |
| `showStatus` | show the last decision in the footer |
| `autoActivate` | write `defaultProvider`/`defaultModel` when no default is set (default `true`) |
| `followModelSwitch` | treat a physical model picked in `/model` as the routing target and return to the virtual model (default `true`) |

### Troubleshooting

**The thinking level never changes.** The extension only routes requests addressed to the virtual
model `auto/effort`. Check the footer: it should read `think <level> → <model>`. If it does not,
the session is on a physical model and `followModelSwitch` is off — pick **Auto (thinking level)**
in `/model`, or restart pi so the written default applies.

**Picking a model in `/model` bounces back to Auto.** That is `followModelSwitch` working: the
chosen model becomes the routing target and the session returns to the virtual model, so
per-request levels keep running. The footer shows the target. Set `"followModelSwitch": false`
to keep the model picker authoritative — the extension then goes quiet until you pick Auto again.

**`defaultModel` was not written.** The extension only writes it when `defaultModel` is absent and
`settings.json` parses. If you already have a `defaultModel`, it is left alone by design.

**The classifier is slow on the first request.** The model is loaded once per process (~13 s on a
cold start, ~250 ms per classification afterwards).

### Add your own model

Add an entry to `classifier.models` and point `classifier.model` at it. `family` picks the chat
template: `gemma3`, `qwen3`, `phi4`, or `chatml`.

```json
{
  "classifier": {
    "model": "my-model",
    "models": {
      "my-model": { "repo": "me/model-GGUF", "file": "model-Q4_K_M.gguf", "family": "chatml" }
    }
  }
}
```

### Use an HTTP endpoint

Ollama, LM Studio, llama.cpp server, or any OpenAI-compatible API. The local GGUF model is not
downloaded in this mode.

```json
{
  "classifier": {
    "mode": "http",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "httpModel": "gemma3:1b",
    "apiKey": "$CLASSIFIER_API_KEY",
    "timeoutMs": 2500,
    "params": { "temperature": 0 }
  }
}
```

| Key | Meaning |
|---|---|
| `mode` | `embedded` (local GGUF) or `http` |
| `baseUrl` | OpenAI-compatible base URL; `/chat/completions` is appended. Default `http://127.0.0.1:11434/v1` |
| `httpModel` | Model name the endpoint knows. Defaults to `classifier.model` |
| `apiKey` | Bearer token. Supports `$VAR` / `${VAR}` expansion from the environment |
| `params` | Extra request-body fields, merged last (e.g. `temperature`, `top_p`) |
| `timeoutMs` | Give up and fall back to the selected level after this long |

`baseUrl` and `apiKey` both expand `$VAR` / `${VAR}` from the environment, so secrets can stay out
of the config file. An unset variable is reported by `/auto-thinking status` instead of being sent
literally.

The endpoint must answer with one word: `minimal`, `low`, `medium`, or `high`. Anything else counts
as a failed classification and falls back to the selected level. Requests use `stream: false`,
`max_tokens: 8`, and `temperature: 0`.

## Commands

| Command | Effect |
|---|---|
| `/thinking-auto-level` | config path, bounds, backend, last decision |
| `/thinking-auto-level reload` | re-read the config file |
| `/thinking-auto-level probe` | run the classifier on a sample prompt and report the answer and latency |

## How it works

```
selected: auto/effort:medium
        │
        ├─ user        → classifier("Rename the variable a to count") → low
        ├─ continuation → read  → step down → minimal
        ├─ continuation → edit  → hold      → minimal
        └─ retry        → keep the failed level
        │
dispatched: <physical model>:<level>
```

`route()` runs before every request. It returns the physical model that answered last (or the first
available reasoning model) and the level for this request. The router state — `turnLevel`,
`lastLevel`, `requests` — is stored on the session branch by Pi, so forks and `/tree` navigation see
their own state.

Rules for continuations:

- after `read`, `ls`, `grep`, `find`, `glob`, `web_search`, `web_fetch` → one step down, not below `minLevel`
- after `edit`, `write`, `bash`, `patch` → hold
- after a failed tool (`isError`) → hold
- unknown tool set → hold

`route()` never throws. A classifier timeout, a broken config, or a missing model file falls back to
the level you selected on the virtual model.

## Development

```bash
npm install
npm test          # router, turn, classifier, embedded backend
npm run typecheck
pi -e . --model auto/effort
```

```
src/
├── index.ts        # virtual model auto/effort, commands, status
├── decide.ts       # per-request decision, never throws
├── router.ts       # level order, clamp, snap, downshift rules (no regex)
├── classifier.ts   # prompt, answer parsing, timeout, HTTP backend
├── embedded.ts     # node-llama-cpp backend, model download, chat templates
└── config.ts       # config file loading and validation
test/
├── router.test.ts
├── turn.test.ts
├── classifier.test.ts
└── embedded.test.ts
```

## License

MIT
