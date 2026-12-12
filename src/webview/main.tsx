import { useEffect, useState } from "react"

import "./i18n"

import { EVENT_NAME, PROVIDER_EVENT_NAME, WEBUI_TABS } from "../common/constants"

import { useLocale } from "./hooks/useLocale"
import { Chat } from "./chat"
import { ClassicChat } from "./classic"
import { EmbeddingOptions } from "./embeddings"
import { ConversationHistory } from "./history"
import { bridge, useServerEvent } from "./messaging"
import { Providers } from "./providers"
import { Review } from "./review"
import { Settings } from "./settings"

import styles from "./styles/main.module.css"

const tabs: Record<string, JSX.Element> = {
  [WEBUI_TABS.settings]: <Settings />,
  [WEBUI_TABS.review]: <Review />,
  [WEBUI_TABS.embeddings]: <EmbeddingOptions />
}

interface MainProps {
  fullScreen?: boolean
}

export const Main = ({ fullScreen }: MainProps) => 
{
  const [tab, setTab] = useState<string | undefined>(WEBUI_TABS.chat)
  const [classicEnabled, setClassicEnabled] = useState(false)
  const { locale, renderKey } = useLocale()

  useEffect(() =>
  {
    void bridge.request(EVENT_NAME.twinnyGetConfigValue, { key: "moriarty.interface.classic" })
      .then(({ value }) => setClassicEnabled(value === true))
      .catch(() => setClassicEnabled(false))
  }, [])

  useServerEvent(EVENT_NAME.twinnyConfigValueChanged, ({ key, value }) =>
  {
    if (key === "moriarty.interface.classic") setClassicEnabled(value === true)
  })

  useServerEvent(EVENT_NAME.twinnySetTab, setTab)
  useServerEvent(PROVIDER_EVENT_NAME.focusProviderTab, setTab)
  if (!tab) 
{
    return null
  }

  const onChat = tab === WEBUI_TABS.chat
  const page =
    tab === WEBUI_TABS.history ? (
      <ConversationHistory onSelect={() => setTab(WEBUI_TABS.chat)} />
    ) : tab === WEBUI_TABS.providers ? (
      <Providers onDone={() => setTab(WEBUI_TABS.chat)} />
    ) : (
      tabs[tab]
    )

  return (
    <div key={renderKey} data-locale={locale}>
      <div hidden={!onChat}>
        {classicEnabled
          ? <ClassicChat fullScreen={fullScreen} active={onChat} onFallback={() => {
              void bridge.request(EVENT_NAME.twinnySetConfigValue, { key: "moriarty.interface.classic", value: false })
              setClassicEnabled(false)
            }} />
          : <Chat fullScreen={fullScreen} active={onChat} />}
      </div>
      {!onChat && <div className={styles.page}>{page}</div>}
    </div>
  )
}
