export const contextTokenEstimateMethod = "local_multilingual_estimate" as const;

/**
 * Size a textual input without a supplier call. English alphabetic runs,
 * punctuation, Japanese/Chinese and non-BMP characters have different
 * weights. The result is an estimate, with additional request framing and
 * safety reserves enforced by the budget.
 */
export function estimateContextTokens(text: string): number {
  let tokens = 0;
  let alphabeticRun = 0;
  for (const character of text) {
    const scalar = character.codePointAt(0)!;
    if ((scalar >= 65 && scalar <= 90) || (scalar >= 97 && scalar <= 122)) {
      alphabeticRun++;
      continue;
    }
    tokens += alphabeticRun > 24 ? alphabeticRun : Math.ceil(alphabeticRun / 2);
    alphabeticRun = 0;
    if (scalar <= 0x7F) tokens++;
    else if (scalar <= 0x7FF) tokens += 2;
    else if ((scalar >= 0x3040 && scalar <= 0x30ff) || (scalar >= 0x3400 && scalar <= 0x9fff)
      || (scalar >= 0xac00 && scalar <= 0xd7af)) tokens += 2;
    else if (scalar <= 0xFFFF) tokens += 3;
    else tokens += 4;
  }
  return tokens + (alphabeticRun > 24 ? alphabeticRun : Math.ceil(alphabeticRun / 2));
}
