import type { WalletPage } from "../server/contracts/ds-wallet";
import { conversationDownload, historyFetch, HistoryError } from "./chat-history-api";
import { buildArchive } from "./library-archive";
import { downloadLibraryFile } from "./library-api";

type RecordData = Record<string, unknown>;
type Page = { items: RecordData[]; nextCursor: string | null };
const datasetNames = ["account", "roles", "roleInheritance", "profileMemory", "roleMemory", "conversationMemory", "legacyMemory", "chats",
  "libraryFiles", "originals", "legacyOriginals", "walletPostings", "walletActions", "rechargeOrders", "rechargeReferences", "reports"] as const;

// Strip control characters and reserved path characters from portable ZIP names.
// oxlint-disable-next-line eslint/no-control-regex
const safeName = (name: unknown) => String(name ?? "文件").replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/gu, "_").replace(/^\.+/u, "_");

async function page(context: string, dataset: string, cursor: string | null, signal: AbortSignal) {
  const params = new URLSearchParams({ dataset });
  if (cursor) params.set("cursor", cursor);
  return (await historyFetch(context, "/api/account/export?" + params, { signal })).json() as Promise<Page>;
}

export async function exportAccountArchive(context: string, signal: AbortSignal, admissionPending = false) {
  const time = new Date();
  const asJson = (name: string, record: unknown) => ({ name, time, blob: new Blob([JSON.stringify(record) + "\n"],
    { type: "application/json;charset=utf-8" }) });

  async function* entries() {
    yield asJson("export.json", { version: 1, exportedAt: time.toISOString(),
      contents: ["account", "roles", "memories", "chats", "DeepSeek", "library", "wallet", "usage", "rechargeOrders", "rechargeReferences", "reports"] });
    for (const dataset of datasetNames) {
      let cursor: string | null = null;
      let index = 1;
      do {
        const result = await page(context, dataset, cursor, signal);
        if (result.nextCursor && result.nextCursor === cursor) throw new Error("EXPORT_CURSOR_LOST");
        if (result.items.length) yield asJson("data/" + dataset + "-" + index++ + ".json", result.items);
        for (const row of result.items) {
          signal.throwIfAborted();
          const id = encodeURIComponent(String(row.id));
          if (dataset === "chats") {
            yield { name: "chats/" + id + ".json", time, blob: await conversationDownload(context, String(row.id), "json", signal) };
          } else if (dataset === "libraryFiles") {
            yield { name: "library/" + id + "-" + safeName(row.name), time, blob: await downloadLibraryFile(context, String(row.id), signal) };
          } else if (dataset === "rechargeOrders" && row.evidenceAttached === 1) {
            const response = await historyFetch(context, "/api/account/export/recharge-evidence?orderId=" + id, { signal });
            const extension = response.headers.get("Content-Type") === "image/png" ? ".png" : ".jpg";
            yield { name: "recharge/" + id + extension, time, blob: await response.blob() };
          } else if (dataset === "originals" || dataset === "legacyOriginals") {
            yield { name: "DeepSeek/" + id + "-" + safeName(row.name), time,
              blob: await (await historyFetch(context, "/api/history/imports/attachments/" + id, { signal })).blob() };
          }
        }
        cursor = result.nextCursor;
      } while (cursor);
    }

    let cursor: string | null = null;
    let index = 1;
    while (!admissionPending) {
      const path = "/api/account/wallet" + (cursor ? "?" + new URLSearchParams({ cursor }) : "");
      const response = await historyFetch(context, path, { signal }).catch(error => {
        if (error instanceof HistoryError && error.message === "WALLET_ACCESS_UNAVAILABLE" && cursor === null) return null;
        throw error;
      });
      if (!response) break;
      const wallet = await response.json() as WalletPage;
      if (wallet.nextCursor && wallet.nextCursor === cursor) throw new Error("EXPORT_CURSOR_LOST");
      yield asJson("data/wallet-" + index++ + ".json", wallet);
      cursor = wallet.nextCursor;
      if (!cursor) break;
    }
    cursor = null;
    index = 1;
    do {
      const path = (admissionPending ? "/api/account/export/usage" : "/api/account/usage")
        + (cursor ? "?" + new URLSearchParams({ cursor }) : "");
      const usage = await (await historyFetch(context, path, { signal })).json() as { nextCursor: string | null };
      if (usage.nextCursor && usage.nextCursor === cursor) throw new Error("EXPORT_CURSOR_LOST");
      yield asJson("data/usage-" + index++ + ".json", usage);
      cursor = usage.nextCursor;
    } while (cursor);
  }

  const archive = await buildArchive(entries(), signal);
  // Block delivery if the session was revoked while preparing the archive.
  const { items } = await page(context, "account", null, signal);
  if (items.length !== 1) throw new HistoryError("SESSION_INVALID", 401);
  return archive;
}
