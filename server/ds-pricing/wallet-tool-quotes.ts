import { resolveContextCapability } from "../ds-context/capabilities";
import { deepSeekAsrMaxSeconds, deepSeekToolMeter, deepSeekVisionMeter, type MeteredToolOperation } from "../ds-tools/charging";
import { prepareCallSale } from "./usage-sale";

export async function quoteWalletTools(db: D1Database, accountId: string, at: number, only?: readonly MeteredToolOperation[]) {
  const flash = resolveContextCapability({ provider: "deepseek", externalId: "deepseek-flash" });
  const fixedOperations = [["search", "1"], ["read", "1"], ["ocr", "1000"], ["video_asr", String(deepSeekAsrMaxSeconds)]] as const;
  const fixed = fixedOperations.filter(([operation]) => !only || only.includes(operation)).map(async ([operation, units]) => ({
    operations: [operation] as MeteredToolOperation[],
    sale: await prepareCallSale(db, accountId, [{ meter: deepSeekToolMeter(operation), units }], at),
  }));
  const operations = (["vision", "parse", "video_frames"] as const).filter(operation => !only || only.includes(operation));
  const vision = operations.length && flash.contextWindow && flash.outputTokenLimit ? prepareCallSale(db, accountId, [
    { meter: deepSeekVisionMeter("uncached_input"), units: String(flash.contextWindow) },
    { meter: deepSeekVisionMeter("cached_input"), units: String(flash.contextWindow) },
    { meter: deepSeekVisionMeter("output"), units: String(flash.outputTokenLimit) },
  ], at) : Promise.resolve(null);
  const groups = await Promise.all([...fixed, vision.then(sale => ({
    operations, sale,
  }))]);
  return groups.flatMap(({ operations, sale }) => sale?.maximum ? [{ operations, sale: { ...sale, maximum: sale.maximum } }] : []);
}
