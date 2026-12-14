import * as fs from "fs"
import * as path from "path"
import * as vscode from "vscode"

import { EXTENSION_CONTEXT_NAME } from "../../common/constants"
import { logger } from "../../common/logger"
import { ChatCompletionMessage, MoriartyProvider } from "../../common/types"
import { GenerationRun, GenerationTracker } from "../generations"
import { isCancelled, resolveInferenceProvider } from "../inference"
import { Base } from "../providers/base"
import { describeProviderErrorPlain, isAbortError } from "../providers/errors"
import { currentAccessHostKey } from "../tools/access-host"
import { authorizedRootOf, normalizeAuthorizedRoots } from "../tools/authorized-paths"
import { contentHash, ContentSource, EditReconciliation, LineEditFailure, lineEditFailure, LineEditRequest, MutationVerification, RefreshedRange, RequestedEditVerification } from "../tools/line-edit"
import { claimWrites, WriteOperation } from "../tools/operation-authorization"
import { staleHashGuidance } from "../tools/response-guidance"
import { linesOf } from "../tools/view"
import { uiFrameworkPipeline } from "../ui-framework/pipeline-hub"

import { DiffLayout, layoutDiff, locateSnippet } from "./diff"
import { applyDocumentLineEdits, EditorVisibility, nativeEditDebugSnapshot, revealEditor } from "./line-edit"
import {
  buildEditMessages,
  clampContext,
  EDIT_CONTEXT_LINES,
  finalizeEdit,
  matchIndentation,
  previewEdit
} from "./prompt"
import {
  diffLineDecoration,
  DiffRegion,
  diffWordDecoration,
  lineRange,
  spanRange
} from "./region"
import {
  appendTests,
  buildTestMessages,
  declaredDependencies,
  isTestFile,
  testFilePath,
  testFrameworkFor
} from "./tests"

export interface InlineEditArgs {
  uri?: vscode.Uri | string
  range?: vscode.Range
  instruction?: string
  /** Preset commands (refactor, add types) need something to work on. */
  requireSelection?: boolean
}

/** What the CodeLens needs to know about the edit in a document. */
export type { Hunk } from "./region"

/** Whether the chat's edits go straight into files or wait for review. */
export type ChatEditMode = "apply" | "review"

/** What became of a chat edit; `pending` while it waits for review. */
export interface ChatEditOutcome {
  ok: boolean
  error?: LineEditFailure
  contentHash?: string
  /** Where `contentHash` was read back from: the saved file, or the buffer when the file's bytes could not be compared or the edit was left unsaved. */
  contentSource?: ContentSource
  /** Whether the edit is saved to disk. `false` when it was left unsaved for review on purpose. */
  persisted?: boolean
  message: string
  pending?: boolean
  postSave?: EditReconciliation
  requestedEdits?: RequestedEditVerification
  previousHash?: string
  intendedHash?: string
  sourceVersion?: "changed" | "unchanged"
  previousSourceVersion?: "superseded"
  refreshedRanges?: RefreshedRange[]
  mutations?: MutationVerification[]
  transformationNotice?: string
  totalLines?: number
  finalText?: string
  createStatus?: "created" | "created_and_transformed" | "replaced" | "replaced_and_transformed" | "replaced_noop" | "already_exists" | "conflicted" | "unresolved"
  operationId?: string
}

/** Both native editing tools use the existing chat edit command. */
export type FileEditProposal = { file: string; lineEdits: LineEditRequest; save?: boolean; visibility?: EditorVisibility } | FileTextEditProposal

export interface FileTextEditProposal {
  file: string
  startLine: number
  endLine: number
  original: string
  text: string
  visibility?: EditorVisibility
}

/** With a folder open, a chat edit stays inside it. */
/**
 * Whole lines taken out, line break and all: the next line's start when
 * there is one, else from the end of the line before, so no blank line is
 * left where they were.
 */
const removedLines = (document: vscode.TextDocument, lines: vscode.Range): vscode.Range => 
{
  if (lines.end.line + 1 < document.lineCount) return new vscode.Range(lines.start.line, 0, lines.end.line + 1, 0)
  if (lines.start.line > 0) 
{
    return new vscode.Range(lines.start.line - 1, document.lineAt(lines.start.line - 1).range.end.character, lines.end.line, lines.end.character)
  }
  return lines
}

/** The folders `moriarty.chatToolsAllowedPaths` grants. The setting is machine scope, so only the user's own settings can hold it; nothing reads it per folder. */
const allowedChatPaths = (): string[] =>
  normalizeAuthorizedRoots(vscode.workspace.getConfiguration("moriarty").get<string[]>("chatToolsAllowedPaths", []))

/** Whether `moriarty.chatToolsAllowedPaths` grants this path right now; read on each use, as the edit service does. */
export const preauthorizedNow = (absolute: string): boolean =>
  authorizedRootOf(path.resolve(absolute), allowedChatPaths()) !== undefined

/** With a folder open, a chat edit stays inside it, or inside a folder the setting granted. */
const outsideWorkspace = (uri: vscode.Uri) => 
{
  if (!vscode.workspace.workspaceFolders?.length) return false
  if (vscode.workspace.getWorkspaceFolder(uri)) return false
  if (uri.scheme === "file" && authorizedRootOf(uri.fsPath, allowedChatPaths())) return false
  return true
}

/**
 * Whether a write outside the workspace is the one this call was approved to make. Only the native
 * tool dispatcher holds such an approval, and it covers this file, this operation and this host alone;
 * review mode never writes outside, as before.
 */
const approvedOutsideWrite = (write: unknown, mode: ChatEditMode, operation: WriteOperation, file: string): boolean =>
  mode === "apply" && claimWrites(write, [{ operation, absolute: file }], currentAccessHostKey())

export interface PendingEditInfo {
  line: number
  streaming: boolean
  /** First line of each hunk, in order. */
  hunks: number[]
}

/** One request to the model whose answer streams into a region. */
interface Generation {
  region: DiffRegion
  messages: ChatCompletionMessage[]
  /** The region's proposed text for what the model has said so far. */
  preview: (reply: string) => string
  /** The region's proposed text for the complete reply. */
  finalize: (reply: string) => string
  /** For the log and the messages: "edit" or "tests". */
  what: string
  /** The log line describing the request. */
  describe: string
}

