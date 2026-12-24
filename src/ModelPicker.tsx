import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { modelProviders, type ChatModel } from "../server/contracts/ds-models";
import { thinkingChoiceAllowed, type ChatThinkingCapability, type OpenAIReasoningMode, type ThinkingChoice } from "../server/contracts/task11-chat";
import { IconArrowLeftOutline16, IconCheckOutline16, IconChevronRightOutline14, IconCloseOutline16 } from "./icons";
import { animatePanelBounds } from "./deepseek-ui/motion";
import "./model-picker.css";

const providerLabels: Record<string, string> = { deepseek: "DeepSeek", google: "Google Gemini", openai: "OpenAI GPT" };
const providerLabel = (provider: string) => providerLabels[provider] ?? provider;
const isFlash = (model: ChatModel) => model.id === "deepseek-flash" || model.externalId === "deepseek-v4-flash";
const normalize = (value: string) => value.normalize("NFKC").toLowerCase();

function outsidePanel(panel: HTMLDialogElement, x: number, y: number) {
  const bounds = panel.getBoundingClientRect();
  return x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom;
}

export function modelAvailabilityLabel(model: ChatModel) {
  switch (model.availability) {
    case "unsupported": return "当前聊天暂未适配";
    case "provider_unavailable": return "供应商暂不可用";
    case "disabled": return "已停用";
    default: return "";
  }
}

function positionModelPicker(panel: HTMLDialogElement, trigger: HTMLButtonElement, full: boolean, quickHeight: number) {
  const viewport = window.visualViewport;
  const { clientWidth, clientHeight } = document.documentElement;
  const left = Math.max(0, viewport?.offsetLeft ?? 0);
  const top = Math.max(0, viewport?.offsetTop ?? 0);
  const width = Math.min(clientWidth - left, viewport?.width ?? clientWidth);
  const height = Math.min(clientHeight - top, viewport?.height ?? clientHeight);
  if (width <= 0 || height <= 0) return;
  const bottom = top + height;
  const sheet = width <= 600 && full;
  const marginX = Math.min(12, width / 8);
  const marginY = Math.min(12, height / 8);
  const desiredHeight = full ? 448 : quickHeight;
  let panelWidth = width;
  let panelLeft = left;
  let panelTop = bottom - Math.min(desiredHeight, height - marginY);
  let panelHeight = bottom - panelTop;
  if (!sheet) {
    const anchor = trigger.getBoundingClientRect();
    const topLimit = top + marginY;
    const bottomLimit = bottom - marginY;
    const above = Math.min(anchor.top - 8, bottomLimit);
    const below = Math.max(anchor.bottom + 8, topLimit);
    const aboveHeight = above - topLimit;
    const belowHeight = bottomLimit - below;
    panelWidth = Math.min(full ? 432 : 320, width - 2 * marginX);
    panelLeft = Math.min(Math.max(anchor.left, left + marginX), left + width - panelWidth - marginX);
    if (aboveHeight >= Math.min(desiredHeight, 256) || (aboveHeight >= belowHeight && aboveHeight >= 176)) {
      panelHeight = Math.min(desiredHeight, aboveHeight);
      panelTop = above - panelHeight;
    } else if (belowHeight >= 176) {
      panelHeight = Math.min(desiredHeight, belowHeight);
      panelTop = below;
    } else {
      panelHeight = Math.min(desiredHeight, bottomLimit - topLimit);
      panelTop = bottomLimit - panelHeight;
    }
  }
  panel.toggleAttribute("data-sheet", sheet);
  panel.toggleAttribute("data-short", panelHeight < 250);
  panel.style.setProperty("--picker-width", panelWidth + "px");
  panel.style.setProperty("--picker-height", panelHeight + "px");
  panel.style.setProperty("--picker-left", panelLeft + "px");
  panel.style.setProperty("--picker-top", panelTop + "px");
}

interface ModelPickerProps {
  models: ChatModel[];
  selectedId: string | null;
  selectedModel?: ChatModel | null;
  onSelect: (id: string) => void;
  thinking: ThinkingPickerProps;
  free?: { modelId: string; thinking: "off" | "low"; exhausted: boolean; walletCharging: boolean };
  disabled?: boolean;
}

