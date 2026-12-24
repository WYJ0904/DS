import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import type { LibraryFile, LibraryPage } from "../server/contracts/ds-library";
import { HistoryError } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { CompactMenu } from "./CompactMenu";
import { Button } from "./deepseek-ui/Button";
import { IconButton } from "./deepseek-ui/IconButton";
import { Modal } from "./deepseek-ui/Modal";
import { IconCheckOutline16, IconCloseOutline16, IconFolderOutline16, IconNewChatOutline20, IconSettingsOutline16 } from "./icons";
import { buildLibraryArchive } from "./library-archive";
import { deleteLibraryFile, downloadLibraryFile, loadLibrary, openLibraryDownload, queueLibrarySelection,
  setLibraryPreferences, uploadLibraryFile } from "./library-api";

const categories = {
  all: "全部文件", image: "图片", pdf: "PDF", document: "文档", sheet: "表格",
  presentation: "演示", video: "视频", audio: "音频", other: "其他",
} as const;

type Category = keyof typeof categories;
type FileKind = Exclude<Category, "all">;
type ViewMode = "grid" | "list";
type Glyph = FileKind | "search" | "upload" | "download" | "trash" | "more" | "grid" | "list" | "filter";

const glyphs: Record<Glyph, ReactNode> = {
  search: <><circle cx="10.7" cy="10.7" r="6.1" /><path d="m15.2 15.2 4.5 4.5" /></>,
  upload: <><path d="M12 16V4m-4 4 4-4 4 4M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></>,
  download: <path d="M12 4v12m-4-4 4 4 4-4M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2" />,
  trash: <path d="M4.5 7h15m-12 0 .9 12h7.2l.9-12M10 7V4h4v3m-3.7 3.6v5.5m3.4-5.5v5.5" />,
  more: <g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.65" /><circle cx="12" cy="12" r="1.65" /><circle cx="19" cy="12" r="1.65" /></g>,
  grid: <><rect x="4" y="4" width="6" height="6" rx="1" /><rect x="14" y="4" width="6" height="6" rx="1" />
    <rect x="4" y="14" width="6" height="6" rx="1" /><rect x="14" y="14" width="6" height="6" rx="1" /></>,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1" />,
  filter: <path d="M4 6h16M7 12h10m-7 6h4" />,
  image: <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><circle cx="9" cy="9.5" r="1.5" />
    <path d="m4 17 4.5-4 3.2 2.7 4.1-5 4.5 5.1" /></>,
  pdf: <><path d="M7 20H5V4h9.5L19 8.5V20h-3M14 4v5h5" /><path d="m7.5 16.5 2.4-1 2.1-4 2.3 4.2 2.1.6-3.6.5Z" /></>,
  document: <path d="M5 3.5h9.5L19 8v12.5H5Zm9 0V8h5M8.5 12h7m-7 4h7" />,
  sheet: <><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M4 9h16M4 14h16m-5-5v11M9 9v11" /></>,
  presentation: <><rect x="3.5" y="5" width="17" height="12" rx="1" /><path d="M12 17v3m-3 0h6M8 13l2.5-3 2.5 1.8 3-3.5" /></>,
  video: <><rect x="3.5" y="5" width="17" height="14" rx="2" /><path d="M10 9v6l5-3Z" /></>,
  audio: <path d="M3.5 11v2m4.2-5v8m4.3-12v16m4.3-12v8m4.2-5v2" />,
  other: <><path d="M5 3.5h9.5L19 8v12.5H5Zm9 0V8h5" /><path d="M9 13.2h6m-5 3h4" /></>,
};

function LibraryIcon({ name }: { name: Glyph }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true">{glyphs[name]}</svg>;
}

const sizeFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" });
const imageMimes: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif",
};
const mediaMimes: Readonly<Record<string, string>> = {
  ...imageMimes, pdf: "application/pdf", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac",
};
const extension = (file: LibraryFile) => file.name.includes(".") ? file.name.split(".").at(-1)!.toLowerCase() : "";

