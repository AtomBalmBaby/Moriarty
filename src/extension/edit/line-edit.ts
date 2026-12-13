import { EndOfLine, Range, TabInputText, TextDocument, TextEditor, Uri, window, workspace, WorkspaceEdit } from "vscode"

import { logger } from "../../common/logger"
import { sourceLineCount } from "../../common/source-lines"
import { diagnosticEvent } from "../diagnostics"
import { contentHash, ContentSource, LineEditError, lineEditFailure, LineEditFailureCode, LineEditRequest, LinePatch, patchedText, planLineEdits, reconcileLineEdits, refreshedRangesForEdit, verifyLineEdits } from "../tools/line-edit"

import type { ChatEditOutcome } from "./service"

/**
 * `visible`: the document is shown in a persistent tab and takes focus. `background`: it is shown without taking focus,
 * or an editor already showing it is used as it is.
 */
export type EditorVisibility = "visible" | "background"

export const UNSAVED_REQUIRES_VISIBLE = "save false is only allowed when moriarty.chatToolsEditorVisibility is visible; the edit was not applied. Retry with save true, or ask the user to change the setting."

export interface DocumentEditOptions {
  /** Saves the complete resulting document. `false` leaves the edit unsaved for review, and is only allowed when `visibility` is `visible`. */
  save: boolean
  visibility: EditorVisibility
}

interface NativeEditDebugSnapshot {
  stage: string
  targetUri: string
  effectiveSetting: string
  activeEditorUri: string | undefined
  activeTabUri: string | undefined
  activeTabIsPreview: boolean | undefined
  visibleEditorUris: string[]
  targetVisible: boolean
  targetDocumentVersion: number | undefined
  targetDocumentDirty: boolean | undefined
  details?: unknown
}

const nativeEditingDebugEnabled = (): boolean =>
  workspace.getConfiguration("moriarty").get<boolean>("debug.nativeEditing", false)

export const nativeEditDebugSnapshot = (
  stage: string,
  target: string,
  details?: unknown,
  visibility?: EditorVisibility
): NativeEditDebugSnapshot | undefined => 
{
  if (!nativeEditingDebugEnabled()) return undefined
  const uri = Uri.file(target)
  const active = window.activeTextEditor
  const activeTab = window.tabGroups.activeTabGroup.activeTab
  const activeTabUri = activeTab?.input instanceof TabInputText ? activeTab.input.uri.toString() : undefined
  const document = workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString())
  const snapshot: NativeEditDebugSnapshot = {
    stage,
    targetUri: uri.toString(),
    effectiveSetting: visibility ?? workspace.getConfiguration("moriarty").get<EditorVisibility>("chatToolsEditorVisibility", "background"),
    activeEditorUri: active?.document.uri.toString(),
    activeTabUri,
    activeTabIsPreview: activeTab?.isPreview,
    visibleEditorUris: window.visibleTextEditors.map((editor) => editor.document.uri.toString()),
    targetVisible: window.visibleTextEditors.some((editor) => editor.document.uri.toString() === uri.toString()),
    targetDocumentVersion: document?.version,
    targetDocumentDirty: document?.isDirty,
    ...(details === undefined ? {} : { details })
  }
  logger.debug(`[NativeEditVisibility] ${JSON.stringify(snapshot)}`)
  diagnosticEvent("toolcalls", "native_edit_visibility.stage", {}, snapshot)
  return snapshot
}

const captureNativeEditEvents = (target: string): (() => void) => 
{
  if (!nativeEditingDebugEnabled()) return () => undefined
  const disposables = [
    window.onDidChangeActiveTextEditor(() => nativeEditDebugSnapshot("active_editor_changed", target)),
    window.onDidChangeVisibleTextEditors(() => nativeEditDebugSnapshot("visible_editors_changed", target)),
    window.tabGroups.onDidChangeTabs(() => nativeEditDebugSnapshot("tabs_changed", target))
  ]
  return () => disposables.forEach((disposable) => disposable.dispose())
}
/** The text a file holds on disk, or undefined when its bytes cannot be read as UTF-8 or UTF-16 with a byte-order mark. */
const decodePersisted = (bytes: Uint8Array): string | undefined => 
{
  try 
{
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le", { fatal: true }).decode(bytes.subarray(2))
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be", { fatal: true }).decode(bytes.subarray(2))
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  }
 catch 
{
    return undefined
  }
}

