import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { execFileSync } from "node:child_process"
import ts from "typescript"

const root = process.cwd()
const toolsDir = path.join(root, "src", "extension", "tools")
const outputFile = path.join(toolsDir, "bundled-tool-instructions.json")
const reportFile = path.join(root, "tool-instruction-migration-report.json")
const catalogue = JSON.parse(fs.readFileSync(outputFile, "utf8"))
const catalogueNames = new Set(catalogue.map((entry) => entry.name))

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
        const readOnlyResult = properties.has("readOnly") ? literal(properties.get("readOnly")) : { value: undefined }
        const hashAddressableResult = properties.has("hashAddressable") ? literal(properties.get("hashAddressable")) : { value: undefined }
        if (typeof nameResult.value === "string") {
          const entry = {
            name: nameResult.value,
            description: typeof descriptionResult.value === "string" ? descriptionResult.value : undefined,
            parameters: Array.isArray(parametersResult.value) ? parametersResult.value : []
          }
          if (guidanceResult.value !== undefined) entry.guidance = guidanceResult.value
          if (schemaResult.value !== undefined) entry.schema = schemaResult.value
          if (readOnlyResult.value !== undefined) entry.readOnly = readOnlyResult.value
          if (hashAddressableResult.value !== undefined) entry.hashAddressable = hashAddressableResult.value
          entries.push(entry)
          const localExceptions = [
            nameResult.exception,
            descriptionResult.exception,
            parametersResult.exception,
            guidanceResult.exception,
            schemaResult.exception,
            readOnlyResult.exception,
            hashAddressableResult.exception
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

const extractedCatalogue = [...unique.values()].map((entry) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))).sort((a, b) => a.name.localeCompare(b.name))
const report = {
  generatedAt: new Date().toISOString(),
  sourceFiles: files,
  extractedToolCount: extractedCatalogue.length,
  exceptionCount: exceptions.length,
  exceptions
}