export function ModelPicker({ models, selectedId, selectedModel, onSelect, thinking, free, disabled }: ModelPickerProps) {
  const title = useId();
  const panelId = useId();
  const searchId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const motion = useRef<Animation | null>(null);
  const previousView = useRef(false);
  const backdropPressed = useRef(false);
  const [opened, setOpened] = useState(false);
  const [full, setFull] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(new Set());

  const current = models.find(model => model.id === selectedId) ?? selectedModel;
  const flash = models.find(model => model.id === free?.modelId) ?? models.find(isFlash);
  const quickModels = flash && flash.id !== current?.id ? [flash, ...(current ? [current] : [])] : current ? [current] : [];
  const capability = thinking.capability;
  const name = current?.version && !current.name.includes(current.version) ? current.name + " " + current.version : current?.name;
  const tier = capability?.status === "supported" ? "思考" + thinkingChoiceLabel(thinking.value) : undefined;
  const paid = free?.walletCharging ? "付费" : "付费暂不可用";
  const term = normalize(query.trim());
  const catalog = useMemo(() => {
    if (!full) return [];
    return [...models].sort((left, right) =>
      left.sortOrder - right.sortOrder || left.name.localeCompare(right.name, "zh-Hans") ||
      left.externalId.localeCompare(right.externalId)).map(model => ({
        model,
        fields: normalize([model.name, model.family, model.version, providerLabel(model.provider), model.provider, model.externalId]
          .filter(Boolean).join(" ")),
      }));
  }, [models, full]);
  const groups = new Map<ChatModel["provider"], ChatModel[]>();
  if (full) {
    const tokens = term ? term.split(/\s+/) : [];
    for (const { model, fields } of catalog) {
      if (!tokens.every(token => fields.includes(token))) continue;
      const group = groups.get(model.provider);
      if (group) group.push(model);
      else groups.set(model.provider, [model]);
    }
  }
  const orderedProviders = [...groups.keys()].sort((a, b) => modelProviders.indexOf(a) - modelProviders.indexOf(b));
  const modelCount = Array.from(groups.values()).reduce((sum, group) => sum + group.length, 0);
  const quickHeight = 154 + quickModels.length * 46 + (capability?.status === "supported" ? 94 : 0)
    + (capability?.reasoningModes?.length ? 44 : 0) + (typeof thinking.value === "number" ? 52 : 0);

  useLayoutEffect(() => {
    const panel = dialog.current;
    const source = trigger.current;
    if (!opened || !panel || !source) return;
    const initial = !panel.open;
    const viewChanged = previousView.current !== full;
    const from = !initial && viewChanged ? panel.getBoundingClientRect() : undefined;
    if (initial || viewChanged) motion.current?.cancel();
    positionModelPicker(panel, source, full, quickHeight);
    if (initial) {
      panel.showModal();
      panel.querySelector<HTMLElement>("[data-model-row][aria-current=true]:not(:disabled)")?.focus({ preventScroll: true });
    } else if (viewChanged) {
      const destination = full
        ? (window.matchMedia("(pointer: coarse)").matches ? backButton.current : search.current)
        : expandButton.current;
      destination?.focus({ preventScroll: true });
    }
    if (from) motion.current = animatePanelBounds(panel, from);
    previousView.current = full;
  }, [opened, full, quickHeight]);

  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [term]);

  useEffect(() => {
    const panel = dialog.current;
    const source = trigger.current;
    if (!opened || !panel || !source) return;
    const viewport = window.visualViewport;
    let frame = 0;
    const schedulePosition = (event?: Event) => {
      if (frame || (event?.target instanceof Node && panel.contains(event.target))) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (panel.open) positionModelPicker(panel, source, full, quickHeight);
      });
    };
    const observer = new ResizeObserver(() => schedulePosition());
    // Composer position can change when a neighboring sidebar changes width.
    for (let ancestor: HTMLElement | null = source; ancestor; ancestor = ancestor.parentElement) observer.observe(ancestor);
    window.addEventListener("resize", schedulePosition);
    window.addEventListener("scroll", schedulePosition, true);
    viewport?.addEventListener("resize", schedulePosition);
    viewport?.addEventListener("scroll", schedulePosition);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedulePosition);
      window.removeEventListener("scroll", schedulePosition, true);
      viewport?.removeEventListener("resize", schedulePosition);
      viewport?.removeEventListener("scroll", schedulePosition);
    };
  }, [opened, full, quickHeight]);

  function open() {
    setQuery("");
    setSearchCollapsed(new Set());
    setFull(false);
    setExpanded(new Set(current ? [current.provider] : flash ? [flash.provider] : []));
    setOpened(true);
  }

  function close() {
    backdropPressed.current = false;
    dialog.current?.close();
    motion.current?.cancel();
    setOpened(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function moveFocus(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && event.target === search.current) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement;
    if (target !== search.current && !target.hasAttribute("data-model-row")) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-model-row]:not(:disabled)"))
      .filter(node => !node.closest("[inert]") && node.getClientRects().length);
    const index = items.indexOf(target);
    const destination = event.key === "ArrowDown" ? items[index + 1] : items[index - 1] ?? search.current;
    if (!destination) return;
    event.preventDefault();
    destination.focus();
  }

  function row(model: ChatModel) {
    const availability = modelAvailabilityLabel(model) || (current === model && !models.includes(model) ? "当前目录不可用" : "");
    const selected = model.id === selectedId;
    const pricing = free && (!free.exhausted && model.id === free.modelId
      ? free.thinking === "off" ? "仅关闭思考可用免费额度" : "仅低档思考可用免费额度" : paid);
    return (
      <li key={model.id}>
        <button type="button" className="model-picker-row" data-model-row disabled={Boolean(availability)}
          aria-current={selected || undefined} onClick={() => { onSelect(model.id); close(); }}>
          <span className="model-picker-row-name">
            <strong>{model.name}</strong>
            {availability ? <small>{availability}</small> :
              model.version && !model.name.includes(model.version) ? <small>{model.version}</small> : null}
          </span>
          {availability || !pricing ? null : <small className="model-picker-payment">{pricing}</small>}
          {selected ? <span className="model-picker-current" aria-hidden="true"><IconCheckOutline16 /></span> : null}
        </button>
      </li>
    );
  }

  return (
    <>
      <button type="button" className="chat-option-button model-picker-trigger" aria-haspopup="dialog" aria-expanded={opened}
        aria-controls={panelId} aria-label={"模型，" + (name ?? "请选择模型") + (tier ? "，" + tier : "")}
        data-selected={Boolean(current) || undefined} disabled={disabled} ref={trigger} onClick={open}>
        <span className="chat-option-value">{name ?? "选择模型"}</span>
        {tier ? <span className="chat-option-tier">{tier}</span> : null}
        <span className="chat-option-arrow" aria-hidden="true"><IconChevronRightOutline14 /></span>
      </button>
      <dialog id={panelId} ref={dialog} className="model-picker" data-model-layout={full ? "catalog" : "compact"}
        aria-labelledby={title} onKeyDown={moveFocus} onCancel={event => { event.preventDefault(); close(); }}
        onPointerDown={event => {
          if (!event.isPrimary) return;
          backdropPressed.current = event.target === event.currentTarget
            && outsidePanel(event.currentTarget, event.clientX, event.clientY);
        }}
        onPointerCancel={event => { if (event.isPrimary) backdropPressed.current = false; }}
        onClick={event => {
          const pressed = backdropPressed.current;
          backdropPressed.current = false;
          if (pressed && event.target === event.currentTarget && outsidePanel(event.currentTarget, event.clientX, event.clientY)) close();
        }}>
        <div className="model-picker-body">
          <header className="model-picker-header">
            {full ? <button type="button" ref={backButton} className="model-picker-icon" aria-label="返回快捷模型"
              onClick={() => setFull(false)}><IconArrowLeftOutline16 /></button> : null}
            <h2 id={title}>选择模型</h2>
            {full ? <span className="model-picker-count" role="status">{modelCount} 个模型</span> : null}
            <button type="button" className="model-picker-icon" aria-label="关闭模型选择" onClick={close}><IconCloseOutline16 /></button>
          </header>
          {full ? <div className="model-picker-catalog">
            <div className="model-picker-search-wrap">
              <label className="sr-only" htmlFor={searchId}>搜索全部可见模型</label>
              <input id={searchId} ref={search} type="search" value={query} autoComplete="off" className="model-picker-search"
                placeholder="搜索模型或厂商" onChange={event => {
                  setQuery(event.target.value);
                  setSearchCollapsed(new Set());
                }} />
            </div>
            <div className="model-picker-results" ref={results}>
              {modelCount === 0 ? <p className="model-picker-empty">{term ? "没有匹配的模型。试试厂商名称或其他关键词。" : "当前没有可用模型。"}</p> : null}
              {orderedProviders.map(provider => {
                const modelsInGroup = groups.get(provider) ?? [];
                const showGroup = term ? !searchCollapsed.has(provider) : expanded.has(provider);
                const groupId = panelId + "-" + provider;
                return <section key={provider} className="model-picker-provider">
                  <h3><button type="button" className="model-picker-group" aria-expanded={showGroup} aria-controls={groupId}
                    onClick={() => {
                      const update = term ? setSearchCollapsed : setExpanded;
                      update(previous => {
                        const next = new Set(previous);
                        if (next.has(provider)) next.delete(provider);
                        else next.add(provider);
                        return next;
                      });
                    }}>
                    <strong>{providerLabel(provider)}</strong>
                    <small>{modelsInGroup.length} 个</small>
                    <span className="model-picker-group-arrow" aria-hidden="true"><IconChevronRightOutline14 /></span>
                  </button></h3>
                  <div id={groupId} className="model-picker-group-body" data-expanded={showGroup}
                    ref={node => { if (node) node.inert = !showGroup; }}>
                    <ul className="model-picker-list">{modelsInGroup.map(row)}</ul>
                  </div>
                </section>;
              })}
            </div>
          </div> : <div className="model-picker-quick">
            <ul className="model-picker-list" aria-label="快捷模型">{quickModels.map(row)}</ul>
            {current && capability ? <ThinkingPicker {...thinking} key={current.id} capability={capability} free={free && {
              expected: current.id === free.modelId && !free.exhausted ? free.thinking : undefined, paid,
            }} /> : null}
            <button type="button" ref={expandButton} className="model-picker-expand" onClick={() => setFull(true)}>
              <span>查看全部模型</span><IconChevronRightOutline14 />
            </button>
          </div>}
        </div>
      </dialog>
    </>
  );
}

