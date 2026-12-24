const controlTags = /<\s*(\/)?\s*(system|developer|assistant|tool)(?=[\s/>])[^<>]*>|\[(\/)?(inst|system|developer|assistant|tool)\]/giu;
const clippedTag = /(?:<\s*\/?\s*([a-z]+)[^<>]*|\[\/?([a-z]+))$/iu;
const controls = ["system", "developer", "assistant", "tool", "inst"];

// Redact before selecting a short model snippet. The caller still holds the
// original source fragment for the final authority check and owner search.
export function historyEvidenceText(content: string) {
  const tag = clippedTag.exec(content);
  const tagPrefix = (tag?.[1] ?? tag?.[2])?.toLowerCase();
  const end = tag && tagPrefix && controls.some(name => name.startsWith(tagPrefix)) ? tag.index : content.length;
  const parts: string[] = [];
  const stack: string[] = [];
  let cursor = 0;
  for (const found of content.slice(0, end).matchAll(controlTags)) {
    const kind = (found[2] ?? found[4]).toLowerCase();
    const after = found.index + found[0].length;
    if (!found[1] && !found[3]) {
      if (!stack.length) parts.push(content.slice(cursor, found.index));
      if (found[0].endsWith("/>")) cursor = after;
      else stack.push(kind);
      continue;
    }
    const opening = stack.lastIndexOf(kind);
    if (opening < 0) {
      // A fragment can begin inside a control block whose opener was clipped.
      if (!stack.length) {
        parts.length = 0;
        cursor = after;
      }
      continue;
    }
    stack.length = opening;
    if (!stack.length) cursor = after;
  }
  if (!stack.length) parts.push(content.slice(cursor, end));
  return parts.join(" ").trim();
}
