import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import type {
  ManagedConnection, ManagedModel, ModelCategory, ModelChatCompatibility, ModelPolicy, ModelProvider, ModelRegistry, ModelScope,
} from "../server/contracts/ds-models";
import { OpenAiBudget } from "./OpenAiBudget";
import { errorMessages as chatErrors } from "./chat-session";
import "./ds-model-management.css";

const providers: Record<ModelProvider, string> = { deepseek: "DeepSeek", google: "Google Gemini", openai: "OpenAI" };
const scopes: Record<ModelScope, string> = { admins: "仅管理员", percentage: "按用户比例开放", all: "全部用户" };
const categories: Record<ModelCategory, string> = {
  everyday: "日常与快速回答",
  reasoning: "复杂任务与推理",
  specialized: "专用模型",
  other: "其他／待分类",
};
const chatProtocols: Record<ModelChatCompatibility, string> = {
  text_chat: "已接入文本聊天",
  interactions_agent: "当前聊天暂未适配 · 需要 Interactions API 的 Agent 协议",
  audio_transcription: "当前聊天暂未适配 · 需要音频转写或 Live API",
  unsupported_protocol: "当前聊天暂未适配 · 需要专用协议或媒体处理",
};
const pageSize = 12;

const messages: Record<string, string> = {
  ADMIN_REQUIRED: "当前账户没有 DS 管理员权限。",
  ADMIN_UNAVAILABLE: "暂时无法核验管理员状态，请刷新后台重试。",
  AUTH_UNAVAILABLE: "暂时无法核验登录状态，请刷新后台重试。",
  CSRF_REJECTED: "安全校验失败，请从 DS 站内重新打开管理后台。",
  AUTHENTICATION_REQUIRED: "请先登录 DS。",
  SESSION_INVALID: "当前会话已失效，请重新登录。",
  ADMIN_CONTEXT_CHANGED: "当前账户已切换，请刷新管理后台。",
  ELIGIBILITY_REQUIRED: "请先在 DS 账户页完成准入要求，再测试模型。",
  INVALID_REQUEST: "请检查表单内容。",
  MODEL_STATE_CHANGED: "模型或凭据在测试期间发生变化。请刷新后按当前设置重新测试。",
  MODEL_REGISTRY_CHANGED: "配置已变化，请刷新模型接入后重试。",
  MODEL_LABEL_CONTAINS_KEY: "显示名称中不能包含 API Key，请改用其他名称。",
  MODEL_USE_ROTATION: "此供应商已有连接，请在该连接中更换 Key。",
  MODEL_ENCRYPTION_UNAVAILABLE: "服务器暂时无法读取或保存加密凭据。",
  MODEL_ADMIN_UNAVAILABLE: "DS 暂时无法完成这项模型操作。",
  MODEL_HTTP_ERROR: "DS 收到了无法识别的 HTTP 错误响应。请刷新后台后重试。",
  MODEL_RESPONSE_INVALID: "DS 返回了无法识别的响应。请刷新后台确认操作结果后再重试。",
  MODEL_NETWORK_ERROR: "浏览器无法连接 DS 服务。请检查网络后刷新后台确认操作结果。",
  MODEL_REQUEST_TIMEOUT: "等待 DS 响应超时。请刷新后台确认操作结果后再重试。",
  MODEL_LIST_EMPTY: "供应商返回的列表没有可导入的型号。",
  MODEL_UNAVAILABLE: "模型当前不可用或已关闭。",
  MODEL_DISABLED: "此模型或其供应商连接已停用。",
  MODEL_CHAT_UNSUPPORTED: "当前聊天暂未适配此模型。",
  PROVIDER_KEY_INVALID: "供应商拒绝了 API Key，请检查凭据。",
  PROVIDER_DENIED: "供应商拒绝了请求，请检查项目权限或 API 限制。",
  PROVIDER_QUOTA: "供应商配额不足或频率受限。",
  PROVIDER_TIMEOUT: "等待供应商超时。",
  PROVIDER_REDIRECT: "供应商模型列表返回了意外的跳转。请求已停止。",
  PROVIDER_MODEL_UNAVAILABLE: "供应商暂时无法提供此模型。",
  PROVIDER_INVALID_RESPONSE: "供应商返回了无法识别的模型列表或测试结果。",
  PROVIDER_LIST_TOO_LARGE: "供应商模型列表超过本次导入上限。",
  PROVIDER_UNAVAILABLE: "暂时无法连接供应商，请稍后重试。",
  PROVIDER_REQUEST_FAILED: "供应商未能完成请求。",
  PROVIDER_EMPTY_RESPONSE: "供应商没有返回可验证的文本。",
  GENERATION_LIMIT: "已达到 DS 生成频率、并发或用量上限，请稍后重试。",
  GENERATION_TIMEOUT: "等待模型生成超时。",
  GENERATION_CANCELED: "生成已停止。",
  PROVIDER_OUTPUT_LIMIT: "供应商返回内容超过 DS 测试输出限制。",
  PROVIDER_GENERATION_INCOMPLETE: "供应商未完成这次生成。",
  PROVIDER_STREAM_INTERRUPTED: "供应商响应中断，请重试。",
  PROVIDER_CONTENT_BLOCKED: "供应商拦截了本次测试生成。",
  CHAT_DISABLED: "DS 暂停生成请求。",
  CHAT_UNAVAILABLE: "DS 暂时无法完成模型生成测试。",
  DUPLICATE_REQUEST: "这次测试已经提交，请刷新后查看状态。",
  REQUEST_CANCELLED: "请求已停止。",
  OPENAI_PROJECT_KEY_REQUIRED: "请使用专用 OpenAI Project API Key。",
  ...Object.fromEntries(Object.entries(chatErrors).filter(([code]) => code.startsWith("OPENAI_"))),
};