const failed = (code: LineEditFailureCode, message: string, current_hash?: string): ChatEditOutcome =>
  ({ ok: false, message, error: lineEditFailure(code, message, current_hash) })

/**
 * Applies the line edits to the document's current buffer, which may hold the user's unsaved changes, as one undoable
 * transaction. The document is shown first because diagnostics are only reported for documents in an editor. With
 * `save`, the complete document is then saved and read back; a save failure is reported as `save_failed`, separately
 * from an edit failure. An unsaved edit is only applied in Visible mode, so it is never left unsaved in the background.
 */
export const applyDocumentLineEdits = async (file: string, request: LineEditRequest, options: DocumentEditOptions = { save: true, visibility: "background" }): Promise<ChatEditOutcome> => 
{
  nativeEditDebugSnapshot("document_acquisition_before", file, { save: options.save }, options.visibility)
  const stopEventCapture = captureNativeEditEvents(file)
  if (!options.save && options.visibility !== "visible") 
{
    nativeEditDebugSnapshot("unsaved_permission_refused", file, { save: false }, options.visibility)
    stopEventCapture()
    return failed("permission_denied", UNSAVED_REQUIRES_VISIBLE)
  }
  let document: TextDocument
  try 
{
    document = await workspace.openTextDocument(Uri.file(file))
    nativeEditDebugSnapshot("document_acquisition_after", file, { documentOpened: true }, options.visibility)
  }
 catch (error) 
{
    stopEventCapture()
    const message = error instanceof Error ? error.message : String(error)
    nativeEditDebugSnapshot("document_acquisition_failed", file, { reason: message }, options.visibility)
    return { ok: false, message, error: lineEditFailure("document_unavailable", message) }
  }
  if (!document.isDirty) 
{
    try 
{
      const persisted = decodePersisted(await workspace.fs.readFile(document.uri))
      if (persisted !== undefined && persisted !== document.getText()) 
{
        const hash = await contentHash(persisted)
        return failed(
          "stale_hash",
          "The file changed outside the editor after it was opened. Reread it; no line edits were applied.",
          hash
        )
      }
    }
 catch (error) 
{
      if (error instanceof Error && "code" in error && (error as { code?: unknown }).code === "ENOENT") 
{
        return failed("missing_target", "The target disappeared before the edit was applied. Reread the workspace.")
      }
      const message = error instanceof Error ? error.message : String(error)
      return failed("document_unavailable", `The authoritative disk snapshot could not be read before the edit: ${message}`)
    }
  }
  try 
{
    if (options.visibility === "background" && !window.visibleTextEditors.some((entry) => entry.document.uri.toString() === document.uri.toString())) 
{
      const version = document.version
      const original = document.getText()
      const patches = await planLineEdits(original, request, document.eol === EndOfLine.CRLF ? "\r\n" : "\n")
      const expected = patchedText(original, patches)
      if (original === expected)
      {
        const hash = await contentHash(original)
        return {
          ok: false,
          contentHash: hash,
          contentSource: document.isDirty ? "buffer" : "disk",
          persisted: !document.isDirty,
          sourceVersion: "unchanged",
          message: "No mutation was performed because edit_lines would leave the file content unchanged.",
          error: lineEditFailure("no_mutation", "No mutation was performed because edit_lines would leave the file content unchanged.", hash, { source_version: "unchanged", mutation_occurred: false })
        }
      }
      const edit = new WorkspaceEdit()
      for (const patch of patches) 
{
        edit.replace(document.uri, new Range(document.positionAt(patch.start), document.positionAt(patch.end)), patch.text)
      }
      nativeEditDebugSnapshot("transaction_application_before", file, { kind: "WorkspaceEdit", patches: patches.length, capturedVersion: version }, options.visibility)
      if (document.version !== version || !(await workspace.applyEdit(edit))) 
{
        return failed("stale_hash", "The document changed before the background transaction; no line edits were applied. Reread it.", await contentHash(document.getText()))
      }
      if (document.version === version) 
{
        return failed("application_failed", "The background transaction did not change the document model; no save was attempted.", await contentHash(document.getText()))
      }
      nativeEditDebugSnapshot("transaction_application_after", file, { kind: "WorkspaceEdit", documentVersion: document.version, dirty: document.isDirty }, options.visibility)
      if (document.getText() !== expected) 
{
        return failed("application_failed", "The background transaction changed the document unexpectedly or conflicted with a concurrent modification; no save was attempted.", await contentHash(document.getText()))
      }
      if (!options.save) 
{
        return failed("permission_denied", UNSAVED_REQUIRES_VISIBLE)
      }
      return await saveAndVerify(document, original, expected, patches)
    }
    const editor = await revealEditor(document, options.visibility)
    const version = document.version
    const original = document.getText()
    const patches = await planLineEdits(original, request, document.eol === EndOfLine.CRLF ? "\r\n" : "\n")
    const expected = patchedText(original, patches)
    if (original === expected)
    {
      const hash = await contentHash(original)
      return {
        ok: false,
        contentHash: hash,
        contentSource: document.isDirty ? "buffer" : "disk",
        persisted: !document.isDirty,
        sourceVersion: "unchanged",
        message: "No mutation was performed because edit_lines would leave the file content unchanged.",
        error: lineEditFailure("no_mutation", "No mutation was performed because edit_lines would leave the file content unchanged.", hash, { source_version: "unchanged", mutation_occurred: false })
      }
    }
    const notApplied = await applyTransaction(editor, document, version, original, patches)
    if (notApplied) return notApplied
    if (document.getText() !== expected) 
{
      return failed("application_failed", "The document changed immediately after the transaction; nothing was saved. Reread it; do not retry automatically.", await contentHash(document.getText()))
    }
    if (!options.save) 
{
      const message = "Applied as one undoable editor transaction and left unsaved for review. The file on disk is unchanged, so a build from disk does not include this edit."
      const finalHash = await contentHash(expected)
      return {
        ok: true,
        contentHash: finalHash,
        contentSource: "buffer",
        persisted: false,
        postSave: "applied_exactly",
        requestedEdits: "verified",
        previousHash: await contentHash(original),
        intendedHash: finalHash,
        sourceVersion: "changed",
        previousSourceVersion: "superseded",
        refreshedRanges: refreshedRangesForEdit(original, expected, expected, patches),
        totalLines: sourceLineCount(expected),
        finalText: expected,
        message
      }
    }
    return await saveAndVerify(document, original, expected, patches)
  }
 catch (error) 
{
    if (error instanceof LineEditError) return { ok: false, message: error.message, error: error.detail }
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, message, error: lineEditFailure("application_failed", message) }
  }
 finally 
{
    nativeEditDebugSnapshot("final_tool_completion", file, {}, options.visibility)
    stopEventCapture()
  }
}