function kindOf(file: LibraryFile): FileKind {
  const ext = extension(file);
  if (Object.hasOwn(imageMimes, ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (/^(?:xlsx?|csv|tsv|ods)$/u.test(ext)) return "sheet";
  if (/^(?:pptx?|odp|key)$/u.test(ext)) return "presentation";
  if (/^(?:mp4|webm|mov|mkv|avi|m4v)$/u.test(ext)) return "video";
  if (/^(?:mp3|wav|m4a|aac|ogg|flac|opus)$/u.test(ext)) return "audio";
  if (/^(?:docx?|odt|rtf|txt|md|epub|mobi|jsonl?|log|xml|ya?ml|html|css|js|ts|py|sql)$/u.test(ext)) return "document";
  return "other";
}

function formatSize(bytes: number) {
  if (bytes < 1000) return sizeFormat.format(bytes) + " B";
  if (bytes >= 1_000_000_000) return sizeFormat.format(bytes / 1_000_000_000) + " GB";
  if (bytes >= 1_000_000) return sizeFormat.format(bytes / 1_000_000) + " MB";
  return sizeFormat.format(bytes / 1000) + " KB";
}

const locale = globalThis.navigator?.language?.split("-")[0];
const storageText = {
  zh: { save: "自动保存聊天上传", close: "关闭", unavailable: "共享容量暂时无法读取", shared: "共享存储", unlimited: "不限", held: "上传预留", over: "已超出", expires: "扩容到期日", view: "查看存储",
    settings: "资料空间设置", full: "共享容量或同时上传的文件数已达上限。请稍后重试或释放空间。" },
  en: { save: "Save chat uploads automatically", close: "Close", unavailable: "Shared storage usage unavailable", shared: "Shared storage", unlimited: "Unlimited", held: "Reserved", over: "Over limit", expires: "Expansion expires", view: "View storage",
    settings: "Library settings", full: "Storage or concurrent upload limit reached. Retry later or free up space." },
  ja: { save: "チャットの添付ファイルを自動保存", close: "閉じる", unavailable: "共有容量を取得できません", shared: "共有ストレージ", unlimited: "無制限", held: "予約済み", over: "超過", expires: "追加容量の有効期限", view: "容量を確認",
    settings: "ライブラリ設定", full: "容量または同時アップロード数が上限に達しました。空きを確保するか、後でもう一度お試しください。" },
}[locale === "en" || locale === "ja" ? locale : "zh"];

const protectionText = {
  zh: { manage: "管理扩容与续费", refresh: "重新检查", left: "保护期剩余", hours: "小时", due: "保护期已结束",
    metered: "按量存储", policy: "无需设置容量上限。付费会员按量存储享八折。新增占用受钱包余额和消费上限约束。",
    packs: "固定容量按 10 GB 递增。固定包和周期扩容包均不享会员折扣。",
    help: "保护期内超额费用由平台承担，无需补缴。可下载、导出或删除。及时释放空间或扩容，期满后将从最大文件开始清理。" },
  en: { manage: "Manage storage and renewal", refresh: "Check again", left: "Protection remaining", hours: "h", due: "Protection ended",
    metered: "Pay as you go", policy: "No capacity cap to set. Paid members save 20% on metered storage. Your wallet and spending limit apply.",
    packs: "Fixed storage comes in 10 GB steps. Member discounts do not apply to fixed or recurring transfer packs.",
    help: "We cover overage during protection. Nothing to repay. Download, export or delete files, or add storage before cleanup starts with the largest files." },
  ja: { manage: "容量と自動更新を管理", refresh: "再確認", left: "保護期間の残り", hours: "時間", due: "保護期間終了",
    metered: "従量制", policy: "容量上限の設定は不要です。有料会員は従量料金が20%引きです。残高と利用上限が適用されます。",
    packs: "固定容量は10 GB単位です。固定容量と転送の定期パックには会員割引が適用されません。",
    help: "保護中の超過分は当社が負担し、後払いは不要です。ダウンロード、エクスポート、削除ができます。期限後は大きいファイルから削除されます。" },
}[locale === "en" || locale === "ja" ? locale : "zh"];

function StorageProtection({ page, refresh }: { page: LibraryPage; refresh: () => void }) {
  const deadline = page.protectionDeadline!;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [refresh]);
  const hours = Math.ceil((deadline - now) / 3600000);
  return <div className="library-message">
    <p role="status">{storageText.over} {formatSize(page.overBytes!)} · {hours > 0
      ? [protectionText.left, hours, protectionText.hours].join(" ") : protectionText.due}
      {" · "}{new Date(deadline).toLocaleString()} · {protectionText.help}</p>
    <a href={page.storageManagementUrl} target="_blank" rel="noreferrer">{protectionText.manage}</a>
    <Button variant="outlined" size="s" onClick={refresh}>{protectionText.refresh}</Button>
  </div>;
}

function SharedUsage({ page }: { page: LibraryPage }) {
  return <div className="library-storage">
    <h3>{storageText.shared}</h3>
    <span>{formatSize(page.usedBytes)} / {page.metered ? protectionText.metered
      : page.capacityBytes === null ? storageText.unlimited : formatSize(page.capacityBytes)}</span>
    {!page.metered && page.capacityBytes !== null ? <meter min={0} max={page.capacityBytes}
      value={Math.min(page.usedBytes + (page.reservedBytes ?? 0), page.capacityBytes)} aria-label={storageText.shared} /> : null}
    <span className="library-reserved">{storageText.held} {formatSize(page.reservedBytes ?? 0)}
      {page.overBytes ? " · " + storageText.over + " " + formatSize(page.overBytes) : ""}</span>
    {page.storageManagementUrl ? <p>{page.metered ? protectionText.policy : protectionText.packs}</p> : null}
    {page.storageManagementUrl ? <a href={page.storageManagementUrl} target="_blank" rel="noreferrer">{protectionText.manage}</a> : null}
  </div>;
}

const errors: Record<string, string> = {
  INVALID_REQUEST: "请检查文件名和大小。",
  LIBRARY_CAPACITY: "资料空间已满。删除部分文件后可以继续上传。",
  LIBRARY_UNAVAILABLE: "资料空间暂时无法访问。",
  FILE_UNAVAILABLE: "此文件已无法访问。",
};

interface LibraryProps {
  context: string;
  onSessionIssue?: (context: string, issue: SessionIssue) => void;
}

async function filteredLibrary(context: string, query: string, cursor: string | null, category: Category, signal: AbortSignal) {
  let page = await loadLibrary(context, query, cursor, signal);
  if (category === "all") return page;
  const files = page.files.filter(file => kindOf(file) === category);
  // Continue through sparse file types before presenting an empty result.
  while (files.length < 16 && page.next) {
    page = await loadLibrary(context, query, page.next, signal);
    files.push(...page.files.filter(file => kindOf(file) === category));
  }
  return { ...page, files };
}

function useLibrary(context: string, onSessionIssue?: LibraryProps["onSessionIssue"]) {
  const [page, setPage] = useState<LibraryPage>();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category>("all");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController>();
  const reporter = useRef(onSessionIssue);
  useLayoutEffect(() => { reporter.current = onSessionIssue; }, [onSessionIssue]);

  function report(error: unknown) {
    const code = error instanceof HistoryError ? error.message : "";
    if (isSessionIssue(code)) reporter.current?.(context, code);
    setNotice(code === "LIBRARY_CAPACITY" && page?.reservedBytes !== undefined ? storageText.full : errors[code] ?? "操作未完成，请重试。");
  }

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void filteredLibrary(context, query, null, category, controller.signal).then(result => {
        if (!controller.signal.aborted) setPage(result);
      }, error => {
        if (!controller.signal.aborted) report(error);
      });
    }, query ? 160 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [context, query, category, revision]);

  useEffect(() => () => active.current?.abort(), [context]);

  async function act(action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setNotice("");
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) report(error);
    } finally {
      active.current = undefined;
      setBusy(false);
    }
  }

  const refresh = () => { setNotice(""); setRevision(value => value + 1); };

  function search(value: string) {
    setNotice("");
    setPage(undefined);
    setQuery(value);
  }

  function chooseType(value: Category) {
    if (value === category) return;
    setNotice("");
    setPage(undefined);
    setCategory(value);
  }

  function more() {
    if (!page?.next) return;
    const cursor = page.next;
    void act(async signal => {
      const next = await filteredLibrary(context, query, cursor, category, signal);
      setPage(previous => previous?.next === cursor ? { ...next, files: [...previous.files, ...next.files] } : previous);
    });
  }

  return { page, setPage, query, search, category, chooseType, busy, notice, act, refresh, more };
}

