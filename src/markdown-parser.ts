import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { mathFromMarkdown } from "mdast-util-math";
import { gfmTable } from "micromark-extension-gfm-table";
import { math } from "micromark-extension-llm-math";

// Math grammar follows DeepSeek Chat Demo's MIT-licensed Markdown parser.
const options = {
  extensions: [gfmTable(), math({ singleDollarTextMath: true })],
  mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
};

export function parseMarkdown(content: string) {
  return fromMarkdown(content, options);
}