/**
 * The editor that shows the document, so its diagnostics are reported. Visible: a persistent tab that takes focus, in the
 * column of an editor already showing it. Background: an existing editor is used as it is; otherwise the document opens
 * as a preview tab without taking focus.
 */
export const revealEditor = async (document: TextDocument, visibility: EditorVisibility): Promise<TextEditor> => 
{
  nativeEditDebugSnapshot("editor_reveal_before", document.uri.fsPath, { visibility }, visibility)
  const shown = window.visibleTextEditors.find((editor) => editor.document.uri.toString() === document.uri.toString())
  if (visibility === "visible") 
{
    const editor = await window.showTextDocument(document, { preview: false, viewColumn: shown?.viewColumn })
    nativeEditDebugSnapshot("editor_reveal_after", document.uri.fsPath, { visibility, active: window.activeTextEditor?.document.uri.toString() }, visibility)
    return editor
  }
  if (shown) 
{
    nativeEditDebugSnapshot("editor_reveal_after", document.uri.fsPath, { visibility, reusedVisibleEditor: true }, visibility)
    return shown
  }
  const editor = await window.showTextDocument(document, {
    preview: true,
    preserveFocus: true
  })
  nativeEditDebugSnapshot("editor_reveal_after", document.uri.fsPath, { visibility, preserveFocus: true, active: window.activeTextEditor?.document.uri.toString() }, visibility)
  return editor
}

