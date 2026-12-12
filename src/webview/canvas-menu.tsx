import { useEffect, useRef, useState } from "react"

export interface CanvasWidgetType {
  id: string
  title: string
}

interface CanvasWidgetMenuProps {
  types: CanvasWidgetType[]
  onAddWidget: (typeId: string) => void
}

type MenuBranch = "add-widget" | "layout"

/**
 * The canvas management menu: a gear button opening a tree-style dropdown.
 * "Add widget" expands to the registered widget types; "Layout" carries
 * placeholder Import/Export entries. The canvas host stays agnostic — the
 * menu only reports the chosen type id upward.
 */
export const CanvasWidgetMenu = ({ types, onAddWidget }: CanvasWidgetMenuProps) => {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<MenuBranch | undefined>()
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener("click", closeOnOutsideClick)
    return () => document.removeEventListener("click", closeOnOutsideClick)
  }, [open])

  const toggleBranch = (branch: MenuBranch) => {
    setExpanded((current) => (current === branch ? undefined : branch))
  }

  return (
    <div className="moriarty-canvas-menu-root" ref={rootRef}>
      <button
        type="button"
        className="moriarty-canvas-menu-gear"
        aria-label="Canvas settings"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <i className="codicon codicon-settings" aria-hidden="true" />
      </button>
      {open && (
        <div className="moriarty-canvas-menu" role="menu">
          <button
            type="button"
            className="moriarty-canvas-menu-item"
            role="menuitem"
            aria-expanded={expanded === "add-widget"}
            onClick={() => toggleBranch("add-widget")}
          >
            Add widget
          </button>
          {expanded === "add-widget" && (
            <div className="moriarty-canvas-menu-children" role="group">
              {types.map((type) => (
                <button
                  type="button"
                  className="moriarty-canvas-menu-item"
                  role="menuitem"
                  key={type.id}
                  onClick={() => {
                    onAddWidget(type.id)
                    setOpen(false)
                  }}
                >
                  {type.title}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="moriarty-canvas-menu-item"
            role="menuitem"
            aria-expanded={expanded === "layout"}
            onClick={() => toggleBranch("layout")}
          >
            Layout
          </button>
          {expanded === "layout" && (
            <div className="moriarty-canvas-menu-children" role="group">
              <button type="button" className="moriarty-canvas-menu-item" role="menuitem" disabled title="Not implemented yet">
                Import…
              </button>
              <button type="button" className="moriarty-canvas-menu-item" role="menuitem" disabled title="Not implemented yet">
                Export…
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}