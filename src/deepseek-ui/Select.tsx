/* DeepSeek Chat Demo src/components/base/Select.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useId, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconCheckOutline16, IconChevronDownOutline14 } from '../icons'
import { useAnchoredPosition, useDismiss } from './anchored'
import { clsx } from './classes'
import { floatingRoot } from './viewport'
import styles from './Select.module.css'
import './tokens.css'

export type SelectOption<T extends string> = { value: T; label: string; lang?: string }

export const Select = <T extends string>({
  value,
  options,
  onChange,
  placeholder,
  ariaLabel,
  className,
  disabled = false,
}: {
  value: T
  options: readonly SelectOption<T>[]
  onChange: (value: T) => void
  placeholder?: string
  ariaLabel?: string
  className?: string
  disabled?: boolean
}) => {
  const id = useId()
  const [open, setOpen] = useState(false)
  const current = options.find((option) => option.value === value)
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLButtonElement, HTMLDivElement>(
    open, { align: 'end', maxHeight: 320, minSpace: 160 }
  )
  const positioned = position !== null
  function close() {
    setOpen(false)
    anchorRef.current?.focus({ preventScroll: true })
  }
  useDismiss(open, [anchorRef, floatingRef], close, { captureEscape: true })
  useLayoutEffect(() => {
    if (!open || !positioned) return
    const selected = floatingRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
    const first = floatingRef.current?.querySelector('button')
    ;(selected ?? first)?.focus({ preventScroll: true })
  }, [open, positioned, floatingRef])

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={clsx(styles.trigger, open && styles.open, className)}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          setOpen(true)
        }}
      >
        {current ? <span lang={current.lang}>{current.label}</span> : <span className={styles.placeholder}>{placeholder}</span>}
        <span className={styles.arrow}><IconChevronDownOutline14 /></span>
      </button>
      {open && !disabled ? createPortal(
        <div
          id={id}
          ref={floatingRef}
          className={styles.menu}
          style={position ?? { top: 0, visibility: 'hidden' }}
          role="listbox"
          aria-label={ariaLabel}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== anchorRef.current) setOpen(false)
          }}
          onKeyDown={event => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
            const items = [...event.currentTarget.querySelectorAll('button')]
            if (!items.length) return
            event.preventDefault()
            const index = items.findIndex(item => item === event.target)
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
            items[next]?.focus()
          }}
        >
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              lang={option.lang}
              aria-selected={option.value === value}
              className={styles.option}
              onClick={() => { close(); onChange(option.value) }}
            >
              <span>{option.label}</span>
              {option.value === value ? <IconCheckOutline16 /> : null}
            </button>
          ))}
        </div>,
        floatingRoot(anchorRef.current)
      ) : null}
    </>
  )
}