const mac = process.platform === "darwin"
const REVIEW_HINT = mac
  ? "Moriarty: review the edit — ⌘⇧↩ accepts, ⌘⇧⌫ rejects"
  : "Moriarty: review the edit — Ctrl+Shift+Enter accepts, Ctrl+Shift+Backspace rejects"

/**
 * Rewrites a region of the active editor to an instruction, as a diff the
 * user accepts or rejects.
 *
 * The model's reply streams into the document as it arrives, laid out as
 * a merged diff: lines the rewrite drops stay visible and turn red, lines
 * it adds appear green. When the stream ends the diff waits for a verdict.
 * Accepting deletes the red lines, rejecting deletes the green ones; either
 * way the whole thing is one undo step. Only one edit exists at a time.
 */
export class InlineEditService extends Base 
{
  private _run?: GenerationRun
  private _pending?: DiffRegion
  private _createInvocations = new Map<string, ChatEditOutcome>()
  private readonly _emitter = new vscode.EventEmitter<void>()
  public readonly onDidChangePending = this._emitter.event

  private readonly _removedDecoration = diffLineDecoration("-")
  private readonly _addedDecoration = diffLineDecoration("+")
  private readonly _removedWords = diffWordDecoration("-")
  private readonly _addedWords = diffWordDecoration("+")

  constructor(
    context: vscode.ExtensionContext,
    private readonly _generations: GenerationTracker
  ) 
{
    super(context)
    context.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((event) => this.onChange(event)),
      vscode.workspace.onDidCloseTextDocument((document) => 
{
        if (this._pending?.document === document) this.clearPending()
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.decorate())
    )
  }

  public get running() 
{
    return this._run !== undefined
  }

  public dispose() 
{
    super.dispose()
    this._emitter.dispose()
    this._removedDecoration.dispose()
    this._addedDecoration.dispose()
    this._removedWords.dispose()
    this._addedWords.dispose()
  }

  /** The edit waiting in `document`, if any; drives the CodeLens. */
  public pendingFor(document: vscode.TextDocument): PendingEditInfo | undefined 
{
    const pending = this._pending
    if (!pending || pending.document !== document) return undefined
    return {
      line: pending.range.start.line,
      streaming: this.running,
      hunks: pending.hunks.map((hunk) => hunk.line)
    }
  }

  /** The command's entry point: resolve the editor and range, ask, run. */
  public async run(args?: InlineEditArgs) 
{
    if (this.running) 
{
      vscode.window.showInformationMessage(
        "Moriarty is already editing; stop it first (Ctrl+Shift+/)."
      )
      return
    }
    const provider = await this.requireProvider()
    if (!provider) return

    // A pending diff is refined: the instruction applies to the proposal.
    const pending = this._pending
    if (pending) 
{
      const editor = await this.editorFor(pending.document)
      const instruction =
        args?.instruction?.trim() ||
        (await this.askInstruction(editor, pending.range, true))
      if (!instruction) return
      await this.edit(editor, pending, instruction, provider)
      return
    }

    const editor = await this.resolveEditor(args?.uri)
    if (!editor) 
{
      vscode.window.showInformationMessage("Open a file to edit with Moriarty.")
      return
    }

    if (args?.requireSelection && !args.range && editor.selection.isEmpty) 
{
      vscode.window.showInformationMessage("Select the code to edit first.")
      return
    }

    const range = this.wholeLines(editor.document, args?.range ?? editor.selection)
    const instruction =
      args?.instruction?.trim() || (await this.askInstruction(editor, range))
    if (!instruction) return

    await this.edit(editor, new DiffRegion(editor, range), instruction, provider)
  }

