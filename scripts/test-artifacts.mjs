import fs from "node:fs"
import path from "node:path"

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"]

export const sourceOutputPath = (sourceRoot, outputRoot, sourceFile) => {
  const relative = path.relative(sourceRoot, sourceFile)
  const parsed = path.parse(relative)
  if (!SOURCE_EXTENSIONS.includes(parsed.ext)) return undefined
  return path.join(outputRoot, parsed.dir, `${parsed.name}.js`)
}

const walkFiles = (root, predicate) => {
  if (!fs.existsSync(root)) return []
  const found = []
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (predicate(full)) found.push(full)
    }
  }
  visit(root)
  return found
}

export const TEST_OUTPUT_DIRECTORY = "out-test"

/** Test compilation lands here, never in the production `out` directory. */
export const compiledOutputRoot = (repositoryRoot) => path.join(repositoryRoot, TEST_OUTPUT_DIRECTORY)

export const testOutputRoot = (repositoryRoot) => path.join(compiledOutputRoot(repositoryRoot), "test")

export const findStaleCompiledArtifacts = (repositoryRoot, outputRoot = compiledOutputRoot(repositoryRoot)) => {
  const sourceRoot = path.join(repositoryRoot, "src")
  const stale = []

  for (const source of walkFiles(sourceRoot, (file) => {
    const ext = path.extname(file)
    return SOURCE_EXTENSIONS.includes(ext) && !file.endsWith(".d.ts")
  })) {
    const artifact = sourceOutputPath(sourceRoot, outputRoot, source)
    if (!artifact) continue
    if (!fs.existsSync(artifact) || fs.statSync(source).mtimeMs > fs.statSync(artifact).mtimeMs) {
      stale.push({ source: path.relative(repositoryRoot, source), artifact: path.relative(repositoryRoot, artifact) })
    }
  }

  for (const compilerFile of ["tsconfig.json", "package.json"]) {
    const source = path.join(repositoryRoot, compilerFile)
    if (!fs.existsSync(source)) continue
    const artifacts = walkFiles(path.join(outputRoot, "test"), (file) => file.endsWith(".js"))
    if (!artifacts.length) continue
    const newestSource = fs.statSync(source).mtimeMs
    if (artifacts.some((artifact) => fs.statSync(artifact).mtimeMs < newestSource)) {
      stale.push({ source: compilerFile, artifact: path.relative(repositoryRoot, artifacts[0]) })
    }
  }

  return stale
}

export const findOrphanTestArtifacts = (repositoryRoot, outputRoot = testOutputRoot(repositoryRoot)) => {
  const testSourceRoot = path.join(repositoryRoot, "src/test")
  const expected = new Set(
    walkFiles(testSourceRoot, (file) => SOURCE_EXTENSIONS.includes(path.extname(file)))
      .map((source) => sourceOutputPath(testSourceRoot, outputRoot, source))
      .filter(Boolean)
  )
  return walkFiles(outputRoot, (file) => file.endsWith(".standalone.js") || file.endsWith(".test.js"))
    .filter((artifact) => !expected.has(artifact))
    .map((artifact) => path.relative(repositoryRoot, artifact))
}
