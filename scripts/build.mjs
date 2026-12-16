/* eslint-disable no-undef */
// eslint-disable-next-line @typescript-eslint/no-var-requires
import esbuild from "esbuild"
import { copy } from "esbuild-plugin-copy";
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import crypto from "node:crypto"

const gitRevision = (() => {
  try {
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    const status = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    if (!status) return revision
    const diff = execFileSync("git", ["diff", "--binary", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .trim().split("\n").filter(Boolean)
    const hash = crypto.createHash("sha256")
    hash.update(revision)
    hash.update(diff)
    for (const file of untracked) {
      hash.update(file)
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        hash.update(fs.readFileSync(file))
      }
    }
    return `${revision}-${hash.digest("hex").slice(0, 12)}-dirty`
  } catch {
    return "unknown"
  }
})()
/**
 * Records the production artifacts with content hashes. Test compilation writes
 * `out-test`, so nothing recorded here can be compiler output; packaging compares
 * the archive against these hashes rather than checking that files merely exist.
 */
const manifestPath = path.join("out", "build-manifest.json")

const copiedAssets = () => {
  const found = []
  for (const name of ["out/ort-wasm-simd.wasm", "out/tree-sitter.wasm"]) {
    if (fs.existsSync(name)) found.push(name)
  }
  const wasmDir = path.join("out", "tree-sitter-wasms")
  if (fs.existsSync(wasmDir)) {
    for (const entry of fs.readdirSync(wasmDir)) {
      if (entry.endsWith(".wasm")) found.push(path.join(wasmDir, entry))
    }
  }
  return found
}

const writeBuildManifest = (outputs, revision) => {
  const names = [...new Set([...outputs, ...copiedAssets()])]
    .filter((name) => !name.endsWith(".map"))
    .filter((name) => fs.existsSync(name))
    .sort()
  const artifacts = names.map((name) => {
    const bytes = fs.readFileSync(name)
    return {
      path: `extension/${name}`,
      bytes: bytes.byteLength,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex")
    }
  })
  fs.writeFileSync(manifestPath, `${JSON.stringify({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    revision,
    producer: "esbuild",
    artifacts
  }, null, 2)}\n`)
  return artifacts.length
}


const lanceGlibcCheck = {
  name: "lancedb-glibc-check",
  setup(build) {
    build.onLoad({ filter: /@lancedb[\\/]lancedb[\\/]dist[\\/]native\.js$/ }, async (args) => {
      const source = await fs.promises.readFile(args.path, "utf8")
      const unsafe = "process.report.getReport().header"
      if (!source.includes(unsafe)) {
        throw new Error(`${args.path} no longer reads ${unsafe}; review the lancedb-glibc-check patch`)
      }
      return {
        contents: source.replace(
          unsafe,
          "((process.report.getReport() || {}).header || { glibcVersionRuntime: true })"
        ),
        loader: "js",
        resolveDir: path.dirname(args.path)
      }
    })
  }
};

(async () => {
  const rootPackage = JSON.parse(fs.readFileSync("package.json", "utf8"))
  const extensionConfig = {
    bundle: true,
    entryPoints: ["src/index.ts", "src/extension/embeddings/rerank-worker.ts"],
    define: {
      __MORIARTY_BUILD_REVISION__: JSON.stringify(gitRevision),
      __MORIARTY_PACKAGE_VERSION__: JSON.stringify(rootPackage.version)
    },
    external: [
      "vscode",
      "esbuild",
      "./xhr-sync-worker.js",
      "sodium-native",
      "udx-native",
      "b4a",
      "better-sqlite3",
    ],
    format: "cjs",
    outdir: "out",
    platform: "node",
    sourcemap: true,
    loader: { ".node": "file" },
    assetNames: "[name]",
    plugins: [
      lanceGlibcCheck,
      copy({
        resolveFrom: "cwd",
        assets: [
          {
            from: "./node_modules/onnxruntime-web/dist/ort-wasm-simd.wasm",
            to: "./out/ort-wasm-simd.wasm"
          },
          {
            from: "./node_modules/tree-sitter-wasms/out/**/*.wasm",
            to: "./out/tree-sitter-wasms"
          },
          {
            from: "./node_modules/web-tree-sitter/tree-sitter.wasm",
            to: "./out/tree-sitter.wasm"
          },
          {
            from: "./node_modules/web-tree-sitter/tree-sitter.wasm",
            to: "./out/tree-sitter.wasm"
          },
          {
            from: "./node_modules/web-tree-sitter/tree-sitter.wasm",
            to: "./out/tree-sitter.wasm"
          }
        ],
        watch: true,
      }),
    ]
  }

  // The headless node: `node out/node/cli.js` on the machine with the GPU.
  const nodeConfig = {
      bundle: true,
      entryPoints: ["src/node/cli.ts"],
      external: ["vscode", "sodium-native", "udx-native", "b4a"],
      format: "cjs",
      outfile: "out/node/cli.js",
      platform: "node",
      target: "node18",
      sourcemap: true,
    }


  const webConfig = {
    bundle: true,
    external: ["vscode"],
    entryPoints: ["src/webview/index.tsx"],
    outfile: "out/sidebar.js",
    sourcemap: true,
    plugins: [],
  }

  const labConfig = {
    bundle: true,
    external: ["vscode"],
    entryPoints: ["src/webview/lab.tsx"],
    outfile: "out/lab.js",
    sourcemap: true,
    plugins: [],
  }

  const canvasConfig = {
    bundle: true,
    external: ["vscode"],
    entryPoints: ["src/webview/canvas-entry.tsx"],
    outfile: "out/canvas.js",
    sourcemap: true,
    plugins: [],
  }

  const flags = process.argv.slice(2);

  if (flags.includes("--watch")) {
    const ctx = await esbuild.context(webConfig);
    const labCtx = await esbuild.context(labConfig);
    const canvasCtx = await esbuild.context(canvasConfig);
    const ectx = await esbuild.context(extensionConfig);
    const nctx = await esbuild.context(nodeConfig);
    await ctx.watch();
    await labCtx.watch();
    await canvasCtx.watch();
    await ectx.watch();
    await nctx.watch();
  } else {
    const outputs = []
    const metafiles = []
    for (const config of [webConfig, labConfig, canvasConfig, extensionConfig, nodeConfig]) {
      const result = await esbuild.build({ ...config, metafile: true })
      outputs.push(...Object.keys(result.metafile.outputs))
      metafiles.push(result.metafile)
    }
    const recorded = writeBuildManifest(outputs, gitRevision)
    console.log(`Recorded ${recorded} production artifacts in ${manifestPath}`)
    // Composition analysis reads this. It is diagnostics, never part of the package.
    if (process.env.MORIARTY_BUILD_METAFILE) {
      fs.writeFileSync(process.env.MORIARTY_BUILD_METAFILE, `${JSON.stringify({ outputs: metafiles.map((metafile) => metafile.outputs) }, null, 2)}\n`)
    }
  }
})()
