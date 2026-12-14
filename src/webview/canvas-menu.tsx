import { useCallback, useEffect, useRef, useState } from "react"

export interface CanvasWidgetType {
  id: string
  title: string
  category: string
}

/**
 * One declarative menu row.
 *
 * - `children` makes the row an expandable branch carrying a directional
 *   chevron and `aria-haspopup`.
 * - `group` makes the row a non-interactive category label scoping its
 *   children, taken from registry metadata rather than hardcoded here.
 * - otherwise the row is a leaf whose `action` id is reported when selected.
 * - `separator` draws a rule above the row, as conventional menus do between
 *   unrelated groups.
 */
export interface CanvasMenuEntry {
  label: string
  action?: string
  group?: boolean
  disabled?: boolean
  tooltip?: string
  separator?: boolean
  children?: CanvasMenuEntry[]
}

interface CanvasMenuProps {
  model: CanvasMenuEntry[]
  onSelect: (action: string) => void
}

interface CanvasWidgetMenuProps {
  types: CanvasWidgetType[]
  onAddWidget: (typeId: string) => void
}

/** Selectable rows of an open menu, in visual order. */
const MENU_ITEM_SELECTOR = '[role="menuitem"]:not([disabled])'

/**
 * Group widget types by the category each type's registry metadata declares,
 * preserving registration order. Category names come from the registry; this
 * module never hardcodes them and the canvas host never sees them.
 */
const groupByCategory = (types: CanvasWidgetType[]): [string, CanvasWidgetType[]][] => {
  const groups = new Map<string, CanvasWidgetType[]>()
  for (const type of types) {
    const bucket = groups.get(type.category)
    if (bucket) bucket.push(type)
    else groups.set(type.category, [type])
  }
  return [...groups.entries()]
}

/**
 * The canvas settings menu model: widget management populated purely from
 * registry widget metadata, plus placeholder layout actions. Future canvas
 * configuration functions extend this data, not markup.
 */
export const buildCanvasWidgetMenu = (types: CanvasWidgetType[]): CanvasMenuEntry[] => [
  {
    label: "Add widget",
    children: groupByCategory(types).map(([category, categoryTypes]) => ({
      label: category,
      group: true,
      children: categoryTypes.map((type) => ({
        label: type.title,
        action: type.id,
        tooltip: type.title
      }))
    }))
  },
  {
    label: "Layout",
    separator: true,
    children: [
      { label: "Import…", disabled: true, tooltip: "Not implemented yet" },
      { label: "Export…", disabled: true, tooltip: "Not implemented yet" }
    ]
  }
]

/**
 * A conventional hierarchical application menu anchored to a gear trigger.
 *
 * The popup is a real menu list, absolutely positioned against the trigger, so
 * opening it never alters the surrounding canvas layout. Each entry is one
 * full-width row; branches expand with directional chevrons; child rows share
 * one indentation step; labels never wrap horizontally; and the popup is
 * clamped to the webview boundaries. Outside clicks and Escape dismiss it,
 * arrow keys move through rows, and focus returns to the gear on close. The
 * model is declarative, so later canvas configuration functions are data.
 */