/**
 * Applies the patches in one undo transaction and returns undefined, or returns why it was not applied. The version
 * is compared synchronously just before the edit is issued, so a change made since the edit was prepared is never
 * overwritten; the caller must issue the edit without awaiting in between.
 * Patches reach this point planned bottom-to-top, so a range that changes the line count cannot move a range above it.
 */
const applyTransaction = async (editor: TextEditor, document: TextDocument, version: number, original: string, patches: LinePatch[]): Promise<ChatEditOutcome | undefined> => 
{
  nativeEditDebugSnapshot("transaction_application_before", document.uri.fsPath, { kind: "TextEditor.edit", patches: patches.length, capturedVersion: version })
  if (document.isClosed || document.version !== version) 
{
    return failed("stale_hash", "The document changed after the edit was prepared; no line edits were applied. Reread it.", await contentHash(document.getText()))
  }
  const applied = await editor.edit((builder) => 
{
    for (const patch of patches) builder.replace(new Range(document.positionAt(patch.start), document.positionAt(patch.end)), patch.text)
  }, { undoStopBefore: true, undoStopAfter: true })
  nativeEditDebugSnapshot("transaction_application_after", document.uri.fsPath, { kind: "TextEditor.edit", applied, documentVersion: document.version, dirty: document.isDirty })
  if (applied) return undefined
  if (document.getText() !== original) 
{
    return failed("stale_hash", "The document changed during the transaction; no line edits were applied. Reread it.", await contentHash(document.getText()))
  }
  return failed("application_failed", "VS Code refused the line-edit transaction; no line edits were applied.")
}

