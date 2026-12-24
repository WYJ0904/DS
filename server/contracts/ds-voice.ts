export const voiceLimits = {
  sampleRate: 16_000,
  maxDurationSeconds: 120,
  maxAudioBytes: 8 * 1024 * 1024,
  maxTextCharacters: 10_000,
  maxTextRequestBytes: 64 * 1024,
  maxAudioResponseBytes: 24_000 * 2 * 30 * 60 + 4096,
} as const;

export const voiceCharacterUnits = (character: string) => /\p{Script=Han}/u.test(character) ? 2 : 1;

export function voiceTextUnits(text: string) {
  let units = 0;
  for (const character of text) units += voiceCharacterUnits(character);
  return units;
}

export const voiceOptions = ["stella", "tide"] as const;
export type VoiceChoice = typeof voiceOptions[number];
export const productionVoiceConsentVersion = "2026-11-23-v2";
export const voiceConsentHeader = "X-DS-Voice-Consent";
export const voiceRequestIdHeader = "X-DS-Voice-Request-Id";

export type VoiceCapability = { enabled: true; mode: "synthetic" }
  | { enabled: true; mode: "production"; consentVersion: typeof productionVoiceConsentVersion; consentAccepted: boolean; walletCharge?: true };

export type ProductionVoiceConsent = { version: typeof productionVoiceConsentVersion; accepted: boolean };
