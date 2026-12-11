export interface SelectionPosition {
  line: number
  character: number
}

export interface SelectionRangeValue {
  anchor: SelectionPosition
  active: SelectionPosition
}

export const selectionSignature = (
  documentUri: string,
  selections: readonly SelectionRangeValue[],
  text: string
): string =>
  JSON.stringify({
    documentUri,
    selections: selections.map((selection) => ({
      anchor: selection.anchor,
      active: selection.active
    })),
    text
  })

export class SelectionDeduper 
{
  private _signature: string | undefined

  public unchanged(
    documentUri: string,
    selections: readonly SelectionRangeValue[],
    text: string
  ): boolean 
{
    const signature = selectionSignature(documentUri, selections, text)
    if (this._signature === signature) return true
    this._signature = signature
    return false
  }

  public reset(): void 
{
    this._signature = undefined
  }
}
