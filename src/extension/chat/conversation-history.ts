import { ChatCompletionMessageParam } from "fluency.js"
import fs from "node:fs"
import path from "node:path"
import { ExtensionContext, workspace } from "vscode"

import {
  ACTIVE_CHAT_PROVIDER_STORAGE_KEY,
  ACTIVE_CONVERSATION_STORAGE_KEY,
  ASSISTANT,
  CONVERSATION_EVENT_NAME,
  CONVERSATION_STORAGE_KEY,
  TITLE_GENERATION_PROMPT_MESAGE
} from "../../common/constants"
import { logger } from "../../common/logger"
import { Conversation, MoriartyProvider } from "../../common/types"
import { ExtensionBridge } from "../messaging/bridge"
import { Base } from "../providers/base"

import { Chat } from "./index"

type Conversations = Record<string, Conversation> | undefined

export class ConversationHistory extends Base 
{
  public bridge: ExtensionBridge
  private _chatService: Chat
  private _diskConversations?: Record<string, Conversation>
  private _diskFile?: string
  /** Saves now outstanding, so a reload can wait for them to complete before it begins. */
  private readonly _outstandingSaves = new Set<Promise<unknown>>()

  constructor(
    context: ExtensionContext,
    bridge: ExtensionBridge,
    chatService: Chat
  ) 
{
    super(context)
    this.bridge = bridge
    this._chatService = chatService
    this.initializeDiskStore()
    this.registerHandlers()
    registeredHistories.push(this)
  }

  /** Unregister this history, so the reload hook never resolves through a disposed one. */
  public override dispose()
  {
    const index = registeredHistories.indexOf(this)
    if (index !== -1) registeredHistories.splice(index, 1)
    super.dispose()
  }

