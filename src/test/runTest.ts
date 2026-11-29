import * as cp from "child_process"
import * as path from "path"

async function main() {
  try {
    const extensionDevelopmentPath = path.resolve(__dirname, "../../")
    const suiteIndexPath = path.resolve(__dirname, "./suite/index")
    const grep = process.env.TWINNY_TEST_GREP?.trim()
    const extensionTestsPath = suiteIndexPath

    // Use the VSCode CLI test runner
    const cliPath = path.resolve(extensionDevelopmentPath, "node_modules", ".bin", "vscode-test")

    const args = [
      "--extensionDevelopmentPath=" + extensionDevelopmentPath,
      "--extensionTestsPath=" + extensionTestsPath,
      "--disable-extensions",
      ...(grep ? ["--grep=" + grep] : [])
    ]

    console.log(`Running tests with command: ${cliPath} ${args.join(" ")}`)

    const env = {
      ...process.env,
      ...(process.env.TWINNY_TEST_GREP ? { TWINNY_TEST_GREP: process.env.TWINNY_TEST_GREP } : {}),
      TWINNY_DEV_PROVIDERS_FILE:
        process.env.TWINNY_DEV_PROVIDERS_FILE ||
        path.resolve(extensionDevelopmentPath, "src", "test", "twinny-providers.json"),
      TWINNY_DEV_PROVIDERS_OVERRIDE:
        process.env.TWINNY_DEV_PROVIDERS_OVERRIDE ||
        "1"
    }

    const proc = cp.spawn(cliPath, args, {
      stdio: "inherit",
      env
    })

    proc.on("exit", (code) => {
      if (code !== 0) {
        console.error(`Tests failed with exit code ${code}`)
        process.exit(code || 1)
      }
      process.exit(0)
    })
  } catch (err) {
    console.error(err)
    console.error("Failed to run tests")
    process.exit(1)
  }
}

main()
