/* DeepSeek Chat Demo src/components/search/SourceCard.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { IconGlobeLanguageOutline14 } from '../icons'
import { clsx } from './classes'
import styles from './SourceCard.module.css'

export interface SourceCardData {
  url: string
  title: string
  siteName: string
  publishedAt?: string | null
  snippet?: string
  number?: number
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeZone: 'Asia/Shanghai' })

export const SourceCard = ({ source, className }: { source: SourceCardData; className?: string }) => {
  const published = source.publishedAt ? new Date(source.publishedAt) : null
  const date = published && Number.isFinite(published.valueOf()) ? dateFormat.format(published) : ''
  return (
    <a className={styles.anchor} href={source.url} target="_blank" rel="noopener noreferrer" data-source-number={source.number}>
      <div className={clsx(styles.card, className)}>
        <div className={styles.meta}>
          <span className={styles.siteIcon}><IconGlobeLanguageOutline14 /></span>
          {source.siteName ? <span className={styles.siteName}>{source.siteName}</span> : null}
          {source.siteName && date ? <span className={styles.divider} /> : null}
          {date ? <time className={styles.date} dateTime={source.publishedAt ?? undefined}>{date}</time> : null}
        </div>
        <div className={styles.title}>{source.title}</div>
        {source.snippet ? <q className={styles.snippet} aria-label="回答中的引用位置">{source.snippet}</q> : null}
      </div>
    </a>
  )
}
