import BetterSqlite from "better-sqlite3"
import fsSync, { existsSync } from "node:fs"
import path from "node:path"

export type SQLiteLibc = "glibc" | "musl" | "unknown"

export const detectSQLiteLibc = (): SQLiteLibc =>
{
  if (process.platform !== "linux") return "unknown"
  if (existsSync("/etc/alpine-release")) return "musl"
  try
{
    if (fsSync.readdirSync("/lib").some((entry) => entry.startsWith("ld-musl-"))) return "musl"
  }
 catch
{
    // The host may not expose /lib.
  }
  try
{
    if (fsSync.readdirSync("/lib").some((entry) => entry.startsWith("ld-linux"))) return "glibc"
  }
 catch
{
    // The host may not expose /lib.
  }
  try
{
    const maps = fsSync.readFileSync("/proc/self/maps", "utf8")
    if (maps.includes("ld-musl-") || maps.includes("/libc.musl-")) return "musl"
    if (maps.includes("libc.so.6")) return "glibc"
  }
 catch
{
    // Process maps are not guaranteed to be readable.
  }
  if (process.env.npm_config_libc === "musl") return "musl"
  if (process.env.npm_config_libc === "glibc") return "glibc"
  const report = process.report?.getReport?.() as
    | { header?: { glibcVersionRuntime?: unknown } }
    | undefined
  if (report?.header?.glibcVersionRuntime) return "glibc"
  return "unknown"
}

export const unknownSQLiteLibcError = (): Error =>
  new Error(
    "Unable to open Moriarty SQLite because the Linux libc could not be identified " +
    `(platform=${process.platform}, arch=${process.arch}). Reinstall Moriarty from a supported Linux package ` +
    "or provide a better-sqlite3 build matching this libc; persisted database files were not changed."
  )

export const sqlitePrebuildBinding = (): string | undefined =>
{
  if (process.platform !== "linux")
{
    const target = `${process.platform}-${process.arch}`
    const binding = path.join(path.dirname(require.resolve("better-sqlite3")), "..", "prebuilds", `${target}.node`)
    return existsSync(binding) ? binding : undefined
  }
  const libc = detectSQLiteLibc()
  if (libc === "unknown") throw unknownSQLiteLibcError()
  const target = `${libc === "musl" ? "linuxmusl" : "linux"}-${process.arch}`
  const binding = path.join(path.dirname(require.resolve("better-sqlite3")), "..", "prebuilds", `${target}.node`)
  return existsSync(binding) ? binding : undefined
}

export const openBetterSqlite = (
  databasePath: string,
  options?: BetterSqlite.Options & { nativeBinding?: string }
): BetterSqlite.Database =>
{
  if (process.platform !== "linux")
{
    return options ? new BetterSqlite(databasePath, options) : new BetterSqlite(databasePath)
  }

  const libc = detectSQLiteLibc()
  if (libc === "unknown") throw unknownSQLiteLibcError()

  const forcedNativeBinding = options?.nativeBinding
  const nativeBinding = typeof forcedNativeBinding === "string"
    ? forcedNativeBinding
    : sqlitePrebuildBinding()
  const reportHost = process.report as
    | (NodeJS.ProcessReport & { getReport?: () => unknown })
    | undefined
  const originalGetReport = reportHost?.getReport
  const reportDescriptor = reportHost
    ? Object.getOwnPropertyDescriptor(reportHost, "getReport")
    : undefined
  const processReportDescriptor = Object.getOwnPropertyDescriptor(process, "report")

  try
{
    if (typeof originalGetReport === "function")
{
      Object.defineProperty(reportHost, "getReport", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: () =>
{
          const report = originalGetReport.call(reportHost) as
            | { header?: { glibcVersionRuntime?: unknown } }
            | undefined
          if (report?.header) return report
          return libc === "glibc"
            ? { header: { glibcVersionRuntime: "glibc" } }
            : { header: {} }
        }
      })
    }
 else
{
      Object.defineProperty(process, "report", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {
          getReport: () => libc === "glibc"
            ? { header: { glibcVersionRuntime: "glibc" } }
            : { header: {} }
        }
      })
    }
    return options
      ? new BetterSqlite(databasePath, nativeBinding ? { ...options, nativeBinding } : options)
      : nativeBinding
        ? new BetterSqlite(databasePath, { nativeBinding })
        : new BetterSqlite(databasePath)
  }
 finally
{
    if (reportHost)
{
      if (reportDescriptor) Object.defineProperty(reportHost, "getReport", reportDescriptor)
      else
{
        try
{
          delete (reportHost as { getReport?: unknown }).getReport
        }
        catch
{
          // Restore is best-effort if a host freezes the property.
        }
      }
    }
    if (processReportDescriptor) Object.defineProperty(process, "report", processReportDescriptor)
    else
{
      try
{
        delete (process as { report?: unknown }).report
      }
      catch
{
        // Restore is best-effort if a host freezes the property.
      }
    }
  }
}
