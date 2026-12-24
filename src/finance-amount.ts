export function formatFinanceYuan(micros: string) {
  const number = BigInt(micros);
  const absolute = number < 0n ? -number : number;
  const whole = new Intl.NumberFormat("zh-HK").format(absolute / 1_000_000n);
  const fraction = (absolute % 1_000_000n).toString().padStart(6, "0").replace(/0+$/u, "").padEnd(2, "0");
  return (number < 0n ? "-¥" : "¥") + whole + "." + fraction;
}