const stages: Record<string, string> = {
  request: "请求校验",
  authorization: "管理员身份核验",
  credential: "凭据加密",
  provider_discovery: "供应商模型列表校验",
  registry_lookup: "现有模型配置查询",
  registry_write: "模型配置写入",
  registry_response: "已保存配置读取",
  generation: "单模型生成测试",
};
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const rayPattern = /^[a-f0-9]{16}-[a-z]{3}$/i;

class ModelRequestError extends Error {
  readonly reference: string | null;
  readonly stage: string | null;

  constructor(readonly code: string, readonly status?: number, headers?: Headers, upstreamRequestId?: unknown) {
    super(messages[code]);
    const requestId = typeof upstreamRequestId === "string" && requestIdPattern.test(upstreamRequestId)
      ? upstreamRequestId : headers?.get("X-DS-Request-Id");
    const ray = headers?.get("CF-Ray");
    this.reference = requestId && requestIdPattern.test(requestId) ? requestId : ray && rayPattern.test(ray) ? ray : null;
    const stage = headers?.get("X-DS-Model-Stage") ?? "";
    this.stage = Object.hasOwn(stages, stage) ? stages[stage] : null;
  }
}

async function readModelResponse(response: Response) {
  const body: unknown = await response.json().catch(() => null);
  const result = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (!response.ok) {
    const code = typeof result?.error === "string" && Object.hasOwn(messages, result.error) ? result.error : "MODEL_HTTP_ERROR";
    throw new ModelRequestError(code, response.status, response.headers, result?.requestId);
  }
  if (!result) throw new ModelRequestError("MODEL_RESPONSE_INVALID", response.status, response.headers);
  return result;
}

type RegistryView = ModelRegistry & { usageOnly?: boolean };

async function readRegistryResponse(response: Response): Promise<RegistryView> {
  const result = await readModelResponse(response);
  if (!Array.isArray(result.connections)) throw new ModelRequestError("MODEL_RESPONSE_INVALID", response.status, response.headers);
  return { connections: result.connections as ManagedConnection[],
    usageOnly: typeof result.usageOnly === "boolean" ? result.usageOnly : undefined };
}

function ScopeFields({ value, onChange, disabled }: { value: ModelPolicy; onChange: (value: ModelPolicy) => void; disabled: boolean }) {
  return <div className="ds-model-fields">
    <label className="account-field">开放范围
      <select disabled={disabled} value={value.mode} onChange={event => {
        const mode = event.currentTarget.value as ModelScope;
        onChange({ mode, percent: mode === "percentage" ? value.percent : 0 });
      }}>
        {Object.entries(scopes).map(([mode, description]) => <option key={mode} value={mode}>{description}</option>)}
      </select>
    </label>
    {value.mode === "percentage" && <label className="account-field">合格普通用户比例（%）
      <input type="number" min={0} max={100} step={1} required disabled={disabled} value={Number.isNaN(value.percent) ? "" : value.percent}
        onChange={event => onChange({ ...value, percent: event.currentTarget.valueAsNumber })} />
    </label>}
  </div>;
}

