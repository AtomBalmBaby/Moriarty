import React, { useEffect, useRef, useState } from "react"
import cx from "classnames"

import { copyPress } from "./copy-focus"

import styles from "./styles/copy-button.module.css"

const COPIED_MS = 1500

interface CopyButtonProps {
  text: string
  title: string
  className?: string
  copiedTitle?: string
}

export const CopyButton = ({ text, title, className, copiedTitle }: CopyButtonProps) => 
{
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => 
{
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const copy = async (event: React.MouseEvent<HTMLButtonElement>) => 
{
    event.preventDefault()
    event.stopPropagation()
    if (!text) return
    try 
{
      await navigator.clipboard.writeText(text)
      setCopied(true)
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied(false), COPIED_MS)
    }
 catch 
{
      setCopied(false)
    }
  }

  const clearCopied = () => 
{
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    timerRef.current = undefined
    setCopied(false)
  }

  return (
    <button
      type="button"
      data-copy-control
      className={cx(styles.button, className)}
      title={copied ? copiedTitle ?? title : title}
      aria-label={copied ? copiedTitle ?? title : title}
      aria-live="polite"
      onClick={(event) => void copy(event)}
      onMouseDown={copyPress}
      onMouseLeave={clearCopied}
      onBlur={clearCopied}
    >
      <span className={`codicon codicon-${copied ? "check" : "copy"}`} aria-hidden="true" />
    </button>
  )
}
