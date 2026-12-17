export interface VsCodeApiLike {
  postMessage: (message: unknown) => void
}

const acquisitions = new WeakMap<Window, { api: VsCodeApiLike | undefined }>()

export const acquireVsCodeApiOnce = (): VsCodeApiLike | undefined => {
  const existing = acquisitions.get(window)
  if (existing) return existing.api

  let api: VsCodeApiLike | undefined
  try {
    api = (window as unknown as { acquireVsCodeApi?: () => VsCodeApiLike }).acquireVsCodeApi?.()
  } catch (error) {
    console.error("Failed to acquire the VS Code webview API", error)
  }

  acquisitions.set(window, { api })
  return api
}