function DateLabel({ timestamp }: { timestamp: number }) {
  const date = new Date(timestamp * 1000);
  return <time dateTime={date.toISOString()}>{date.toLocaleString("zh-CN")}</time>;
}

function PasswordField({ title = "API Key", disabled }: { title?: string; disabled: boolean }) {
  return <label className="account-field">{title}
    <input name="apiKey" type="password" required maxLength={1024} disabled={disabled}
      autoComplete="off" autoCapitalize="off" spellCheck={false} />
  </label>;
}

type Mutate = (body: Record<string, unknown>, notice: string, test?: boolean) => Promise<boolean>;

function ImportForm({ available, busy, mutate }: { available: ModelProvider[]; busy: boolean; mutate: Mutate }) {
  const [provider, setProvider] = useState<ModelProvider>(available[0]);
  const [scope, setScope] = useState<ModelPolicy>({ mode: "admins", percent: 0 });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void mutate({ action: "import", provider, name: data.get("name"), apiKey: data.get("apiKey"), ...(provider === "openai" ? { mode: "admins", percent: 0 } : scope) },
      "已导入供应商目录。已接入聊天的型号可以单独测试生成。").then(saved => {
      if (saved) form.reset();
    });
  }

  return <section className="placeholder-panel ds-model-panel" aria-labelledby="ds-model-import">
    <h3 id="ds-model-import">导入模型</h3>
    <form className="account-form" onSubmit={submit}>
      <div className="ds-model-fields">
        <label className="account-field">供应商
          <select value={provider} disabled={busy} onChange={event => setProvider(event.currentTarget.value as ModelProvider)}>
            {available.map(key => <option key={key} value={key}>{providers[key]}</option>)}
          </select>
        </label>
        <label className="account-field">连接名称
          <input key={provider} name="name" defaultValue={providers[provider]} required maxLength={128} disabled={busy} />
        </label>
      </div>
      <PasswordField disabled={busy} />
      {provider === "openai" ? <p>连接及新发现的模型默认停用。验证后可逐个设置开放范围。</p>
        : <ScopeFields value={scope} onChange={setScope} disabled={busy} />}
      <div className="account-actions"><Button type="submit" disabled={busy}>导入模型</Button></div>
    </form>
  </section>;
}

