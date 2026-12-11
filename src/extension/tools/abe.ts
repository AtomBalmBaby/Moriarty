export type AbeProfile =
  | "square" | "angle" | "corner" | "guillemet"
  | "jrs-square" | "jrs-angle" | "jrs-corner" | "jrs-guillemet"
  | "abe-single-angle" | "abe-white-curly" | "abe-white-paren" | "abe-image"
  | "abe-binding" | "abe-black-tortoise" | "abe-lenticular" | "abe-cjk-square"
  | "abe-ceiling" | "abe-floor" | "abe-white-tortoise" | "abe-flat-paren"

export interface AbePolicy {
  enabled: boolean
  preferred: AbeProfile
  accepted: AbeProfile[]
}

export interface AbeParseSuccess {
  value: unknown
  normalized: string
  encoding: "json" | "abe" | "mixed"
  profiles: AbeProfile[]
}

export interface AbeParseFailure {
  error: string
  character?: number
  kind: "malformed_utf16" | "malformed_abe" | "malformed_json" | "duplicate_key" | "trailing_input"
}

export type AbeParseResult = AbeParseSuccess | AbeParseFailure

export const ABE_PAIRS: Readonly<Record<AbeProfile, readonly [string, string]>> = {
  square: ["⟦", "⟧"],
  angle: ["⟪", "⟫"],
  corner: ["「", "」"],
  guillemet: ["«", "»"],
  "jrs-square": ["⟦", "⟧"],
  "jrs-angle": ["⟪", "⟫"],
  "jrs-corner": ["「", "」"],
  "jrs-guillemet": ["«", "»"],
  "abe-single-angle": ["⟨", "⟩"],
  "abe-white-curly": ["⦃", "⦄"],
  "abe-white-paren": ["⦅", "⦆"],
  "abe-image": ["⦇", "⦈"],
  "abe-binding": ["⦉", "⦊"],
  "abe-black-tortoise": ["⦗", "⦘"],
  "abe-lenticular": ["【", "】"],
  "abe-cjk-square": ["〚", "〛"],
  "abe-ceiling": ["⌈", "⌉"],
  "abe-floor": ["⌊", "⌋"],
  "abe-white-tortoise": ["⟬", "⟭"],
  "abe-flat-paren": ["⟮", "⟯"]
}

export const DEFAULT_ABE_POLICY: AbePolicy = {
  enabled: false,
  preferred: "square",
  accepted: ["square"]
}

export interface AbeProviderModelConfig {
  providers?: Record<string, { enabled?: boolean; preferred?: AbeProfile; accepted?: AbeProfile[]; encodingDescriptions?: Record<string, string>; models?: Record<string, { enabled?: boolean; preferred?: AbeProfile; accepted?: AbeProfile[]; encodingDescriptions?: Record<string, string> }> }>
  models?: Record<string, { enabled?: boolean; preferred?: AbeProfile; accepted?: AbeProfile[]; encodingDescriptions?: Record<string, string> }>
  diagnostics?: boolean
  toolDescriptions?: {
    providers?: Record<string, { tools?: Record<string, { description: string }>; models?: Record<string, { tools?: Record<string, { description: string }>; encodingDescriptions?: Record<string, string> }>; encodingDescriptions?: Record<string, string> }>
    models?: Record<string, { tools?: Record<string, { description: string }>; encodingDescriptions?: Record<string, string> }>
  }
}

export const resolveAbePolicy = (
  base: AbePolicy,
  config: AbeProviderModelConfig | undefined,
  provider: string,
  model: string
): AbePolicy => 
{
  const providerConfig = config?.providers?.[provider]
  const modelConfig = providerConfig?.models?.[model]
  const globalModelConfig = config?.models?.[model]
  const selected = modelConfig ?? globalModelConfig ?? providerConfig ?? base
  const preferred = selected.preferred ?? base.preferred
  const accepted = abeProfiles(selected.accepted ?? base.accepted)
  return {
    enabled: selected.enabled ?? base.enabled,
    preferred,
    accepted: accepted.includes(preferred) ? accepted : [preferred, ...accepted]
  }
}

