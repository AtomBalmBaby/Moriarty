# Cooperative reasoning interruption experiment

This experiment is disabled by default. Add the following section to
`<projectHome>/.moriarty/config.json`:

```json
{
  "reasoningInterruption": {
    "uninterruptedSeconds": 0,
    "prompt": "Give a brief in-progress status commentary to the user, then continue the same task without changing scope or intent."
  }
}
```

The prefill status bar is configured in VS Code's main `settings.json`:

```json
{
  "moriarty.prefillProgressFillColor": "var(--vscode-progressBar-background)",
  "moriarty.prefillProgressFillOpacity": 0.32
}
```

`moriarty.prefillProgressFillOpacity` accepts `0` through `1`.
`moriarty.prefillProgressFillColor` accepts a CSS color or theme variable.

## Values

- `uninterruptedSeconds`: non-negative whole number of seconds. `0` disables
  the experiment and cancels a pending interruption. There is no extension-
  imposed upper limit on positive values.
- `prompt`: a non-empty string of 1 to 4000 characters. It is sent only after
  a completed paragraph or sentence is observed while reasoning.

The project file is checked again during an active Moriarty run. Setting the
interval to `0` affects ongoing monitoring and does not abort active inference.
The feature does not interrupt prompt prefill, structured tool-call generation,
or tool execution. It is a Moriarty host experiment and does not modify Strata.

## Strata continuation choice

Strata is reached through Moriarty's existing OpenAI-compatible chat adapter.
It reports `prompt_progress` counters, including cache reuse, and Moriarty
already preserves the original prompt prefix in later tool-loop requests.
No native Strata "continue from current reasoning" or checkpoint/continuation
API was found in Moriarty's provider surface, so this experiment uses a new
provider request with the accumulated reasoning and configurable prompt appended
to the unchanged conversation/tool context. This keeps task intent and tool
results while allowing Strata's normal KV/prompt-prefix reuse to apply to the
shared prefix. No live Strata request or running inference session is used for
verification.
