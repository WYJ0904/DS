import { useEffect, useId, useRef, useState } from "react";
import type { HistoryIndexAction, HistoryRetrievalSettings as Settings } from "../server/contracts/ds-history-retrieval";
import { HistoryError } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { Button } from "./deepseek-ui/Button";
import { continueHistoryIndex, historyRecallSettings, retrievalDisabled, type HistoryRecallMode } from "./history-retrieval-api";
import { visibleRoleName, type RoleOption } from "./role-api";

const recallModes = {
  off: "关闭",
  conversation: "仅当前会话的有效分支",
  role: "当前角色的未归档会话",
} satisfies Record<HistoryRecallMode, string>;

export function HistoryRetrievalSettings({ context, roles, onSessionIssue }: {
  context: string;
  roles: readonly RoleOption[];
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const heading = useId();
  const [selectedRole, selectRole] = useState("general");
  const roleRef = roles.some(role => role.id === selectedRole) ? selectedRole : "general";
  const [settings, setSettings] = useState<Settings>();
  const [mode, setMode] = useState<HistoryRecallMode>("off");
  const [hidden, setHidden] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, refresh] = useState(0);
  const saving = useRef<AbortController>();
  const indexing = useRef<AbortController>();
  const [indexAction, setIndexAction] = useState<HistoryIndexAction>();
  const [indexNotice, setIndexNotice] = useState("");
  const [indexError, setIndexError] = useState("");
  const current = settings?.roleRef === roleRef ? settings : undefined;
  useEffect(() => () => { indexing.current?.abort(); }, [context]);

  useEffect(() => {
    const controller = new AbortController();
    void historyRecallSettings(context, roleRef, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setSettings(next);
      setMode(next.mode);
      setHidden(false);
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      if (retrievalDisabled(failure)) setHidden(true);
      else if (failure instanceof HistoryError && isSessionIssue(failure.message)) onSessionIssue(context, failure.message);
      else setError("暂时无法读取历史召回设置。");
    });
    return () => {
      controller.abort();
      saving.current?.abort();
    };
  }, [context, roleRef, revision, onSessionIssue]);

  async function save() {
    if (!current || current.mode === mode || saving.current) return;
    const controller = new AbortController();
    saving.current = controller;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const next = await historyRecallSettings(context, roleRef, controller.signal, { mode, revision: current.revision });
      if (controller.signal.aborted) return;
      setSettings(next);
      setMode(next.mode);
      setNotice("历史召回设置已保存。");
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof HistoryError && isSessionIssue(failure.message)) onSessionIssue(context, failure.message);
      else if (failure instanceof HistoryError && failure.status === 409) {
        setError("设置已在其他设备更新，请查看最新设置后重试。");
        refresh(value => value + 1);
      } else setError("暂时无法保存设置，请重试。");
    } finally {
      if (saving.current === controller) {
        saving.current = undefined;
        if (!controller.signal.aborted) setPending(false);
      }
    }
  }

  async function manageIndex(action: HistoryIndexAction) {
    if (indexing.current) return;
    const controller = new AbortController();
    indexing.current = controller;
    setIndexAction(action);
    setIndexNotice("");
    setIndexError("");
    try {
      let progress = await continueHistoryIndex(context, controller.signal, action);
      while (!progress.complete) progress = await continueHistoryIndex(context, controller.signal);
      if (!controller.signal.aborted) setIndexNotice(action === "clear" ? "历史索引已清除。" : "历史索引已重建。");
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof HistoryError && isSessionIssue(failure.message)) onSessionIssue(context, failure.message);
      else setIndexError(action === "clear" ? "暂时无法清除历史索引。" : "索引重建中断，请重试。");
    } finally {
      if (indexing.current === controller) {
        indexing.current = undefined;
        if (!controller.signal.aborted) setIndexAction(undefined);
      }
    }
  }

  if (hidden || (!settings && !error)) return null;
  return <section className="settings-section history-recall-setting" aria-labelledby={heading}>
    <h2 id={heading}>历史自动召回</h2>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="history-recall-field">
        <label htmlFor={heading + "-role"}>角色</label>
        <select id={heading + "-role"} className="history-control" value={roleRef} disabled={pending} onChange={event => {
          selectRole(event.target.value);
          setError("");
          setNotice("");
        }}>
          {roles.map(role => <option key={role.id} value={role.id}>{visibleRoleName(role, roles)}</option>)}
        </select>
      </div>
      <div className="history-recall-field">
        <label htmlFor={heading + "-mode"}>自动召回范围</label>
        <select id={heading + "-mode"} className="history-control" value={current ? mode : "off"} disabled={!current || pending}
          onChange={event => setMode(event.target.value as HistoryRecallMode)}>
          {Object.entries(recallModes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </div>
      <button type="submit" className="history-control" disabled={!current || current.mode === mode || pending}>
        {pending ? "正在保存…" : "保存设置"}
      </button>
    </form>
    {!current && !error ? <p className="history-note" role="status">正在读取设置…</p> : null}
    {error ? <p className="history-note" role="alert">{error}{" "}
      {!current ? <button type="button" className="history-control" onClick={() => {
        setError("");
        refresh(value => value + 1);
      }}>重试</button> : null}
    </p> : null}
    {notice ? <p className="history-note" role="status">{notice}</p> : null}
    {settings ? <section aria-labelledby={heading + "-index"}>
      <h3 id={heading + "-index"}>历史索引</h3>
      <p className="history-note">原始聊天和保存的记忆会保留。</p>
      <div className="history-index-actions">
        <Button variant="outlined" size="s" disabled={Boolean(indexAction)}
          onClick={() => void manageIndex("rebuild")}>重建历史索引</Button>
        <Button variant="dangerOutlined" size="s" disabled={Boolean(indexAction)}
          onClick={() => void manageIndex("clear")}>清除历史索引</Button>
      </div>
      {indexAction || indexNotice ? <p className="history-note" role="status">
        {indexAction === "clear" ? "正在清除索引…" : indexAction === "rebuild" ? "正在重建索引…" : indexNotice}
      </p> : null}
      {indexError ? <p className="history-note" role="alert">{indexError}</p> : null}
    </section> : null}
  </section>;
}
