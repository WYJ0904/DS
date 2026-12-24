import type { ModelMessage } from "../contracts/chat";
import type { ChatWebCall, ChatWebEvidence } from "../contracts/ds-tools";
import type { ThinkingParameters } from "../ds-models/thinking";
import { fallbackWebTitle, providerWebUrl, webMetadataText } from "./web-metadata";

export const deepSeekResponsesEndpoint = "https://api.deepseek.com/responses";
const maxCalls = 32;
const maxSources = 32;

export function deepSeekProSearchBody(model: string, messages: readonly ModelMessage[], output: number,
  parameters: ThinkingParameters, disableThinking: boolean) {
  const effort = disableThinking ? "none" : parameters.reasoning_effort;
  return {
    model, instructions: messages[0].content, input: messages.slice(1),
    max_output_tokens: output, stream: true, tools: [{ type: "web_search" }],
    ...(effort === undefined ? {} : { reasoning: { effort } }),
  };
}

const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : null;
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Only the final Responses output may contribute public sources and tool usage. */
export class DeepSeekResponsesWebStream {
  readonly evidence: ChatWebEvidence = {
    mode: "search", calls: [], sources: [], complete: false, anomalies: [],
    usage: { search: null, fetch: null, imageSearch: null },
  };
  private readonly calls = new Map<string, ChatWebCall>();

  constructor(private readonly secrets: readonly string[]) {}

  observe(event: Record<string, unknown>): ChatWebCall | undefined {
    if (event.type === "response.web_search_call.in_progress" || event.type === "response.web_search_call.searching") {
      return this.addCall(event.item_id, "search", "running");
    }
    if (event.type === "response.web_search_call.completed") {
      const id = this.callId(event.item_id);
      if (!id || this.calls.get(id)?.state === "completed") return;
      return this.addCall(id, this.calls.get(id)?.action ?? "search", "completed");
    }
    if (event.type === "response.output_item.done") return this.readCall(event.item);
  }

  finish(response: Record<string, unknown>, complete: boolean) {
    const usage = object(response.usage);
    const tools = object(usage?.server_tool_use);
    if (usage) {
      this.evidence.usage.search = tools ? count(tools.tool_search) : 0;
      this.evidence.usage.fetch = tools ? count(tools.tool_fetch) : 0;
      this.evidence.usage.imageSearch = tools ? count(tools.tool_image_search) ?? 0 : 0;
    }
    if (Array.isArray(response.output)) {
      for (const value of response.output.slice(0, 128)) {
        const item = object(value);
        if (item?.type !== "web_search_call") continue;
        this.readCall(item);
        if (item.status !== "completed") continue;
        const action = object(item.action);
        if (action?.type === "search" && Array.isArray(action.sources)) {
          for (const source of action.sources.slice(0, maxSources)) this.addSource(source);
        } else if (action?.type === "open_page") {
          this.addSource(object(item.page) ?? action);
        }
      }
    }
    const unresolved = [...this.calls.values()].filter(call => call.state === "running");
    for (const call of unresolved) this.addCall(call.id, call.action, "failed", "PROVIDER_WEB_INCOMPLETE");
    if (unresolved.length) this.evidence.anomalies.push("WEB_CALL_RESULT_MISSING");
    this.evidence.complete = complete && unresolved.length === 0;
  }

  private callId(value: unknown) {
    return typeof value === "string" && /^[a-zA-Z0-9_-]{1,96}$/u.test(value)
      ? webMetadataText(value, 96, this.secrets) : null;
  }

  private addCall(value: unknown, action: ChatWebCall["action"], state: ChatWebCall["state"], error: string | null = null) {
    const id = this.callId(value);
    if (!id || (!this.calls.has(id) && this.calls.size >= maxCalls)) return;
    const previous = this.calls.get(id);
    if (previous && (previous.state === state && previous.action === action
      || previous.state !== "running" && state === "running")) return;
    const call: ChatWebCall = { id, tool: action === "search" ? "search" : "read", action, state, error };
    this.calls.set(id, call);
    this.evidence.calls = [...this.calls.values()];
    return call;
  }

  private readCall(value: unknown) {
    const item = object(value);
    if (item?.type !== "web_search_call") return;
    const type = object(item.action)?.type;
    const action = type === "open_page" || type === "find_in_page" ? type : "search";
    const state = item.status === "completed" ? "completed"
      : item.status === "failed" || item.status === "incomplete" ? "failed" : "running";
    return this.addCall(item.id, action, state, state === "failed" ? "PROVIDER_WEB_CALL_FAILED" : null);
  }

  private addSource(value: unknown) {
    const wire = object(value);
    const url = providerWebUrl(wire?.url ?? value, this.secrets);
    if (!url || this.evidence.sources.length >= maxSources || this.evidence.sources.some(source => source.url === url)) return;
    this.evidence.sources.push({
      url, title: webMetadataText(wire?.title, 512, this.secrets) ?? fallbackWebTitle(url), publishedAt: null, range: null,
    });
  }
}
