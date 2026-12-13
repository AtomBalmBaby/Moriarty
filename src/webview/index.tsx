import { createRoot } from "react-dom/client"

import { EVENT_NAME } from "../common/constants"

import { setWebviewDebugEnabled } from "./debug"
import { Main } from "./main"
import { bridge } from "./messaging"

import "./styles/theme.css"

const container = document.querySelector("#root")
const panelContainer = document.querySelector("#root-panel")

bridge
  .request(EVENT_NAME.moriartyGetConfigValue, { key: "debug.webview" })
  .then(({ value }) => setWebviewDebugEnabled(value === true))
  .catch(() => setWebviewDebugEnabled(false))
bridge.on(EVENT_NAME.moriartyConfigValueChanged, ({ key, value }) => 
{
  if (key === "debug.webview" && typeof value === "boolean") 
{
    setWebviewDebugEnabled(value)
  }
})

if (container) 
{
  const root = createRoot(container)
  root.render(<Main />)
}

if (panelContainer) 
{
  const root = createRoot(panelContainer)
  root.render(<Main fullScreen />)
}