export const resolveAbeEncodingDescription = (
  config: AbeProviderModelConfig | undefined,
  provider: string,
  model: string,
  profile: AbeProfile,
  fallback: string
): string => 
{
  const providerConfig = config?.providers?.[provider]
  const modelConfig = providerConfig?.models?.[model]
  const globalModel = config?.models?.[model]
  return modelConfig?.encodingDescriptions?.[profile]
    ?? globalModel?.encodingDescriptions?.[profile]
    ?? providerConfig?.encodingDescriptions?.[profile]
    ?? fallback
}

export const abeEncodingInstructions = (
  policy: AbePolicy,
  profileOverride?: string
): string => 
{
  if (!policy.enabled) return ""
  if (profileOverride?.trim()) return profileOverride.trim()
  const pair = ABE_PAIRS[policy.preferred]
  const accepted = policy.accepted.map((profile) => `${profile}:${ABE_PAIRS[profile][0]}${ABE_PAIRS[profile][1]}`).join(", ")
  return [
    "When Atom Balm Escape (ABE) is enabled, string values in tool arguments may use the selected literal delimiters or ordinary JSON escaping.",
    `Preferred profile: ${policy.preferred} (${pair[0]}...${pair[1]}). Accepted profiles: ${accepted}.`,
    `Example: {"path":"src/example.ts","content":${pair[0]}const s = "hello";\nconst re = /\\\\d+/;\n${pair[1]}}`,
    "Keep all quote, backslash, whitespace and newline characters inside the literal exactly. On a closing-delimiter collision, use ordinary JSON escaping instead."
  ].join("\n")
}

export const abeProfiles = (accepted?: readonly AbeProfile[]): AbeProfile[] => 
{
  const valid = new Set<AbeProfile>(Object.keys(ABE_PAIRS) as AbeProfile[])
  const result = [...new Set(accepted ?? [])].filter((profile): profile is AbeProfile => valid.has(profile))
  return result.length ? result : ["square"]
}

export const encodeAbeString = (value: string, policy: AbePolicy = DEFAULT_ABE_POLICY): string => 
{
  if (!policy.enabled) return JSON.stringify(value)
  validateUnicode(value)
  const accepted = abeProfiles(policy.accepted)
  const profiles = accepted.includes(policy.preferred)
    ? [policy.preferred, ...accepted.filter((profile) => profile !== policy.preferred)]
    : accepted
  for (const profile of profiles) 
{
    const pair = ABE_PAIRS[profile]
    if (!pair) continue
    if (!value.includes(pair[1])) return pair[0] + value + pair[1]
  }
  return JSON.stringify(value)
}

const validateUnicode = (text: string) => 
{
  for (let i = 0; i < text.length; i++) 
{
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) 
{
      if (i + 1 >= text.length) throw new Error("unpaired high surrogate")
      const low = text.charCodeAt(++i)
      if (low < 0xdc00 || low > 0xdfff) throw new Error("unpaired high surrogate")
    }
 else if (code >= 0xdc00 && code <= 0xdfff) 
{
      throw new Error("unpaired low surrogate")
    }
  }
}

