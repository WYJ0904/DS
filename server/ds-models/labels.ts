export function safeLabelCharacter(character: string) {
  const code = character.charCodeAt(0);
  return code >= 0x20 && !(code >= 0x7f && code <= 0x9f)
    && !(code >= 0x202a && code <= 0x202e) && !(code >= 0x2066 && code <= 0x2069);
}
