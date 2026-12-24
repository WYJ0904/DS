import { Button } from "./deepseek-ui/Button";
import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { HistoryError, timestampDate, type HistoryTarget } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { IconPaperclipOutline16 } from "./icons";
import { formatImportBytes, importApi, importChunk, importJobPath, importJson, type ImportAttachmentCapacity,
  type ImportItem, type ImportItems, type ImportJob, type ImportList } from "./history-import-api";
import "./history-import.css";

const phaseLabels: Record<ImportJob["phase"], string> = {
  uploading: "上传文件", scanning: "检查导出文件", ready: "确认导入", importing: "导入对话",
  complete: "导入结果", cancelled: "已取消", failed: "处理失败",
};

const itemLabels: Record<ImportItem["status"], string> = {
  ready: "可导入", duplicate: "已有此会话，可跳过", invalid: "无法恢复", pending: "等待导入",
  imported: "已导入", skipped: "已跳过", failed: "导入失败",
};

const fallbackJsonLimit = 4 * 1024 ** 2;

const errorLabels: Record<string, string> = {
  IMPORT_EXPIRED: "临时文件已过期，请重新选择导出文件。",
  IMPORT_BUSY: "另一个窗口正在处理此作业。请稍后恢复。",
  IMPORT_FILE_CHANGED: "文件与已上传部分不一致。请选择原文件。",
  IMPORT_PHASE_CHANGED: "作业状态已更新，请重新打开进度。",
  IMPORT_NOT_FOUND: "此导入作业已不可访问。",
  IMPORT_UNAVAILABLE: "导入暂时不可用，请稍后重试。",
  IMPORT_DISABLED: "当前环境暂未启用对话导入。",
  IMPORT_LIMIT_REACHED: "当前账户有未完成的导入或已达到临时配额。可继续或取消先前的作业。",
  IMPORT_SELECTION_INVALID: "所选会话已发生变化，请重新打开预览后确认。",
  IMPORT_STORAGE_UNAVAILABLE: "暂时无法读取已上传的分块，请恢复作业后重试。",
  INVALID_DEEPSEEK_ARCHIVE: "文件损坏或不符合 DeepSeek 官方导出结构。请重新导出后重试。",
  UNSUPPORTED_DEEPSEEK_EXPORT: "此导出格式或版本暂不支持。请选择兼容的 DeepSeek 官方 ZIP 或单会话 JSON。",
  DEEPSEEK_EXPORT_TOO_LARGE: "文件内容超出解析限制。可按会话分次导入。",
};

const warningLabels: Record<string, string> = {
  DEEPSEEK_INDEX_COUNT_MISMATCH: "会话索引与实际消息数量不同，以归档中的会话内容为准。",
  DEEPSEEK_CURRENT_PATH_INFERRED: "导出缺少当前分支信息，已按能够恢复的消息路径选定分支。",
  DEEPSEEK_ATTACHMENTS_MISSING: "部分附件在导出中只有元数据。",
  DEEPSEEK_ATTACHMENTS_UNSUPPORTED: "部分附件原件未通过格式或完整性检查，或超出可用容量。",
  DEEPSEEK_FRAGMENTS_PRESERVED_AS_SOURCE: "部分消息片段只能在 JSON 导出中查看。",
};

function errorLabel(code: string) {
  return errorLabels[code] ?? `处理失败（${code}）。`;
}

function dateLabel(value: number | string | null) {
  if (value === null) return "";
  const date = timestampDate(value);
  return Number.isFinite(date.valueOf()) ? date.toLocaleDateString("zh-CN") : "";
}

function canSelect(item: ImportItem) {
  return item.status === "ready" || item.status === "duplicate";
}

function needsAttention(job: ImportJob) {
  return !job.expired && (job.phase === "complete" ? job.importFailedCount > 0 : job.phase !== "cancelled");
}