function ModelEditor({ model, busy, connection, mutate, usageOnly }: {
  model: ManagedModel; busy: boolean; connection: ManagedConnection; mutate: Mutate; usageOnly: boolean;
}) {
  const [scope, setScope] = useState<ModelPolicy>({ mode: model.mode, percent: model.percent });
  const [removing, setRemoving] = useState(false);
  const fields = { id: model.id, revision: model.revision };
  const number = new Intl.NumberFormat("zh-CN");
  const tokenLimit = (value: number | null) => value === null ? "供应商未提供" : number.format(value);
  const capability = model.thinkingCapability;

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const presentation = {
      category: data.get("category"),
      family: String(data.get("family") || "").trim() || null,
      version: String(data.get("version") || "").trim() || null,
      recommended: data.has("recommended"),
      sortOrder: Number(data.get("sortOrder")),
    };
    void mutate({ action: "update_model", ...fields, name: data.get("name"), enabled: data.has("enabled"), ...scope, presentation },
      "模型设置已保存，新请求将使用此设置。");
  }

  return <section className="ds-model-editor" aria-label="模型详情">
    <h5>{model.name}</h5>
    <p className="ds-model-external-id"><code>{model.externalId}</code></p>
    <dl className="ds-model-facts">
      <div><dt>目录状态</dt><dd>{model.available ? "供应商列表中可用" : "供应商列表中已不可用"}</dd></div>
      {model.providerGenerationUnavailable && <div><dt>最近生成结果</dt><dd>供应商暂不可用 · 可重新测试生成</dd></div>}
      <div><dt>文本聊天</dt><dd>{chatProtocols[model.chatCompatibility]}</dd></div>
      <div><dt>后台生成测试</dt><dd>{model.verifiedAt ? <>已验证 · <DateLabel timestamp={model.verifiedAt} /></> : "尚未验证生成"}</dd></div>
      <div><dt>输入 token 上限</dt><dd>{tokenLimit(model.inputTokenLimit)}</dd></div>
      <div><dt>输出 token 上限</dt><dd>{tokenLimit(model.outputTokenLimit)}</dd></div>
      <div><dt>上下文窗口</dt><dd>{tokenLimit(model.contextWindow)}</dd></div>
      <div><dt>聊天思考设置</dt><dd>{model.chatCompatibility !== "text_chat" ? "当前聊天暂未适配" :
        capability.status === "unknown" ? "档位待确认" : capability.status === "unsupported" ? "未提供档位" :
          capability.budget ? `${number.format(capability.budget.min)}–${number.format(capability.budget.max)} token` :
            capability.levels.join("、") || "供应商默认"}</dd></div>
      {capability.reasoningModes?.length ? <div><dt>推理模式</dt><dd>{capability.reasoningModes.map(mode => mode === "pro" ? "Pro" : "标准").join("、")}</dd></div> : null}
    </dl>
    {model.removed ? <div className="account-actions">
      <Button type="button" variant="outlined" disabled={busy}
        onClick={() => void mutate({ action: "restore_model", ...fields }, "已恢复模型，开放范围为仅管理员。")}>恢复模型</Button>
    </div> : <>
      <form className="account-form" onSubmit={save}>
        <label className="account-field">模型展示名称
          <input name="name" defaultValue={model.name} required maxLength={128} disabled={busy} />
        </label>
        <div className="ds-model-fields">
          <label className="account-field">用途分类
            <select name="category" defaultValue={model.category} disabled={busy}>
              {Object.entries(categories).map(([key, description]) => <option key={key} value={key}>{description}</option>)}
            </select>
          </label>
          <label className="account-field">家族
            <input name="family" defaultValue={model.family ?? ""} maxLength={128} disabled={busy} />
          </label>
          <label className="account-field">版本
            <input name="version" defaultValue={model.version ?? ""} maxLength={128} disabled={busy} />
          </label>
          <label className="account-field">排序（较小值排在前面）
            <input name="sortOrder" type="number" min={0} max={9999} step={1} required defaultValue={model.sortOrder} disabled={busy} />
          </label>
        </div>
        <label><input type="checkbox" name="recommended" defaultChecked={model.recommended} disabled={busy} /> 在聊天选择面板推荐</label>
        <ScopeFields value={scope} onChange={setScope} disabled={busy || model.chatCompatibility !== "text_chat"
          || model.provider === "openai" && !model.verifiedAt} />
        <label><input type="checkbox" name="enabled" defaultChecked={model.enabled}
          disabled={busy || (model.provider === "openai" && (model.chatCompatibility !== "text_chat" || (!model.enabled && !model.verifiedAt)))} /> 启用模型</label>
        {model.provider === "openai" && model.chatCompatibility === "text_chat" && !model.verifiedAt &&
          <p>{usageOnly ? "测试生成通过后可启用。" : "请先核对价格并启用赠额预算，再测试当前 Key。测试成功后可启用模型。"}</p>}
        <div className="account-actions">
          <Button type="submit" disabled={busy}>保存模型</Button>
          <Button type="button" variant="outlined"
            disabled={busy || !model.available || model.chatCompatibility !== "text_chat"
              || (model.provider !== "openai" && (!model.enabled || !connection.enabled))}
            onClick={() => void mutate({ id: model.id }, "实际文本生成已验证。", true)}>测试生成</Button>
          <Button type="button" variant="dangerOutlined" disabled={busy} aria-expanded={removing}
            onClick={() => setRemoving(current => !current)}>移除模型</Button>
        </div>
      </form>
      {removing && <div className="ds-model-confirm">
        <p>移除会阻止新调用并重置开放范围。可以恢复为仅管理员。</p>
        <div className="account-actions">
          <Button type="button" variant="dangerOutlined" disabled={busy}
            onClick={() => void mutate({ action: "remove_model", ...fields }, "模型已移除。")}>确认移除模型</Button>
          <Button type="button" variant="outlined" disabled={busy} onClick={() => setRemoving(false)}>取消</Button>
        </div>
      </div>}
    </>}
  </section>;
}

