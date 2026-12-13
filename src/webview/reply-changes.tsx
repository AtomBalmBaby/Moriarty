import React, { useState } from "react"
import { useTranslation } from "react-i18next"
import cx from "classnames"

import { EVENT_NAME } from "../common/constants"
import { FileChangeView, ReplyChangesView } from "../common/types"

import { bridge, emit } from "./messaging"

import styles from "./styles/reply-changes.module.css"

/** Past this many files the list starts folded, the totals still shown. */
const OPEN_UP_TO = 6

const unaccepted = (file: FileChangeView) => !file.accepted && !file.undone
const undoable = (file: FileChangeView) => unaccepted(file) && !file.noUndo

const Counts = ({ added, removed }: { added: number; removed: number }) => (
  <span className={styles.counts}>
    {added > 0 && <span className={styles.added}>+{added}</span>}
    {removed > 0 && <span className={styles.removed}>−{removed}</span>}
  </span>
)

interface ReplyChangesProps {
  changes: ReplyChangesView
  /** The changes as they stand after an undo, to keep with the message. */
  onUpdate?: (changes: ReplyChangesView) => void
  /** Says why an undo did not happen. */
  onError?: (message: string) => void
}

/**
 * The files agent mode changed while writing a reply: each opens beside
 * what it was before the reply, and each, or all, can be put back. Edits
 * apply straight away, so this is how one is taken back.
 */
export const ReplyChanges = ({ changes, onUpdate, onError }: ReplyChangesProps) => 
{
  const { t } = useTranslation()
  const [open, setOpen] = useState(changes.files.length <= OPEN_UP_TO)
  const [busy, setBusy] = useState(false)
  const totals = changes.files.reduce(
    (sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }),
    { added: 0, removed: 0 }
  )
  const left = changes.files.filter(undoable)
  const remaining = changes.files.filter(unaccepted)
  // Every file that could be put back has been.
  const allUndone = changes.files.some((file) => file.undone) && changes.files.every((file) => file.undone || file.noUndo)
  const allAccepted = changes.files.length > 0 && changes.files.every((file) => file.accepted)

  const undo = async (paths?: string[]) => 
{
    if (busy) return
    setBusy(true)
    try 
{
      const answer = await bridge.request(EVENT_NAME.moriartyUndoChanges, { id: changes.id, ...(paths ? { paths } : {}) })
      if (answer?.view) onUpdate?.(answer.view)
      if (answer?.error) onError?.(answer.error)
    }
 catch (error) 
{
      onError?.(error instanceof Error ? error.message : String(error))
    }
 finally 
{
      setBusy(false)
    }
  }

  const keep = async (paths?: string[]) => 
{
    if (busy) return
    setBusy(true)
    try 
{
      const answer = await bridge.request(EVENT_NAME.moriartyAcceptChanges, { id: changes.id, ...(paths ? { paths } : {}) })
      if (answer?.view) onUpdate?.(answer.view)
      if (answer?.error) onError?.(answer.error)
    }
 catch (error) 
{
      onError?.(error instanceof Error ? error.message : String(error))
    }
 finally 
{
      setBusy(false)
    }
  }

  return (
    <section className={cx(styles.panel, { [styles.done]: allUndone })} aria-label={t("changes-label")}>
      <div className={styles.head}>
        <button type="button" className={styles.toggle} onClick={() => setOpen((was) => !was)} aria-expanded={open}>
          <span className={styles.title}>{t("changes-files", { count: changes.files.length })}</span>
          <Counts {...totals} />
          {allUndone && <span className={styles.state}>{t("changes-undone")}</span>}
          {allAccepted && <span className={styles.state}>{t("changes-accepted")}</span>}
          <span className={cx("codicon", open ? "codicon-chevron-down" : "codicon-chevron-right", styles.disclosureChevron)} aria-hidden="true" />
        </button>
        {remaining.length > 1 && (
          <span className={styles.groupActions}>
            <button
              type="button"
              className={styles.action}
              disabled={busy}
              onClick={() => void keep()}
              title={t("changes-keep-all-title")}
            >
              {t("changes-keep-all")}
            </button>
            {left.length > 1 && (
              <button
                type="button"
                className={styles.action}
                disabled={busy}
                onClick={() => void undo()}
                title={t("changes-undo-all-title")}
              >
                <span className="codicon codicon-discard" aria-hidden="true" />
                {t("changes-undo-all")}
              </button>
            )}
          </span>
        )}
      </div>
      {open && (
        <ul className={styles.files}>
          {changes.files.map((file) => (
            <li key={file.path} className={cx(styles.file, { [styles.undone]: file.undone })}>
              <button
                type="button"
                className={styles.path}
                title={t("changes-open-title", { path: file.path })}
                onClick={() => emit(EVENT_NAME.moriartyOpenChange, { id: changes.id, path: file.path })}
              >
                {file.path}
              </button>
              {file.status !== "modified" && <span className={styles.status}>{t(`changes-${file.status}`)}</span>}
              <Counts added={file.added} removed={file.removed} />
              {file.accepted ? (
                <span className={styles.state}>{t("changes-accepted")}</span>
              ) : file.undone ? (
                <span className={styles.state}>{t("changes-undone")}</span>
              ) : file.noUndo ? (
                <span className={styles.actions}>
                  <span className={styles.state} title={t("changes-no-undo-title")}>
                    {t("changes-no-undo")}
                  </span>
                  <button
                    type="button"
                    className={styles.action}
                    disabled={busy}
                    onClick={() => void keep([file.path])}
                    title={t("changes-keep-title", { path: file.path })}
                  >
                    {t("changes-keep")}
                  </button>
                </span>
              ) : (
                <span className={styles.actions}>
                  <button
                    type="button"
                    className={styles.action}
                    disabled={busy}
                    onClick={() => void keep([file.path])}
                    title={t("changes-keep-title", { path: file.path })}
                  >
                    {t("changes-keep")}
                  </button>
                  <button
                    type="button"
                    className={styles.action}
                    disabled={busy}
                    onClick={() => void undo([file.path])}
                    title={t("changes-undo-title", { path: file.path })}
                  >
                    {t("changes-undo")}
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export default ReplyChanges
