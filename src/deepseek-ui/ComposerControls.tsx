/* DeepSeek Chat Demo src/components/chatInput/ChatInput.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { IconSendOutline16, IconStopFill16 } from '../icons'
import { clsx } from './classes'
import { Tooltip } from './Tooltip'
import styles from './ComposerControls.module.css'

export function ComposerControls({ picker, leading, children, modelId, searchAvailable }: {
  picker: ReactNode
  leading: ReactNode
  children: ReactNode
  modelId?: string
  searchAvailable: boolean
}) {
  const togglesRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) return
    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }
    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [modelId, searchAvailable])

  return (
    <div className={clsx(styles.functionRow, 'composer-function-row')} role="group" aria-label="发送操作">
      {picker}
      <div ref={togglesRef} className={styles.toggles}>{leading}</div>
      <div className={clsx(styles.right, 'composer-right')}>{children}</div>
    </div>
  )
}

export function ComposerToggle({ label, hint, icon, pressed, className, ...props }: {
  label: string
  hint: string
  icon: ReactNode
  pressed: boolean
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <Tooltip content={hint}>
      <button type="button" className={clsx(styles.toggle, pressed && styles.selected, className)}
        aria-label={label} aria-pressed={pressed} {...props}>
        {icon}
        <span className={styles.toggleLabel}>{label}</span>
      </button>
    </Tooltip>
  )
}

export function ComposerSend({ active, disabled, onStop }: {
  active: boolean
  disabled: boolean
  onStop: () => void
}) {
  return active ? (
    <button type="button" className={clsx(styles.sendButton, disabled && styles.disabled, 'send-button')}
      aria-label="停止生成" disabled={disabled} onClick={onStop}><IconStopFill16 /></button>
  ) : (
    <button type="submit" form="chat-composer" className={clsx(styles.sendButton, disabled && styles.disabled, 'send-button')}
      aria-label="发送消息" disabled={disabled}><IconSendOutline16 /></button>
  )
}
