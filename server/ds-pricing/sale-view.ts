import type { DsUsageReceipt } from "../contracts/ds-usage";
import { formatCnyAmount } from "./quote";
import type { CallSaleLine, MeasuredSaleLine } from "./usage-sale";

export interface CallSaleViewRow {
  state: NonNullable<DsUsageReceipt["sale"]>["state"];
  estimated: string | null;
  maximum: string | null;
  calculated: string | null;
  locks: string;
  measured: string | null;
}

const cny = (json: string | null) => json === null ? null : formatCnyAmount(JSON.parse(json));

/** Both receipt views read the persisted sale and its immutable per-meter versions. */
export function projectCallSale(row: CallSaleViewRow): NonNullable<DsUsageReceipt["sale"]> {
  const locks: CallSaleLine[] = JSON.parse(row.locks);
  const measured: MeasuredSaleLine[] = JSON.parse(row.measured ?? "[]");
  return { state: row.state, estimated: cny(row.estimated), maximum: cny(row.maximum), calculated: cny(row.calculated),
    lines: locks.map(({ reference, units }) => {
      const actual = measured.find(item => item.reference.priceVersion === reference.priceVersion);
      return { meter: reference.meter.meter, unit: reference.meter.unit, priceVersion: reference.priceVersion,
        fxVersion: reference.fxVersion, billedPriceVersion: reference.billedPriceVersion, maximumUnits: units,
        measuredUnits: actual?.units ?? null, calculated: actual ? formatCnyAmount(actual.amount) : null };
    }) };
}