type LibraryState = ReturnType<typeof useLibrary>;

function SearchField({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return <label className="library-search">
    <LibraryIcon name="search" />
    <input type="search" aria-label="搜索资料文件" placeholder="搜索资料空间" value={value} disabled={disabled}
      onChange={event => onChange(event.currentTarget.value)} />
  </label>;
}

function CategoryMenu({ state }: { state: LibraryState }) {
  return <CompactMenu label="筛选文件类型" title="筛选文件类型" triggerClass="icon-btn library-tool-icon"
    menuClass="library-menu" placement="below" disabled={state.busy} triggerContent={<LibraryIcon name="filter" />}>
    {close => Object.entries(categories).map(([id, label]) => <button type="button" key={id}
      aria-pressed={state.category === id} onClick={() => { state.chooseType(id as Category); close(); }}>
      {id === "all" ? <IconFolderOutline16 /> : <LibraryIcon name={id as FileKind} />}
      <span>{label}</span>{state.category === id ? <IconCheckOutline16 /> : null}
    </button>)}
  </CompactMenu>;
}

const previewBudget = 64 * 1024;
const thumbnailBudget = 4 * 1024 * 1024;

function Thumbnail({ context, file, kind }: { context: string; file: LibraryFile; kind: FileKind }) {
  const [url, setUrl] = useState<string>();
  const container = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const node = container.current;
    if (!node || kind !== "image" || file.bytes > thumbnailBudget) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void downloadLibraryFile(context, file.id, controller.signal).then(blob => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      }, () => undefined);
    });
    observer.observe(node);
    return () => {
      controller.abort();
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [context, file.id, file.bytes, kind]);

  return <span className="library-file-art" data-kind={kind} ref={container} aria-hidden="true">
    {url ? <img src={url} alt="" onError={() => setUrl(undefined)} /> : <LibraryIcon name={kind} />}
    {url ? null : <span>{extension(file).toUpperCase() || categories[kind]}</span>}
  </span>;
}

