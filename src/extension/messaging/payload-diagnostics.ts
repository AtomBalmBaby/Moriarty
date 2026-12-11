export interface WebviewPayloadStats {
  count: number
  bytes: number
  maxBytes: number
}

export class WebviewPayloadDiagnostics 
{
  private readonly _stats = new Map<string, WebviewPayloadStats>()

  public record(type: string, data: unknown): number 
{
    let bytes = 0
    try 
{
      bytes = Buffer.byteLength(JSON.stringify({ type, data }), "utf8")
    }
 catch 
{
      bytes = 0
    }
    const previous = this._stats.get(type)
    this._stats.set(type, {
      count: (previous?.count ?? 0) + 1,
      bytes: (previous?.bytes ?? 0) + bytes,
      maxBytes: Math.max(previous?.maxBytes ?? 0, bytes)
    })
    return bytes
  }

  public snapshot(): Record<string, WebviewPayloadStats> 
{
    return Object.fromEntries(Array.from(this._stats.entries()).sort(([a], [b]) => a.localeCompare(b)))
  }

  public reset(): void 
{
    this._stats.clear()
  }
}
