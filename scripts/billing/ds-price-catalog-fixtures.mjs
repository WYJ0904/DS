/** Synthetic first-party document shape for adapter integration. Values are test-only. */
export function syntheticDeepSeekUsdPricing({ search = "$0.47", badSearch = false } = {}) {
  const searchCell = badSearch ? "4元" : search;
  return `# Models & Pricing
## Model Details
| MODEL | MODEL | MODEL | deepseek-flash(1) | deepseek-v4-pro |
| --- | --- | --- | --- | --- |
| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | OFF-PEAK | $0.015 | $0.018 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | PEAK | $0.021 | $0.040 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | OFF-PEAK | $0.07 | $0.15 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | PEAK | $0.11 | $0.30 |
| PRICING(2) | 1M OUTPUT TOKENS | OFF-PEAK | $0.11 | $0.27 |
| PRICING(2) | 1M OUTPUT TOKENS | PEAK | $0.365 | $0.545 |
## Search & Fetch API Pricing
| Item | Unit | Price |
| --- | --- | --- |
| Search API (text) | Per 1,000 successful requests | ${searchCell} |
| Fetch API | Per 1,000 successful requests | $0.12 |
## File Parsing & OCR Pricing
| Item | Unit | Price |
| --- | --- | --- |
| [File parsing](https://api-docs.deepseek.com/test-docs), [OCR API](https://api-docs.deepseek.com/test-ocr) | Per 1,000 pages | $0.025 |
## Speech Pricing
| API | Unit | List price | Limited-time price (50% off) |
| --- | --- | --- | --- |
| [Text to Speech (TTS)](https://api-docs.deepseek.com/test-tts) | Per 10,000 characters | $0.09 | $0.045 |
| [Speech to Text (ASR)](https://api-docs.deepseek.com/test-asr) | Per hour of audio | $0.083 | $0.043 |
`;
}

export function syntheticFxDocument(date = "2026-11-27", cadPerUsd = "1.4000", cadPerCny = "0.2100") {
  return {
    seriesDetail: {
      FXCNYCAD: { label: "CNY/CAD", dateFormat: "daily", metadata: { unit: "Canadian dollars per Chinese renminbi", frequency: "Business daily" } },
      FXUSDCAD: { label: "USD/CAD", dateFormat: "daily", metadata: { unit: "Canadian dollars per US dollar", frequency: "Business daily" } },
    },
    observations: [{ d: date, FXUSDCAD: { v: cadPerUsd }, FXCNYCAD: { v: cadPerCny } }],
  };
}
