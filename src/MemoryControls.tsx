import { Button } from "./deepseek-ui/Button";
import { Modal } from "./deepseek-ui/Modal";
import { IconEllipsisOutline16 } from "./deepseek-ui/settings-icons";
import { CompactMenu } from "./CompactMenu";
import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { memoryContentByteLimit, memoryPageSize } from "../server/contracts/ds-memory";
import "./profile-memory.css";

const encoder = new TextEncoder();
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
export const displayMemoryTime = (iso: string) => dateFormat.format(new Date(iso));

export function memorySourceHref(conversationId: string, messageId?: string | null, branchId?: string | null, attemptId?: string | null) {
  const query = new URLSearchParams({ chat: conversationId });
  if (branchId) query.set("branch", branchId);
  if (messageId) query.set("message", messageId);
  if (messageId && attemptId) query.set("attempt", attemptId);
  return "/#" + query;
}

export function MemoryCategoryOptions<Category extends string>({ labels }: { labels: Record<Category, string> }) {
  return Object.entries(labels).map(([category, name]) => <option key={category} value={category}>{String(name)}</option>);
}

export function MemoryScopeNavigation({ current }: { current: "profile" | "role" }) {
  return <nav className="memory-scope-navigation" aria-label="记忆范围">
    <a href="/memory" aria-current={current === "profile" ? "page" : undefined}>用户记忆</a>
    <a href="/role-memory" aria-current={current === "role" ? "page" : undefined}>角色专属记忆</a>
  </nav>;
}

export function MemoryListStatus({ loading, hasResults, empty, onClear }: {
  loading: boolean;
  hasResults: boolean;
  empty: string;
  onClear?: () => void;
}) {
  return <div className="memory-list-status">
    <p className="memory-empty" role="status">
      {loading ? "正在读取记忆…" : hasResults ? "" : onClear ? "没有匹配的记忆。" : empty}
    </p>
    {!loading && !hasResults && onClear
      ? <Button type="button" variant="outlined" onClick={onClear}>清除筛选</Button> : null}
  </div>;
}

export function memoryListQuery({ offset, term, category, order }: {
  offset: number; term: string; category?: string; order?: string;
}) {
  const params = new URLSearchParams();
  if (offset) params.set("offset", String(offset));
  if (term) params.set("q", term);
  if (category) params.set("category", category);
  if (order) params.set("order", order);
  return params.size ? "?" + params : "";
}

export function MemoryPagination({ offset, nextOffset, disabled, onPage }: {
  offset: number; nextOffset?: number; disabled: boolean; onPage: (offset: number) => void;
}) {
  if (!offset && nextOffset === undefined) return null;
  return <nav className="memory-actions memory-pagination" aria-label="记忆分页">
    <Button type="button" variant="outlined" disabled={disabled || !offset}
      onClick={() => onPage(Math.max(offset - memoryPageSize, 0))}>上一页</Button>
    <Button type="button" variant="outlined" disabled={disabled || nextOffset === undefined}
      onClick={() => { if (nextOffset !== undefined) onPage(nextOffset); }}>下一页</Button>
  </nav>;
}