  private initializeDiskStore() 
{
    const root = this.context?.globalStorageUri?.fsPath
    if (!root) return
    try 
{
      fs.mkdirSync(root, { recursive: true })
      this._diskFile = path.join(root, "conversations.json")
      if (fs.existsSync(this._diskFile)) 
{
        const parsed = JSON.parse(fs.readFileSync(this._diskFile, "utf8")) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) 
{
          this._diskConversations = parsed as Record<string, Conversation>
          return
        }
      }
      const legacy = this.context?.globalState.get<Record<string, Conversation>>(CONVERSATION_STORAGE_KEY)
      if (legacy) 
{
        this._diskConversations = legacy
        fs.writeFileSync(this._diskFile, JSON.stringify(legacy), "utf8")
        void this.context?.globalState.update(CONVERSATION_STORAGE_KEY, undefined)
      }
 else 
{
        this._diskConversations = {}
      }
    }
 catch (error) 
{
      logger.warn(`[Memory] could not initialize disk conversation store: ${error instanceof Error ? error.message : String(error)}`)
      this._diskConversations = undefined
      this._diskFile = undefined
    }
  }

  private writeDiskStore(conversations: Record<string, Conversation>) 
{
    if (!this._diskFile) return
    try 
{
      fs.writeFileSync(`${this._diskFile}.tmp`, JSON.stringify(conversations), "utf8")
      fs.renameSync(`${this._diskFile}.tmp`, this._diskFile)
    }
 catch (error) 
{
      logger.error(`[Memory] could not persist conversation history to disk: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private payloadDiagnostics(label: string, conversations: Record<string, Conversation>) 
{
    if (!workspace.getConfiguration("moriarty").get<boolean>("debug.webview", false)) return
    if (!workspace.getConfiguration("moriarty").get<boolean>("debug.memoryPayloads", false)) return
    let bytes = 0
    try 
{
      bytes = Buffer.byteLength(JSON.stringify(conversations), "utf8")
    }
 catch 
{
      return
    }
    const count = Object.keys(conversations).length
    logger.debug(`[Memory] ${label} conversationPayload count=${count} bytes=${bytes}`)
  }

  protected registerHandlers() 
{
    this.bridge.handleAll({
      [CONVERSATION_EVENT_NAME.getConversations]: () =>
        this.getAllConversations(),
      [CONVERSATION_EVENT_NAME.getActiveConversation]: () =>
        void this.getActiveConversation(),
      [CONVERSATION_EVENT_NAME.setActiveConversation]: (conversation) => 
{
        // Another conversation opened while a reply is written: the reply
        // belongs to the one left, and is not kept in this one. The chat
        // hears of the switch first, so nothing it queued for the old
        // conversation is sent when the reply stops.
        const active = this.context?.globalState.get<Conversation>(ACTIVE_CONVERSATION_STORAGE_KEY)
        const leaving = this._chatService.replying && conversation?.id !== active?.id
        this.setActiveConversation(conversation)
        this.getAllConversations()
        if (leaving) this._chatService.discardReply()
      },
      [CONVERSATION_EVENT_NAME.removeConversation]: (conversation) =>
        this.removeConversation(conversation),
      [CONVERSATION_EVENT_NAME.renameConversation]: ({ id, title }) =>
        this.renameConversation(id, title),
      [CONVERSATION_EVENT_NAME.saveConversation]: (conversation) =>
        conversation && void this.trackSave(conversation),
      [CONVERSATION_EVENT_NAME.clearAllConversations]: () =>
        this.clearAllConversations()
    })
  }

  public getProvider = () => 
{
    return this.context?.globalState.get<MoriartyProvider>(
      ACTIVE_CHAT_PROVIDER_STORAGE_KEY
    )
  }

  getConversationTitle(messages: ChatCompletionMessageParam[]): string 
{
    if (
      messages &&
      messages.length > 0 &&
      messages[0].content &&
      typeof messages[0].content === "string" &&
      (messages[0].content as string).trim() !== ""
    ) 
{
      const content = messages[0].content as string
      return content.length > 50 ? `${content.substring(0, 50)}...` : content
    }
    return "Untitled Conversation"
  }

  getAllConversations() 
{
    const stored = this.getConversations() || {}
    const hydrated: Record<string, Conversation> = {}
    for (const [id, conversation] of Object.entries(stored)) 
{
      hydrated[id] = this._chatService.hydrateConversationChanges?.(conversation) ?? conversation
    }
    this.bridge.emit(
      CONVERSATION_EVENT_NAME.getConversations,
      hydrated
    )
  }

  getConversations(): Conversations 
{
    if (this._diskConversations) return this._diskConversations
    const conversations = this.context?.globalState.get<
      Record<string, Conversation>
    >(CONVERSATION_STORAGE_KEY)
    return conversations
  }

  resetConversation() 
{
    this.context?.globalState.update(ACTIVE_CONVERSATION_STORAGE_KEY, undefined)
    this.setActiveConversation(undefined)
  }

  private storeConversation(id: string, conversation: Conversation): Conversation 
{
    const conversations = this.getConversations() || {}
    const stamped = { ...conversation, updatedAt: Date.now() }
    const next = {
      ...conversations,
      [id]: stamped
    }
    if (this._diskConversations) 
{
      this._diskConversations = next
      this.payloadDiagnostics("conversation-store", next)
      this.writeDiskStore(next)
    }
 else 
{
      this.payloadDiagnostics("conversation-store", next)
      void this.context?.globalState.update(CONVERSATION_STORAGE_KEY, next)
    }
    return stamped
  }

  updateConversation(conversation: Conversation) 
{
    if (!conversation.id) return
    this.setActiveConversation(this.storeConversation(conversation.id, conversation))
  }

  /** A title the user typed sticks: the model is not asked again. */
  renameConversation(id: string, title: string) 
{
    const conversations = this.getConversations() || {}
    const existing = conversations[id]
    const cleaned = title.trim()
    if (!existing || !cleaned) return
    const renamed = { ...existing, title: cleaned, pinnedTitle: true }
    const next = {
      ...conversations,
      [id]: renamed
    }
    if (this._diskConversations) 
{
      this._diskConversations = next
      this.writeDiskStore(next)
    }
 else 
{
      void this.context?.globalState.update(CONVERSATION_STORAGE_KEY, next)
    }
    const active = this.context?.globalState.get<Conversation>(
      ACTIVE_CONVERSATION_STORAGE_KEY
    )
    if (active?.id === id) 
{
      this.setActiveConversation({ ...active, title: cleaned, pinnedTitle: true })
    }
 else 
{
      this.getAllConversations()
    }
  }

  setActiveConversation(conversation: Conversation | undefined) 
{
    conversation = this._chatService.hydrateConversationChanges?.(conversation) ?? conversation
    const storedActive = conversation && this._diskConversations
      ? (() => 
{
          const { messages: _messages, ...index } = conversation
          return { ...index, messages: [] } as Conversation
        })()
      : conversation
    this.context?.globalState.update(
      ACTIVE_CONVERSATION_STORAGE_KEY,
      storedActive
    )

    this.bridge.emit(
      CONVERSATION_EVENT_NAME.setActiveConversation,
      conversation
    )
  }

  getActiveConversation() 
{
    const index: Conversation | undefined =
      this.context?.globalState.get(ACTIVE_CONVERSATION_STORAGE_KEY)
    const conversation = index?.id && this._diskConversations
      ? this._diskConversations[index.id] ?? (index.messages?.length ? index : undefined)
      : index

    this.setActiveConversation(conversation)
    return conversation
  }

  /** Deleting a conversation other than the open one leaves the chat alone. */
  removeConversation(conversation?: Conversation) 
{
    const conversations = this.getConversations() || {}
    if (!conversation?.id) return
    delete conversations[conversation.id]
    if (this._diskConversations) 
{
      this.writeDiskStore(conversations)
    }
 else 
{
      void this.context?.globalState.update(CONVERSATION_STORAGE_KEY, conversations)
    }
    const active = this.context?.globalState.get<Conversation>(
      ACTIVE_CONVERSATION_STORAGE_KEY
    )
    if (active?.id === conversation.id) 
{
      this.setActiveConversation(undefined)
    }
 else 
{
      this.getAllConversations()
    }
  }

  clearAllConversations() 
{
    if (this._diskConversations) 
{
      this._diskConversations = {}
      this.writeDiskStore({})
    }
 else 
{
      void this.context?.globalState.update(CONVERSATION_STORAGE_KEY, {})
    }
    this.setActiveConversation(undefined)
  }

  /**
   * The model names the conversation once, after the first reply, when the
   * two messages say what it is about. Later saves keep that title rather
   * than paying for another request every time a message lands.
   */
  async saveConversation(conversation: Conversation, askModelForTitle = true)
{
    if (!conversation.id) return

    const stored = this.getConversations()?.[conversation.id]
    const isFirstExchange = conversation.messages.length === 2
    let title = stored?.title || conversation.title

    if (askModelForTitle && isFirstExchange && !stored?.pinnedTitle) 
{
      title =
        (await this._generateTitleWithLlm(conversation.messages)) || title
    }
    if (!title) 
{
      title = this.getConversationTitle(conversation.messages)
    }

    // The title request is awaited, so a rename may have landed meanwhile.
    const latest = this.getConversations()?.[conversation.id]
    if (latest?.pinnedTitle) title = latest.title

    const saved = this.storeConversation(conversation.id, {
      ...(latest ?? stored ?? conversation),
      id: conversation.id,
      messages: conversation.messages,
      title
    })

    const active = this.context?.globalState.get<Conversation>(ACTIVE_CONVERSATION_STORAGE_KEY)
    if (active?.id === saved.id) 
{
      this.setActiveConversation(saved)
    }
    return saved
  }

  /** Whether this history's chat is writing a reply now. */
  public get replying(): boolean
  {
    return this._chatService.replying === true
  }

  /** Saves a conversation through the established routine, tracking it so a reload can await it. */
  private trackSave(conversation: Conversation): Promise<Conversation | undefined>
  {
    const run = this.saveConversation(conversation)
    const settled: Promise<unknown> = run.then(() => undefined, () => undefined)
    this._outstandingSaves.add(settled)
    void settled.then(() => { this._outstandingSaves.delete(settled) })
    return run
  }

  /** Awaits every save now outstanding, including any that land while awaiting. */
  async settleSaves(): Promise<void>
  {
    while (this._outstandingSaves.size > 0) {
      await Promise.allSettled([...this._outstandingSaves])
    }
  }

  /**
   * Persists the conversation a reload would interrupt, through the established save
   * routine: outstanding saves complete first, then the activity gathered since the last
   * user message — the reply being written's streamed text and its tool steps — is kept
   * with the conversation. The save initiates no inference request and creates no
   * artificial user turn, and leaves the bootstrap pending continuation intact.
   */
  async persistBeforeReload(): Promise<void>
  {
    await this.settleSaves()
    const active = this.context?.globalState.get<Conversation>(ACTIVE_CONVERSATION_STORAGE_KEY)
    if (!active?.id) return
    const stored = this.getConversations()?.[active.id]
    if (!stored) return
    const activity = this._chatService.replyActivity()
    const text = activity.text.trim()
    const steps = activity.steps
    const notes = activity.notes?.trim()
    const transcript = activity.transcript
    const messages = [...stored.messages]
    if (text || steps.length || notes || transcript?.length) {
      messages.push({
        role: ASSISTANT,
        content: text,
        ...(steps.length ? { toolSteps: steps } : {}),
        // The working history a resumed reply goes on from: its own calls and results, and the notes that
        // stand in for them when no transcript is held. An interrupted reply must not arrive with its steps
        // and its streamed text alone, because that discards the history it was working with.
        ...(notes ? { toolNotes: notes } : {}),
        ...(transcript?.length ? { toolTranscript: transcript } : {}),
        meta: { stopped: true }
      })
    }
    await this.saveConversation({ ...stored, messages }, false)
    await this.settleSaves()
  }

  private async _generateTitleWithLlm(
    messages: ChatCompletionMessageParam[]
  ): Promise<string | undefined> 
{
    if (!messages?.length) 
{
      return undefined
    }

    const firstMessage = messages[0].content
    if (typeof firstMessage !== "string" || !firstMessage.trim()) 
{
      return undefined
    }

    const secondMessage =
      messages.length > 1 && typeof messages[1].content === "string"
        ? messages[1].content
        : ""

    const prompt = `${TITLE_GENERATION_PROMPT_MESAGE}:

    Message 1: "${firstMessage.trim()}"
    ${secondMessage ? `Message 2: "${secondMessage}"` : ""}

    Title:`.trim()

    try 
{
      const generatedTitle = await this._chatService.generateSimpleCompletion(
        prompt
      )
      return this.cleanTitle(generatedTitle)
    }
 catch (error) 
{
      console.error("Error calling LLM for title generation:", error)
      return undefined
    }
  }

  /** Models like to quote or prefix titles; a title is one short line. */
  private cleanTitle(text: string | undefined): string | undefined 
{
    if (!text) return undefined
    const firstLine = text
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0)
    if (!firstLine) return undefined
    const cleaned = firstLine
      .replace(/^(title:?)\s*/i, "")
      .replace(/^["'`*#\s]+|["'`*\s]+$/g, "")
      .trim()
    if (!cleaned) return undefined
    return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned
  }
}

/** The conversation histories currently registered, in construction order. */
const registeredHistories: ConversationHistory[] = []

/**
 * The conversation history a reload persists through: the one whose chat is writing a
 * reply now — the conversation a reload would interrupt — or, when no chat is replying,
 * the most recently registered one. Mirrors the bootstrap runtime's single-active pattern.
 */
export const getActiveConversationHistory = (): ConversationHistory | undefined => {
  const responding = registeredHistories.find((history) => history.replying)
  return responding ?? registeredHistories[registeredHistories.length - 1]
}
