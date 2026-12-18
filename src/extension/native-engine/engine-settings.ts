/**
 * The VS Code-bound reading wrapper for the moriarty.nativeEngine.* namespace.
 *
 * This is the single configuration authority for the native engine integration:
 * every consumer reads through it, so no second place interprets these settings.
 * The settings types, defaults, executable discovery and resolution themselves
 * live in src/common/native-engine-settings.ts, independent of VS Code, so they
 * are reusable by standalone verification and tooling.
 */

import * as vscode from "vscode"

import {
  type NativeEngineSettings,
  resolveNativeEngineSettings
} from "../../common/native-engine-settings"

/** Read every moriarty.nativeEngine.* setting through this single authority. */
export const readNativeEngineSettings = (extensionPath: string): NativeEngineSettings =>
  resolveNativeEngineSettings(vscode.workspace.getConfiguration("moriarty.nativeEngine"), extensionPath)