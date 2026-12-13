import fs from "node:fs"
import path from "node:path"
import type { ExtensionContext } from "vscode"

import type { UiLabReplayEvent } from "../common/messaging/protocol"

export const UI_LAB_REPLAY_META_KEY = "moriarty.uiLabReplayV1.meta"
export const UI_LAB_REPLAY_LEGACY_KEY = "moriarty.uiLabReplayV1"
export const UI_LAB_REPLAY_MAX_BYTES = 25 * 1024 * 1024
export const UI_LAB_REPLAY_MAX_EVENTS = 2000

export interface UiLabReplayMeta {
  eventCount: number
  byteCount: number
  migrated: boolean
  lastSequence: number
}

const emptyMeta = (): UiLabReplayMeta => ({
  eventCount: 0,
  byteCount: 0,
  migrated: false,
  lastSequence: 0
})

export class UiLabReplayStore 
{
  private readonly _file: string
  private readonly _tmpFile: string
  private _queue: Promise<void> = Promise.resolve()

  public constructor(private readonly _context: ExtensionContext) 
{
    const root = _context.globalStorageUri?.fsPath
    if (!root) throw new Error("VS Code global storage is unavailable")
    const dir = path.join(root, "ui-lab")
    fs.mkdirSync(dir, { recursive: true })
    this._file = path.join(dir, "replay.jsonl")
    this._tmpFile = `${this._file}.tmp`
  }

  public load(): UiLabReplayEvent[] 
{
    let events = this.readTail()
    const legacy = this._context.globalState.get<{ events?: UiLabReplayEvent[] }>(UI_LAB_REPLAY_LEGACY_KEY)
    if (legacy?.events?.length) 
{
      const migrated = this.boundEvents(legacy.events)
      this.replaceTail(migrated)
      const verified = this.verifyDisk(migrated)
      if (verified) 
{
        void this._context.globalState.update(UI_LAB_REPLAY_LEGACY_KEY, undefined)
        void this._context.globalState.update(UI_LAB_REPLAY_META_KEY, {
          eventCount: migrated.length,
          byteCount: this.fileBytes(),
          migrated: true,
          lastSequence: migrated.at(-1)?.sequence ?? 0
        } satisfies UiLabReplayMeta)
        events = migrated
      }
    }
 else 
{
      this._context.globalState.get<UiLabReplayMeta>(UI_LAB_REPLAY_META_KEY)
      events = this.boundEvents(events)
      void this._context.globalState.update(UI_LAB_REPLAY_META_KEY, {
        eventCount: events.length,
        byteCount: this.fileBytes(),
        migrated: false,
        lastSequence: events.at(-1)?.sequence ?? 0
      } satisfies UiLabReplayMeta)
    }
    return events
  }

  public append(event: UiLabReplayEvent): void 
{
    this.appendBatch([event])
  }

  public appendBatch(events: UiLabReplayEvent[]): void 
{
    this._queue = this._queue.then(() => 
{
      if (!events.length) return
      fs.appendFileSync(
        this._file,
        events.map((event) => JSON.stringify(event)).join("\n") + "\n",
        { encoding: "utf8", mode: 0o600 }
      )
      this.trimToBounds()
    })
  }

  public flushMeta(events: UiLabReplayEvent[]): void 
{
    this._queue = this._queue.then(() => 
{
      void this._context.globalState.update(UI_LAB_REPLAY_META_KEY, {
        eventCount: events.length,
        byteCount: this.fileBytes(),
        migrated: false,
        lastSequence: events.at(-1)?.sequence ?? 0
      } satisfies UiLabReplayMeta)
    })
  }

  public meta(): UiLabReplayMeta 
{
    return this._context.globalState.get<UiLabReplayMeta>(UI_LAB_REPLAY_META_KEY) ?? emptyMeta()
  }

  private readTail(): UiLabReplayEvent[] 
{
    if (!fs.existsSync(this._file)) return []
    const fd = fs.openSync(this._file, "r")
    try 
{
      const size = fs.fstatSync(fd).size
      const start = Math.max(0, size - UI_LAB_REPLAY_MAX_BYTES)
      const length = size - start
      const buffer = Buffer.allocUnsafe(length)
      fs.readSync(fd, buffer, 0, length, start)
      const events: UiLabReplayEvent[] = []
      for (const line of buffer.toString("utf8").split("\n")) 
{
        if (!line) continue
        try 
{
          events.push(JSON.parse(line) as UiLabReplayEvent)
        }
 catch 
{
          continue
        }
      }
      return this.boundEvents(events)
    }
 finally 
{
      fs.closeSync(fd)
    }
  }

  private replaceTail(events: UiLabReplayEvent[]): void 
{
    fs.writeFileSync(this._tmpFile, events.map((event) => JSON.stringify(event)).join("\n") + (events.length ? "\n" : ""), { encoding: "utf8", mode: 0o600 })
    fs.renameSync(this._tmpFile, this._file)
  }

  private verifyDisk(events: UiLabReplayEvent[]): boolean 
{
    try 
{
      const disk = this.readTail()
      return disk.length === events.length && disk.every((event, index) => event.id === events[index].id)
    }
 catch 
{
      return false
    }
  }

  private trimToBounds(): void 
{
    const size = fs.statSync(this._file).size
    if (size <= UI_LAB_REPLAY_MAX_BYTES) 
{
      const tail = fs.readFileSync(this._file, "utf8")
      const lineCount = tail ? tail.split("\n").filter((line) => line.length > 0).length : 0
      if (lineCount <= UI_LAB_REPLAY_MAX_EVENTS) return
    }
    const events = this.boundEvents(this.readTail())
    this.replaceTail(events)
  }


  private boundEvents(events: UiLabReplayEvent[]): UiLabReplayEvent[] 
{
    const bounded: UiLabReplayEvent[] = []
    let bytes = 0
    for (let index = events.length - 1; index >= 0; index--) 
{
      const event = events[index]
      const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 1
      if (bounded.length >= UI_LAB_REPLAY_MAX_EVENTS || bytes + eventBytes > UI_LAB_REPLAY_MAX_BYTES) break
      bounded.push(event)
      bytes += eventBytes
    }
    bounded.reverse()
    return bounded
  }

  private fileBytes(): number 
{
    try 
{
      return fs.existsSync(this._file) ? fs.statSync(this._file).size : 0
    }
 catch 
{
      return 0
    }
  }
}