/** Saves only this document, then reconciles the coherent saved editor/disk snapshot against the intended text. */
const saveAndVerify = async (
  document: TextDocument,
  original: string,
  expected: string,
  patches: readonly LinePatch[]
): Promise<ChatEditOutcome> => 
{
  nativeEditDebugSnapshot("document_save_before", document.uri.fsPath, { dirty: document.isDirty, version: document.version })
  const saveProblem = async (reason: string): Promise<ChatEditOutcome> => 
{
    const hash = await contentHash(document.getText())
    const message = `The line edits are applied in the editor buffer but are not confirmed on disk: ${reason} Reread the file before editing again.`
    return {
      ok: false,
      message,
      error: lineEditFailure("save_failed", message, hash),
      postSave: "unresolved",
      requestedEdits: "unresolved",
      previousHash: await contentHash(original),
      intendedHash: await contentHash(expected),
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      refreshedRanges: refreshedRangesForEdit(original, expected, document.getText(), patches),
      totalLines: sourceLineCount(document.getText()),
      finalText: document.getText(),
      persisted: false
    }
  }
  try 
{
    const saved = await document.save()
    nativeEditDebugSnapshot("document_save_after", document.uri.fsPath, { saved, dirty: document.isDirty, version: document.version })
    if (!saved || document.isDirty) return await saveProblem("VS Code did not save the document.")
  }
 catch (error) 
{
    return await saveProblem(error instanceof Error ? error.message : String(error))
  }
  let bytes: Uint8Array
  try 
{
    bytes = await workspace.fs.readFile(document.uri)
    nativeEditDebugSnapshot("post_save_verification_before", document.uri.fsPath, { bytesRead: true })
  }
 catch (error) 
{
    return await saveProblem(`the saved file could not be read back (${error instanceof Error ? error.message : String(error)}).`)
  }
  const persisted = decodePersisted(bytes)
  const contentSource: ContentSource = persisted === undefined ? "buffer" : "disk"
  const text = persisted ?? document.getText()
  if (persisted !== undefined && persisted !== document.getText()) 
{
    const hash = await contentHash(document.getText())
    const message = "The requested edit was saved, but the editor buffer and disk snapshot differ. The final state is unresolved; reread the file before editing again."
    return {
      ok: false,
      message,
      error: lineEditFailure("application_failed", message, hash),
      postSave: "unresolved",
      requestedEdits: "unresolved",
      previousHash: await contentHash(original),
      intendedHash: await contentHash(expected),
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      refreshedRanges: refreshedRangesForEdit(original, expected, document.getText(), patches),
      totalLines: sourceLineCount(document.getText()),
      finalText: document.getText(),
      persisted: false
    }
  }
  const reconciliation = reconcileLineEdits(original, expected, text, patches)
  const mutations = verifyLineEdits(original, expected, text, patches)
  const finalHash = await contentHash(text)
  const intendedHash = await contentHash(expected)
  const previousHash = await contentHash(original)
  const ranges = refreshedRangesForEdit(original, expected, text, patches)
  const totalLines = sourceLineCount(text)
  nativeEditDebugSnapshot("post_save_verification_after", document.uri.fsPath, {
    reconciliation: reconciliation.reconciliation,
    requestedEdits: reconciliation.requestedEdits,
    mutations,
    diskTextMatchesEditor: persisted === document.getText()
  })
  if (reconciliation.reconciliation === "conflicted") 
{
    const message = "The save completed and the final snapshot is identified, but one or more requested mutations were removed, contradicted or replaced. Inspect the affected ranges before another edit."
    return {
      ok: false,
      message,
      error: lineEditFailure("application_failed", message, finalHash),
      contentHash: finalHash,
      contentSource,
      persisted: true,
      postSave: reconciliation.reconciliation,
      requestedEdits: reconciliation.requestedEdits,
      previousHash,
      intendedHash,
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      refreshedRanges: ranges,
      mutations,
      transformationNotice: "Save-time processing produced a conflicting final state.",
      totalLines,
      finalText: text
    }
  }
  if (reconciliation.reconciliation === "partially_applied") 
{
    const message = "The save completed, but only some requested mutations are verified in the final saved snapshot. Inspect the affected ranges before making another edit."
    return {
      ok: false,
      message,
      error: lineEditFailure("application_failed", message, finalHash),
      contentHash: finalHash,
      contentSource,
      persisted: true,
      postSave: reconciliation.reconciliation,
      requestedEdits: reconciliation.requestedEdits,
      previousHash,
      intendedHash,
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      refreshedRanges: ranges,
      mutations,
      transformationNotice: "Only a portion of the requested mutations survived save-time processing.",
      totalLines,
      finalText: text
    }
  }
  if (reconciliation.reconciliation === "unresolved") 
{
    const message = "The save completed, but the requested mutations cannot be conclusively verified. Inspect the affected ranges if this edit depends on exact bytes."
    return {
      ok: false,
      message,
      error: lineEditFailure("application_failed", message, finalHash),
      contentHash: finalHash,
      contentSource,
      persisted: true,
      postSave: "unresolved",
      requestedEdits: "unresolved",
      previousHash,
      intendedHash,
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      refreshedRanges: ranges,
      mutations,
      totalLines,
      finalText: text
    }
  }
  const transformed = reconciliation.reconciliation === "applied_and_transformed"
  const message = transformed
    ? "Applied as one undoable editor transaction and saved. Save-time formatting or code actions transformed bytes, but every requested mutation was verified in the final saved snapshot."
    : contentSource === "disk"
      ? "Applied as one undoable editor transaction and saved; the saved file was read back and matches."
      : "Applied as one undoable editor transaction and saved. The file's encoding could not be read back, so the save was checked by the editor only."
  return {
    ok: true,
    contentHash: finalHash,
    contentSource,
    persisted: true,
    postSave: reconciliation.reconciliation,
    requestedEdits: reconciliation.requestedEdits,
    previousHash,
    intendedHash,
    sourceVersion: "changed",
    previousSourceVersion: "superseded",
    refreshedRanges: ranges,
    transformationNotice: transformed ? "Save-time formatting or code actions changed the saved content." : undefined,
    totalLines,
    finalText: text,
    message
  }
}
