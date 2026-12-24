import { defaultClientConditions, defineConfig, normalizePath } from "vite";

const archivedPricingLine = "后续需要独立模型调用的任务会在启用前说明价格并取得授权，按对应项目有效的官方最高单价的两倍计算 DS 销售价格。";
const publicPricingLine = "后续需要独立模型调用的任务会在启用前按 DS 价目表说明对应模型、计费项目及价格，并取得授权。";

export default defineConfig({
  plugins: [{
    name: "ds-public-privacy-archives",
    enforce: "post",
    transform(source, id) {
      if (!/\/docs\/privacy\/(?:2026-11-24-v2|2026-11-25)\.md\?raw$/.test(normalizePath(id))) return;
      // Keep the original policy files in the private repository for audit.
      if (!source.includes(archivedPricingLine)) {
        this.error("Expected pricing text is missing from the archived privacy policy");
      }
      return { code: source.replaceAll(archivedPricingLine, publicPricingLine), map: null };
    },
  }, {
    name: "ds-runtime-source-links",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const notices = bundle["licenses/npm-runtime.md"];
        if (notices?.type !== "asset" || typeof notices.source !== "string") return;
        notices.source = notices.source.replace(/^## mediabunny - ([0-9]+\.[0-9]+\.[0-9]+) \(MPL-2\.0\)$/mu,
          (heading, version: string) => heading + "\n\n[Exact official package and source]"
            + "(https://registry.npmjs.org/mediabunny/-/mediabunny-" + version + ".tgz)");
      },
    },
  }],
  resolve: {
    // The Markdown parser runs in both a page and a worker. Its entity
    // decoder needs the runtime-independent export in both environments.
    conditions: ["worker", ...defaultClientConditions],
  },
  build: {
    license: { fileName: "licenses/npm-runtime.md" },
  },
});
