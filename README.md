# pi-thinking-auto-level

Per-request thinking-level routing for Pi, powered by a local model.

Pi picks a thinking level once per prompt. This extension picks one **before every request** the
agent makes — the first request after your message, each follow-up after tool results, and retries
— using a small model that runs inside the pi process. No API keys, no rate limits, no network
round trips.

```bash
pi install npm:pi-thinking-auto-level
```

## Why per request

A turn is not one difficulty. "Refactor the router and add tests" starts hard, but the request that
follows `read src/router.ts` only needs to read a file, and the one after `edit` needs to keep
going. A level fixed at the start of the turn pays for reasoning you do not need, or starves the
step that does.

The model never changes, only the thinking level, so the prompt cache survives.

## What it does

The extension registers a virtual model, **Auto (thinking level)** (`auto/effort`). Every request
addressed to it is routed to a real model with a level chosen for that request:

| Request | Level comes from | Result |
|---|---|---|
| `user` | the local classifier | the prompt is rated for difficulty, an explicit "think harder" / "think less" request is detected, and the two are combined into a level |
| `continuation` | rules | read-only tool results step down one level; edits, failures and unknown tools hold |
| `retry` | the failed attempt | the retry keeps the level that failed |
| `direct` | config | compaction and extension calls use `directLevel` |