if (process.argv.includes("--verify-source")) {
  const violations = []
  let spreadCount = 0
  for (const file of files) {
    const text = fs.readFileSync(path.join(toolsDir, file), "utf8")
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const spreadNames = node.properties
          .filter(ts.isSpreadAssignment)
          .map((property) => property.expression.getText(source))
          .filter((expression) => expression.includes("toolInstructionCatalog.lookupRequired"))
        if (spreadNames.length) spreadCount += spreadNames.length
        for (const spread of node.properties) {
          if (!ts.isSpreadAssignment(spread) || !spread.expression.getText(source).includes("toolInstructionCatalog.lookupRequired")) continue
          const hasDuplicate = node.properties.some((property) =>
            ts.isPropertyAssignment(property) &&
            ["name", "parameters", "schema", "guidance"].includes(propertyName(property.name))
          )
          if (hasDuplicate) violations.push({ file, violation: "duplicate declarative properties remain beside catalogue spread" })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  if (violations.length) {
    console.error(JSON.stringify({ verified: false, spreadCount, violations }, null, 2))
    process.exit(1)
  }
  console.log(JSON.stringify({ verified: true, spreadCount, catalogueCount: catalogue.length }))
  process.exit(0)
}

if (process.argv.includes("--fill-from-head")) {
  const existing = JSON.parse(fs.readFileSync(outputFile, "utf8"))
  const byName = new Map(existing.map((entry) => [entry.name, entry]))
  for (const file of files) {
    const headText = execFileSync("git", ["show", `HEAD:src/extension/tools/${file}`], { cwd: root, encoding: "utf8" })
    const source = ts.createSourceFile(file, headText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const properties = new Map(node.properties
          .filter(ts.isPropertyAssignment)
          .map((property) => [propertyName(property.name), property.initializer]))
        if (properties.has("name") && properties.has("parameters")) {
          const nameResult = literal(properties.get("name"))
          if (typeof nameResult.value === "string" && byName.has(nameResult.value)) {
            const current = byName.get(nameResult.value)
            for (const [field, initializer] of [
              ["description", properties.get("description")],
              ["parameters", properties.get("parameters")],
              ["guidance", properties.get("guidance")],
              ["schema", properties.get("schema")],
              ["readOnly", properties.get("readOnly")],
              ["hashAddressable", properties.get("hashAddressable")]
            ]) {
              if (current[field] === undefined && initializer) {
                const result = literal(initializer)
                if (result.value !== undefined && !result.exception) current[field] = result.value
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  const merged = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  fs.writeFileSync(outputFile, `${JSON.stringify(merged, null, 2)}\n`)
  console.log(JSON.stringify({ filledFromHead: true, catalogueCount: merged.length }))
  process.exit(0)
}

if (process.argv.includes("--transform-source")) {
  const runtimeDescriptionNames = new Set(["create_file", "edit_file", "run_command"])
  const changedFiles = []
  let transformedCount = 0
  for (const file of files) {
    const filePath = path.join(toolsDir, file)
    let text = fs.readFileSync(filePath, "utf8")
    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const edits = []
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const hasExecutableRun = node.properties.some((property) =>
          (ts.isMethodDeclaration(property) || ts.isPropertyAssignment(property)) &&
          ((property.name && ts.isIdentifier(property.name) && property.name.text === "run") ||
            (property.name && ts.isStringLiteral(property.name) && property.name.text === "run"))
        )
        const nameProperty = node.properties.find((property) =>
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
          propertyName(property.name) === "name" &&
          (ts.isStringLiteral(property.initializer) || ts.isNoSubstitutionTemplateLiteral(property.initializer))
        )
        if (hasExecutableRun && nameProperty && ts.isPropertyAssignment(nameProperty)) {
          const toolName = nameProperty.initializer.text
          if (catalogueNames.has(toolName)) {
            edits.push({
              start: node.getStart(source) + 1,
              end: node.getStart(source) + 1,
              text: `\n  ...toolInstructionCatalog.lookupRequired("${toolName}"),`
            })
            for (const property of node.properties) {
              if (!ts.isPropertyAssignment(property)) continue
              const name = propertyName(property.name)
              if (name === "name" || name === "parameters" || name === "schema" || name === "guidance") {
                let start = property.getStart(source)
                let end = property.getEnd()
                if (text[end] === ",") end++
                edits.push({ start, end, text: "" })
              } else if (name === "description" && !runtimeDescriptionNames.has(toolName)) {
                let start = property.getStart(source)
                let end = property.getEnd()
                if (text[end] === ",") end++
                edits.push({ start, end, text: "" })
              }
            }
            transformedCount++
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (edits.length) {
      edits.sort((left, right) => right.start - left.start)
      for (const edit of edits) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end)
      const importLine = 'import { toolInstructionCatalog } from "./tool-instructions"\n'
      if (!text.includes(importLine)) {
        const firstImport = text.search(/^import /m)
        if (firstImport >= 0) text = text.slice(0, firstImport) + importLine + text.slice(firstImport)
        else text = importLine + text
      }
      fs.writeFileSync(filePath, text)
      changedFiles.push(file)
    }
  }
  const transformReport = {
    generatedAt: new Date().toISOString(),
    catalogueEntryCount: catalogue.length,
    transformedObjectCount: transformedCount,
    changedFiles
  }
  fs.writeFileSync(path.join(root, "tool-instruction-source-migration-report.json"), `${JSON.stringify(transformReport, null, 2)}\n`)
  console.log(JSON.stringify(transformReport, null, 2))
  process.exit(0)
}

if (process.argv.includes("--write")) {
  const existing = fs.existsSync(outputFile) ? JSON.parse(fs.readFileSync(outputFile, "utf8")) : []
  const existingByName = new Map(existing.map((entry) => [entry.name, entry]))
  for (const extracted of extractedCatalogue) {
    const current = existingByName.get(extracted.name)
    if (!current) {
      existingByName.set(extracted.name, extracted)
    } else {
      for (const field of ["description", "parameters", "schema", "guidance", "readOnly", "hashAddressable"]) {
        if (current[field] === undefined && extracted[field] !== undefined) current[field] = extracted[field]
      }
    }
  }
  const merged = [...existingByName.values()].sort((a, b) => a.name.localeCompare(b.name))
  fs.writeFileSync(outputFile, `${JSON.stringify(merged, null, 2)}\n`)
  fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`Merged ${merged.length} tool definitions in ${path.relative(root, outputFile)} and report to ${path.relative(root, reportFile)}.`)
} else if (process.argv.includes("--verify")) {
  if (!fs.existsSync(outputFile)) {
    console.error(`Missing catalogue: ${path.relative(root, outputFile)}`)
    process.exit(1)
  }
  const current = JSON.parse(fs.readFileSync(outputFile, "utf8"))
  const mismatch = []
  const spreadNames = new Set()
  for (const file of files) {
    const text = fs.readFileSync(path.join(toolsDir, file), "utf8")
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        for (const property of node.properties) {
          if (ts.isSpreadAssignment(property) && property.expression.getText(source).includes("lookupRequired")) {
            const match = property.expression.getText(source).match(/lookupRequired\("([^"]+)"/)
            if (match) spreadNames.add(match[1])
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  for (const stored of current) {
    if (!spreadNames.has(stored.name)) mismatch.push({ name: stored.name, mismatch: "catalogue entry has no native source spread" })
  }
  if (mismatch.length) {
    console.error(JSON.stringify({ verified: false, mismatchCount: mismatch.length, mismatch }, null, 2))
    process.exit(1)
  }
  console.log(JSON.stringify({ verified: true, catalogueCount: current.length, exceptionCount: exceptions.length }))
} else {
  console.log(JSON.stringify({ catalogueCount: catalogue.length, exceptions: report.exceptions }, null, 2))
}
