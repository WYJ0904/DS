/* DeepSeek Chat Demo src/components/messages/BranchSwitcher.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useRef } from 'react'
import { IconChevronRightOutline14 } from '../icons'
import { IconButton } from './IconButton'
import styles from './BranchSwitcher.module.css'

export const BranchSwitcher = ({
  versions,
  disabled,
  onSelect,
}: {
  versions: { ids: string[]; index: number }
  disabled: boolean
  onSelect: (id: string, anchorTop: number) => void
}) => {
  const anchorRef = useRef<HTMLDivElement>(null)
  const { ids, index } = versions
  const select = (id: string) => {
    if (anchorRef.current) onSelect(id, anchorRef.current.getBoundingClientRect().top)
  }
  if (ids.length <= 1 || index < 0) return null
  return (
    <div ref={anchorRef} className={styles.switcher} aria-label="分支导航" data-message-version={ids[index]}>
      <IconButton icon={<IconChevronRightOutline14 />} className={styles.previous} aria-label="上一个分支"
        disabled={disabled || index <= 0} onClick={() => select(ids[index - 1])} />
      <span className={styles.count}>{index + 1} / {ids.length}</span>
      <IconButton icon={<IconChevronRightOutline14 />} aria-label="下一个分支"
        disabled={disabled || index >= ids.length - 1} onClick={() => select(ids[index + 1])} />
    </div>
  )
}
