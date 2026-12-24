/* Adapted from DeepSeek Chat Demo src/components/settings/SettingsDialog.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useId, useRef, useState, type ReactNode } from "react";
import { clsx } from "./classes";
import { Modal } from "./Modal";
import styles from "./Settings.module.css";

interface Section {
  value: string;
  label: string;
  icon: ReactNode;
  content: ReactNode;
}

export function SettingsDialog({ sections, onClose }: { sections: readonly Section[]; onClose: () => void }) {
  const [section, setSection] = useState(sections[0].value);
  const id = useId();
  const tabs = useRef<HTMLDivElement>(null);
  return <Modal title="设置" headingLevel={1} className={styles.dialog}
    mainClassName={clsx(styles.dialogMain, styles.contentColor)} onClose={onClose}>
    <div role="tablist" aria-label="设置分类" className={styles.navigation} ref={tabs} onKeyDown={event => {
      const index = sections.findIndex(item => item.value === section);
      const direction = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1
        : event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : 0;
      if (!direction && event.key !== "Home" && event.key !== "End") return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? sections.length - 1
        : (index + direction + sections.length) % sections.length;
      setSection(sections[next].value);
      tabs.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
    }}>
      {sections.map(item => <button key={item.value} type="button" role="tab"
        id={id + "-" + item.value} aria-controls={id + "-panel"} aria-selected={section === item.value}
        tabIndex={section === item.value ? 0 : -1}
        className={clsx(styles.navItem, section === item.value && styles.navItemActive)}
        onClick={() => setSection(item.value)}>
        {item.icon}{item.label}
      </button>)}
    </div>
    <div role="tabpanel" id={id + "-panel"} aria-labelledby={id + "-" + section} className={styles.content}>
      {sections.find(item => item.value === section)?.content}
    </div>
  </Modal>;
}

export function ThemeSetting<T extends string>({ options, selected, onSelect }: {
  options: readonly { id: T; label: string; icon: ReactNode }[];
  selected: T;
  onSelect: (value: T) => void;
}) {
  const name = useId();
  return <div className={styles.theme}>
    主题
    <div role="radiogroup" aria-label="主题" className={styles.themeOptions}>
      {options.map(option => <label key={option.id}
        className={clsx(styles.themeOption, selected === option.id && styles.themeOptionSelected)}>
        <input className="sr-only" type="radio" name={name} aria-label={option.label}
          value={option.id} checked={selected === option.id} onChange={() => onSelect(option.id)} />
        {option.icon}{option.label}
      </label>)}
    </div>
  </div>;
}

export function SettingCell({ label, action, status, error }: { label: string; action?: ReactNode; status?: string; error?: boolean }) {
  return <div className={clsx(styles.cell, styles.row)}>
    <div className={styles.text}>
      <div className={styles.label}>{label}</div>
      {status ? <div className={clsx(styles.description, error && styles.error)} role={error ? "alert" : "status"}>{status}</div> : null}
    </div>
    {action}
  </div>;
}

export function SettingsLink({ label, href, icon }: { label: string; href: string; icon: ReactNode }) {
  return <a className={clsx(styles.cell, styles.row, styles.linkCell)} href={href}>
    <span className={styles.linkLabel}>{icon}{label}</span>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="m6.25 4.5 3.5 3.5-3.5 3.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </a>;
}
