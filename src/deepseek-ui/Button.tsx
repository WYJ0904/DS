/* DeepSeek Chat Demo src/components/base/Button.tsx @ cdf9617c (MIT). Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt. */
import { clsx } from './classes'
import { forwardRef, type ButtonHTMLAttributes } from 'react'
import styles from './Button.module.css'
import './tokens.css'

type ButtonProps = {
  variant?: 'primary' | 'outlined' | 'danger' | 'dangerOutlined'
  size?: 'l' | 'm' | 's'
  block?: boolean
} & ButtonHTMLAttributes<HTMLButtonElement>

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  variant = 'primary',
  size = 'l',
  block = false,
  className,
  ...props
}, ref) {
  return <button
    ref={ref}
    type="button"
    className={clsx(styles.button, styles[variant], styles[size], block && styles.block, className)}
    {...props}
  />
})