function ConnectionCard({ connection, busy, mutate, usageOnly }: {
  connection: ManagedConnection; busy: boolean; mutate: Mutate; usageOnly: boolean;
}) {
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState("");
  const [rotating, setRotating] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { provider, revision, models } = connection;
  const model = models.find(item => item.id === selected);
  const currentPage = Math.min(page, Math.max(0, Math.ceil(models.length / pageSize) - 1));
  const base = { provider, revision };

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void mutate({ action: "update_connection", ...base, name: data.get("name"), enabled: data.has("enabled") }, "连接设置已保存。");
  }

  function rotate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void mutate({ action: "rotate", ...base, apiKey: new FormData(form).get("apiKey") },
      "Key 已更换，模型列表已验证。").then(saved => {
      if (saved) {
        form.reset();
        setRotating(false);
      }
    });
  }

  return <section className="placeholder-panel ds-model-panel" aria-labelledby={"ds-model-connection-" + provider}>
    <div className="ds-model-card-heading">
      <h3 id={"ds-model-connection-" + provider}>{connection.name}</h3>
      <p>{providers[provider]} · {connection.enabled ? "已启用" : "已停用"}</p>
    </div>
    <p>API Key <bdi>{connection.maskedKey}</bdi> · 模型列表验证于 <DateLabel timestamp={connection.discoveredAt} /></p>
    <details>
      <summary>连接设置</summary>
      <form key={revision} className="account-form" onSubmit={save}>
        <label className="account-field">连接名称
          <input name="name" defaultValue={connection.name} required maxLength={128} disabled={busy} />
        </label>
        <label><input type="checkbox" name="enabled" defaultChecked={connection.enabled} disabled={busy} /> 启用连接</label>
        <div className="account-actions"><Button type="submit" disabled={busy}>保存连接</Button></div>
      </form>
      <div className="account-actions">
        <Button type="button" variant="outlined" disabled={busy} aria-expanded={rotating}
          onClick={() => setRotating(current => !current)}>更换 Key</Button>
        <Button type="button" variant="outlined" disabled={busy}
          onClick={() => void mutate({ action: "rediscover", ...base }, "已重新读取供应商模型列表。")}>重新发现</Button>
        <Button type="button" variant="dangerOutlined" disabled={busy} aria-expanded={removing}
          onClick={() => setRemoving(current => !current)}>移除连接</Button>
      </div>
      {rotating && <form className="account-form" onSubmit={rotate}>
        <PasswordField title="新 API Key" disabled={busy} />
        <div className="account-actions"><Button type="submit" disabled={busy}>验证并更换</Button></div>
      </form>}
      {removing && <div className="ds-model-confirm">
        <p>移除连接会删除已保存的 Key、停用关联模型并重置开放范围。</p>
        <div className="account-actions">
          <Button type="button" variant="dangerOutlined" disabled={busy}
            onClick={() => void mutate({ action: "remove_connection", ...base }, "连接已移除。")}>确认移除连接</Button>
          <Button type="button" variant="outlined" disabled={busy} onClick={() => setRemoving(false)}>取消</Button>
        </div>
      </div>}
    </details>
    <h4>模型</h4>
    {models.length === 0 ? <p>没有已导入的模型。</p> : <ul className="ds-model-list">
      {models.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map(item => <li key={item.id}>
        <button type="button" aria-pressed={item.id === selected} onClick={() => setSelected(item.id)}>
          <span>{item.name}</span>
          <small>{item.removed ? "已移除" : item.chatCompatibility !== "text_chat" ? "当前聊天暂未适配"
            : !item.available || item.providerGenerationUnavailable ? "供应商不可用" : !item.enabled || !connection.enabled ? "已停用"
            : item.mode === "percentage" ? item.percent + "% 普通用户" : scopes[item.mode]}</small>
        </button>
      </li>)}
    </ul>}
    {models.length > pageSize && <div className="account-actions">
      <Button type="button" variant="outlined" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</Button>
      <Button type="button" variant="outlined" disabled={(currentPage + 1) * pageSize >= models.length}
        onClick={() => setPage(currentPage + 1)}>下一页</Button>
    </div>}
    {model && <ModelEditor key={model.id + ":" + model.revision} model={model} connection={connection}
      busy={busy} mutate={mutate} usageOnly={usageOnly} />}
  </section>;
}

