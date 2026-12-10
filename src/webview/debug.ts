let webviewDebugEnabled = false

export const setWebviewDebugEnabled = (enabled: boolean): void => 
{
  webviewDebugEnabled = enabled
}

export const isWebviewDebugEnabled = (): boolean => webviewDebugEnabled

export const webviewDebugLog = (message: string, ...details: unknown[]): void => 
{
  if (!webviewDebugEnabled) return
  if (details.length) console.log(message, ...details)
  else console.log(message)
}
