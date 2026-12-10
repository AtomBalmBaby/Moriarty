import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { TODO_EVENT_NAME } from "../common/constants"
import { applyTodoSnapshot, snapshotForConversation } from "../common/guards"
import type { TodoItem, TodoListSnapshot } from "../common/types"

import { bridge, useServerEvent } from "./messaging"

import styles from "./styles/todo-panel.module.css"

interface TodoPanelProps {
  conversationId?: string
}

interface TodoTreeRow {
  item: TodoItem
  depth: number
  children: number
}

export const TodoPanel = ({ conversationId }: TodoPanelProps) => 
{
  const { t } = useTranslation()
  const [heldSnapshot, setHeldSnapshot] = useState<TodoListSnapshot>()
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({})
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({})
  const [expanded, setExpanded] = useState(true)
  const [showCompleted, setShowCompleted] = useState(false)
  const conversationIdRef = useRef(conversationId)
  conversationIdRef.current = conversationId
  const snapshot = snapshotForConversation(conversationId, heldSnapshot)

  const refresh = async () => 
{
    if (!conversationId) 
{
      setHeldSnapshot(undefined)
      return
    }
    const next = await bridge.request(TODO_EVENT_NAME.getList, { conversationId })
    if (conversationIdRef.current === conversationId) 
{
      setHeldSnapshot((current) => next ? applyTodoSnapshot(conversationId, current, next) : current)
    }
  }

  useEffect(() => 
{
    setHeldSnapshot(undefined)
    void refresh()
  }, [conversationId])

  useServerEvent(TODO_EVENT_NAME.changed, (next) => 
{
    if (next.conversationId === conversationIdRef.current) 
{
      setHeldSnapshot((current) => applyTodoSnapshot(conversationIdRef.current, current, next))
    }
  })

  const visibleItems = useMemo(() => 
{
    const items = snapshot?.items ?? []
    return showCompleted ? items : items.filter((item) => item.status !== "completed" && item.status !== "cancelled")
  }, [snapshot, showCompleted])

  const treeRows = useMemo(() => 
{
    const ids = new Set(visibleItems.map((item) => item.id))
    const childrenOf = new Map<string, TodoItem[]>()
    const roots: TodoItem[] = []
    for (const item of visibleItems) 
{
      if (item.parentId && ids.has(item.parentId)) 
{
        childrenOf.set(item.parentId, [...(childrenOf.get(item.parentId) ?? []), item])
      }
 else 
{
        roots.push(item)
      }
    }
    const rows: TodoTreeRow[] = []
    const seen = new Set<string>()
    const visit = (item: TodoItem, depth: number) => 
{
      if (seen.has(item.id)) return
      seen.add(item.id)
      const children = childrenOf.get(item.id) ?? []
      rows.push({ item, depth, children: children.length })
      if (!collapsedMap[item.id]) children.forEach((child) => visit(child, depth + 1))
    }
    roots.forEach((root) => visit(root, 0))
    visibleItems.forEach((item) => visit(item, 0))
    return rows
  }, [visibleItems, collapsedMap])

  const completedCount = snapshot?.items.filter((item) => item.status === "completed").length ?? 0
  const pendingCount = snapshot?.items.filter((item) => item.status !== "completed" && item.status !== "cancelled").length ?? 0

  const renderItem = ({ item, depth, children }: TodoTreeRow) => (
    <li key={item.id} className={styles.item} data-status={item.status} data-depth={depth} style={{ marginLeft: depth * 16 }}>
      <span className={styles.status} title={item.status.replace(/_/g, " ")} aria-label={item.status.replace(/_/g, " ")}>
        {item.status === "completed" ? "✓" : item.status === "blocked" ? "!" : "○"}
      </span>
      <div className={styles.itemHeader} onClick={() => setExpandedMap((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}>
        <span className={`codicon codicon-chevron-${expandedMap[item.id] ? "down" : "right"}`} aria-hidden="true" />
        <span className={styles.itemTitle}>{item.title}</span>
        {!!children && (
          <button
            type="button"
            className={styles.childToggle}
            aria-expanded={!collapsedMap[item.id]}
            aria-label={collapsedMap[item.id] ? t("todo-expand-children") : t("todo-collapse-children")}
            title={collapsedMap[item.id] ? t("todo-expand-children") : t("todo-collapse-children")}
            onClick={(event) => 
{
              event.stopPropagation()
              setCollapsedMap((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
            }}
          >
            <span className={`codicon codicon-chevron-${collapsedMap[item.id] ? "right" : "down"}`} aria-hidden="true" />
            <span className={styles.childCount}>{children}</span>
          </button>
        )}
      </div>
      {expandedMap[item.id] && (
        <div className={styles.itemBody}>
          <span className={styles.itemMeta}>{t(`todo-status-${item.status}`)} · {t(`todo-priority-${item.priority}`)}</span>
          {!!item.details && <span className={styles.details}>{item.details}</span>}
          {!!item.criteria?.length && <span className={styles.details}>{t("todo-acceptance-criteria")}: {item.criteria.map((criterion) => criterion.description).join(" · ")}</span>}
          {!!item.blockedReason && <span className={styles.blockedReason}>{item.blockedReason}</span>}
        </div>
      )}
    </li>
  )

  return (
    <section className={styles.panel} aria-label={t("todo-title")}>
      <div className={styles.header}>
        <button type="button" className={styles.toggle} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          <span className={`codicon codicon-chevron-${expanded ? "down" : "right"}`} aria-hidden="true" />
          <strong>{t("todo-title")}</strong>
          <span className={styles.count}>{pendingCount} {t("todo-of")} {(snapshot?.items.length ?? 0)} {t("todo-open")}</span>
        </button>
        {!!completedCount && (
          <button
            type="button"
            className={styles.showCompleted}
            data-control="show-completed"
            aria-pressed={showCompleted}
            title={showCompleted ? t("todo-hide-completed") : t("todo-show-completed")}
            onClick={() => setShowCompleted((value) => !value)}
          >
            <i className={`codicon codicon-${showCompleted ? "eye" : "eye-closed"}`} />
          </button>
        )}
      </div>
      {expanded && (
        <div className={styles.content}>
          {!conversationId ? (
            <p className={styles.empty}>{t("todo-start-chat")}</p>
          ) : treeRows.length ? (
            <ul className={styles.list}>{treeRows.map(renderItem)}</ul>
          ) : (
            <p className={styles.empty}>{t("todo-empty")}</p>
          )}
        </div>
      )}
    </section>
  )
}

export default TodoPanel
