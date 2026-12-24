import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// A Playwright entry point for recording the existing signed-in browser scenarios.
// Use the stock Playwright entry point in CI.
const nativeModule = process.env.DS_TASK38_SITE_NATIVE_PLAYWRIGHT;
const output = process.env.DS_TASK38_SITE_MOTION_DIR;
if (!nativeModule || !output) throw new Error("Set DS_TASK38_SITE_NATIVE_PLAYWRIGHT and DS_TASK38_SITE_MOTION_DIR");
await mkdir(output, { recursive: true });
const { chromium: native } = await import(pathToFileURL(nativeModule).href);
let contextSerial = 0;

export const chromium = {
  async launch(options) {
    const browser = await native.launch(options);
    const contexts = new Set();
    const create = browser.newContext.bind(browser);
    const closeBrowser = browser.close.bind(browser);
    browser.newContext = async settings => {
      const id = ++contextSerial;
      const directory = join(output, "context-" + id);
      const context = await create({ ...settings, recordVideo: { dir: directory } });
      contexts.add(context);
      const snapshots = [];
      await context.exposeBinding("collectSiteMotion", ({ page }, snapshot) => {
        const url = new URL(page.url());
        snapshots.push({ path: url.pathname, ...snapshot });
      });
      await context.addInitScript(() => {
        if (window.top !== window || !/^https?:$/.test(location.protocol)) return;
        const clicks = [];
        const motions = [];
        const longTasks = [];
        const gesture = event => {
          const target = event.target instanceof Element ? event.target.closest("button,input,textarea,summary,a,select") : null;
          if (!target || clicks.length >= 320) return;
          const now = performance.now();
          requestAnimationFrame(() => requestAnimationFrame(() => {
            clicks.push({ event: event.type, control: target.localName, nextPaintMs: +(performance.now() - now).toFixed(2) });
          }));
        };
        window.addEventListener("click", gesture, true);
        window.addEventListener("keydown", event => {
          if (["Enter", " ", "Tab", "Escape"].includes(event.key)) gesture(event);
        }, true);
        for (const type of ["animationstart", "transitionrun"]) {
          window.addEventListener(type, event => {
            if (!(event.target instanceof HTMLElement) || motions.length >= 400) return;
            const selector = event.target.classList[0] || event.target.localName;
            motions.push({ event: type, name: event.animationName ?? event.propertyName, selector });
          }, true);
        }
        if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
          new PerformanceObserver(list => {
            for (const task of list.getEntries()) {
              if (longTasks.length < 80) longTasks.push(+task.duration.toFixed(2));
            }
          }).observe({ type: "longtask", buffered: true });
        }
        const capture = () => ({
          viewport: [innerWidth, innerHeight],
          overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
          signedInSurface: Boolean(document.querySelector(".ds-admin,.history-sidebar,.ds-wallet,.message-column [data-chat-message]")),
          clicks: clicks.splice(0),
          motions: motions.splice(0),
          longTasks: longTasks.splice(0),
        });
        window.captureSiteMotion = capture;
        window.addEventListener("pagehide", () => { void window.collectSiteMotion(capture()).catch(() => undefined); });
      });
      const close = context.close.bind(context);
      context.close = async (...args) => {
        contexts.delete(context);
        for (const page of context.pages()) {
          try {
            const snapshot = await page.evaluate(() => window.captureSiteMotion?.());
            if (snapshot) snapshots.push({ path: new URL(page.url()).pathname, ...snapshot });
          } catch { /* The recording remains available after a navigation or closed page. */ }
        }
        await close(...args);
        await writeFile(join(output, "context-" + id + ".json"), JSON.stringify(snapshots, null, 2) + "\n");
      };
      return context;
    };
    browser.newPage = async settings => (await browser.newContext(settings)).newPage();
    browser.close = async (...args) => {
      await Promise.all([...contexts].map(context => context.close()));
      await closeBrowser(...args);
    };
    return browser;
  },
};