export function DsModelManagement({ context }: { context: string }) {
  const [registry, setRegistry] = useState<RegistryView>();
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<ModelRequestError | null>(null);
  const active = useRef<AbortController | null>(null);

  const request = useCallback(async (input?: Record<string, unknown>, notice = "", test = false) => {
    if (active.current) return false;
    const controller = new AbortController();
    active.current = controller;
    setPending(test ? "正在测试生成…" : input ? "正在保存模型配置…" : "正在读取模型接入…");
    setNotice("");
    setError(null);
    const headers = { "X-DS-CSRF": "1", "X-DS-Admin-Context": context };
    const timeout = test ? undefined : AbortSignal.timeout(75_000);
    const signal = timeout ? AbortSignal.any([controller.signal, timeout]) : controller.signal;
    try {
      const response = await fetch("/api/admin/models" + (test ? "/test" : ""), {
        method: input ? "POST" : "GET", cache: "no-store", redirect: "error",
        headers: input ? { ...headers, "Content-Type": "application/json" } : headers,
        body: input ? JSON.stringify(input) : undefined, signal,
      });
      let latest: RegistryView;
      if (test) {
        const result = await readModelResponse(response);
        if (result.verified !== true) {
          throw new ModelRequestError("MODEL_RESPONSE_INVALID", response.status, response.headers, result.requestId);
        }
        const fresh = await fetch("/api/admin/models", { cache: "no-store", redirect: "error", headers, signal });
        latest = await readRegistryResponse(fresh);
      } else {
        latest = await readRegistryResponse(response);
      }
      if (controller.signal.aborted) return false;
      setRegistry(previous => ({ ...latest, usageOnly: latest.usageOnly ?? previous?.usageOnly }));
      setNotice(notice);
      return true;
    } catch (failure) {
      if (!controller.signal.aborted) {
        const diagnostic = timeout?.aborted ? new ModelRequestError("MODEL_REQUEST_TIMEOUT")
          : failure instanceof ModelRequestError ? failure : new ModelRequestError("MODEL_NETWORK_ERROR");
        if (["ADMIN_REQUIRED", "AUTHENTICATION_REQUIRED", "SESSION_INVALID", "ADMIN_CONTEXT_CHANGED"].includes(diagnostic.code)) {
          setRegistry(undefined);
        }
        setError(diagnostic);
      }
      return false;
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending("");
      }
    }
  }, [context]);

  useEffect(() => {
    void request();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [request]);

  const busy = Boolean(pending);
  const usageOnly = registry?.usageOnly === true;
  const openAI = registry?.connections.find(connection => connection.provider === "openai");
  const available = (Object.keys(providers) as ModelProvider[])
    .filter(provider => !registry?.connections.some(connection => connection.provider === provider));
  return <div className="ds-model-management" aria-busy={busy}>
    <div className="ds-model-toolbar">
      <Button variant="outlined" type="button" disabled={busy} onClick={() => void request()}>刷新模型接入</Button>
      {(pending || notice) && <p role="status">{pending || notice}</p>}
    </div>
    {error && <p role="alert">
      {error.message}
      <small className="ds-model-diagnostic">
        {[error.stage, error.code, error.status && "HTTP " + error.status, error.reference && "请求编号 " + error.reference]
          .filter(Boolean).join(" · ")}
      </small>
    </p>}
    {registry && <>
      {registry.connections.length === 0 && <p>尚未连接模型供应商。</p>}
      {available.length > 0 && <ImportForm key={available.join("-")} available={available} busy={busy} mutate={request} />}
      {registry.connections.map(connection => <ConnectionCard key={connection.provider} connection={connection} busy={busy}
        mutate={request} usageOnly={usageOnly} />)}
      {openAI ? <OpenAiBudget context={context} models={openAI.models} usageOnly={usageOnly} /> : null}
    </>}
  </div>;
}
