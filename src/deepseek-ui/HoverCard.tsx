/* DeepSeek Chat Demo src/components/search/HoverCard.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useEffect, type HTMLAttributes, type MutableRefObject, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDelayedOpen } from './anchored'
import { floatingRoot, useIsMobile } from './viewport'
import styles from './HoverCard.module.css'

const ENTER_DELAY = 300
const LEAVE_DELAY = 100
const GAP = 6

type HoverCardTrigger = (props: {
  domRef: MutableRefObject<HTMLAnchorElement | null>
  domProps: Omit<HTMLAttributes<HTMLAnchorElement>, 'children' | 'className' | 'style'>
}) => ReactNode

export const HoverCard = ({ renderTrigger, children }: {
  renderTrigger: HoverCardTrigger
  children: ReactNode
}) => {
  const mobile = useIsMobile()
  const { open, schedule, cancel } = useDelayedOpen()
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLAnchorElement, HTMLDivElement>(
    open && !mobile, { align: 'center', offset: GAP }
  )
  useEffect(() => () => cancel(), [cancel])

  return (
    <>
      {renderTrigger({
        domRef: anchorRef,
        domProps: {
          onMouseEnter: () => schedule(true, ENTER_DELAY),
          onMouseLeave: () => schedule(false, LEAVE_DELAY),
          onFocus: () => schedule(true, ENTER_DELAY),
          onBlur: () => schedule(false, LEAVE_DELAY),
          onKeyDown: event => { if (event.key === 'Escape') schedule(false, 0) },
        },
      })}
      {open && !mobile ? createPortal(
        <div ref={floatingRef} className={styles.card}
          style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
          onMouseEnter={cancel} onMouseLeave={() => schedule(false, LEAVE_DELAY)}>
          {children}
        </div>,
        floatingRoot(anchorRef.current)
      ) : null}
    </>
  )
}
