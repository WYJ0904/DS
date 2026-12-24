/* DeepSeek Chat Demo src/components/base/Modal.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { IconCloseOutline16 } from '../icons'
import { clsx } from './classes'
import { IconButton } from './IconButton'
import styles from './Modal.module.css'

export const Modal = ({
  title,
  children,
  footer,
  closable = true,
  closeLabel = '关闭',
  headingLevel = 2,
  descriptionId,
  className,
  mainClassName,
  initialFocus,
  onClose,
}: {
  title: ReactNode
  children?: ReactNode
  footer?: ReactNode
  closable?: boolean
  closeLabel?: string
  headingLevel?: 1 | 2 | 3
  descriptionId?: string
  className?: string
  mainClassName?: string
  initialFocus?: RefObject<HTMLElement>
  onClose: () => void
}) => {
  const titleId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    element?.showModal()
    initialFocus?.current?.focus({ preventScroll: true })
    return () => { element?.close() }
  }, [initialFocus])

  return (
    <dialog
      ref={dialog}
      className={clsx(styles.content, className)}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose()
      }}
    >
      <div className={styles.header}>
        <div id={titleId} className={styles.title} role="heading" aria-level={headingLevel}>{title}</div>
        {closable ? (
          <IconButton className={styles.close} tone="primary" icon={<IconCloseOutline16 />} aria-label={closeLabel} onClick={onClose} />
        ) : null}
      </div>
      {children ? <div className={clsx(styles.main, mainClassName)}>{children}</div> : null}
      {footer ? <div className={styles.footer}>{footer}</div> : null}
    </dialog>
  )
}
