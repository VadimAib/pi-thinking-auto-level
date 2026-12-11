# Changelog

## 0.1.9

### Fixed

- **Long prompts kept only their head.** `preparePrompt` cut a prompt longer than 4000 characters
  from the start, so an instruction at the end ("…и подумай как следует") was lost — exactly the
  case the effort detectors exist for. It now keeps the head and the tail, joined by `…`.
- **Concurrent classifier calls corrupted the embedded backend.** Running the difficulty question
  and the "think harder" detector in parallel is safe only for HTTP: both go through one
  `LlamaChatSession`, and the second call's `resetChatHistory()` wiped the first call's context.
  "Think hard before answering" flipped from `yes` to `no` deterministically. `EmbeddedBackend`
  now serialises prompts through a queue.
- **A 4000-character CJK prompt did not fit the context.** `contextSize` was 2048; a maximal
  prompt is up to ~4000 tokens in Chinese (measured with the model's own tokenizer). Raised to
  4096.
- **A failed model load leaked the llama instance.** The next `load()` skipped re-creating it and
  the GPU context stayed allocated. The partial state is now released before the error propagates.
- **`/thinking-auto-level` could show "downloading…" instead of the real error.** Download progress
  and the last error shared one field; they are now separate.
- **`settings.json` could be clobbered by a second pi process.** The write now goes to a temp file
  and is renamed into place, and the file is re-read just before the rename so a `defaultModel`
  another process wrote wins.

### Added

- `HttpBackend` retries 408/429/5xx and network failures (2 attempts, 250 ms backoff, doubling).
  A 4xx that is not 408/429 is final.
- `npm run verify` — typecheck, tests and the classifier battery in one command.
- `engines: node >= 20`.
- A GitHub Actions workflow: typecheck on push, plus a check that the tarball contains exactly the
  shipped files. The test suite stays local-only (`.dev/`), so CI does not run it.

### Changed

- **The "think less" detector asks for a quote instead of yes/no.** A 1B model answers "yes" to a
  yes/no effort question on most plain tasks (9 of 13 battery rows), and a false "less" pulls a
  `high` task down to `medium`. The prompt now asks it to quote the words that ask for less effort,
  and `parseQuote()` requires the quote to occur in the message and to be at most 8 words — a
  hallucinated or over-long quote counts as "no". Plain-row false positives 9/13 → 4/13; focused
  probe 6/8 → 1/10 with the same 3 of 3 recall (three runs each). The embedded backend's
  `maxTokens` rose from 8 to 24 so a quote fits.
- `classify()` runs the difficulty question and the "harder" detector in parallel; the "less"
  detector is still asked only when "harder" answered "no". HTTP gains the latency win; the
  embedded backend serialises internally, so it gains correctness instead.
- README: the "no false positive on any plain task" claim was false — the "less" detector fires on
  most plain tasks. Corrected, with the measured numbers. The npm `install-scripts` warning starts
  at npm 11.18, not 12. The prebuilt-binary list and the timing numbers now carry their
  measurement context.

## 0.1.8

- Cold start: `warm()` is awaited before the classifier timeout starts, so the first prompt of a
  process is not counted as a failure.
- `HARDER_PROMPT` catches "think hard" on trivial questions (recall 12/17 → 16/17).
- README rewritten against the code; the test suite moved out of the package.

## 0.1.6

- The footer no longer shows the level twice: the virtual model advertises no thinking levels of
  its own.

## 0.1.5

- Unbounded thinking levels by default; effort-request routing through two yes/no detectors and
  the deterministic `resolveEffortLevel()` bands.

## 0.1.4

- Suppress the harmless llama.cpp control-token warning.

## 0.1.3

- Follow model switches instead of dropping out of routing.

## 0.1.2

- Expand `$VAR` in `apiKey` / `baseUrl`; document HTTP classifier mode.

## 0.1.1

- Activate out of the box: write `defaultModel` when unset.

## 0.1.0

- First release: virtual model `auto/effort`, local Gemma-3-1B classifier, per-request levels.