The level is then snapped to what the target model actually supports: a model without `minimal`
gets `low`, a model without `xhigh` gets `high`, and a model with no thinking at all gets `off`
(see [Levels](#levels)).

The virtual model deliberately advertises **no** thinking levels of its own — the level is decided
per request, so a "selected" level would be a lie. Pi's footer therefore shows one level, after the
arrow: the one the router dispatched.

```
(auto) effort → anthropic/claude-sonnet-4-5 • medium
```

The extension's own status line carries the detail:

```
think medium (low 812 ms) → claude-sonnet-4-5
```

## Install

```bash
pi install npm:pi-thinking-auto-level
```

On the first session the extension points new sessions at the virtual model by writing
`defaultProvider` / `defaultModel` into `settings.json` — **only if `defaultModel` is not already
set**. An existing choice is never overwritten, and `pi --model <anything>` still wins over the
default. A `settings.json` that does not parse is left untouched.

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

## How a level is chosen

For a `user` request the classifier does two small jobs, and the code does the rest.

**1. Difficulty.** The prompt is rated on a clean four-word scale:

| Rating | Meaning |
|---|---|
| `minimal` | trivial, self-contained, needs almost no reasoning |
| `low` | rename, typo, one-line edit, simple factual question |
| `medium` | small self-contained feature, single-spot bugfix, explaining one piece of code |
| `high` | spans multiple files, real debugging, design decision, multi-part refactor |

**2. Effort request.** Two one-word yes/no detectors ask, with a few worked examples, whether the
user explicitly asked to think harder or to think less. The examples are multilingual on purpose and
the question says "in any language", so synonyms and other languages generalize without any phrase
list in code. A task that merely sounds difficult is not a request.

**3. The band.** `resolveEffortLevel()` is deterministic:

| Difficulty | no request | "think harder" | "think less" |
|---|---|---|---|
| `minimal` | `minimal` | `high` | `off` |
| `low` | `low` | `high` | `low` |
| `medium` | `medium` | `high` | `medium` |
| `high` | `high` | `xhigh` | `medium` |
| `xhigh` | `xhigh` | `xhigh` | `medium` |

So a trivial task plus "please think really hard" routes to `high`, while the same trivial task with
no instruction routes to `low`. "Don't overthink it" on a trivial task turns thinking off. The model
only rates and detects; the combination is exact.

A limitation, measured: the 1B detector is approximate. On a 32-row battery (16 "harder" phrasings
across EN/RU/DE/FR/ES, 13 plain tasks with no instruction, 3 "less" phrasings) it reached the right
band on 14/16 request rows, with no false positive on any plain task. The misses are soft paraphrases
("reason deeply", "don't rush"); strong phrasings ("think hard", «хорошо подумай», «не торопись»,
"Denk gut nach", …) are detected, including on trivial questions where the task itself gives no hint.

### Continuations

Tool results that arrived after the last user message decide the next request:

| Tool results | Level |
|---|---|
| `read`, `ls`, `grep`, `find`, `glob`, `web_search`, `web_fetch` | one step down, not below `minLevel` |
| `edit`, `write`, `bash`, `patch` | hold |
| any failed tool (`isError`) | hold |
| anything else, or no results | hold |

With the default unbounded range a long read-only streak can reach `off` — thinking off for that
request. Set `minLevel` to keep a floor.

### Levels

`off` → `minimal` → `low` → `medium` → `high` → `xhigh` → `max`, weakest first.

- `off` and `max` are never a classifier answer.
- `xhigh` is only reachable through an explicit "think harder" on a task that already rates `high`.
- The router moves freely over the whole scale by default; `minLevel` / `maxLevel` clamp it.
- The chosen level is snapped to the target model's supported levels, so a model that cannot do
  `minimal` gets `low` rather than an error.

### When the classifier is unavailable

`route()` never throws. A classifier timeout, a broken config, a missing model file or an unparsable
answer falls back to `fallbackLevel` (default `medium`). A failed effort detector is simply ignored:
the difficulty rating still stands.

If the routing target has no thinking support at all, the classifier is skipped entirely — its
verdict could not move a level that is always `off` — and every request dispatches `off` at no
classification cost.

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
  "minLevel": "off",
  "maxLevel": "max",
  "directLevel": "low",
  "fallbackLevel": "medium",
  "downshiftContinuations": true,
  "showStatus": true,
  "autoActivate": true,
  "followModelSwitch": true
}
```

| Key | Meaning |
|---|---|
| `classifier.mode` | `embedded` (node-llama-cpp in-process) or `http` (OpenAI-compatible endpoint) |
| `classifier.model` | key into `classifier.models`; an unknown key falls back to `gemma3-1b` |
| `classifier.timeoutMs` | per-call deadline; a full classification makes up to three calls |
| `classifier.gpuLayers` | layers to offload; defaults to `"auto"` |
| `minLevel` / `maxLevel` | bounds for every decision; default is unbounded (`off … max`). Swapped values are put back in order |
| `directLevel` | level for compaction and extension calls |
| `fallbackLevel` | level used when the classifier gives no answer |
| `downshiftContinuations` | step down after read-only tool results |
| `showStatus` | show the last decision in the status line |
| `autoActivate` | write `defaultProvider`/`defaultModel` when no default is set |
| `followModelSwitch` | treat a real model picked in `/model` as the routing target and return to the virtual model |

`directLevel` and `fallbackLevel` are clamped into `minLevel … maxLevel`; unknown levels and
non-boolean or non-positive values fall back to the defaults.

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

The file is downloaded from Hugging Face on first use into the agent directory. `sizeMb` is only
used for the progress message.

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
| `baseUrl` | OpenAI-compatible base URL; `/chat/completions` is appended. Default `http://127.0.0.1:11434/v1` |
| `httpModel` | model name the endpoint knows; defaults to `classifier.model` |
| `apiKey` | bearer token |
| `params` | extra request-body fields, merged last |

`baseUrl` and `apiKey` expand `$VAR` / `${VAR}` from the environment, so secrets can stay out of the
config file. An unset variable is reported by `/thinking-auto-level` instead of being sent literally.

Requests use `stream: false`, `max_tokens: 8`, and `temperature: 0` (overridable through `params`).

## Commands

| Command | Effect |
|---|---|
| `/thinking-auto-level` | config path, bounds, backend, last decision |
| `/thinking-auto-level reload` | re-read the config file |
| `/thinking-auto-level probe` | run the classifier on a sample prompt and report the answer and latency |

## Troubleshooting

**The thinking level never changes.** The extension only routes requests addressed to the virtual
model `auto/effort`. Check the footer: it should read `(auto) effort → <model> • <level>`. If it does
not, the session is on a real model and `followModelSwitch` is off — pick **Auto (thinking level)**
in `/model`, or restart pi so the written default applies.

**The footer shows two levels.** It should not: the virtual model advertises no levels of its own, so
pi prints only the level the router dispatched, after the arrow. If you see
`effort • medium → <model> • medium`, an older version is loaded — update the package and restart.

**Picking a model in `/model` bounces back to Auto.** That is `followModelSwitch` working: the chosen
model becomes the routing target and the session returns to the virtual model, so per-request levels
keep running. Set `"followModelSwitch": false` to keep the model picker authoritative — the extension
then goes quiet until you pick Auto again.

**`defaultModel` was not written.** The extension only writes it when `defaultModel` is absent and
`settings.json` parses. If you already have a `defaultModel`, it is left alone by design.

**The first request of a session is slow.** The model is loaded once per process (~3 s on a warm
disk, longer on the first download). The extension starts loading at session start and waits for the
load before the classifier timeout begins, so the first prompt is not counted as a failure. Later
classifications take ~0.6–0.9 s on CPU.

**The classifier is wrong about my prompt.** Run `/thinking-auto-level probe` to see the raw answer
and latency, and `/thinking-auto-level` to see the last decision and its source. Clamp the range with
`minLevel` / `maxLevel`, or pick a real model in `/model` with `followModelSwitch: false` for a fixed
level on that session.

## License

MIT
