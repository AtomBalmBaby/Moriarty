/**
 * The workspace as the tools see it: one root folder, its ignore rules,
 * and the checks that keep every tool inside it, or inside a folder the
 * user named in `moriarty.chatToolsAllowedPaths`.
 *
 * Paths are resolved and their real location checked, so `..` and
 * symlinks cannot leave the root. Whatever a `.gitignore` ignores (where
 * `.env` files and build output live) cannot be listed, searched or read:
 * the root's `.gitignore` and the ones in the folders below it all count,
 * each for its own folder, as git reads them. A rule in a deeper file
 * cannot bring back what a file above it ignores; erring that way keeps
 * a secret hidden rather than shown.
 */
import fs from "fs"
import ignore, { Ignore } from "ignore"
import path from "path"

import { sourceLines } from "../../common/source-lines"
import { isIndexablePath, looksBinary } from "../embeddings/indexable"

import { canonicalPath, GrantScope, isFilesystemRoot, isWithin } from "./access-grants"
import { authorizedRootOf, normalizeAuthorizedRoots } from "./authorized-paths"

export const MAX_LINE_CHARS = 200
export const MAX_FILE_BYTES = 512 * 1024
/** Native grep may search text of any size; this is retained for ordinary reads. */
export const MAX_GREP_FILE_BYTES = Number.MAX_SAFE_INTEGER
/** How much a chunked read holds at a time, so the memory it uses stays bounded. */
const READ_CHUNK_BYTES = 64 * 1024

/** The bounds one read may take: how large it may become, and when it was cancelled. */
export interface SourceBounds
{
  /** The largest number of bytes a read accumulates before it stops. */
  maxBytes?: number
  signal?: AbortSignal
}

/** What a read produced, or why it produced nothing. */
export type SourceRead =
  | { text: string; bytes: number }
  | { unavailable: "oversized" | "binary" | "unreadable"; bytes?: number }
/** How many files one walk under an authorized folder takes before it stops and says so. */
export const MAX_SEARCH_FILES = 5000
/** Bounds one search's walk: how long it may run, when it was cancelled, and how many files it may collect. */
export interface WalkBounds
{
  signal?: AbortSignal
  budgetMs?: number
  limit?: number
}

/** What a walk reached, and what stopped it before the scope ran out. */
export interface WalkCoverage
{
  files: string[]
/** `cancelled` when the signal fired, `budget` when the deadline passed, `limit` when the file count stopped it. */
  stopped?: "cancelled" | "budget" | "limit"
}