function ImportJobList({ jobs, busy, onOpen }: { jobs: ImportJob[]; busy: boolean; onOpen: (job: ImportJob) => void }) {
  return <ul className="history-import-list">
    {jobs.map(job => <li key={job.id}>
      <span>{job.name}<small>{job.expired && job.phase !== "complete" && job.phase !== "cancelled" ? "已过期" : phaseLabels[job.phase]}</small></span>
      <button type="button" className="history-control" disabled={busy} onClick={() => onOpen(job)}
        aria-label={`打开 ${job.name} 作业`}>打开</button>
    </li>)}
  </ul>;
}

function ImportProgress({ job }: { job: ImportJob }) {
  const upload = job.phase === "uploading";
  const scanning = job.phase === "scanning";
  const value = upload ? job.uploadedBytes : scanning ? job.scannedCount : job.importedCount + job.skippedCount + job.importFailedCount;
  const max = upload ? job.size : scanning ? job.sessionCount : job.selectedCount;
  const units = upload ? `${formatImportBytes(value)} / ${formatImportBytes(max)}` : max ? `${value} / ${max} 个会话` : "正在读取文件目录…";
  const label = phaseLabels[job.phase];
  return <div className="history-import-progress">
    <div role="status">{label} · {units}</div>
    <progress aria-label={label} max={max || 1} value={max ? value : undefined} />
    {job.preparingAttachments ? <p role="status" className="history-import-meta">正在校验及保存图片原件，可稍后继续。</p> : null}
  </div>;
}

function AttachmentCapacity({ capacity }: { capacity: ImportAttachmentCapacity }) {
  return <p className="history-import-meta">
    {capacity.enabled ? <>
      历史图片原件每张上限 {formatImportBytes(capacity.maxOriginalBytes)}。
      {typeof capacity.maxPerSession === "number" ? `每个会话最多 ${capacity.maxPerSession} 张。` : null}
      本账户已保存 {formatImportBytes(capacity.usedBytes)}，原件共用站点的 {formatImportBytes(capacity.accountLimitBytes)} 存储额度。
    </> : "当前环境仅保存新导入附件的元数据。"}
  </p>;
}

function ImportSummary({ job }: { job: ImportJob }) {
  const preview = job.phase === "ready";
  const start = dateLabel(job.startAt);
  const end = dateLabel(job.endAt);
  const stats = preview ? [
    ["会话", job.sessionCount], ["消息", job.messageCount], ["含分支", job.branchingCount],
    ["可完整导入", job.completeCount], ["需降级处理", job.degradedCount], ["缺失附件", job.missingAttachments],
    ["可跳过", job.duplicates], ["无法恢复", job.failedCount],
  ] : [["成功", job.importedCount], ["跳过", job.skippedCount], ["失败", job.importFailedCount], ["降级导入", job.importedDegradedCount]];
  const attachmentStats = preview ? [["预计可恢复原件", job.recoverableAttachments], ["预计无法恢复原件", job.unrecoveredAttachments]]
    : [["已恢复原件", job.recoveredAttachments], ["未恢复原件", job.unrecoveredAttachments]];
  return <>
    {preview ? <p className="history-import-meta">
      {job.version ? `DeepSeek v${job.version}` : "DeepSeek"}{start && end ? ` · ${start} 至 ${end}` : ""}
    </p> : null}
    <dl className="history-import-summary" aria-label={preview ? "预览统计" : "导入统计"}>
      {[...stats, ...attachmentStats.filter(([, count]) => count !== undefined)]
        .map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}
    </dl>
  </>;
}

interface Props {
  context: string;
  onOpen: (target: HistoryTarget) => void;
  onInherit: () => void;
  onChange: () => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}

interface Selection {
  include: boolean;
  ids: Set<string>;
}