  /**
   * Put a piece of code from the chat into the active editor for review.
   * A selection is replaced. Without one the snippet is matched against the
   * file and shown over the stretch it rewrites; a snippet that matches
   * nothing is inserted at the cursor.
   */
  public async propose(code: string) 
{
    if (this.running || this._pending) 
{
      vscode.window.showInformationMessage(
        "Moriarty has an edit in progress. Accept or reject it first."
      )
      return
    }
    const editor = vscode.window.activeTextEditor
    if (!editor) 
{
      vscode.window.showInformationMessage("Open a file to apply the code to.")
      return
    }
    const document = editor.document
    const snippet = code.replace(/\s+$/, "")
    if (!snippet.trim()) return

    let range: vscode.Range
    let text: string
    let how: string
    if (!editor.selection.isEmpty) 
{
      range = this.wholeLines(document, editor.selection)
      text = matchIndentation(snippet, document.getText(range))
      how = "over the selection"
    }
 else 
{
      const found = locateSnippet(
        document.getText().split("\n"),
        snippet.split("\n")
      )
      if (found) 
{
        range = new vscode.Range(
          found.start,
          0,
          found.end,
          document.lineAt(found.end).range.end.character
        )
        text = matchIndentation(snippet, document.getText(range))
        how = `over lines ${found.start + 1}-${found.end + 1}`
      }
 else 
{
        const line = editor.selection.active.line
        range = new vscode.Range(line, 0, line, 0)
        text = snippet + "\n"
        how = `at line ${line + 1}`
      }
    }

    const region = new DiffRegion(editor, range)
    const layout = layoutDiff(document.getText(range), text)
    if (!layout.removed.length && !layout.added.length) 
{
      vscode.window.setStatusBarMessage("Moriarty: the file already has that code", 4000)
      return
    }
    this._pending = region
    await region.render(layout)
    editor.revealRange(region.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
    this.present()
    logger.info(`Applied chat code ${how} in ${vscode.workspace.asRelativePath(document.uri)}`)
  }

  /**
   * A chat tool's search-and-replace. `apply` writes it into the file and
   * saves, leaving the file open behind the chat so the change is visible
   * and Ctrl+Z undoes it; `review` shows it as a pending diff to accept or
   * reject, and nothing changes until the user decides. Resolves to what
   * the model is told, since it cannot see the editor.
   */
  public async chatEdit(
    proposal: FileEditProposal,
    mode: ChatEditMode = "apply",
    write?: unknown
  ): Promise<ChatEditOutcome> 
{
    const pending = this._pending
    const uri = vscode.Uri.file(proposal.file)
    const relative = vscode.workspace.asRelativePath(uri)
    // The tools keep to the workspace themselves; the command that reaches
    // this can be run by anything, so it holds the line too. Outside the
    // workspace only the write the native tool was approved for gets through.
    if (outsideWorkspace(uri) && !approvedOutsideWrite(write, mode, "edit", proposal.file)) 
{
      return { ok: false, message: `Not changed: ${relative} is outside the workspace.`, error: lineEditFailure("permission_denied", "The document is outside the workspace.") }
    }
    if (this.running || (pending && (mode === "review" || pending.document.uri.fsPath === proposal.file))) 
{
      const where = pending ? ` in ${vscode.workspace.asRelativePath(pending.document.uri)}` : ""
      return {
        ok: false,
        message: `Not changed: an edit${where} is waiting for the user's review. Tell the user to accept or reject it, then ask again.`
      }
    }
    if ("lineEdits" in proposal) 
{
      if (mode !== "apply") return { ok: false, message: "Line edits require approval before application.", error: lineEditFailure("permission_denied", "Line edits require approval before application.") }
      const visibility = proposal.visibility ?? vscode.workspace.getConfiguration("moriarty").get<EditorVisibility>("chatToolsEditorVisibility", "background")
      return applyDocumentLineEdits(proposal.file, proposal.lineEdits, { save: proposal.save !== false, visibility })
    }
    if (mode === "review" && vscode.workspace.getConfiguration("moriarty").get<EditorVisibility>("chatToolsEditorVisibility", "background") === "background") 
{
      return {
        ok: false,
        pending: false,
        message: "Review mode is incompatible with background editor visibility. No file was opened or changed.",
        error: lineEditFailure("permission_denied", "Review mode requires moriarty.chatToolsEditorVisibility to be visible.")
      }
    }
    const document = await vscode.workspace.openTextDocument(uri)
    const last = document.lineAt(Math.min(proposal.endLine, document.lineCount - 1))
    const range = new vscode.Range(proposal.startLine, 0, proposal.endLine, last.range.end.character)
    const current = document.getText(range).replace(/\r\n/g, "\n")
    if (proposal.endLine >= document.lineCount || current !== proposal.original) 
{
      return {
        ok: false,
        message: `Not changed: the file changed while you were working. ${staleHashGuidance()}`
      }
    }
    const lines =
      proposal.startLine === proposal.endLine
        ? `line ${proposal.startLine + 1}`
        : `lines ${proposal.startLine + 1}-${proposal.endLine + 1}`

    if (mode === "apply") 
{
      const editVisibility = "visibility" in proposal
        ? proposal.visibility ?? vscode.workspace.getConfiguration("moriarty").get<EditorVisibility>("chatToolsEditorVisibility", "background")
        : vscode.workspace.getConfiguration("moriarty").get<EditorVisibility>("chatToolsEditorVisibility", "background")
      const edit = new vscode.WorkspaceEdit()
      edit.replace(uri, proposal.text === "" ? removedLines(document, range) : range, proposal.text)
      if (!(await vscode.workspace.applyEdit(edit))) 
{
        return { ok: false, message: `Not changed: the editor refused the edit to ${relative}.` }
      }
      const saved = await document.save()
      const shown = vscode.window.visibleTextEditors.some((entry) => entry.document.uri.toString() === document.uri.toString())
      const editor = editVisibility === "visible"
        ? await revealEditor(document, "visible")
        : shown
          ? vscode.window.visibleTextEditors.find((entry) => entry.document.uri.toString() === document.uri.toString())!
          : undefined
      // Lines taken out from the end leave fewer lines than the edit started at.
      const lastLine = document.lineCount - 1
      const start = Math.min(proposal.startLine, lastLine)
      const end = Math.min(lastLine, Math.max(start, proposal.startLine + proposal.text.split("\n").length - 1))
      editor?.revealRange(new vscode.Range(start, 0, end, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport)
      logger.info(`Chat edited ${relative}:${proposal.startLine + 1}${saved ? "" : " (not saved)"}`)
      return {
        ok: true,
        message: saved
          ? `Applied and saved: ${relative} ${lines} changed.`
          : `Applied: ${relative} ${lines} changed in the editor, but the file could not be saved; commands and git will still see the old file.`
      }
    }

    const reviewVisibility = vscode.workspace.getConfiguration("moriarty").get<EditorVisibility>("chatToolsEditorVisibility", "background")
    const editor = await revealEditor(document, reviewVisibility)
    const region = new DiffRegion(editor, range)
    this._pending = region
    await region.render(layoutDiff(current, proposal.text))
    editor.revealRange(region.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
    this.present()
    logger.info(`Chat proposed an edit to ${relative}:${proposal.startLine + 1}`)
    return {
      ok: true,
      pending: true,
      message:
        `Proposed: the change to ${relative} ${lines} is shown in the editor for the user to accept or reject. ` +
        "It is not applied yet. Tell the user in a sentence what you changed."
    }
  }

  /**
   * A chat tool's new file. `apply` creates it (folders included) through a
   * workspace edit and leaves it open behind the chat; `review` opens it
   * unsaved at its path with the content as a pending diff, so accepting
   * and saving puts it there and rejecting leaves nothing behind.
   */
  public async chatCreate(
    file: string,
    content: string,
    mode: ChatEditMode = "apply",
    write?: unknown,
    invocationId?: string
  ): Promise<ChatEditOutcome> 
{
    const visibility = vscode.workspace.getConfiguration("moriarty").get<EditorVisibility>("chatToolsEditorVisibility", "background")
    nativeEditDebugSnapshot("native_create_enter", file, { mode, existing: fs.existsSync(file), length: content.length }, visibility)
    if (mode === "review" && visibility === "background") 
{
      return {
        ok: false,
        pending: false,
        message: "Review mode is incompatible with background editor visibility. No file was opened or changed. Use visible visibility for review operations.",
        error: lineEditFailure("permission_denied", "Review mode requires moriarty.chatToolsEditorVisibility to be visible.")
      }
    }
    if (invocationId) 
{
      const prior = this._createInvocations.get(invocationId)
      if (prior) return prior
    }
    const target = vscode.Uri.file(file)
    const relative = vscode.workspace.asRelativePath(target)
    if (outsideWorkspace(target) && !approvedOutsideWrite(write, mode, "create", file)) 
{
      return { ok: false, message: `Not created: ${relative} is outside the workspace.` }
    }
    if (fs.existsSync(file)) 
{
      if (fs.statSync(file).isDirectory()) 
{
        return { ok: false, message: `Not created: ${relative} is a directory.` }
      }
      nativeEditDebugSnapshot("create_existing_acquisition_before", file, { mode }, visibility)
      const document = await vscode.workspace.openTextDocument(target)
      nativeEditDebugSnapshot("create_existing_acquisition_after", file, { mode, documentVersion: document.version, dirty: document.isDirty }, visibility)
      const before = document.getText()
      if (before === content) 
{
        nativeEditDebugSnapshot("create_existing_noop", file, { mode }, visibility)
        const hash = await contentHash(before)
        return {
          ok: true,
          message: "File was not created. Existing file contents have been replaced instead.",
          contentHash: hash,
          contentSource: "buffer",
          persisted: !document.isDirty,
          postSave: "applied_exactly",
          requestedEdits: "verified",
          intendedHash: hash,
          sourceVersion: "unchanged",
          previousSourceVersion: "superseded",
          finalText: before,
          totalLines: linesOf(before).length,
          createStatus: "replaced_noop",
          operationId: invocationId
        }
      }
      nativeEditDebugSnapshot("create_existing_replacement_editor_reveal_before", file, { mode, visibility }, visibility)
      const replaced = await this.chatEdit({
        file,
        startLine: 0,
        endLine: Math.max(0, document.lineCount - 1),
        original: before,
        text: content,
        visibility
      }, mode, write)
      nativeEditDebugSnapshot("create_existing_replacement_after", file, { mode, outcomeOk: replaced.ok, postSave: replaced.postSave, createStatus: replaced.createStatus }, visibility)
      if (!replaced.ok) return replaced
      if (mode === "apply") 
{
        const savedDocument = await vscode.workspace.openTextDocument(target)
        const finalText = savedDocument.getText()
        let persistedText = finalText
        try 
{
          persistedText = fs.readFileSync(file, "utf8").replace(/^\ufeff/, "")
        }
 catch 
{
          persistedText = finalText
        }
        const transformed = persistedText !== content
        const persisted = !savedDocument.isDirty
        return {
          ...replaced,
          message: "File was not created. Existing file contents have been replaced instead.",
          contentHash: await contentHash(persistedText),
          contentSource: "disk",
          intendedHash: await contentHash(content),
          requestedEdits: "verified",
          sourceVersion: "changed",
          previousSourceVersion: "superseded",
          finalText: persistedText,
          totalLines: linesOf(persistedText).length,
          postSave: persisted ? (transformed ? "applied_and_transformed" : "applied_exactly") : "unresolved",
          persisted,
          createStatus: transformed ? "replaced_and_transformed" : "replaced",
          operationId: invocationId
        }
      }
      return {
        ...replaced,
        message: "File was not created. Existing file contents have been replaced instead.",
        createStatus: "replaced",
        operationId: invocationId
      }
    }
    if (this.running || (this._pending && mode === "review")) 
{
      return {
        ok: false,
        message: "Not created: an edit is waiting for the user's review. Tell the user to accept or reject it, then ask again."
      }
    }

    if (mode === "apply") 
{
      nativeEditDebugSnapshot("create_initial_creation_before", file, {}, visibility)
      if (visibility === "background") 
{
        const edit = new vscode.WorkspaceEdit()
        edit.createFile(target, { ignoreIfExists: false, contents: Buffer.from(content, "utf8") })
        nativeEditDebugSnapshot("create_initial_creation_before", file, { kind: "WorkspaceEdit", contentLength: content.length, atomicContent: true }, visibility)
        if (!(await vscode.workspace.applyEdit(edit))) 
{
          const outcome: ChatEditOutcome = {
            ok: false,
            message: `Not created: the editor refused to create ${relative}.`,
            createStatus: fs.existsSync(file) ? "already_exists" : "unresolved"
          }
          if (invocationId) this._createInvocations.set(invocationId, outcome)
          return outcome
        }
        const document = await vscode.workspace.openTextDocument(target)
        if (document.getText() !== content) 
{
          return { ok: false, message: "Not created: the created document did not match the requested content.", error: lineEditFailure("application_failed", "The created file content could not be verified."), createStatus: "unresolved", operationId: invocationId }
        }
        const saved = await document.save()
        if (!saved || document.isDirty) 
{
          const outcome: ChatEditOutcome = {
            ok: false,
            message: "Created the editor document but VS Code did not confirm the save.",
            error: lineEditFailure("save_failed", "Creation reached the editor but save could not be confirmed."),
            createStatus: "unresolved",
            operationId: invocationId
          }
          if (invocationId) this._createInvocations.set(invocationId, outcome)
          return outcome
        }
        let persistedText: string | undefined
        try 
{
          persistedText = fs.readFileSync(file, "utf8").replace(/^\ufeff/, "")
        }
 catch 
{
          persistedText = undefined
        }
        if (persistedText === undefined) 
{
          const outcome: ChatEditOutcome = {
            ok: false,
            message: "Creation was applied, but the saved file could not be read back for verification.",
            error: lineEditFailure("save_failed", "The created file could not be read back."),
            createStatus: "unresolved",
            operationId: invocationId
          }
          if (invocationId) this._createInvocations.set(invocationId, outcome)
          return outcome
        }
        const finalHash = await contentHash(persistedText)
        const requestedHash = await contentHash(content)
        const transformed = persistedText !== content
        const outcome: ChatEditOutcome = {
          ok: true,
          message: transformed
            ? `Created and saved ${relative}; save-time actions transformed the final file. The document was not revealed, so no fresh diagnostics were obtained.`
            : `Created and saved ${relative}. The document was not revealed, so no fresh diagnostics were obtained.`,
          contentHash: finalHash,
          contentSource: "disk",
          persisted: true,
          postSave: transformed ? "applied_and_transformed" : "applied_exactly",
          requestedEdits: "verified",
          intendedHash: requestedHash,
          sourceVersion: "changed",
          previousSourceVersion: "superseded",
          transformationNotice: transformed ? "Save-time formatting or code actions transformed the created file." : undefined,
          finalText: persistedText,
          totalLines: linesOf(persistedText).length,
          createStatus: transformed ? "created_and_transformed" : "created",
          operationId: invocationId
        }
        nativeEditDebugSnapshot("create_final_verification", file, { ok: true, postSave: outcome.postSave, createStatus: outcome.createStatus, persisted: outcome.persisted, targetVisible: false }, visibility)
        if (invocationId) this._createInvocations.set(invocationId, outcome)
        return outcome
      }
      const edit = new vscode.WorkspaceEdit()
      edit.createFile(target, { ignoreIfExists: false, contents: Buffer.alloc(0) })
      if (!(await vscode.workspace.applyEdit(edit))) 
{
        const outcome: ChatEditOutcome = {
          ok: false,
          message: `Not created: the editor refused to create ${relative}.`,
          createStatus: fs.existsSync(file) ? "already_exists" : "unresolved"
        }
        if (invocationId) this._createInvocations.set(invocationId, outcome)
        return outcome
      }
      const document = await vscode.workspace.openTextDocument(target)
      nativeEditDebugSnapshot("create_initial_creation_after", file, { documentOpened: true, documentVersion: document.version }, visibility)
      const requestedHash = await contentHash(content)
      nativeEditDebugSnapshot("create_editor_reveal_before", file, {}, visibility)
      const editor = await revealEditor(document, visibility)
      nativeEditDebugSnapshot("create_editor_reveal_after", file, { preview: false, preserveFocus: true, activeEditor: vscode.window.activeTextEditor?.document.uri.toString() }, visibility)
      const inserted = await editor.edit((builder) =>
        builder.replace(new vscode.Range(0, 0, document.lineCount, 0), content),
        { undoStopBefore: true, undoStopAfter: true }
      )
      nativeEditDebugSnapshot("create_transaction_after", file, { inserted, documentVersion: document.version, dirty: document.isDirty }, visibility)
      if (!inserted) 
{
        const outcome: ChatEditOutcome = {
          ok: false,
          message: "Not created: the editor refused to apply the initial file content.",
          error: lineEditFailure("application_failed", "The created file content could not be applied in the editor."),
          intendedHash: requestedHash,
          createStatus: "unresolved",
          operationId: invocationId
        }
        if (invocationId) this._createInvocations.set(invocationId, outcome)
        return outcome
      }
      let saved = false
      try 
{
        nativeEditDebugSnapshot("create_save_before", file, { dirty: document.isDirty, version: document.version }, visibility)
        saved = await document.save()
        nativeEditDebugSnapshot("create_save_after", file, { saved, dirty: document.isDirty, version: document.version }, visibility)
      }
 catch (error) 
{
        const outcome: ChatEditOutcome = {
          ok: false,
          message: `Created the editor document but save could not be confirmed: ${error instanceof Error ? error.message : String(error)}. Reconcile this invocation before creating again.`,
          error: lineEditFailure("save_failed", "Creation reached the editor but save could not be confirmed."),
          contentHash: await contentHash(document.getText()),
          contentSource: "buffer",
          persisted: false,
          postSave: "unresolved",
          requestedEdits: "unresolved",
          previousHash: undefined,
          intendedHash: requestedHash,
          sourceVersion: "changed",
          previousSourceVersion: "superseded",
          finalText: document.getText(),
          totalLines: linesOf(document.getText()).length,
          createStatus: "unresolved",
          operationId: invocationId
        }
        if (invocationId) this._createInvocations.set(invocationId, outcome)
        return outcome
      }
      if (!saved || document.isDirty) 
{
        const outcome: ChatEditOutcome = {
          ok: false,
          message: "Created the editor document but VS Code did not confirm the save. Reconcile this invocation before creating again.",
          error: lineEditFailure("save_failed", "Creation reached the editor but save could not be confirmed."),
          contentHash: await contentHash(document.getText()),
          contentSource: "buffer",
          persisted: false,
          postSave: "unresolved",
          requestedEdits: "unresolved",
          intendedHash: requestedHash,
          sourceVersion: "changed",
          previousSourceVersion: "superseded",
          finalText: document.getText(),
          totalLines: linesOf(document.getText()).length,
          createStatus: "unresolved",
          operationId: invocationId
        }
        if (invocationId) this._createInvocations.set(invocationId, outcome)
        return outcome
      }
      let persistedText: string | undefined
      try 
{
        persistedText = fs.readFileSync(file, "utf8").replace(/^\ufeff/, "")
        nativeEditDebugSnapshot("create_post_save_verification", file, { persistedTextRead: true, diskMatchesEditor: persistedText === document.getText(), diskHash: await contentHash(persistedText) }, visibility)
      }
 catch 
{
        persistedText = undefined
        nativeEditDebugSnapshot("create_post_save_verification", file, { persistedTextRead: false }, visibility)
      }
      if (persistedText === undefined) 
{
        const outcome: ChatEditOutcome = {
          ok: false,
          message: "Creation was applied, but the saved file could not be read back for verification.",
          error: lineEditFailure("save_failed", "The created file could not be read back."),
          contentHash: await contentHash(document.getText()),
          contentSource: "buffer",
          persisted: false,
          postSave: "unresolved",
          requestedEdits: "unresolved",
          intendedHash: requestedHash,
          sourceVersion: "changed",
          previousSourceVersion: "superseded",
          finalText: document.getText(),
          totalLines: linesOf(document.getText()).length,
          createStatus: "unresolved",
          operationId: invocationId
        }
        if (invocationId) this._createInvocations.set(invocationId, outcome)
        return outcome
      }
      if (persistedText !== document.getText()) 
{
        const outcome: ChatEditOutcome = {
          ok: false,
          message: "Creation was applied, but the saved editor and disk snapshots differ.",
          error: lineEditFailure("application_failed", "The created file has inconsistent editor and disk snapshots."),
          contentHash: await contentHash(document.getText()),
          contentSource: "disk",
          persisted: false,
          postSave: "unresolved",
          requestedEdits: "unresolved",
          intendedHash: requestedHash,
          sourceVersion: "changed",
          previousSourceVersion: "superseded",
          finalText: document.getText(),
          totalLines: linesOf(document.getText()).length,
          createStatus: "unresolved",
          operationId: invocationId
        }
        if (invocationId) this._createInvocations.set(invocationId, outcome)
        return outcome
      }
      const finalHash = await contentHash(persistedText)
      const transformed = persistedText !== content
      const outcome: ChatEditOutcome = {
        ok: true,
        message: transformed ? `Created and saved ${relative}; save-time actions transformed the final file.` : `Created and saved ${relative}.`,
        contentHash: finalHash,
        contentSource: "disk",
        persisted: true,
        postSave: transformed ? "applied_and_transformed" : "applied_exactly",
        requestedEdits: "verified",
        intendedHash: requestedHash,
        sourceVersion: "changed",
        previousSourceVersion: "superseded",
        transformationNotice: transformed ? "Save-time formatting or code actions transformed the created file." : undefined,
        finalText: persistedText,
        totalLines: linesOf(persistedText).length,
        createStatus: transformed ? "created_and_transformed" : "created",
        operationId: invocationId
      }
      logger.info(`Chat created ${relative}`)
      nativeEditDebugSnapshot("create_final_verification", file, { ok: true, postSave: outcome.postSave, createStatus: outcome.createStatus, persisted: outcome.persisted }, visibility)
      if (invocationId) this._createInvocations.set(invocationId, outcome)
      return { ...outcome, message: transformed ? `Created and saved ${relative}; save-time actions transformed the final file.` : `Created and saved ${relative}.` }
    }

    nativeEditDebugSnapshot("create_review_acquisition_before", file, { mode }, visibility)
    const document = await vscode.workspace.openTextDocument(target.with({ scheme: "untitled" }))
    nativeEditDebugSnapshot("create_review_acquisition_after", file, { mode, untitled: document.isUntitled }, visibility)
    const editor = await revealEditor(document, visibility)
    nativeEditDebugSnapshot("create_review_editor_reveal_after", file, { preview: false, preserveFocus: true, activeEditor: vscode.window.activeTextEditor?.document.uri.toString() }, visibility)
    const region = new DiffRegion(editor, new vscode.Range(0, 0, 0, 0))
    this._pending = region
    await region.render(layoutDiff("", content.endsWith("\n") ? content : `${content}\n`))
    nativeEditDebugSnapshot("create_review_final_verification", file, { pending: true, unsaved: document.isDirty }, visibility)
    this.present()
    logger.info(`Chat proposed a new file ${relative}`)
    return {
      ok: true,
      pending: true,
      message:
        `Proposed: ${relative} is open, unsaved, for the user to accept and save or reject. ` +
        "It does not exist on disk yet. Tell the user in a sentence what the file is for."
    }
  }

  /**
   * Write tests for the selection (or the whole file) into the file's test
   * file, opened beside it. A test file that does not exist yet opens
   * untitled with its path, so nothing lands on disk until it is saved;
   * one that exists gets the new tests appended. Either way the tests
   * stream in as a diff to accept or reject, like an edit.
   */
  public async writeTests() 
{
    if (this.running || this._pending) 
{
      vscode.window.showInformationMessage(
        "Moriarty has an edit in progress. Accept or reject it first."
      )
      return
    }
    const provider = await this.requireProvider()
    if (!provider) return

    const source = vscode.window.activeTextEditor
    if (!source || source.document.uri.scheme !== "file") 
{
      vscode.window.showInformationMessage("Open a file to write tests for.")
      return
    }
    const document = source.document
    if (isTestFile(document.uri.fsPath)) 
{
      vscode.window.showInformationMessage(
        "This is a test file already. Open the code to test and try again."
      )
      return
    }

    const range = source.selection.isEmpty
      ? new vscode.Range(
          0,
          0,
          document.lineCount - 1,
          document.lineAt(document.lineCount - 1).range.end.character
        )
      : this.wholeLines(document, source.selection)
    const code = document.getText(range)
    if (!code.trim()) 
{
      vscode.window.showInformationMessage("There is no code to write tests for.")
      return
    }

    const target = vscode.Uri.file(testFilePath(document.uri.fsPath, document.languageId))
    const editor = await this.openTestFile(target, document.languageId, source)
    const testDocument = editor.document
    const last = testDocument.lineCount - 1
    const region = new DiffRegion(
      editor,
      new vscode.Range(last, 0, last, testDocument.lineAt(last).range.end.character)
    )
    const lastLine = testDocument.getText(region.range)
    const empty = !testDocument.getText().trim()
    const shape = (body: string) => appendTests(lastLine, empty, body)

    const messages = buildTestMessages({
      code,
      language: document.languageId,
      fileName: vscode.workspace.asRelativePath(document.uri),
      testFileName: vscode.workspace.asRelativePath(target),
      framework: testFrameworkFor(
        document.languageId,
        this.dependenciesNear(document.uri.fsPath)
      ),
      existing: empty ? undefined : testDocument.getText()
    })

    await this.generate(provider, {
      region,
      messages,
      preview: (reply) => shape(previewEdit(reply, "")),
      finalize: (reply) => 
{
        const body = finalizeEdit(reply, "")
        return body ? shape(body) + "\n" : lastLine
      },
      what: "tests",
      describe: JSON.stringify({
        file: vscode.workspace.asRelativePath(document.uri),
        lines: `${range.start.line + 1}-${range.end.line + 1}`,
        testFile: vscode.workspace.asRelativePath(target)
      })
    })
  }

  /** Keep the rewrite, or one hunk of it: delete the lines it replaced. */
  public accept(hunk?: number) 
{
    return this.resolve("accept", hunk)
  }

  /** Discard the rewrite, or one hunk of it: delete the lines it added. */
  public reject(hunk?: number) 
{
    return this.resolve("reject", hunk)
  }

  /* ------------------------------------------------------------------------ */

  private async resolve(verdict: "accept" | "reject", hunk?: number) 
{
    const pending = this._pending
    if (!pending || this.running) return
    const editor = await this.editorFor(pending.document)
    const ok = await pending.settle(editor, verdict, hunk)
    if (!ok) 
{
      this.clearPending()
      vscode.window.showWarningMessage(
        "Moriarty could not tidy up the edit; use Undo (Ctrl+Z) to revert it."
      )
      return
    }
    const what = pending.done ? "edit" : "hunk"
    if (pending.done) 
{
      this.clearPending()
      if (verdict === "reject") await this.closeIfEmptyUntitled(pending.document)
    }
 else 
{
      this.decorate()
      this._emitter.fire()
    }
    vscode.window.setStatusBarMessage(
      `Moriarty: ${what} ${verdict === "accept" ? "accepted" : "rejected"}`,
      3000
    )
    uiFrameworkPipeline.publish({
      source: "live",
      category: "edit.verdict",
      role: "lifecycle",
      lifecycle: verdict === "accept" ? "completed" : "cancelled",
      title: "Inline edit",
      description: `${what} ${verdict}`,
      payload: {
        file: pending.document.uri.fsPath,
        hunk,
        verdict,
        what
      }
    })
  }

  private async requireProvider(): Promise<MoriartyProvider | undefined> 
{
    const provider = this.getProvider()
    if (provider) return provider
    const choice = await vscode.window.showWarningMessage(
      "Moriarty has no chat provider configured.",
      "Manage providers"
    )
    if (choice) 
{
      await vscode.commands.executeCommand("moriarty.sidebar.focus")
      await vscode.commands.executeCommand("moriarty.manageProviders")
    }
    return undefined
  }

  private async editorFor(document: vscode.TextDocument) 
{
    const visible = vscode.window.visibleTextEditors.find(
      (editor) => editor.document === document
    )
    return visible ?? vscode.window.showTextDocument(document)
  }

  /**
   * The test file in an editor beside the source. An existing file opens
   * as itself; a new one opens untitled at that path, so saving it puts
   * it there and rejecting the tests leaves nothing behind.
   */
  private async openTestFile(
    target: vscode.Uri,
    languageId: string,
    source: vscode.TextEditor
  ): Promise<vscode.TextEditor> 
{
    const exists = fs.existsSync(target.fsPath)
    const uri = exists ? target : target.with({ scheme: "untitled" })
    const shown = vscode.window.visibleTextEditors.find(
      (editor) => editor.document.uri.toString() === uri.toString()
    )
    if (shown) return shown
    const document = await vscode.workspace.openTextDocument(uri)
    if (!exists && document.languageId !== languageId) 
{
      await vscode.languages.setTextDocumentLanguage(document, languageId)
    }
    // Beside means the group next to the active one, so make sure the
    // source is the active editor first.
    if (vscode.window.activeTextEditor !== source) 
{
      await vscode.window.showTextDocument(source.document, source.viewColumn)
    }
    return vscode.window.showTextDocument(document, {
      viewColumn: vscode.ViewColumn.Beside,
      preview: false
    })
  }

  /** The dependencies of the nearest package.json above a file. */
  private dependenciesNear(filePath: string): string[] 
{
    let dir = path.dirname(filePath)
    for (let depth = 0; depth < 12; depth++) 
{
      const candidate = path.join(dir, "package.json")
      if (fs.existsSync(candidate)) 
{
        try 
{
          return declaredDependencies(fs.readFileSync(candidate, "utf8"))
        }
 catch 
{
          return []
        }
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return []
  }

  /**
   * An untitled test file with nothing left in it is closed rather than
   * left behind asking to be saved.
   */
  private async closeIfEmptyUntitled(document: vscode.TextDocument) 
{
    if (!document.isUntitled || document.getText().trim()) return
    const editor = vscode.window.visibleTextEditors.find(
      (candidate) => candidate.document === document
    )
    if (!editor) return
    await vscode.window.showTextDocument(document, editor.viewColumn)
    await vscode.commands.executeCommand(
      "workbench.action.revertAndCloseActiveEditor"
    )
  }

  private async resolveEditor(
    uri?: vscode.Uri | string
  ): Promise<vscode.TextEditor | undefined> 
{
    const active = vscode.window.activeTextEditor
    if (!uri) return active
    const target = typeof uri === "string" ? vscode.Uri.parse(uri) : uri
    if (active && active.document.uri.toString() === target.toString()) 
{
      return active
    }
    const document = await vscode.workspace.openTextDocument(target)
    return vscode.window.showTextDocument(document)
  }

  /** The selection widened to full lines; an empty selection is its line. */
  private wholeLines(
    document: vscode.TextDocument,
    range: vscode.Range
  ): vscode.Range 
{
    let endLine = range.end.line
    if (endLine > range.start.line && range.end.character === 0) endLine--
    return new vscode.Range(
      range.start.line,
      0,
      endLine,
      document.lineAt(endLine).range.end.character
    )
  }

  private async askInstruction(
    editor: vscode.TextEditor,
    range: vscode.Range,
    refine = false
  ): Promise<string | undefined> 
{
    const lines = range.end.line - range.start.line + 1
    const what =
      lines === 1
        ? `line ${range.start.line + 1}`
        : `lines ${range.start.line + 1}-${range.end.line + 1}`
    const file = vscode.workspace.asRelativePath(editor.document.uri)
    const value = await vscode.window.showInputBox(
      refine
        ? {
            title: `Moriarty: refine the edit in ${file}`,
            prompt:
              "Describe how to change the proposed code. Enter to preview, Escape to keep it as is.",
            placeHolder: "e.g. shorter, keep the original names, add a comment",
            ignoreFocusOut: true
          }
        : {
            title: `Moriarty: edit ${what} of ${file}`,
            prompt: "Describe the change. Enter to preview it, Escape to cancel.",
            placeHolder:
              "e.g. add error handling, convert to async/await, rename x to count",
            ignoreFocusOut: true
          }
    )
    return value?.trim() || undefined
  }

  /**
   * Rewrite `region` to an instruction. A fresh region edits the
   * selection; a pending one edits its proposal, and the diff keeps
   * showing against what was there before.
   */
  private async edit(
    editor: vscode.TextEditor,
    region: DiffRegion,
    instruction: string,
    provider: MoriartyProvider
  ) 
{
    const document = editor.document
    const range = region.range
    const { proposed } = region.sides()
    const messages = buildEditMessages({
      instruction,
      code: proposed,
      language: document.languageId,
      fileName: vscode.workspace.asRelativePath(document.uri),
      before: clampContext(
        document.getText(
          new vscode.Range(
            Math.max(0, range.start.line - EDIT_CONTEXT_LINES),
            0,
            range.start.line,
            0
          )
        ),
        true
      ),
      after: clampContext(
        document.getText(
          new vscode.Range(
            range.end.line + 1,
            0,
            Math.min(document.lineCount, range.end.line + 1 + EDIT_CONTEXT_LINES),
            0
          )
        ),
        false
      )
    })

    await this.generate(provider, {
      region,
      messages,
      preview: (reply) => previewEdit(reply, proposed),
      finalize: (reply) => finalizeEdit(reply, proposed),
      what: "edit",
      describe: JSON.stringify({
        file: vscode.workspace.asRelativePath(document.uri),
        lines: `${range.start.line + 1}-${range.end.line + 1}`,
        instruction
      })
    })
  }

  /**
   * Ask the model and stream the answer into the generation's region as
   * a diff against what the region shows now, then hand it over for a
   * verdict. Nothing changes if the model has nothing to add.
   */
  private async generate(provider: MoriartyProvider, generation: Generation) 
{
    const { region, messages, what } = generation
    const { baseline, proposed } = region.sides()
    const snapshot = region.snapshot()

    const inference = resolveInferenceProvider(provider)

    this._pending = region
    const run = this.begin()
    let reply = ""

    try 
{
      logger.info(
        `Inline ${what} request (${provider.modelName}): ${generation.describe}`
      )

      const chunks = inference.chat(
        { model: provider.modelName, messages },
        { signal: run.signal }
      )
      try 
{
        for await (const chunk of chunks) 
{
          if (region.broken) break
          reply += chunk.content
          await region.render(
            layoutDiff(baseline, generation.preview(reply), true)
          )
          this.decorate()
        }
      }
 catch (error) 
{
        // The user stopped it; the checks below put the region back.
        if (!isCancelled(error)) throw error
      }

      if (region.broken) 
{
        this.clearPending()
        vscode.window.showWarningMessage(
          `Moriarty stopped: the file changed under the ${what}. Undo (Ctrl+Z) reverts it.`
        )
        return
      }

      if (run.signal.aborted) 
{
        await this.rewind(region, snapshot)
        vscode.window.setStatusBarMessage(`Moriarty: ${what} cancelled`, 3000)
        return
      }

      const final = generation.finalize(reply)
      logger.info(`Inline ${what} response: ${final.length} chars`)
      const nothing =
        what === "edit" ? "no changes suggested" : `no ${what} written`
      if (final === proposed) 
{
        await this.rewind(region, snapshot)
        vscode.window.setStatusBarMessage(`Moriarty: ${nothing}`, 4000)
        return
      }
      const layout = layoutDiff(baseline, final)
      await region.render(layout)
      if (region.done) 
{
        this.clearPending()
        vscode.window.setStatusBarMessage(`Moriarty: ${nothing}`, 4000)
        return
      }
      this.end()
      this.present()
    }
 catch (error) 
{
      if (!region.broken) await this.rewind(region, snapshot)
      else this.clearPending()
      if (!isAbortError(error)) 
{
        logger.error(error instanceof Error ? error : String(error))
        vscode.window.showErrorMessage(
          `Moriarty could not write the ${what}: ${describeProviderErrorPlain(error, provider)}`
        )
      }
    }
 finally 
{
      if (this._run === run) this.end()
    }
  }

  /** Hand the rendered diff over to the user for a verdict. */
  private present() 
{
    this.decorate()
    void vscode.commands.executeCommand(
      "setContext",
      EXTENSION_CONTEXT_NAME.moriartyInlineEditPending,
      true
    )
    this._emitter.fire()
    vscode.window.setStatusBarMessage(REVIEW_HINT, 8000)
  }

  /** Put the region back the way it was before a request started. */
  private async rewind(region: DiffRegion, snapshot: DiffLayout) 
{
    await region.render(snapshot)
    if (region.done) 
{
      this.clearPending()
      await this.closeIfEmptyUntitled(region.document)
      return
    }
    this.end()
    this.decorate()
    this._emitter.fire()
  }

  /** Paint the pending diff in every editor showing its document. */
  private decorate() 
{
    const pending = this._pending
    for (const editor of vscode.window.visibleTextEditors) 
{
      const own = pending && editor.document === pending.document
      editor.setDecorations(
        this._removedDecoration,
        own ? pending.removed.map(lineRange) : []
      )
      editor.setDecorations(
        this._addedDecoration,
        own ? pending.added.map(lineRange) : []
      )
      editor.setDecorations(
        this._removedWords,
        own ? pending.removedWords.map(spanRange) : []
      )
      editor.setDecorations(
        this._addedWords,
        own ? pending.addedWords.map(spanRange) : []
      )
    }
  }

  private onChange(event: vscode.TextDocumentChangeEvent) 
{
    const pending = this._pending
    if (!pending || event.document !== pending.document) return
    const undo =
      event.reason === vscode.TextDocumentChangeReason.Undo ||
      event.reason === vscode.TextDocumentChangeReason.Redo
    if (!pending.track(event.contentChanges)) return
    if (!pending.broken) 
{
      this.decorate()
      this._emitter.fire()
      return
    }
    if (this.running) return // the stream loop reports it
    this.clearPending()
    if (!undo) 
{
      vscode.window.setStatusBarMessage(
        "Moriarty: the file changed under the pending edit; Undo (Ctrl+Z) reverts it.",
        6000
      )
    }
  }

  private clearPending() 
{
    this._pending = undefined
    this.decorate()
    void vscode.commands.executeCommand(
      "setContext",
      EXTENSION_CONTEXT_NAME.moriartyInlineEditPending,
      false
    )
    this._emitter.fire()
  }

  private begin() 
{
    const run = this._generations.start("edit")
    this._run = run
    this._emitter.fire()
    return run
  }

  private end() 
{
    this._run?.finish()
    this._run = undefined
    this._emitter.fire()
  }
}