const duplicateKeys = (text: string): string[] => 
{
  const result: string[] = []
  let i = 0
  const stack: { keys: Set<string>; object: boolean }[] = []
  let current: Set<string> | undefined
  const skipQuoted = (start: number): { end: number; value: string } => 
{
    const decoded = JSON.parse(text.slice(start, (() => 
{
      let q = start
      let escaped = false
      for (q = start + 1; q < text.length; q++) 
{
        if (escaped) escaped = false
        else if (text[q] === "\\") escaped = true
        else if (text[q] === "\"") return q + 1
      }
      return q
    })()))
    const end = (() => 
{
      let q = start
      let escaped = false
      for (q = start + 1; q < text.length; q++) 
{
        if (escaped) escaped = false
        else if (text[q] === "\\") escaped = true
        else if (text[q] === "\"") return q + 1
      }
      return q
    })()
    return { end, value: decoded }
  }
  for (; i < text.length;) 
{
    const char = text[i]
    if (char === "{") 
{
      stack.push({ keys: new Set(), object: true })
      current = stack[stack.length - 1].keys
      i++
      continue
    }
    if (char === "}") 
{
      stack.pop()
      current = stack.length ? stack[stack.length - 1].object ? stack[stack.length - 1].keys : undefined : undefined
      i++
      continue
    }
    if (char === "[") 
{
      stack.push({ keys: new Set(), object: false })
      i++
      continue
    }
    if (char === "]") 
{
      stack.pop()
      current = stack.length ? stack[stack.length - 1].object ? stack[stack.length - 1].keys : undefined : undefined
      i++
      continue
    }
    if (char === "\"") 
{
      const quoted = skipQuoted(i)
      i = quoted.end
      if (current) 
{
        const after = text.slice(i).match(/^\s*:/)
        if (after) 
{
          if (current.has(quoted.value)) result.push(quoted.value)
          current.add(quoted.value)
        }
      }
      continue
    }
    i++
  }
  return [...new Set(result)]
}

