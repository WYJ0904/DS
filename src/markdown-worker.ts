import { parseMarkdown } from "./markdown-parser";

self.addEventListener("message", ({ data }: MessageEvent<string>) => {
  self.postMessage(parseMarkdown(data));
});