function localEventTime(value: string | null | undefined) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function MemoryActions({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  return <CompactMenu label="记忆操作" title="记忆操作" parentClass="memory-entry-menu"
    triggerClass="icon-btn" menuClass="memory-action-popover" placement="below"
    disabled={disabled} triggerContent={<IconEllipsisOutline16 />}>{close =>
      <div className="memory-action-items" onClick={event => {
        if ((event.target as HTMLElement).closest("button:enabled")) close();
      }}>{children}</div>
    }</CompactMenu>;
}

export function MemoryEditor<Category extends string>({ memory, labels, eventAt, hint, busy, error, onCancel, onSave }: {
  memory?: { content: string; category: Category };
  labels: Record<Category, string>;
  eventAt?: string | null;
  hint?: string;
  busy: boolean;
  error?: string;
  onCancel: () => void;
  onSave: (content: string, category: Category | "", eventAt: string | null) => void;
}) {
  const [content, setContent] = useState(memory?.content ?? "");
  const [category, setCategory] = useState<Category | "">(memory?.category ?? "");
  const [eventTime, setEventTime] = useState(() => localEventTime(eventAt));
  const initialEventTime = useRef(eventTime);
  const field = useRef<HTMLTextAreaElement>(null);
  const fieldHint = useId();
  const eventHint = useId();
  const bytes = encoder.encode(content.trim()).byteLength;
  const validLength = bytes > 0 && bytes <= memoryContentByteLimit;
  const eventDate = eventTime ? new Date(eventTime) : null;
  const invalidEvent = eventDate !== null && !Number.isFinite(eventDate.getTime());
  useLayoutEffect(() => field.current?.focus({ preventScroll: true }), []);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validLength || invalidEvent) return;
    const eventValue = eventTime === initialEventTime.current ? eventAt ?? null : eventDate?.toISOString() ?? null;
    onSave(content.trim(), category, eventValue);
  }
  return <form className="memory-editor" onSubmit={save} aria-label={memory ? "编辑记忆" : "添加记忆"}>
    <label className="account-field">
      <span>记忆内容</span>
      <textarea ref={field} value={content} rows={3} required aria-invalid={bytes > memoryContentByteLimit || undefined}
        aria-describedby={bytes > memoryContentByteLimit ? fieldHint : undefined}
        onChange={event => setContent(event.target.value)} disabled={busy} />
    </label>
    {bytes > memoryContentByteLimit ? <p id={fieldHint} className="memory-error" role="alert">记忆内容太长，请缩短后保存。</p> : null}
    <label className="account-field memory-editor-category">
      <span>分类</span>
      <select value={category} onChange={event => setCategory(event.target.value as Category | "")} disabled={busy}>
        <option value="">按内容分类</option>
        <MemoryCategoryOptions labels={labels} />
      </select>
    </label>
    {eventAt !== undefined ? <div className="memory-editor-date">
      <label className="account-field"><span>事件时间（可选）</span>
        <input type="datetime-local" value={eventTime} onChange={event => setEventTime(event.target.value)}
          aria-invalid={invalidEvent || undefined} aria-describedby={eventHint} disabled={busy} />
      </label>
      <small id={eventHint} className="memory-muted">{invalidEvent ? "请输入有效的日期和时间。" : "使用当前设备时区。"}</small>
    </div> : null}
    {hint ? <p className="memory-muted">{hint}</p> : null}
    {error ? <p className="memory-error" role="alert">{error}</p> : null}
    <div className="memory-actions">
      <Button variant="primary"  type="submit" disabled={busy || !validLength || invalidEvent}>保存记忆</Button>
      <Button variant="outlined" type="button" disabled={busy} onClick={onCancel}>取消</Button>
    </div>
  </form>;
}

export function MemorySwitch({ label, hint, enabled, disabled, onChange }: {
  label: string;
  hint?: string;
  enabled: boolean;
  disabled: boolean;
  onChange: () => void;
}) {
  const heading = useId();
  const description = useId();
  return <div className="memory-setting-row">
    <div>
      <h2 id={heading}>{label}</h2>
      {hint ? <p id={description} className="memory-muted">{hint}</p> : null}
    </div>
    <button type="button" className="control-button memory-switch" role="switch" aria-checked={enabled}
      aria-labelledby={heading} aria-describedby={hint ? description : undefined} disabled={disabled} onClick={onChange}>
      <span aria-hidden="true" className="memory-switch-track" />
      <span aria-hidden="true">{enabled ? "已开启" : "已关闭"}</span>
    </button>
  </div>;
}

export function MemoryConfirmation({ title, description, content, action, danger, busy, error, onClose, onConfirm }: {
  title: string;
  description: string;
  content?: string;
  action: string;
  danger: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const message = useId();
  return <Modal title={title} descriptionId={message} className="memory-confirmation" closable={false}
    onClose={() => { if (!busy) onClose(); }}
    footer={<>
      <Button variant="outlined" type="button" autoFocus disabled={busy} onClick={onClose}>取消</Button>
      <Button variant={danger ? "danger" : "primary"} type="button" disabled={busy} onClick={onConfirm}>
        {action}
      </Button>
    </>}>
    <p id={message}>{description}</p>
    {content ? <p className="memory-confirmation-content">{content}</p> : null}
    {error ? <p role="alert" className="memory-error">{error}</p> : null}
  </Modal>;
}
