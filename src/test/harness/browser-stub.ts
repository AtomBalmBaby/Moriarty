/**
 * The bridge asks for a webview host when it is loaded, so the rendering check
 * has to answer for it before anything imports the messaging module. Nothing
 * here changes what is measured: the panel keeps its default height, and no
 * message is sent.
 */
const api = {
  getState: () => undefined,
  setState: () => undefined,
  postMessage: () => undefined
}

;(globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => api

export {}