export const clip = (line: string) =>
  line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`

/** A file's lines as every source-reading and editing operation numbers them. */
export const linesOf = sourceLines

/** Whether anything is at `file`, a link that leads nowhere included. */
const present = (file: string) => 
{
  try 
{
    fs.lstatSync(file)
    return true
  }
 catch 
{
    return false
  }
}

/** A tool's input was wrong; the message goes back to the model to fix its call. */
export class ToolInputError extends Error 
{}

/** A folder outside the root the tools were allowed in: as it was written, and as it really is. */
export interface AuthorizedRoot {
  /** The folder, absolute, normalized and deduplicated. */
  root: string
  /** Its path with links resolved, so a link inside it cannot lead out of it. */
  real: string
  /** A file is only its own path; a folder is everything under it. */
  scope: GrantScope
}

/** A granted folder as it really is, or the folder itself where it does not exist yet. */
const isDirectoryAt = (file: string): boolean => fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false

const realPathOf = (dir: string): string => 
{
  try 
{
    return fs.realpathSync(dir)
  }
 catch 
{
    return dir
  }
}

/** The workspace as the tools see it: a root, its ignore rules, its files. */
export class WorkspaceView 
{
  private readonly _realRoot: string
  /** Rules that hold everywhere: `.git`, `node_modules`, the user's ignored globs. */
  private readonly _base: Ignore
  /** Each folder's own `.gitignore`, read once; null where there is none. */
  private readonly _gitignores = new Map<string, Ignore | null>()
  private _files?: Promise<string[]>
  private _tree?: Promise<{ files: string[]; dirs: string[] }>

  /** Paths the team's rules keep from the agent, said so when one is asked for. */
  private readonly _blocked?: Ignore

  /** Folders the user set in `moriarty.chatToolsAllowedPaths`, outside the root, never inside it. */
  private readonly _static: AuthorizedRoot[]

  /** Read on each use, so a grant made during a reply applies to the calls after it. */
  private readonly _granted: () => readonly AuthorizedRoot[]

  /** Reports the editor document's version when the file is open in the editor. */
  private readonly _openVersion?: (file: string) => number | undefined

  constructor(
    readonly root: string,
    ignoredGlobs: string[] = [],
    private readonly _read?: (file: string) => Promise<string | undefined>,
    blockedGlobs: string[] = [],
    authorizedRoots: readonly string[] = [],
    granted: () => readonly AuthorizedRoot[] = () => [],
    openVersion?: (file: string) => number | undefined
  ) 
{
    this._realRoot = fs.realpathSync(root)
    this._base = ignore().add([".git", "node_modules", ...ignoredGlobs])
    if (blockedGlobs.length) this._blocked = ignore().add(blockedGlobs)
    this._static = normalizeAuthorizedRoots(authorizedRoots)
      .filter((entry) => !this.inside(entry))
      .map((entry) => ({ root: entry, real: realPathOf(entry), scope: "folder" }))
    this._granted = granted
    this._openVersion = openVersion
  }

  /** Every folder or file outside the root the tools may use: the settings' folders and the grants in force. */
  private authorizedRoots(): AuthorizedRoot[] 
{
    return [...this._static, ...this._granted()]
  }

  /** Whether the team's rules keep a path under the root from the agent. */
  blocked(relative: string, isDirectory = false): boolean 
{
    if (!this._blocked) return false
    const parts = relative.split(/[\\/]+/).filter(Boolean)
    if (!parts.length || parts[0] === "..") return false
    return this._blocked.ignores(parts.join("/") + (isDirectory ? "/" : ""))
  }

  private gitignoreOf(dir: string): Ignore | null 
{
    let rules = this._gitignores.get(dir)
    if (rules === undefined) 
{
      try 
{
        rules = ignore().add(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"))
      }
 catch 
{
        rules = null
      }
      this._gitignores.set(dir, rules)
    }
    return rules
  }

  /**
   * Whether a path under the root is ignored. `relative` is relative to
   * the root, in either separator.
   */
  ignored(relative: string, isDirectory = false): boolean 
{
    const parts = relative.split(/[\\/]+/).filter(Boolean)
    if (!parts.length || parts[0] === "..") return false
    const whole = parts.join("/") + (isDirectory ? "/" : "")
    if (this._base.ignores(whole) || this._blocked?.ignores(whole)) return true
    for (let depth = 0; depth < parts.length; depth++) 
{
      const rules = this.gitignoreOf(path.join(this.root, ...parts.slice(0, depth)))
      if (rules?.ignores(parts.slice(depth).join("/") + (isDirectory ? "/" : ""))) return true
    }
    return false
  }

  /** Whether `real` is `root` itself or a folder under it, by whole segments. */
  private inside(real: string, root = this._realRoot) 
{
    return real === root || real.startsWith(root + path.sep)
  }

  /** The granted folder `absolute` sits in, when it is outside the root itself. */
  private externalRoot(absolute: string): AuthorizedRoot | undefined 
{
    const target = path.resolve(absolute)
    const roots = this.authorizedRoots()
    const granted = authorizedRootOf(target, roots.map((entry) => entry.root))
    if (!granted) return undefined
    // A path inside the root is the root's own, with the root's own rules.
    const relative = path.relative(this.root, target)
    if (relative === "" || (!path.isAbsolute(relative) && !relative.startsWith(".."))) return undefined
    return roots.find((entry) => entry.root === granted)
  }

  /** Whether the path is outside the root but inside a folder the user granted. */
  isExternal(absolute: string): boolean 
{
    return this.externalRoot(absolute) !== undefined
  }

  /**
   * What keeps a path in a granted folder from the agent: the team's rules
   * matching it without its leading separator or drive prefix, or the rules
   * that hold everywhere matching it against that folder. A `.gitignore` file
   * is not read there, since it is not the project's own.
   */
  private externalDenied(external: AuthorizedRoot, absolute: string, isDirectory = false): "blocked" | "ignored" | undefined 
{
    const target = path.resolve(absolute)
    if (this._blocked && path.isAbsolute(target)) 
{
      const whole = target.slice(path.parse(target).root.length).split(path.sep).join("/")
      if (whole && this._blocked.ignores(whole + (isDirectory ? "/" : ""))) return "blocked"
    }
    const within = path.relative(external.real, target).split(path.sep).join("/")
    if (within && this._base.ignores(within + (isDirectory ? "/" : ""))) return "ignored"
    return undefined
  }

  /** Whether a path is kept from the agent, wherever it is: the project's own rules inside the root, the rules that hold everywhere in a granted folder. */
  private ignoredAt(absolute: string, isDirectory = false): boolean 
{
    const external = this.externalRoot(absolute)
    if (external) return this.externalDenied(external, absolute, isDirectory) !== undefined
    return this.ignored(path.relative(this.root, absolute), isDirectory)
  }
  /** Moriarty's internal Git and project database paths are protected even on an exact-addressed call. */
  protectedRelative(relative: string): boolean
  {
    const parts = relative.replace(/\\/g, "/").replace(/^\.\/+/, "")
    return parts === ".git" || parts.startsWith(".git/") ||
      /^\.moriarty\/project\.sqlite(?:-(?:wal|shm|journal))?$/.test(parts)
  }

  visible(absolute: string): boolean 
{
    const external = this.externalRoot(absolute)
    if (external) return this.externalDenied(external, absolute, false) === undefined
    const relative = path.relative(this.root, absolute)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false
    return !this.ignored(relative)
  }

  /** Explicit editor/file access: ignore rules do not hide an exact requested path; team blocked rules still do. */
  visibleExplicit(absolute: string): boolean 
{
    const external = this.externalRoot(absolute)
    if (external) return this._blocked?.ignores(path.resolve(absolute).split(path.sep).join("/")) !== true
    const real = canonicalPath(absolute)
    const relative = path.relative(this.root, absolute)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false
    if (!this.inside(real)) return false
    const stat = fs.statSync(real, { throwIfNoEntry: false })
    if (this.blocked(relative, stat?.isDirectory() ?? false)) return false
    const realRelative = path.relative(this._realRoot, real)
    return !realRelative || realRelative === relative || !this.blocked(realRelative, stat?.isDirectory() ?? false)
  }

  /** Whether the path lies inside the workspace folder itself, whatever outside folders are authorized. */
  inWorkspace(absolute: string): boolean 
{
    const relative = path.relative(this.root, absolute)
    return !!relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }

  /** The path a relative one names, before any link is followed; `/src/a.ts` falls back to the workspace's own src. */
  private lexicalOf(relative: string): string 
{
    const cleaned = relative.trim().replace(/^\.\/+/, "") || "."
    let absolute = path.resolve(this.root, cleaned)
    if (path.isAbsolute(cleaned) && !this.inside(absolute) && !fs.existsSync(absolute)) 
{
      absolute = path.join(this.root, cleaned)
    }
    return absolute
  }

  /**
   * The absolute path a relative one names when it is outside the root, both as written and really; undefined when it is inside.
   * A path being created is judged as `resolveNew` judges it, a path already used as `resolve` does.
   */
  outsideLexical(relative: string, creates = false): string | undefined 
{
    const absolute = creates ? path.resolve(this.root, relative.trim().replace(/^\.\/+/, "")) : this.lexicalOf(relative)
    if (isWithin(this.root, absolute) || this.inside(canonicalPath(absolute))) return undefined
    return absolute
  }

  /** Whether an absolute path is in a folder set in the settings, which is allowed without asking. */
  preauthorized(absolute: string): boolean 
{
    return authorizedRootOf(path.resolve(absolute), this._static.map((entry) => entry.root)) !== undefined
  }

  /**
   * Why an outside path may never be used, whatever is granted; undefined when nothing forbids it.
   * A path in a granted folder is also refused when a link takes it out of that folder, or when the
   * folder's own rules keep it: these are decided before anyone is asked, not after a grant.
   */
  refusal(absolute: string): string | undefined 
{
    const real = canonicalPath(absolute)
    if (isFilesystemRoot(real)) return `${absolute} is a filesystem root and cannot be granted.`
    const whole = real.slice(path.parse(real).root.length).split(path.sep).join("/")
    if (!whole) return undefined
    if (this._blocked?.ignores(whole)) return `${absolute} is kept from the agent by the team's rules.`
    if (this._base.ignores(whole)) return `${absolute} is ignored and cannot be used.`
    const external = this.externalRoot(absolute)
    if (!external) return undefined
    if (!this.inside(real, external.real)) return `${absolute} leads outside the folder it is in and cannot be used.`
    const denied = this.externalDenied(external, real, isDirectoryAt(real))
    if (denied === "blocked") return `${absolute} is kept from the agent by the team's rules.`
    if (denied === "ignored") return `${absolute} is ignored and cannot be used.`
    return undefined
  }

  /** `relative` as an absolute path inside the root, or a reason it is not allowed. */
  resolve(relative = ".", kind: "file" | "dir" | "any"): string 
{
    const cleaned = relative.trim().replace(/^\.\/+/, "") || "."
    const absolute = this.lexicalOf(relative)
    let real: string
    try 
{
      real = fs.realpathSync(absolute)
    }
 catch 
{
      throw new ToolInputError(`${cleaned} does not exist.`)
    }
    // A granted folder is checked by where the path really is, not only by
    // where it was written: a link inside it could lead out of it.
    const external = this.externalRoot(absolute)
    if (external) 
{
      if (!this.inside(real, external.real)) 
{
        throw new ToolInputError(`${cleaned} is outside the workspace.`)
      }
      const stat = fs.statSync(real)
      const denied = this.externalDenied(external, real, stat.isDirectory())
      if (denied === "blocked") 
{
        throw new ToolInputError(`${cleaned} is kept from the agent by the team's rules and cannot be read.`)
      }
      if (denied === "ignored") 
{
        throw new ToolInputError(`${cleaned} is ignored and cannot be read.`)
      }
      if (kind === "file" && !stat.isFile()) throw new ToolInputError(`${cleaned} is not a file.`)
      if (kind === "dir" && !stat.isDirectory()) throw new ToolInputError(`${cleaned} is not a directory.`)
      return absolute
    }
    const rel = path.relative(this.root, absolute)
    if (!this.inside(real) || rel.startsWith("..") || path.isAbsolute(rel)) 
{
      throw new ToolInputError(`${cleaned} is outside the workspace.`)
    }
    const stat = fs.statSync(real)
    const realRel = path.relative(this._realRoot, real)
    if (this.protectedRelative(realRel) || this.protectedRelative(rel))
      throw new ToolInputError(`${cleaned} is an internal protected resource and cannot be read or changed.`)
    if (realRel && realRel !== rel && this.blocked(realRel, stat.isDirectory()))
      throw new ToolInputError(`${cleaned} leads to a path the team's rules keep from the agent, and cannot be read.`)
    if (rel && this.blocked(rel, stat.isDirectory()))
      throw new ToolInputError(`${cleaned} is kept from the agent by the team's rules and cannot be read.`)
    if (kind === "file" && !stat.isFile()) throw new ToolInputError(`${cleaned} is not a file.`)
    if (kind === "dir" && !stat.isDirectory()) throw new ToolInputError(`${cleaned} is not a directory.`)
    return absolute
  }

  /** Resolve an exact explicit read/search target without applying .gitignore; team blocked rules and workspace boundaries still apply. */
  resolveExplicit(relative = ".", kind: "file" | "dir" | "any" = "any"): string 
{
    const cleaned = relative.trim().replace(/^\.\/+/, "") || "."
    const absolute = this.lexicalOf(relative)
    let real: string
    try 
{
      real = fs.realpathSync(absolute)
    }
 catch 
{
      throw new ToolInputError(`${cleaned} does not exist.`)
    }
    const external = this.externalRoot(absolute)
    if (external) 
{
      if (!this.inside(real, external.real)) throw new ToolInputError(`${cleaned} is outside the workspace.`)
      const stat = fs.statSync(real)
      const denied = this.externalDenied(external, real, stat.isDirectory())
      if (denied === "blocked") throw new ToolInputError(`${cleaned} is kept from the agent by the team's rules and cannot be read.`)
      if (kind === "file" && !stat.isFile()) throw new ToolInputError(`${cleaned} is not a file.`)
      if (kind === "dir" && !stat.isDirectory()) throw new ToolInputError(`${cleaned} is not a directory.`)
      return absolute
    }
    const rel = path.relative(this.root, absolute)
    if (!this.inside(real) || rel.startsWith("..") || path.isAbsolute(rel)) throw new ToolInputError(`${cleaned} is outside the workspace.`)
    const stat = fs.statSync(real)
    const realRel = path.relative(this._realRoot, real)
    if (this.protectedRelative(realRel) || this.protectedRelative(rel)) throw new ToolInputError(`${cleaned} is an internal protected resource and cannot be read or changed.`)
    if (realRel && realRel !== rel && this.blocked(realRel, stat.isDirectory())) throw new ToolInputError(`${cleaned} leads to a path the team's rules keep from the agent, and cannot be read.`)
    if (rel && this.blocked(rel, stat.isDirectory())) throw new ToolInputError(`${cleaned} is kept from the agent by the team's rules and cannot be read.`)
    if (kind === "file" && !stat.isFile()) throw new ToolInputError(`${cleaned} is not a file.`)
    if (kind === "dir" && !stat.isDirectory()) throw new ToolInputError(`${cleaned} is not a directory.`)
    return absolute
  }

  /** Where a new file at `relative` would go, or why it cannot go there. */
  resolveNew(relative = ""): string 
{
    const cleaned = relative.trim().replace(/^\.\/+/, "")
    if (!cleaned || /[\\/]$/.test(cleaned)) throw new ToolInputError("A file path is needed, not a folder.")
    const absolute = path.resolve(this.root, cleaned)
    const rel = path.relative(this.root, absolute)
    const external = this.externalRoot(absolute)
    if (!external && (!rel || rel.startsWith("..") || path.isAbsolute(rel))) 
{
      throw new ToolInputError(`${cleaned} is outside the workspace.`)
    }
    if (present(absolute)) 
{
      let stat: fs.Stats
      try 
{
        stat = fs.statSync(absolute)
      }
 catch 
{
        throw new ToolInputError(`${cleaned} already exists and is not a regular file.`)
      }
      if (stat.isDirectory()) 
{
        throw new ToolInputError(`${cleaned} is a directory, not a file.`)
      }
      if (!stat.isFile()) 
{
        throw new ToolInputError(`${cleaned} already exists and is not a regular file.`)
      }
      return this.resolveExplicit(relative, "file")
    }
    let parent = path.dirname(absolute)
    while (!present(parent)) parent = path.dirname(parent)
    let realParent: string
    try 
{
      realParent = fs.realpathSync(parent)
    }
 catch 
{
      throw new ToolInputError(`${cleaned} is outside the workspace.`)
    }
    if (external) 
{
      // A new file is judged by where its folder really is, since a link
      // inside a granted folder could put it somewhere never granted. A
      // granted file is only ever its own path.
      const landed = path.join(realParent, path.basename(absolute))
      const reaches = external.scope === "file" ? landed === external.real : this.inside(realParent, external.real)
      if (!reaches) 
{
        throw new ToolInputError(`${cleaned} is outside the workspace.`)
      }
      const denied = this.externalDenied(external, path.join(realParent, path.relative(parent, absolute)), false)
      if (denied === "blocked") 
{
        throw new ToolInputError(`${cleaned} is kept from the agent by the team's rules; moriarty does not write there.`)
      }
      if (denied === "ignored") 
{
        throw new ToolInputError(`${cleaned} is ignored; moriarty does not write there.`)
      }
      return absolute
    }
    if (!this.inside(realParent)) 
{
      throw new ToolInputError(`${cleaned} is outside the workspace.`)
    }
    if (this.protectedRelative(rel))
      throw new ToolInputError(`${cleaned} is an internal protected resource and cannot be changed.`)
    if (this.blocked(rel))
      throw new ToolInputError(`${cleaned} is kept from the agent by the team's rules; moriarty does not write there.`)
    return absolute
  }

  /** Files were made, moved or removed: the next search walks the tree again. */
  forgetFiles() 
{
    this._files = undefined
    this._tree = undefined
  }

  /** The path as a tool shows it: relative to the root, or absolute in a granted folder, always with `/` separators. */
  relative(absolute: string) 
{
    const target = path.resolve(absolute)
    if (this.isExternal(target)) return target.split(path.sep).join("/")
    return path.relative(this.root, target).split(path.sep).join("/") || "."
  }

  /** Where `absolute` really is, relative to the root, links followed as far as they exist; `/` separators. */
  realRelative(absolute: string): string 
{
    let existing = absolute
    const rest: string[] = []
    while (!fs.existsSync(existing) && path.dirname(existing) !== existing) 
{
      rest.unshift(path.basename(existing))
      existing = path.dirname(existing)
    }
    try 
{
      const real = path.join(fs.realpathSync(existing), ...rest)
      if (!this.inside(real)) 
{
        const granted = authorizedRootOf(real, this.authorizedRoots().map((entry) => entry.real))
        if (granted) return real.split(path.sep).join("/")
      }
      return path.relative(this._realRoot, real).split(path.sep).join("/") || "."
    }
 catch 
{
      return this.relative(absolute)
    }
  }

  /** Entries of a directory that are not ignored, directories first. */
  entries(dir: string): { name: string; dir: boolean }[] 
{
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((dirent) => !this.ignoredAt(path.join(dir, dirent.name), dirent.isDirectory()))
      .map((dirent) => ({ name: dirent.name, dir: dirent.isDirectory() }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
  }

  /** Every searchable file, walked once per view. */
  files(): Promise<string[]> 
{
    this._files ??= this.tree().then(({ files }) => files.filter(isIndexablePath))
    return this._files
  }

/** Whether `absolute` is a regular file that exists. */
  isFile(absolute: string): boolean
{
    try
{
      return fs.statSync(absolute, { throwIfNoEntry: false })?.isFile() === true
    }
    catch
{
      return false
    }
  }

/**
 * The workspace's searchable files, with what bounded the walk. With no bound this
 * is the view's own cached walk, so repeated searches do not read the tree again;
 * with a bound it is a fresh walk that stops at the first bound and says which one.
 * Nothing here waits on any other indexing operation: no database, no embeddings
 * store and no repository read is consulted or awaited.
 */
  async filesWithin(bounds: WalkBounds = {}): Promise<WalkCoverage>
{
    if (!bounds.signal && bounds.budgetMs === undefined && bounds.limit === undefined)
{
      return { files: await this.files() }
    }
    const deadline = bounds.budgetMs === undefined ? undefined : Date.now() + bounds.budgetMs
    const files: string[] = []
    let stopped: WalkCoverage["stopped"]
    const visit = async (dir: string): Promise<void> =>
{
      if (stopped) return
      if (bounds.signal?.aborted)
{
        stopped = "cancelled"
        return
      }
      if (deadline !== undefined && Date.now() >= deadline)
{
        stopped = "budget"
        return
      }
      if (bounds.limit !== undefined && files.length >= bounds.limit)
{
        stopped = "limit"
        return
      }
      let dirents: fs.Dirent[]
      try
{
        dirents = await fs.promises.readdir(dir, { withFileTypes: true })
      }
      catch
{
        return
      }
      for (const dirent of dirents)
{
        if (stopped) return
        if (bounds.limit !== undefined && files.length >= bounds.limit)
{
          stopped = "limit"
          return
        }
        const entry = path.join(dir, dirent.name)
        if (this.ignored(path.relative(this.root, entry), dirent.isDirectory())) continue
        if (dirent.isDirectory()) await visit(entry)
        else if (dirent.isFile() && isIndexablePath(entry)) files.push(entry)
      }
    }
    await visit(this.root)
    return { files: files.sort(), ...(stopped ? { stopped } : {}) }
  }

  /** Every file that is not ignored, binary or not, for finding by name. */
  allFiles(): Promise<string[]> 
{
    return this.tree().then(({ files }) => files)
  }

  /** Every folder that is not ignored. */
  allDirs(): Promise<string[]> 
{
    return this.tree().then(({ dirs }) => dirs)
  }

/**
 * The files under `target`, an absolute path `resolve()` has already checked.
 * A file is its own entry; a folder is walked depth-first. Gitignore applies only
 * to broad discovery, while explicit scoped searches keep filesystem authorization.
 */
  async filesUnder(target: string, limit = MAX_SEARCH_FILES): Promise<string[]>
{
    return (await this.filesUnderWithin(target, { limit })).files
  }

/**
 * The same walk with a bound and a coverage account: what it reached, and what
 * stopped it. `cancelled` when the signal fired, `budget` when the deadline passed,
 * `limit` when the file count stopped it. A named file is its own entry and is
 * never walked, so an explicit single-file search enumerates nothing else and no
 * wider workspace is read at all.
 */
  async filesUnderWithin(target: string, bounds: WalkBounds = {}): Promise<WalkCoverage>
{
    const absolute = path.resolve(target)
    let stat: fs.Stats
    try
{
      stat = await fs.promises.lstat(absolute)
    }
    catch
{
      return { files: [] }
    }
    if (stat.isFile()) return { files: [absolute] }
    if (!stat.isDirectory()) return { files: [] }
    const external = this.externalRoot(absolute) !== undefined
    const limit = bounds.limit ?? MAX_SEARCH_FILES
    const deadline = bounds.budgetMs === undefined ? undefined : Date.now() + bounds.budgetMs
    const files: string[] = []
    let stopped: WalkCoverage["stopped"]
    const visit = async (dir: string): Promise<void> =>
{
      if (stopped) return
      if (bounds.signal?.aborted)
{
        stopped = "cancelled"
        return
      }
      if (deadline !== undefined && Date.now() >= deadline)
{
        stopped = "budget"
        return
      }
      if (files.length >= limit)
{
        stopped = "limit"
        return
      }
      let dirents: fs.Dirent[]
      try
{
        dirents = await fs.promises.readdir(dir, { withFileTypes: true })
      }
      catch
{
        return
      }
      for (const dirent of dirents)
{
        if (stopped) return
        if (files.length >= limit)
{
          stopped = "limit"
          return
        }
        const entry = path.join(dir, dirent.name)
        if (dirent.isSymbolicLink()) continue
        if (external)
{
          if (this.ignoredAt(entry, dirent.isDirectory())) continue
        }
        else
{
          const relative = path.relative(this.root, entry).split(path.sep).join("/")
          if (this.blocked(relative, dirent.isDirectory())) continue
          if (this._base.ignores(relative + (dirent.isDirectory() ? "/" : ""))) continue
        }
        if (dirent.isFile()) files.push(entry)
        else if (dirent.isDirectory()) await visit(entry)
      }
    }
    await visit(absolute)
    return { files: files.sort(), ...(stopped ? { stopped } : {}) }
  }

  private tree() 
{
    this._tree ??= this.walk()
    return this._tree
  }

  private async walk() 
{
    const files: string[] = []
    const dirs: string[] = []
    const visit = async (dir: string) => 
{
      let dirents: fs.Dirent[]
      try 
{
        dirents = await fs.promises.readdir(dir, { withFileTypes: true })
      }
 catch 
{
        return
      }
      for (const dirent of dirents) 
{
        const entry = path.join(dir, dirent.name)
        // Symbolic links are neither files nor directories here, so a
        // search never follows one out of the workspace.
        if (this.ignored(path.relative(this.root, entry), dirent.isDirectory())) continue
        if (dirent.isDirectory()) 
{
          dirs.push(entry)
          await visit(entry)
        }
 else if (dirent.isFile()) 
{
          files.push(entry)
        }
      }
    }
    await visit(this.root)
    return { files: files.sort(), dirs: dirs.sort() }
  }

  /**
   * Where a read of `file` gets its text from: the open editor buffer when the
   * document is open there, else the saved file. A recorded source reference says
   * which one it was, so a buffer read is never read back as disk.
   */
  originOf(file: string): { origin: "buffer" | "disk"; editorVersion?: number } 
{
    const cleaned = file.trim().replace(/^\.\/+/, "")
    const version = this._openVersion?.(path.resolve(this.root, cleaned))
    if (version === undefined) return { origin: "disk" }
    return { origin: "buffer", editorVersion: version }
  }

  /**
   * A file's text: as the editor has it when it is open there, unsaved
   * changes included, else from disk. Undefined for a binary file or one
   * too large to be worth a model's context.
   */
  async text(file: string): Promise<string | undefined> 
{
    const open = await this._read?.(file)
    if (open !== undefined) return open
    try 
{
      const stat = await fs.promises.stat(file)
      if (stat.size > MAX_FILE_BYTES) return undefined
      const buffer = await fs.promises.readFile(file)
      if (looksBinary(buffer)) return undefined
      // The editor never shows a byte-order mark, so neither do the tools.
      const text = buffer.toString("utf8")
      return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    }
 catch 
{
      return undefined
    }
  }

  /**
   * A file's text under an explicit bound, read in bounded chunks so a large file
   * costs bounded memory instead of being refused. A file a call names explicitly
   * is searched at whatever size it has up to `maxBytes`; the editor's buffer wins
   * when the document is open there, as it does for every other read.
   */
  async sourceOf(file: string, bounds: SourceBounds = {}): Promise<SourceRead>
  {
    const open = await this._read?.(file)
    if (open !== undefined) return { text: open, bytes: Buffer.byteLength(open) }
    const maxBytes = bounds.maxBytes ?? MAX_FILE_BYTES
    let stat: fs.Stats
    try
    {
      stat = await fs.promises.stat(file)
    }
    catch
    {
      return { unavailable: "unreadable" }
    }
    if (stat.size > maxBytes) return { unavailable: "oversized", bytes: stat.size }
    // A stream with a bounded high-water mark: at any moment only one chunk and
    // the bytes read so far are held, so a large file does not cost its own size.
    const chunks: Buffer[] = []
    let bytesRead = 0
    try
    {
      await new Promise<void>((resolve, reject) =>
      {
        const stream = fs.createReadStream(file, { highWaterMark: READ_CHUNK_BYTES })
        stream.on("data", (chunk: Buffer) =>
        {
          bytesRead += chunk.byteLength
          chunks.push(chunk)
          if (bytesRead > maxBytes)
          {
            stream.destroy()
            reject(new ToolInputError(`the file passed the ${maxBytes} byte read bound while it was read`))
          }
          else if (bounds.signal?.aborted)
          {
            stream.destroy()
            reject(new ToolInputError("the read was cancelled"))
          }
        })
        stream.on("error", reject)
        stream.on("end", resolve)
      })
    }
    catch (error)
    {
      // A cancellation and a growth past the bound are the caller's to report;
      // anything else is a file that cannot be read.
      if (bounds.signal?.aborted) throw error
      return { unavailable: "unreadable" }
    }
    const buffer = Buffer.concat(chunks)
    if (looksBinary(buffer)) return { unavailable: "binary", bytes: bytesRead }
    // The editor never shows a byte-order mark, so neither do the tools.
    const text = buffer.toString("utf8")
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, bytes: bytesRead }
  }
}

/**
 * Why a file has no searchable text: it is larger than the read bound, it is
 * binary, or it could not be read at all. Undefined when the file has text.
 * `maxBytes` is the bound the caller searches under, so an explicitly named file
 * is judged against its own bound rather than the shared read bound.
 */
export async function textUnavailableReason(file: string, maxBytes: number = MAX_FILE_BYTES): Promise<"oversized" | "binary" | "unreadable" | undefined>
{
  try
  {
    const stat = await fs.promises.stat(file)
    if (stat.size > maxBytes) return "oversized"
    return looksBinary(await fs.promises.readFile(file)) ? "binary" : undefined
  }
  catch
  {
    return "unreadable"
  }
}