/** Strictly normalize an ABE document, while preserving ordinary JSON number lexemes. */
export const parseAbeDocument = (source: string, policy: AbePolicy = DEFAULT_ABE_POLICY): AbeParseResult => 
{
  try 
{
    validateUnicode(source)
  }
 catch (error) 
{
    return { kind: "malformed_utf16", character: 0, error: error instanceof Error ? error.message : "malformed Unicode" }
  }
  if (!policy.enabled) 
{
    try 
{
      const duplicates = duplicateKeys(source)
      if (duplicates.length) return { kind: "duplicate_key", error: `Duplicate JSON object key${duplicates.length === 1 ? "" : "s"}: ${duplicates.join(", ")}` }
      const value = JSON.parse(source)
      return { value, normalized: source, encoding: "json", profiles: [] }
    }
 catch (error) 
{
      return { kind: "malformed_json", error: error instanceof Error ? error.message : "malformed JSON" }
    }
  }

  const profiles = abeProfiles(policy.accepted)
  const opens = new Map(profiles.map((profile) => [ABE_PAIRS[profile][0], ABE_PAIRS[profile][1]]))
  let i = 0
  let out = ""
  let seenAbe = false
  let seenJsonStringValue = false
  const encounteredProfiles = new Set<AbeProfile>()
  const ws = " \t\r\n"
  const fail = (kind: AbeParseFailure["kind"], message: string, character = i): AbeParseFailure => ({ kind, error: `${message} at character ${character}`, character })

  const takeWhitespace = () => 
{
    const start = i
    while (i < source.length && ws.includes(source[i])) i++
    out += source.slice(start, i)
  }

  const takeQuoted = () => 
{
    const start = i
    i++
    let escaped = false
    for (; i < source.length; i++) 
{
      if (escaped) escaped = false
      else if (source[i] === "\\") escaped = true
      else if (source[i] === "\"") 
{
 i++; break 
}
    }
    if (i > source.length || (i > 0 && source[i - 1] !== "\"")) 
{
      return { failure: fail("malformed_json", "unterminated quoted JSON string", start) }
    }
    const token = source.slice(start, i)
    try 
{
      const value = JSON.parse(token)
      validateUnicode(value)
      out += token
      return { value }
    }
 catch (error) 
{
      return { failure: fail("malformed_json", error instanceof Error ? error.message : "invalid quoted JSON string", start) }
    }
  }

  const value = (): AbeParseFailure | undefined => 
{
    takeWhitespace()
    if (i >= source.length) return fail("malformed_json", "expected value")
    const char = source[i]
    if (char === "\"") 
{
      const quoted = takeQuoted()
      seenJsonStringValue = true
      return quoted.failure
    }
    if (opens.has(char)) 
{
      const close = opens.get(char)!
      const end = source.indexOf(close, i + char.length)
      if (end < 0) return fail("malformed_abe", `missing closing delimiter ${JSON.stringify(close)}`, i)
      const payload = source.slice(i + char.length, end)
      try 
{
        validateUnicode(payload)
      }
 catch (error) 
{
        return fail("malformed_utf16", error instanceof Error ? error.message : "malformed Unicode", i)
      }
      out += JSON.stringify(payload)
      i = end + close.length
      seenAbe = true
      encounteredProfiles.add(
        [...profiles].find((profile) => ABE_PAIRS[profile][0] === char) ?? profiles[0]
      )
      return
    }
    if (char === "{") 
{
      out += char
      i++
      takeWhitespace()
      const keys = new Set<string>()
      if (source[i] === "}") 
{
 out += "}"; i++; return 
}
      while (i < source.length) 
{
        takeWhitespace()
        if (source[i] !== "\"") return fail("malformed_abe", "ABE and JSON object member names must be ordinary quoted JSON strings")
        const quoted = takeQuoted()
        if (quoted.failure) return quoted.failure
        const key = quoted.value as string
        if (keys.has(key)) return fail("duplicate_key", `Duplicate JSON object key: ${key}`)
        keys.add(key)
        takeWhitespace()
        if (source[i] !== ":") return fail("malformed_json", "expected ':' after object member name")
        out += ":" // whitespace and key token were already appended by takeQuoted
        i++
        const nested = value()
        if (nested) return nested
        takeWhitespace()
        if (source[i] === "}") 
{
 out += "}"; i++; return 
}
        if (source[i] !== ",") return fail("malformed_json", "expected ',' or '}' in object")
        out += ","
        i++
      }
      return fail("malformed_json", "unterminated JSON object")
    }
    if (char === "[") 
{
      out += char
      i++
      takeWhitespace()
      if (source[i] === "]") 
{
 out += "]"; i++; return 
}
      while (i < source.length) 
{
        const nested = value()
        if (nested) return nested
        takeWhitespace()
        if (source[i] === "]") 
{
 out += "]"; i++; return 
}
        if (source[i] !== ",") return fail("malformed_json", "expected ',' or ']' in array")
        out += ","
        i++
      }
      return fail("malformed_json", "unterminated JSON array")
    }
    for (const literal of ["true", "false", "null"]) 
{
      if (source.startsWith(literal, i)) 
{
 out += literal; i += literal.length; return 
}
    }
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(i))
    if (!number) return fail("malformed_json", "invalid value")
    out += number[0]
    i += number[0].length
    return
  }

  const failure = value()
  if (failure) return failure
  takeWhitespace()
  if (i !== source.length) return fail("trailing_input", "trailing input after top-level value")
  try 
{
    const parsed = JSON.parse(out)
    const duplicates = duplicateKeys(out)
    if (duplicates.length) return { kind: "duplicate_key", error: `Duplicate JSON object key${duplicates.length === 1 ? "" : "s"}: ${duplicates.join(", ")}` }
    const encoding = seenAbe
      ? seenJsonStringValue ? "mixed" : "abe"
      : "json"
    return { value: parsed, normalized: out, encoding, profiles: [...encounteredProfiles] }
  }
 catch (error) 
{
    return { kind: "malformed_json", error: error instanceof Error ? error.message : "malformed normalized JSON" }
  }
}

/** ABE-aware object extent scanner for complete text-mode and trailing calls. */
export const abeObjectEnd = (text: string, start: number, policy: AbePolicy = DEFAULT_ABE_POLICY): number | undefined => 
{
  let depth = 0
  let inString = false
  let escaped = false
  const opens = policy.enabled ? new Map(abeProfiles(policy.accepted).map((profile) => [ABE_PAIRS[profile][0], ABE_PAIRS[profile][1]])) : new Map<string, string>()
  for (let i = start; i < text.length;) 
{
    const char = text[i]
    if (inString) 
{
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === "\"") inString = false
      i++
      continue
    }
    if (char === "\"") 
{
 inString = true; i++; continue 
}
    const close = opens.get(char)
    if (close) 
{
      const end = text.indexOf(close, i + char.length)
      if (end < 0) return undefined
      i = end + close.length
      continue
    }
    if (char === "{") depth++
    else if (char === "}") 
{
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return undefined
}