interface FileActions {
  readOnly: boolean;
  preview: (file: LibraryFile) => void;
  chat: (files: LibraryFile[]) => void;
  download: (files: LibraryFile[]) => void;
  remove: (files: LibraryFile[]) => void;
}

function FileItem({ file, context, selected, toggle, actions, busy, mode }: {
  file: LibraryFile; context: string; selected: boolean; toggle: () => void; actions: FileActions; busy: boolean; mode: ViewMode;
}) {
  const kind = kindOf(file);
  const description = useId();
  return <li className="library-file" data-selected={selected || undefined}>
    <div className="library-file-open">
      {mode === "grid" ? <Thumbnail context={context} file={file} kind={kind} /> : <span className="library-file-glyph" data-kind={kind}>
        <LibraryIcon name={kind} />
      </span>}
      <span className="library-file-label">
        <button className="library-preview-target" type="button" aria-label={"预览 " + file.name}
          aria-describedby={description} onClick={() => actions.preview(file)}>
          <strong title={file.name}>{file.name}</strong>
        </button>
        <small id={description}>{formatSize(file.bytes)} <span aria-hidden="true">·</span> {dateFormat.format(file.savedAt * 1000)}</small>
      </span>
    </div>
    <label className="library-file-select">
      <input type="checkbox" aria-label={"选择 " + file.name} checked={selected} onChange={toggle} />
    </label>
    <CompactMenu label={"更多操作 " + file.name} title="更多操作" triggerClass="icon-btn library-file-menu-button"
      parentClass="library-file-menu" menuClass="library-menu" placement="below" disabled={busy}
      triggerContent={<LibraryIcon name="more" />}>
      {close => <>
        <button type="button" onClick={() => { close(); actions.preview(file); }}><LibraryIcon name={kind} />预览</button>
        <button type="button" disabled={actions.readOnly} onClick={() => { close(); actions.chat([file]); }}><IconNewChatOutline20 />开始聊天</button>
        <button type="button" onClick={() => { close(); actions.download([file]); }}><LibraryIcon name="download" />下载</button>
        <button type="button" data-danger onClick={() => { close(); actions.remove([file]); }}><LibraryIcon name="trash" />删除</button>
      </>}
    </CompactMenu>
  </li>;
}

