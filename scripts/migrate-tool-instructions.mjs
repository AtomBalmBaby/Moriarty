import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import ts from "typescript"

const root = process.cwd()
const toolsDir = path.join(root, "src", "extension", "tools")
const outputFile = path.join(toolsDir, "bundled-tool-instructions.json")
const reportFile = path.join(root, "tool-instruction-migration-report.json")

const literal = (node) => {
  if (!node) return { value: undefined, exception: "missing node" }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { value: node.text }
  if (ts.isNumericLiteral(node)) return { value: Number(node.text) }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { value: true }
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { value: false }
  if (node.kind === ts.SyntaxKind.NullKeyword) return { value: null }
  if (ts.isArrayLiteralExpression(node)) {
    const exceptions = []
    const values = []
    for (const element of node.elements) {
      const result = literal(element)
      if (result.exception) exceptions.push(result.exception)
      else values.push(result.value)
    }
    return { value: values, exception: exceptions.length ? exceptions.join("; ") : undefined }
  }
  if (ts.isObjectLiteralExpression(node)) {
    const exceptions = []
    const value = {}
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property) || ts.isSpreadElement(property)) {
        exceptions.push(`spread at ${property.getText()}`)
        continue
      }
      if (!ts.isPropertyAssignment(property)) {
        exceptions.push(`non-property assignment ${property.getText()}`)
        continue
      }
      const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) || ts.isNumericLiteral(property.name)
        ? (property.name.text ?? property.name.getText().replace(/^['"]|['"]$/g, ""))
        : property.name.getText()
      const result = literal(property.initializer)
      if (result.exception) exceptions.push(`${key}: ${result.exception}`)
      else value[key] = result.value
    }
    return { value, exception: exceptions.length ? exceptions.join("; ") : undefined }
  }
  if (ts.isTemplateExpression(node)) {
    return { exception: `dynamic template: ${node.getText()}` }
  }
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isCallExpression(node) || ts.isConditionalExpression(node) || ts.isBinaryExpression(node)) {
    return { exception: `dynamic expression: ${node.getText()}` }
  }
  return { exception: `unsupported expression ${ts.SyntaxKind[node.kind]}: ${node.getText()}` }
}

const propertyName = (name) => {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return name.getText()
}

const files = fs.readdirSync(toolsDir).filter((file) => file.endsWith(".ts"))
const entries = []
const exceptions = []

for (const file of files) {
  const filePath = path.join(toolsDir, file)
  const text = fs.readFileSync(filePath, "utf8")
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const properties = new Map(node.properties
        .filter(ts.isPropertyAssignment)
        .map((property) => [propertyName(property.name), property.initializer]))
      if (properties.has("name") && properties.has("description") && properties.has("parameters")) {
        const nameResult = literal(properties.get("name"))
        const descriptionResult = literal(properties.get("description"))
        const parametersResult = literal(properties.get("parameters"))
        const guidanceResult = properties.has("guidance") ? literal(properties.get("guidance")) : { value: undefined }
        const schemaResult = properties.has("schema") ? literal(properties.get("schema")) : { value: undefined }
        if (typeof nameResult.value === "string") {
          const entry = {
            name: nameResult.value,
            description: typeof descriptionResult.value === "string" ? descriptionResult.value : undefined,
            parameters: Array.isArray(parametersResult.value) ? parametersResult.value : []
          }
          if (guidanceResult.value !== undefined) entry.guidance = guidanceResult.value
          if (schemaResult.value !== undefined) entry.schema = schemaResult.value
          entries.push(entry)
          const localExceptions = [
            nameResult.exception,
            descriptionResult.exception,
            parametersResult.exception,
            guidanceResult.exception,
            schemaResult.exception
          ].filter(Boolean)
          if (localExceptions.length) exceptions.push({ file, name: nameResult.value, exceptions: localExceptions })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

const unique = new Map()
for (const entry of entries) {
  if (!unique.has(entry.name)) unique.set(entry.name, entry)
  else {
    const existing = unique.get(entry.name)
    if (JSON.stringify(existing) !== JSON.stringify(entry)) {
      exceptions.push({ file: "catalogue", name: entry.name, exceptions: ["multiple tool definitions with differing static values"] })
    }
  }
}

const catalogue = [...unique.values()].map((entry) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))).sort((a, b) => a.name.localeCompare(b.name))
const report = {
  generatedAt: new Date().toISOString(),
  sourceFiles: files,
  extractedToolCount: catalogue.length,
  exceptionCount: exceptions.length,
  exceptions
}

if (process.argv.includes("--write")) {
  fs.writeFileSync(outputFile, `${JSON.stringify(catalogue, null, 2)}\n`)
  fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`Wrote ${catalogue.length} tool definitions to ${path.relative(root, outputFile)} and report to ${path.relative(root, reportFile)}.`)
} else if (process.argv.includes("--verify")) {
  if (!fs.existsSync(outputFile)) {
    console.error(`Missing catalogue: ${path.relative(root, outputFile)}`)
    process.exit(1)
  }
  const current = JSON.parse(fs.readFileSync(outputFile, "utf8"))
  const mismatch = []
  for (const generated of catalogue) {
    const stored = current.find((entry) => entry.name === generated.name)
    if (!stored) {
      mismatch.push({ name: generated.name, mismatch: "missing catalogue entry" })
      continue
    }
    for (const field of ["description", "parameters", "schema", "guidance"]) {
      if (generated[field] !== undefined && JSON.stringify(generated[field]) !== JSON.stringify(stored[field])) {
        mismatch.push({ name: generated.name, field, mismatch: "static source value differs from catalogue" })
      }
    }
  }
  for (const stored of current) {
    if (!catalogue.some((entry) => entry.name === stored.name)) {
      mismatch.push({ name: stored.name, mismatch: "catalogue entry is absent from source extraction" })
    }
  }
  if (mismatch.length) {
    console.error(JSON.stringify({ verified: false, mismatchCount: mismatch.length, mismatch }, null, 2))
    process.exit(1)
  }
  console.log(JSON.stringify({ verified: true, catalogueCount: catalogue.length, exceptionCount: exceptions.length }))
} else {
  console.log(JSON.stringify({ catalogueCount: catalogue.length, exceptions: report.exceptions }, null, 2))
}