export function DeepSeekHistoryImport({ context, onOpen, onInherit, onChange, onSessionIssue }: Props) {
  const [catalog, setCatalog] = useState<ImportList>();
  const [loading, setLoading] = useState(true);
  const [available, setAvailable] = useState(true);
  const [open, setOpen] = useState(false);
  const [job, setJob] = useState<ImportJob>();
  const [file, setFile] = useState<File>();
  const [items, setItems] = useState<ImportItems>();
  const [selected, setSelected] = useState<Selection>({ include: false, ids: new Set() });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [cancelPrompt, setCancelPrompt] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const operation = useRef<AbortController>();
  const headingId = useId();
  const lastPhase = useRef<ImportJob["phase"]>();

  useEffect(() => {
    const controller = new AbortController();
    void importJson<ImportList>(context, importApi, controller.signal).then((data) => {
      if (!controller.signal.aborted) { setCatalog(data); setLoading(false); }
    }, (failure: unknown) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      if (failure instanceof HistoryError) {
        if (failure.status === 404 || failure.status === 501 || failure.message === "IMPORT_DISABLED") setAvailable(false);
        if (isSessionIssue(failure.message)) onSessionIssue(context, failure.message);
      }
    });
    return () => { controller.abort(); operation.current?.abort(); };
  }, [context, onSessionIssue]);

  useLayoutEffect(() => {
    if (!open) return;
    const node = dialog.current;
    node?.showModal();
    title.current?.focus();
    return () => { node?.close(); trigger.current?.focus(); };
  }, [open]);

  const phase = job?.phase;
  useEffect(() => {
    if (lastPhase.current !== phase && (phase === "ready" || phase === "complete" || phase === "failed" || phase === "cancelled")) {
      title.current?.focus();
    }
    lastPhase.current = phase;
  }, [phase]);

  if (!available || loading) return null;

  function remember(next: ImportJob) {
    setJob(next);
    setCatalog(previous => previous ? { ...previous, jobs: [next, ...previous.jobs.filter(item => item.id !== next.id)] } : previous);
  }

  function pause() {
    operation.current?.abort();
    operation.current = undefined;
    setBusy(false);
  }

  function close() {
    pause();
    if (job?.importedCount) onChange();
    setOpen(false);
    setDragging(false);
    setCancelPrompt(false);
  }

  function report(failure: unknown) {
    if (failure instanceof HistoryError) {
      if (isSessionIssue(failure.message)) onSessionIssue(context, failure.message);
      else setError(errorLabel(failure.message));
    } else setError("连接中断。可重新打开作业以读取已保存的进度。");
  }

  function run(action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError("");
    void action(controller.signal).catch((failure: unknown) => {
      if (!controller.signal.aborted) report(failure);
    }).finally(() => {
      if (operation.current === controller) {
        operation.current = undefined;
        setBusy(false);
      }
    });
  }

  async function readJob(id: string, signal: AbortSignal) {
    return (await importJson<{ job: ImportJob }>(context, importJobPath(id), signal)).job;
  }

  async function changeJob(current: ImportJob, action: string, signal: AbortSignal, data?: object) {
    return (await importJson<{ job: ImportJob }>(context, importJobPath(current.id) + "/" + action, signal, "POST", data,
      action === "step" ? 5 * 60_000 : undefined)).job;
  }

  function itemsPage(id: string, offset: number, signal: AbortSignal) {
    return importJson<ImportItems>(context, importJobPath(id) + "/items?offset=" + offset, signal);
  }

  async function readItems(id: string, signal: AbortSignal, offset = 0) {
    const next = await itemsPage(id, offset, signal);
    signal.throwIfAborted();
    setItems(previous => !offset || !previous ? next : { ...next, items: [...previous.items, ...next.items] });
  }

  async function show(next: ImportJob, signal: AbortSignal) {
    signal.throwIfAborted();
    remember(next);
    if (next.phase === "ready" || next.phase === "complete" || next.phase === "cancelled") await readItems(next.id, signal);
  }

  async function drive(current: ImportJob, signal: AbortSignal) {
    let next = current;
    await show(next, signal);
    while (next.phase === "scanning" || next.phase === "importing") {
      const importing = next.phase === "importing";
      next = await changeJob(next, importing ? "step" : "scan", signal);
      signal.throwIfAborted();
      if (importing && next.importedCount > current.importedCount && next.phase !== "importing") onChange();
      await show(next, signal);
    }
  }

  function resetJob(next?: ImportJob) {
    setItems(undefined);
    setSelected({ include: false, ids: new Set() });
    setFile(undefined);
    setCancelPrompt(false);
    setError("");
    setJob(next);
  }

  function openJob(entry: ImportJob) {
    resetJob(entry);
    run(async signal => show(await readJob(entry.id, signal), signal));
  }

  function openPicker() {
    resetJob();
    setOpen(true);
    run(async signal => {
      const next = await importJson<ImportList>(context, importApi, signal);
      signal.throwIfAborted();
      setCatalog(next);
    });
  }

  function choose(candidate: File) {
    setDragging(false);
    if (busy || (job && job.phase !== "uploading")) return;
    setError("");
    setFile(undefined);
    if (!/\.(zip|json)$/i.test(candidate.name)) { setError("请选择 DeepSeek 官方导出的 ZIP 或单会话 JSON 文件。"); return; }
    if (candidate.size === 0) { setError("选中的文件为空，请重新导出。"); return; }
    const json = /\.json$/i.test(candidate.name);
    const limit = json ? catalog?.maxJsonBytes ?? fallbackJsonLimit : catalog?.maxBytes;
    if (limit !== undefined && candidate.size > limit) {
      setError(`${json ? "单会话 JSON" : "ZIP"} 超过 ${formatImportBytes(limit)} 上限。`
        + (json ? "请选择体积较小的会话。" : "可在本机解包后分次选择官方会话 JSON。"));
      return;
    }
    if (job && (candidate.size !== job.size || candidate.name.normalize("NFC").trim() !== job.name)) {
      setError(errorLabels.IMPORT_FILE_CHANGED);
      return;
    }
    setFile(candidate);
  }

  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (busy) return;
    const files = event.dataTransfer.files;
    if (files.length === 1) choose(files[0]);
    else setError("每次请选择一个导出文件。");
  }

  function upload() {
    if (!file) return;
    const selectedFile = file;
    run(async signal => {
      let next = job ? await readJob(job.id, signal)
        : (await importJson<{ job: ImportJob }>(context, importApi, signal, "POST", { name: selectedFile.name, size: selectedFile.size })).job;
      signal.throwIfAborted();
      remember(next);
      // Replay existing upload chunks too. The server verifies the original bytes before accepting new chunks.
      const chunkBytes = next.chunkBytes;
      for (let offset = 0; next.phase === "uploading" && offset < selectedFile.size; offset += chunkBytes) {
        next = await importChunk(context, next.id, offset / chunkBytes, selectedFile.slice(offset, offset + chunkBytes), signal);
        signal.throwIfAborted();
        remember(next);
      }
      setFile(undefined);
      await drive(next, signal);
    });
  }

  async function selectedSessionIds(id: string, signal: AbortSignal) {
    if (selected.include) return [...selected.ids];
    if (!selected.ids.size) return null;
    const ids: string[] = [];
    let offset: number | null = 0;
    do {
      const page: ImportItems = await itemsPage(id, offset, signal);
      ids.push(...page.items.filter(item => canSelect(item) && !selected.ids.has(item.sessionId)).map(item => item.sessionId));
      if (page.nextOffset !== null && page.nextOffset <= offset) throw new HistoryError("IMPORT_UNAVAILABLE", 503);
      offset = page.nextOffset;
    } while (offset !== null);
    return ids;
  }

  const active = !job?.expired && (phase === "uploading" || phase === "scanning" || phase === "importing");
  const choosing = !job || (phase === "uploading" && !job.expired && !busy);
  const ready = phase === "ready" && !job?.expired;
  const finished = phase === "complete" || phase === "cancelled";
  const cancellable = active || ready || (phase === "failed" && !job?.expired);
  const selectableCount = job ? job.sessionCount - job.failedCount : 0;
  const count = selected.include ? selected.ids.size : selectableCount - selected.ids.size;
  const fileName = job?.name ?? file?.name;
  const bytes = job?.size ?? file?.size;
  const fileFormat = job?.format.toUpperCase() ?? (fileName && /\.json$/i.test(fileName) ? "JSON" : "ZIP");
  const jobs = catalog?.jobs ?? [];
  const activeJobs = jobs.filter(needsAttention);
  const previousJobs = jobs.filter(item => !needsAttention(item));

  return <section className="settings-section history-import-setting" aria-labelledby={headingId}>
    <div className="history-import-row">
      <div>
        <h2 id={headingId}>从 DeepSeek 导入对话</h2>
        {activeJobs.length ? <p role="status">有待处理的导入作业。</p> : null}
      </div>
      <div className="role-actions">
        <Button ref={trigger} type="button" variant="outlined" aria-haspopup="dialog" onClick={openPicker}>从 DeepSeek 导入</Button>
        <Button type="button" variant="outlined" aria-haspopup="dialog" onClick={onInherit}>从历史继承</Button>
      </div>
    </div>
    {open ? <dialog ref={dialog} className="history-dialog history-import-dialog" aria-labelledby={headingId + "-dialog"}
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <h2 ref={title} id={headingId + "-dialog"} tabIndex={-1}>{phase ? phaseLabels[phase] : "从 DeepSeek 导入对话"}</h2>
      {fileName && bytes !== undefined ? <p className="history-confirm-name">{fileName}<small className="history-import-file-meta">
        {fileFormat} · {formatImportBytes(bytes)}</small></p> : null}
      {error ? <p className="history-import-error" role="alert">{error}</p> : null}
      {job?.expired && (!finished || job.importFailedCount > 0) ? <p role="status">{errorLabels.IMPORT_EXPIRED}</p> : null}
      {choosing ? <>
        <div className="history-import-drop" data-dragging={dragging || undefined} onDragOver={(event) => {
          if (!Array.from(event.dataTransfer.types).includes("Files")) return;
          event.preventDefault();
          if (!busy) setDragging(true);
        }} onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
        }} onDrop={drop}>
          <input type="file" ref={picker} hidden accept=".zip,.json,application/zip,application/x-zip-compressed,application/json"
            aria-label="DeepSeek 导出文件" onChange={event => {
              const candidate = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (candidate) choose(candidate);
            }} />
          <Button type="button" variant="outlined" disabled={busy} onClick={() => picker.current?.click()}>
            <IconPaperclipOutline16 />{job ? "重新选择原文件" : "选择文件"}
          </Button>
          <p>{job ? "选择原文件继续上传。" : "可拖入 DeepSeek 导出的 ZIP 或 JSON。"}</p>
          {!job && catalog ? <small className="history-import-meta">ZIP 上限 {formatImportBytes(catalog.maxBytes)} · 单会话 JSON 上限 {formatImportBytes(catalog.maxJsonBytes ?? fallbackJsonLimit)}</small> : null}
        </div>
        {!job && !file ? <>
          {activeJobs.length ? <section className="history-import-previous" aria-label="待处理的导入作业">
            <h3>待处理的导入作业</h3>
            <ImportJobList jobs={activeJobs} busy={busy} onOpen={openJob} />
          </section> : null}
          {previousJobs.length ? <details className="history-import-previous">
            <summary>最近的导入作业</summary>
            <ImportJobList jobs={previousJobs} busy={busy} onOpen={openJob} />
          </details> : null}
        </> : null}
      </> : null}
      {job && active ? <ImportProgress job={job} /> : null}
      {job && (ready || finished) ? <ImportSummary job={job} /> : null}
      {catalog?.attachments && (!job || ready) ? <AttachmentCapacity capacity={catalog.attachments} /> : null}
      {job?.error ? <p className="history-import-error" role="alert">{errorLabel(job.error)}</p> : null}
      {ready ? <>
        <p>预览与恢复所用的暂存文件最多保留 24 小时。</p>
        <div className="history-import-selection" role="group" aria-label="选择要导入的会话">
          <span role="status">已选 {count} 个会话</span>
          <button type="button" className="history-control" disabled={busy || count >= selectableCount}
            onClick={() => setSelected({ include: false, ids: new Set() })}>选中全部</button>
          <button type="button" className="history-control" disabled={busy || count === 0}
            onClick={() => setSelected({ include: true, ids: new Set() })}>取消全选</button>
        </div>
      </> : null}
      {items?.items.length && (ready || finished) ? <ul className="history-import-list history-import-sessions" aria-label={ready ? "预览会话" : "会话结果"}>
        {items.items.map(item => {
          const title = item.title || "未命名对话";
          const originals = ready ? item.recoverableAttachments : item.recoveredAttachments;
          const unavailable = item.unrecoveredAttachments;
          return <li key={item.sessionId}>
            <div>
              {ready && canSelect(item) ? <label>
                <input type="checkbox" checked={selected.include === selected.ids.has(item.sessionId)} disabled={busy} onChange={(event) => {
                  const ids = new Set(selected.ids);
                  if (event.currentTarget.checked === selected.include) ids.add(item.sessionId);
                  else ids.delete(item.sessionId);
                  setSelected({ ...selected, ids });
                }} /> <span>{title}</span>
              </label> : <span>{title}</span>}
              <small>{itemLabels[item.status]} · {item.messageCount} 条消息 · {item.branchCount} 条分支{item.missingAttachments ? ` · ${item.missingAttachments} 个附件缺少原件` : ""}</small>
              {originals !== undefined && unavailable !== undefined && originals + unavailable > 0 ? <small>
                {ready ? "预计可恢复" : "已恢复"} {originals} 个原件 · {ready ? "预计无法恢复" : "未恢复"} {unavailable} 个
              </small> : null}
              {item.error ? <small>{errorLabel(item.error)}</small> : null}
              {item.warnings.length ? <details><summary>处理说明</summary>
                <ul>{item.warnings.map((warning, index) => <li key={index}>{warningLabels[warning] ?? warning}</li>)}</ul>
              </details> : null}
            </div>
            {item.conversationId && finished && ["imported", "skipped"].includes(item.status) ? <button type="button" className="history-control"
              aria-label={`查看 ${title}`} onClick={() => { close(); onOpen({ id: item.conversationId! }); }}>查看对话</button> : null}
          </li>;
        })}
      </ul> : null}
      {items?.nextOffset != null && job && (ready || finished) ? <button type="button" className="history-control" disabled={busy}
        onClick={() => run(signal => readItems(job.id, signal, items.nextOffset ?? 0))}>显示更多会话</button> : null}
      {cancelPrompt ? <p role="status">取消后会删除临时文件。已经完整导入的对话会保留。</p> : null}
      <div className="history-dialog-actions history-import-actions">
        <Button type="button" variant="outlined" onClick={close}>{active ? "稍后继续" : "关闭"}</Button>
        {phase === "complete" && job && job.importedCount + job.skippedCount > 0 && !busy ? <Button type="button"
          variant="outlined" onClick={() => { close(); onInherit(); }}>从历史继承</Button> : null}
        {job && cancellable && !cancelPrompt ? <Button type="button" variant="outlined" onClick={() => { pause(); setCancelPrompt(true); }}>取消作业</Button> : null}
        {job && cancelPrompt ? <Button type="button" variant="dangerOutlined"  disabled={busy} onClick={() => run(async signal => {
          const next = await changeJob(job, "cancel", signal);
          signal.throwIfAborted();
          setCancelPrompt(false);
          onChange();
          await show(next, signal);
        })}>确认取消</Button> : null}
        {!cancelPrompt && choosing && file ? <Button type="button" variant="primary"  disabled={busy}
          onClick={upload}>{job ? "继续上传" : "上传并预览"}</Button> : null}
        {!cancelPrompt && job && ready ? <Button type="button" variant="primary"  disabled={busy || count < 1}
          onClick={() => run(async signal => {
            const sessionIds = await selectedSessionIds(job.id, signal);
            await drive(await changeJob(job, "confirm", signal, { sessionIds }), signal);
          })}>
          确认导入 {count} 个会话</Button> : null}
        {!cancelPrompt && job && !job.expired && (phase === "scanning" || phase === "importing") && !busy ? <Button type="button" variant="primary"
          onClick={() => run(async signal => drive(await readJob(job.id, signal), signal))}>继续处理</Button> : null}
        {!cancelPrompt && job && !job.expired && phase === "complete" && job.importFailedCount > 0 ? <Button type="button" variant="primary"
           disabled={busy} onClick={() => run(async signal => drive(await changeJob(job, "retry", signal), signal))}>重试失败部分</Button> : null}
        {job && !busy && !cancelPrompt && !cancellable ? <Button type="button" variant="outlined" onClick={() => resetJob()}>选择其他文件</Button> : null}
      </div>
    </dialog> : null}
  </section>;
}