async function readTextPreview(context: string, file: LibraryFile, signal: AbortSignal) {
  const response = await openLibraryDownload(context, file.id, signal);
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let remaining = previewBudget;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) return text + decoder.decode();
      const bytes = step.value.subarray(0, remaining);
      text += decoder.decode(bytes, { stream: true });
      remaining -= bytes.byteLength;
      if (remaining <= 0) return text;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function FilePreview({ context, file, actions, close }: LibraryProps & { file: LibraryFile; actions: FileActions; close: () => void }) {
  const [content, setContent] = useState<{ text: string } | { url: string } | null>();
  const kind = kindOf(file);
  const ext = extension(file);
  const textFile = /^(?:txt|md|csv|tsv|jsonl?|log|xml|ya?ml|html|css|js|ts|py|sql)$/u.test(ext);
  const mime = Object.hasOwn(mediaMimes, ext) ? mediaMimes[ext] : undefined;
  const previewable = textFile || Boolean(mime);
  useEffect(() => {
    if (!previewable) return;
    const controller = new AbortController();
    let url: string | undefined;
    const read = textFile
      ? readTextPreview(context, file, controller.signal).then(text => ({ text }))
      : downloadLibraryFile(context, file.id, controller.signal).then(blob => {
        if (controller.signal.aborted) return null;
        url = URL.createObjectURL(new Blob([blob], { type: mime }));
        return { url };
      });
    void read.then(value => {
      if (!controller.signal.aborted) setContent(value);
    }, () => { if (!controller.signal.aborted) setContent(null); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [context, file, textFile, mime, previewable]);

  return <Modal title={file.name} onClose={close} className="library-preview-dialog" footer={<>
    <Button variant="outlined" onClick={() => actions.download([file])}><LibraryIcon name="download" />下载原件</Button>
    <Button variant="primary" disabled={actions.readOnly} onClick={() => actions.chat([file])}><IconNewChatOutline20 />开始聊天</Button>
  </>}>
    <div className="library-preview-meta">
      <span className="library-file-glyph" data-kind={kind}><LibraryIcon name={kind} /></span>
      <span>{categories[kind]} · {formatSize(file.bytes)} · {dateFormat.format(file.savedAt * 1000)}</span>
    </div>
    {!previewable ? <p className="library-preview-message">下载原件后可查看内容。</p>
      : content === undefined ? <p className="library-preview-message" role="status">正在打开预览…</p>
        : content === null ? <p className="library-preview-message" role="status">暂时无法打开预览。</p>
          : "text" in content ? <><pre tabIndex={0}>{content.text}</pre>
            {file.bytes > previewBudget ? <p className="library-preview-message">显示文件开头。</p> : null}</>
            : kind === "image" ? <img className="library-content-image" src={content.url} alt={file.name}
              onError={() => setContent(null)} />
              : kind === "video" ? <video className="library-content-video" src={content.url} controls preload="metadata"
                onError={() => setContent(null)} />
                : kind === "audio" ? <audio className="library-content-audio" src={content.url} controls preload="metadata"
                  onError={() => setContent(null)} />
                  : <a className="library-pdf-link" href={content.url} target="_blank" rel="noopener noreferrer">在新标签页预览 PDF</a>}
  </Modal>;
}

export default function DsLibrary({ context, onSessionIssue, onStartChat }: LibraryProps & { onStartChat: () => void }) {
  const state = useLibrary(context, onSessionIssue);
  const { page, query, category, busy, notice } = state;
  const shared = page?.reservedBytes !== undefined || page?.capacityUnavailable;
  const readOnly = !!page?.protectionDeadline;
  const settingsLabel = shared ? storageText.settings : "资料空间设置";
  const [mode, setMode] = useState<ViewMode>("grid");
  const [selected, setSelected] = useState<LibraryFile[]>([]);
  const [openFile, setOpenFile] = useState<LibraryFile>();
  const [pendingDelete, setPendingDelete] = useState<LibraryFile[]>();
  const [settings, setSettings] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [upload, setUpload] = useState<{ name: string; progress: number }>();
  const picker = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const retry = useRef<{ file: File; id: string }>();

  function uploadFiles(files: File[]) {
    if (readOnly) return;
    void state.act(async signal => {
      try {
        for (const file of files) {
          const id = retry.current?.file === file ? retry.current.id : crypto.randomUUID();
          retry.current = { file, id };
          setUpload({ name: file.name, progress: 0 });
          await uploadLibraryFile(context, file, id, signal, progress => setUpload({ name: file.name, progress }));
          retry.current = undefined;
        }
      } finally {
        setUpload(undefined);
        // Keep the current query and type filter after saving the new items.
        state.refresh();
      }
    });
  }

  function drag(event: DragEvent, action: "enter" | "leave" | "over" | "drop") {
    if (!event.dataTransfer.types.includes("Files") && !dragDepth.current) return;
    event.preventDefault();
    if (readOnly) { event.dataTransfer.dropEffect = "none"; return; }
    if (action === "enter" && !busy) {
      dragDepth.current++;
      setDragging(true);
    } else if (action === "leave") {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    } else if (action === "over") {
      event.dataTransfer.dropEffect = busy ? "none" : "copy";
    } else if (action === "drop") {
      dragDepth.current = 0;
      setDragging(false);
      if (!busy && event.dataTransfer.files.length) uploadFiles(Array.from(event.dataTransfer.files));
    }
  }

  const actions: FileActions = {
    readOnly,
    preview: file => setOpenFile(file),
    chat: files => {
      queueLibrarySelection(context, files);
      onStartChat();
    },
    download: files => {
      void state.act(async signal => {
        const single = files.length === 1;
        const blob = single ? await downloadLibraryFile(context, files[0].id, signal)
          : await buildLibraryArchive(context, files, signal);
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = single ? files[0].name : "DS 资料空间.zip";
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      });
    },
    remove: files => setPendingDelete(files),
  };

  function confirmDelete() {
    if (!pendingDelete?.length) return;
    const files = pendingDelete;
    void state.act(async signal => {
      for (const file of files) {
        await deleteLibraryFile(context, file.id, signal);
        setSelected(previous => previous.filter(item => item.id !== file.id));
        setOpenFile(previous => previous?.id === file.id ? undefined : previous);
        state.setPage(previous => previous && { ...previous, usedBytes: Math.max(0, previous.usedBytes - file.bytes),
          files: previous.files.filter(item => item.id !== file.id) });
        setPendingDelete(previous => previous?.filter(item => item.id !== file.id));
      }
      setPendingDelete(undefined);
      state.refresh();
    });
  }

  return <section className="library-workspace" aria-labelledby="library-title"
    onDragEnter={event => drag(event, "enter")} onDragLeave={event => drag(event, "leave")}
    onDragOver={event => drag(event, "over")} onDrop={event => drag(event, "drop")}>
    <header className="library-workspace-header">
      <h1 id="library-title">资料空间</h1>
      <div className="library-tools">
        <SearchField value={query} onChange={state.search} disabled={busy} />
        <div className="library-view-control" role="group" aria-label="文件视图">
          <IconButton icon={<LibraryIcon name="grid" />} size="m" aria-label="网格视图" tooltip="网格视图"
            aria-pressed={mode === "grid"} onClick={() => setMode("grid")} />
          <IconButton icon={<LibraryIcon name="list" />} size="m" aria-label="列表视图" tooltip="列表视图"
            aria-pressed={mode === "list"} onClick={() => setMode("list")} />
        </div>
        <CategoryMenu state={state} />
        <IconButton icon={<IconSettingsOutline16 />} size="m" aria-label={settingsLabel} tooltip={settingsLabel}
          onClick={() => setSettings(true)} />
        <input ref={picker} type="file" hidden multiple onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) uploadFiles(files);
        }} />
        <Button variant="primary" onClick={() => picker.current?.click()} disabled={busy || readOnly}>
          <LibraryIcon name="upload" />上传文件
        </Button>
      </div>
    </header>
    <div className="library-types" role="group" aria-label="文件类型">
      {Object.entries(categories).map(([id, label]) => <button type="button" key={id} disabled={busy}
        aria-pressed={id === category} onClick={() => state.chooseType(id as Category)}>{label}</button>)}
    </div>
    <div className="library-catalog page-scroll">
      {page?.protectionDeadline ? <StorageProtection page={page} refresh={state.refresh} /> : null}
      {page?.expiringAt ? <div className="library-message" role="status">
        <p>{shared ? storageText.expires + " " + new Date(page.expiringAt * 1000).toLocaleDateString()
          : `扩容将于 ${dateFormat.format(page.expiringAt * 1000)} 到期。超出剩余容量时，最早保存的文件将先删除。`}</p>
        <Button variant="outlined" size="s" onClick={() => setSettings(true)}>{shared ? storageText.view : "查看存储"}</Button>
      </div> : null}
      {upload ? <div className="library-message" role="status">
        <span>正在上传 {upload.name}</span><progress max={1} value={upload.progress} aria-label="上传进度" />
      </div> : null}
      {notice ? <div className="library-message" role="status">
        <p>{notice}</p>
        {retry.current && !busy ? <>
          <Button variant="outlined" size="s" disabled={readOnly} onClick={() => uploadFiles([retry.current!.file])}>继续上传</Button>
          <Button variant="outlined" size="s" onClick={() => void state.act(async signal => {
            try {
              await deleteLibraryFile(context, retry.current!.id, signal);
            } catch (error) {
              if (!(error instanceof HistoryError) || error.status !== 404) throw error;
            }
            retry.current = undefined;
            state.refresh();
          })}>放弃上传</Button>
        </> : !page && !busy ? <Button variant="outlined" size="s" onClick={state.refresh}>重试</Button> : null}
      </div> : null}
      {!page && !notice ? <p className="library-empty" role="status">正在载入文件…</p> : null}
      {page && !page.files.length ? <div className="library-empty">
        <IconFolderOutline16 /><p>{query || category !== "all" ? "没有找到匹配的文件。" : "这里还没有文件。"}</p>
      </div> : null}
      {page?.files.length ? <ul className="library-files" data-view={mode} aria-label="资料文件">
        {page.files.map(file => {
          const checked = selected.some(item => item.id === file.id);
          return <FileItem key={file.id} context={context} file={file} mode={mode} selected={checked} actions={actions} busy={busy}
            toggle={() => setSelected(previous => checked ? previous.filter(item => item.id !== file.id) : [...previous, file])} />;
        })}
      </ul> : null}
      {page?.next ? <div className="library-load-more"><Button variant="outlined" disabled={busy} onClick={state.more}>加载更多</Button></div> : null}
    </div>
    {selected.length ? <div className="library-selection" role="toolbar" aria-label="已选择的文件操作">
      <span role="status">已选 {selected.length} 项</span>
      <Button variant="primary" size="s" disabled={busy || readOnly} onClick={() => actions.chat(selected)}><IconNewChatOutline20 />开始聊天</Button>
      <Button variant="outlined" size="s" disabled={busy} onClick={() => actions.download(selected)}><LibraryIcon name="download" />下载</Button>
      <IconButton icon={<LibraryIcon name="trash" />} size="m" aria-label="删除所选文件" tooltip="删除所选文件"
        disabled={busy} onClick={() => actions.remove(selected)} />
      <IconButton icon={<IconCloseOutline16 />} size="m" aria-label="清除选择" tooltip="清除选择" onClick={() => setSelected([])} />
    </div> : null}
    {dragging ? <div className="library-drop-target"><LibraryIcon name="upload" />松开以上传文件</div> : null}
    {openFile ? <FilePreview key={openFile.id} context={context} file={openFile} actions={actions} close={() => setOpenFile(undefined)} /> : null}
    {pendingDelete?.length ? <Modal title={pendingDelete.length === 1 ? "删除文件？" : "删除 " + pendingDelete.length + " 个文件？"}
      onClose={() => setPendingDelete(undefined)} footer={<>
        <Button variant="outlined" disabled={busy} onClick={() => setPendingDelete(undefined)}>取消</Button>
        <Button variant="danger" disabled={busy} onClick={confirmDelete}>删除文件</Button>
      </>}>
      {pendingDelete.length === 1 ? <p className="library-delete-name">{pendingDelete[0].name}</p> : null}
      <p>删除会释放占用空间。已有聊天回复仍会保留。</p>
      {notice ? <p role="alert">{notice}</p> : null}
    </Modal> : null}
    {settings ? <Modal title={settingsLabel} closeLabel={shared ? storageText.close : undefined} onClose={() => setSettings(false)} className="library-settings-dialog">
      {page ? <>
        {page.capacityUnavailable ? <p role="status">{storageText.unavailable}</p> : page.reservedBytes !== undefined ? <SharedUsage page={page} /> : <div className="library-storage">
          <h3>存储</h3><span>{page.capacityBytes === null ? `已使用 ${formatSize(page.usedBytes)}`
            : `${formatSize(page.usedBytes)} / ${formatSize(page.capacityBytes)}`}</span>
          {page.capacityBytes !== null ? <meter min={0} max={page.capacityBytes}
            value={Math.min(page.usedBytes, page.capacityBytes)} aria-label="资料空间用量" /> : null}
        </div>}
        <label className="library-preference">
          <span>{shared ? storageText.save : "自动保存聊天上传"}</span>
          <input type="checkbox" role="switch" checked={page.saveChatFiles} disabled={busy || readOnly} onChange={event => {
            const save = event.currentTarget.checked;
            void state.act(async signal => {
              await setLibraryPreferences(context, save, signal);
              state.setPage(previous => previous && { ...previous, saveChatFiles: save });
            });
          }} />
        </label>
      </> : null}
      {notice ? <p role="status">{notice}</p> : !page ? <p role="status">正在读取存储用量…</p> : null}
    </Modal> : null}
  </section>;
}

