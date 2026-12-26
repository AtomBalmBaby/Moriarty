//
// Inspect the shared protocol golden vectors: byte counts and the declared length of
// each stored frame. This exists so the vectors can be verified independently of either
// implementation.
//
// Usage: node scripts/inspect-protocol-golden-vectors.mjs
//
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const document = JSON.parse(fs.readFileSync(path.join(root, "engine", "protocol", "fixtures", "golden-vectors.json"), "utf8"))

console.log("message vectors:")
for (const entry of document.cases) {
  const bytes = Buffer.from(entry.frame, "hex")
  const payload = Buffer.from(entry.payload, "utf8")
  console.log(
    `  ${entry.name}: frame=${bytes.length}B region=${bytes.readUInt32BE(0)} payload=${payload.length}B version=${bytes[4]} encoding=${bytes[5]} consistent=${bytes.length === 4 + bytes.readUInt32BE(0) && bytes.readUInt32BE(0) === payload.length + 2}`
  )
}

console.log("invalid frames:")
for (const entry of document.invalidFrames) {
  const bytes = Buffer.from(entry.frame, "hex")
  console.log(`  ${entry.name}: frame=${bytes.length}B declared=${bytes.readUInt32BE(0)} version=${bytes[4]} encoding=${bytes[5]} expects=${entry.expectedFailure}`)
}