export const CanvasMenu = ({ model, onSelect }: CanvasMenuProps) => {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string | undefined>()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const gearRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLUListElement | null>(null)

  const close = useCallback(() => {
    setOpen(false)
    setExpanded(undefined)
    gearRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    menuRef.current?.querySelector<HTMLButtonElement>(MENU_ITEM_SELECTOR)?.focus()

    const onClickOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        close()
      }
    }
    document.addEventListener("click", onClickOutside)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("click", onClickOutside)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open, close])

  /** Move focus between the selectable rows of the open menu. */
  const moveFocus = (offset: number) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR) ?? [])
    if (items.length === 0) return
    const active = menuRef.current?.ownerDocument.activeElement
    const index = items.findIndex((item) => item === active)
    const next = items[(index + offset + items.length) % items.length]
    next?.focus()
  }

  const onMenuKeyDown = (event: { key: string; preventDefault: () => void }) => {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      moveFocus(1)
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      moveFocus(-1)
      return
    }
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR) ?? [])
    const active = menuRef.current?.ownerDocument.activeElement
    const current = items.find((item) => item === active)
    if (!current) return

    if (event.key === "Home") {
      event.preventDefault()
      items[0]?.focus()
      return
    }
    if (event.key === "End") {
      event.preventDefault()
      items[items.length - 1]?.focus()
      return
    }
    if (event.key === "ArrowRight" && current.getAttribute("aria-haspopup") === "true" && current.getAttribute("aria-expanded") === "false") {
      event.preventDefault()
      current.click()
      return
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault()
      if (current.getAttribute("aria-expanded") === "true") {
        current.click()
        return
      }
      const depth = Number(current.getAttribute("data-menu-depth") ?? "0")
      const parent = items
        .slice(0, items.indexOf(current))
        .reverse()
        .find((item) => Number(item.getAttribute("data-menu-depth") ?? "0") < depth)
      ;(parent ?? items[0])?.focus()
    }
  }

  const renderEntries = (entries: CanvasMenuEntry[], depth: number, keyPrefix: string) =>
    entries.map((entry, index) => {
      const key = `${keyPrefix}${index}`
      const depthClass = depth > 0 ? ` moriarty-canvas-menu-depth-${Math.min(depth, 3)}` : ""

      return (
        <li role="none" key={key} className="moriarty-canvas-menu-item">
          {entry.separator && <div role="separator" className="moriarty-canvas-menu-separator" />}

          {entry.group ? (
            <>
              <div role="presentation" className="moriarty-canvas-menu-category">
                {entry.label}
              </div>
              {entry.children && (
                <ul role="group" className="moriarty-canvas-menu-group">
                  {renderEntries(entry.children, depth + 1, `${key}.`)}
                </ul>
              )}
            </>
          ) : entry.children ? (
            <>
              <button
                type="button"
                role="menuitem"
                aria-haspopup="true"
                aria-expanded={expanded === key}
                data-menu-depth={depth}
                className={`moriarty-canvas-menu-row moriarty-canvas-menu-branch${depthClass}`}
                onClick={() => setExpanded(expanded === key ? undefined : key)}
              >
                <span className="moriarty-canvas-menu-chevron">
                  <i
                    className={`codicon ${expanded === key ? "codicon-chevron-down" : "codicon-chevron-right"}`}
                    aria-hidden="true"
                  />
                </span>
                <span className="moriarty-canvas-menu-label">{entry.label}</span>
              </button>
              {expanded === key && entry.children && (
                <ul role="group" className="moriarty-canvas-menu-group">
                  {renderEntries(entry.children, depth + 1, `${key}.`)}
                </ul>
              )}
            </>
          ) : (
            <button
              type="button"
              role="menuitem"
              data-menu-depth={depth}
              disabled={entry.disabled}
              title={entry.tooltip}
              className={`moriarty-canvas-menu-row${depthClass}`}
              onClick={() => {
                close()
                if (entry.action) onSelect(entry.action)
              }}
            >
              <span className="moriarty-canvas-menu-chevron" aria-hidden="true" />
              <span className="moriarty-canvas-menu-label">{entry.label}</span>
            </button>
          )}
        </li>
      )
    })

  return (
    <div className="moriarty-canvas-menu-root" ref={rootRef}>
      <button
        ref={gearRef}
        type="button"
        className="moriarty-canvas-menu-gear"
        aria-label="Canvas settings"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <i className="codicon codicon-settings-gear" aria-hidden="true" />
      </button>
      {open && (
        <ul role="menu" className="moriarty-canvas-menu" ref={menuRef} onKeyDown={onMenuKeyDown}>
          {renderEntries(model, 0, "")}
        </ul>
      )}
    </div>
  )
}

/**
 * The canvas settings menu: widget management populated from registry
 * metadata. The canvas host stays agnostic about the widgets it hosts.
 */
export const CanvasWidgetMenu = ({ types, onAddWidget }: CanvasWidgetMenuProps) => (
  <CanvasMenu model={buildCanvasWidgetMenu(types)} onSelect={onAddWidget} />
)