/**
 * The central registry of Moriarty's universal parameter vocabulary (Section 6 of the hierarchical
 * design reference). One canonical name, type, meaning, unit, constraint and normalization per
 * concept, reusable across every tool domain. A concept is registered once here; a domain method
 * publishes its own applicable schema and reuses the concept without reinterpreting it. No alias
 * spellings (`filename`, `file_name`, `directory`) are advertised for a concept already registered
 * here, and no domain gives a universal concept a different meaning.
 *
 * Native JSON values only: a collection is an array of strings, never an encoded or positionally
 * ambiguous string. Absent versus null, empty versus missing, and expansion conventions are stated
 * by each concept's constraints.
 */
import type { MoriartyHierarchyRegistry, MoriartyParameterConcept } from "./registry"

/** `path` denotes a directory, never a file or leaf name. */
export const PATH: MoriartyParameterConcept = {
  name: "path",
  type: "string",
  description: "A directory: the folder an operation works in, written workspace-relative or expanded from the workspace root.",
  units: "directory",
  constraints: "Denotes a directory, never a file. Trailing separators are normalized away; `~` expands to the workspace root."
}

/** `name` denotes the leaf name: one path segment, without any directory component. */
export const NAME: MoriartyParameterConcept = {
  name: "name",
  type: "string",
  description: "A leaf name: the final segment of a path, without any directory component.",
  units: "name",
  constraints: "One path segment; no separators and no directory component."
}

/** `pathname` is the distinct canonical contract for a full pathname: one path naming a single file or directory. */
export const PATHNAME: MoriartyParameterConcept = {
  name: "pathname",
  type: "string",
  description: "A full pathname: one path naming a single file or directory, with its directory components plus the leaf where applicable.",
  units: "path",
  constraints: "A single pathname; distinct from `path` (a directory) and `name` (a leaf). Not a collection and never positionally encoded."
}

/** `paths` is the consistent canonical contract for a collection of pathnames. */
export const PATHS: MoriartyParameterConcept = {
  name: "paths",
  type: "array",
  description: "A collection of pathnames, each naming one file or directory.",
  constraints: "An array of strings; never an encoded string or positional representation; no implicit whole-tree selection."
}

/** `pattern` denotes a search expression whose matching modes and case rules are explicit. */
export const PATTERN: MoriartyParameterConcept = {
  name: "pattern",
  type: "string",
  description: "A search expression: a literal or supported regular-expression pattern, matched case-insensitively unless the accepting method states otherwise.",
  constraints: "A string; matching modes and case rules are published by each method that accepts it."
}

/** `regex` is the regular-expression search mode for resource grep operations. */
export const REGEX: MoriartyParameterConcept = {
  name: "regex",
  type: "string",
  description: "A regular-expression pattern matched by a resource grep operation.",
  constraints: "Mutually exclusive with `literal`; one of the two must be supplied."
}

/** `literal` is the literal text search mode for resource grep operations. */
export const LITERAL: MoriartyParameterConcept = {
  name: "literal",
  type: "string",
  description: "Literal text matched by a resource grep operation.",
  constraints: "Mutually exclusive with `regex`; one of the two must be supplied."
}

/** `limit` is the bounded number of bytes, matches or elements returned. */
export const LIMIT: MoriartyParameterConcept = {
  name: "limit",
  type: "integer",
  description: "A bounded quantity of bytes, matches or elements returned by one operation.",
  constraints: "Native integer; non-negative for navigation and positive for bounded delivery unless a method states otherwise."
}

/** Every universal concept, registered once and reusable across future tool domains. */
export const UNIVERSAL_PARAMETERS: readonly MoriartyParameterConcept[] = [PATH, NAME, PATHNAME, PATHS, PATTERN, REGEX, LITERAL, LIMIT]

/** Register every universal concept. The registry refuses a conflicting re-registration of a concept already held. */
export const registerUniversalParameterVocabulary = (registry: MoriartyHierarchyRegistry): void => 
{
  for (const concept of UNIVERSAL_PARAMETERS) registry.registerParameter(concept)
}