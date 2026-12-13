# Preliminary Atom Balm Escape Integration

## Architecture

ABE is an opt-in lexical extension at the shared tool argument boundary. Model text
is assembled first, then `src/extension/tools/abe.ts` normalizes ABE string values
to canonical JSON. Existing JSON parsing, tool schema validation, authorization,
dispatch and evidence handling receive the resulting typed values unchanged.

The text call scanner and native call parser both route complete argument documents
through the shared normalizer. Individual tools receive ordinary strings, numbers,
booleans, arrays and objects.

## Supported profiles

| Profile | Opening | Closing |
|---|---|---|
| square | `⟦` | `⟧` |
| angle | `⟪` | `⟫` |
| corner | `「` | `」` |
| guillemet | `«` | `»` |

Historical v7a profiles remain available as explicit identifiers:

`jrs-square`, `jrs-angle`, `jrs-corner`, `jrs-guillemet`,
`abe-single-angle`, `abe-white-curly`, `abe-white-paren`, `abe-image`,
`abe-binding`, `abe-black-tortoise`, `abe-lenticular`, `abe-cjk-square`,
`abe-ceiling`, `abe-floor`, `abe-white-tortoise`, `abe-flat-paren`.

The short names `square`, `angle`, `corner` and `guillemet` map to the
historical `jrs-*` pairs.

All profiles are decoder candidates. Ordinary JSON remains valid and mixed values
are supported. A string is encoded with the preferred accepted profile whose closing
delimiter does not occur in the payload; otherwise it falls back to JSON escaping.

## Configuration

ABE is disabled by default.

- `moriarty.experimentalAbeEnabled`: enable/disable.
- `moriarty.experimentalAbeProfile`: preferred model-facing profile.
- `moriarty.experimentalAbeAcceptedProfiles`: decoder allowlist.
- `moriarty.experimentalAbeProviders`: provider/model overrides.
- `moriarty.experimentalAbeDiagnostics`: diagnostic output.

## Local Qwen through Strata

Create or select an OpenAI-compatible provider with these chat endpoint fields:

```text
provider: openai-compatible
apiProtocol: http
apiHostname: 127.0.0.1
apiPort: 8081
apiPath: /v1
modelName: qwen3.8-flash-next-iq2_xs
```

The generic chat adapter appends `/chat/completions` to the `/v1` base. Enable
ABE for that provider/model with VS Code user settings:

```json
{
  "moriarty.experimentalAbeEnabled": true,
  "moriarty.experimentalAbeProfile": "abe-flat-paren",
  "moriarty.experimentalAbeAcceptedProfiles": [
    "abe-flat-paren",
    "jrs-square",
    "abe-ceiling"
  ],
  "moriarty.experimentalAbeProviders": {
    "providers": {
      "openai-compatible": {
        "enabled": true,
        "preferred": "abe-flat-paren",
        "accepted": ["abe-flat-paren", "jrs-square", "abe-ceiling"],
        "models": {
          "qwen3.8-flash-next-iq2_xs": {
            "enabled": true,
            "preferred": "abe-flat-paren",
            "accepted": ["abe-flat-paren", "jrs-square", "abe-ceiling"]
          }
        }
      }
    }
  }
}
```

Selecting `abe-flat-paren` automatically adds it to the decoder allowlist; the
`accepted` list is still useful when the model may fall back to another pair.
The provider/model key must match Moriarty's configured provider kind and
`modelName`, not merely the Strata label.

Provider/model precedence is model-specific provider override, global model override,
provider override, then built-in settings. The project file
`.moriarty/tool-descriptions.json` is supported with the provider/model and
`encodingDescriptions` structure documented in the ABE research repository.

## Provider compatibility

Text-mode Moriarty tool calls can carry ABE after whole-document assembly. Native
providers differ: providers that constrain generated `arguments` with JSON grammars
or parse a tool argument document before Moriarty receives it may reject or escape
ABE delimiters. Structured-output and provider-side JSON schema enforcement must be
tested per provider/model. This integration does not claim native compatibility
until a provider is verified. Where JSON grammar blocks ABE, use text mode or leave
ABE disabled.

## Benchmark

Build test output, then run:

```bash
npm run build-tests
node scripts/abe-benchmark.mjs --schedule round-robin --runs 20 --profile all
node scripts/abe-benchmark.mjs --schedule consecutive --runs 20 --profile square
```

Each run is written beneath `benchmark-results/abe/<timestamp>/` by default.
Set `MORIARTY_TEST_REPORT_ROOT` to use a report root instead. `run.json` and
`results.jsonl` preserve individual fixture, size, timing, exactness and
placeholder live-inference fields. Live inference is not run by this script and
must be coordinated separately.

Historical naming and JSONL results in the authoritative ABE research repository
remain unchanged. Moriarty's benchmark uses the historical `v7a`, `v7b`, profile
names and exact fixture discipline without replacing those results.

## Known limitations

- No live provider inference is executed by preliminary benchmark fixtures.
- Provider-native structured output compatibility is not assumed.
- The `.moriarty/tool-descriptions.json` importer is validation-light and
  model-generated text is treated as untrusted prose; it cannot change schemas or
  authorization.
- Automated v8 description discovery, held-out calibration, revision history and
  rollback are extension points only.
- Generation duration and live token data require explicit live benchmark runs.
- Result storage retains only aggregate diagnostics unless an existing evidence
  policy permits original payload retention.

## Remaining research questions

- Which profile most reduces retries and reasoning tokens for each model family.
- Whether native providers preserve raw Unicode delimiters through streaming.
- Whether JSON grammar enforcement can expose compatible text-mode alternatives.
- How exactness and wall-time compare under matched JSON/ABE live trials.
- Whether persistent generated descriptions improve held-out tool calls.