export const thinkingLevelLabels = {
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
} as const;

export function thinkingChoiceLabel(choice: ThinkingChoice) {
  if (typeof choice === "number") return "预算 " + choice + " token";
  if (choice === "default") return "供应商默认";
  if (choice === "off") return "关闭";
  if (choice === "dynamic") return "动态预算";
  return thinkingLevelLabels[choice];
}

interface ThinkingPickerProps {
  capability?: ChatThinkingCapability;
  value: ThinkingChoice;
  onChange: (choice: ThinkingChoice) => void;
  reasoningMode?: OpenAIReasoningMode;
  onReasoningModeChange?: (mode: OpenAIReasoningMode) => void;
  disabled?: boolean;
}

function ThinkingPicker({ capability, value, onChange, reasoningMode, onReasoningModeChange, disabled, free }:
  ThinkingPickerProps & { capability: ChatThinkingCapability; free?: { expected?: ThinkingChoice; paid: string } }) {
  const rangeId = useId();
  const detailId = useId();
  const budgetId = useId();
  const modeId = useId();
  const track = useRef<HTMLDivElement>(null);
  const dragBounds = useRef<DOMRect>();
  const { budget, canDisable, defaultBehavior, levels, status } = capability;
  const choices: ThinkingChoice[] = [...(canDisable ? ["off" as const] : []), ...levels];
  if (budget?.dynamic) choices.push("dynamic");
  const effective = value === "default" && defaultBehavior !== "unknown" && defaultBehavior !== "unsupported" ? defaultBehavior : value;
  const selected = choices.indexOf(effective);
  const hasScale = choices.length > 1;
  const label = status === "supported" ? thinkingChoiceLabel(effective) : "不可调节";
  const payment = free ? free.expected === value ? "可用免费额度" : free.paid : "";
  if (status !== "supported") {
    return <div className="thinking-picker"><div className="thinking-picker-head"><span>思考档位</span><small>{label}</small></div></div>;
  }

  function followPointer(event: PointerEvent<HTMLInputElement>) {
    if (!dragBounds.current || !track.current) return;
    const { left, width } = dragBounds.current;
    track.current.style.setProperty("--thinking-drag", String(Math.max(0, Math.min(1, (event.clientX - left) / width))));
  }

  function stopDragging() {
    dragBounds.current = undefined;
    track.current?.removeAttribute("data-dragging");
    track.current?.style.removeProperty("--thinking-drag");
  }

  return (
    <div className="thinking-picker">
      <div className="thinking-picker-head">
        <label htmlFor={hasScale ? rangeId : budget ? budgetId : undefined}>思考档位</label>
        <small data-billing={payment || undefined} key={label + payment}>{label}{payment ? <span>{payment}</span> : null}</small>
      </div>
      {hasScale ? <>
        <div className="thinking-scale" ref={track}
          style={{ "--thinking-position": Math.max(0, selected) / (choices.length - 1) } as CSSProperties}>
          <div className="thinking-track" aria-hidden="true">
            <span className="thinking-track-fill" />
            <span className="thinking-thumb-path" data-unset={selected < 0 || undefined}><span className="thinking-thumb" /></span>
          </div>
          <input id={rangeId} type="range" min={0} max={choices.length - 1} step={1} value={Math.max(0, selected)}
            disabled={disabled} aria-describedby={detailId} aria-valuetext={label}
            onChange={event => onChange(choices[event.currentTarget.valueAsNumber])}
            onPointerDown={event => {
              if (!event.isPrimary || event.button !== 0 || !track.current) return;
              dragBounds.current = track.current.querySelector(".thinking-track")?.getBoundingClientRect();
              track.current.setAttribute("data-dragging", "");
              followPointer(event);
            }}
            onPointerMove={followPointer} onPointerUp={stopDragging} onPointerCancel={stopDragging}
            onLostPointerCapture={stopDragging} onBlur={stopDragging} />
        </div>
        <div className="thinking-ticks" style={{ "--thinking-steps": choices.length } as CSSProperties}>
          {choices.map(choice => <button key={choice} type="button" data-thinking-choice={choice}
            tabIndex={-1} disabled={disabled} aria-pressed={choice === effective}
            onClick={() => onChange(choice)}>{thinkingChoiceLabel(choice)}</button>)}
        </div>
      </> : choices.length === 1 && effective !== choices[0] ? <button type="button" className="thinking-option" data-thinking-choice={choices[0]} disabled={disabled}
        onClick={() => onChange(choices[0])}>{thinkingChoiceLabel(choices[0])}</button> : null}
      <p id={detailId} className="sr-only">{payment}</p>
      <div className="thinking-picker-options">
        {value !== "default"
          ? <button type="button" className="thinking-option" data-thinking-choice="default" disabled={disabled} onClick={() => onChange("default")}>恢复默认</button> : null}
        {budget && typeof value !== "number" ? <button type="button" className="thinking-option" disabled={disabled}
          onClick={() => onChange(budget.min)}>自定预算</button> : null}
        {capability.reasoningModes?.length && onReasoningModeChange ? <div className="thinking-picker-mode">
          <label htmlFor={modeId}>推理模式</label>
          <select id={modeId} disabled={disabled} value={reasoningMode ?? capability.defaultReasoningMode}
            onChange={event => {
              const mode = capability.reasoningModes?.find(item => item === event.currentTarget.value);
              if (mode) onReasoningModeChange(mode);
            }}>
            {capability.reasoningModes.map(mode => <option key={mode} value={mode}>{mode === "pro" ? "Pro" : "标准"}</option>)}
          </select>
        </div> : null}
      </div>
      {budget && typeof value === "number" && thinkingChoiceAllowed(capability, value) ? (
        <div className="thinking-picker-budget">
          <label htmlFor={budgetId}>思考预算 {value} token</label>
          <input id={budgetId} type="range" min={budget.min} max={budget.max} value={value} disabled={disabled}
            aria-valuetext={value + " token"} onChange={event => onChange(event.currentTarget.valueAsNumber)} />
        </div>
      ) : null}
    </div>
  );
}
