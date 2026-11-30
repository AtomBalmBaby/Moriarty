# Moriarty Historical JRS / Atom Balm Escape (ABE) Research Proposal

Status: Experimental proposal only. Not implemented in production dispatch or schemas.

Terminology: the historical Moriarty experiment was named JRS. It has since been officially named **Atom Balm Escape (ABE)** and is developed independently at https://github.com/AtomBalmBaby/AtomBalmEscape. Historical JRS filenames, scripts and benchmark records remain unchanged for reproducibility.

## Purpose

JRS would allow fields containing complex literal text to use a raw-string delimiter while retaining standard JSON objects everywhere else.

Example:

```text
{"path":"src/a.ts","text":⟦const value = "hello";
⟧}
```

This proposal does not authorize replacing standard JSON.

## Proposed grammar

- Version: `JRS-1`.
- JRS is recognized only inside tool argument object values.
- `⟦` and `⟧` delimit one raw string.
- Standard JSON string syntax remains valid.
- Raw-string content is literal UTF-8 text, including quotes, backslashes, tabs and line breaks.
- Raw strings may not be used as property names, operation names or numeric/boolean values.
- Delimiters inside content are supported only by an escape or collision policy established in JRS-2; JRS-1 rejects `⟦`/`⟧` in content unless encoded through an explicit provider-supported escape.

## Streaming

The decoder must hold an argument until the closing delimiter or terminal end state is known. Fragment boundaries may occur inside UTF-8 code points, escape sequences or delimiters and must be concatenated losslessly before decoding.

## Validation

- Parse ordinary JSON first.
- JRS is enabled only through an explicitly negotiated provider capability.
- Normalize JRS strings to ordinary JSON string values.
- Apply duplicate-key rejection, JSON Schema validation and `edit_lines` range/fingerprint checks unchanged.
- Reject incomplete input, delimiter collisions, invalid UTF-8 and arguments over configured size bounds.
- Never execute an ambiguously repaired call.

## Security

JRS introduces no shell execution, but raw text is still executable source content only after authorization and fingerprint/range checks. Diagnostic logging must redact or bound raw content. The decoder must prevent double decoding and must not normalize Unicode or line endings.

## Compatibility

- OpenAI-compatible providers may pass unknown extended syntax inside `arguments` only if their server and model-facing transport preserve it.
- Native tool dispatch should receive only normalized standard JSON objects.
- MCP remains standard JSON.
- Standard JSON is the fallback and baseline.

## Recommendation

Do not enable JRS for Moriarty production. The supplied character-substitution result (2/7, 9536 completion tokens, 311.9 seconds) is evidence against nonstandard model-facing replacement. JRS may only be reconsidered after provider preservation is demonstrated and repeated benchmark trials show a meaningful exact-reproduction improvement.

The v6 benchmark script and offline codec self-test are available. The self-test passes. The local JSONL contains no v6 live-inference rows, so there is currently no evidence that an inference provider preserves JRS delimiters or that JRS improves exact tool arguments.

The user subsequently supplied one live v6 result for `qwen3.8-flash-next-iq2_xs`: JRS-square 7/7 exact and standard JSON 5/7 exact, with JRS-square using 8,194 completion tokens and 271.3 seconds versus 38,409 tokens and 1,428.1 seconds. This improves the benchmark evidence but remains a single invocation; it does not establish native tool-call compatibility or that JRS can safely become Moriarty's production protocol.