export function LibraryPicker({ context, onSessionIssue, onSelect, onClose }: LibraryProps & {
  onSelect: (file: LibraryFile) => void; onClose: () => void;
}) {
  const state = useLibrary(context, onSessionIssue);
  const [picked, setPicked] = useState<LibraryFile>();
  const { page, query, notice, category } = state;
  return <Modal title="从资料空间选用" onClose={onClose} className="library-picker-dialog" footer={<>
    <Button variant="outlined" onClick={onClose}>取消</Button>
    <Button variant="primary" disabled={!picked} onClick={() => picked && onSelect(picked)}>添加到聊天</Button>
  </>}>
    <div className="library-picker-tools">
      <SearchField value={query} onChange={state.search} disabled={state.busy} />
      <CategoryMenu state={state} />
    </div>
    {notice ? <p role="status">{notice}</p> : !page ? <p role="status">正在载入文件…</p>
      : !page.files.length ? <p className="library-empty">{query || category !== "all" ? "没有找到匹配的文件。" : "这里还没有文件。"}</p> : null}
    {page?.files.length ? <ul className="library-picker-files" aria-label="可选文件">
      {page.files.map(file => {
        const kind = kindOf(file);
        return <li key={file.id}><button type="button" aria-pressed={picked?.id === file.id} onClick={() => setPicked(file)}>
          <span className="library-file-glyph" data-kind={kind}><LibraryIcon name={kind} /></span>
          <span title={file.name}>{file.name}</span>{picked?.id === file.id ? <IconCheckOutline16 /> : null}
        </button></li>;
      })}
    </ul> : null}
    {page?.next ? <Button variant="outlined" size="s" disabled={state.busy} onClick={state.more}>加载更多</Button> : null}
  </Modal>;
}
