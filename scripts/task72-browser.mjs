import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "vite";

const { chromium } = createRequire(join(process.env.TASK71_AERIS, "package.json"))("playwright");
const server = await createServer({ server: { host:"127.0.0.1", port:0, open:false } });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({channel:"msedge"});
const output = ".wrangler/task72";
await mkdir(output,{ recursive:true });
try {
  for (const [locale, text, settings] of [["zh-CN","保护期剩余","资料空间设置"],["en-US","Protection remaining","Library settings"],["ja-JP","保護期間の残り","ライブラリ設定"]]) {
    for (const width of [390,1366]) {
      const mobile = width===390;
      const theme = mobile ? "dark" : "light";
      const page = await browser.newPage({locale,viewport:{width,height:844},colorScheme:theme,hasTouch:mobile,reducedMotion:"reduce"});
      page.setDefaultTimeout(12000);
      const errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      let over = true;
      await page.route("**/*",async route=>{
        const request = route.request();
        if (!request.url().startsWith(url)) return route.abort();
        if (request.isNavigationRequest()) return route.fulfill({contentType:"text/html",body:await server.transformIndexHtml("/task72.html",`<!doctype html><html data-theme="${theme}"><meta name="viewport" content="width=device-width,initial-scale=1"><body>
          <div class="workspace" data-theme="${theme}" style="display:block"></div>
          <script type="module">
          import React from "react";
          import {createRoot} from "react-dom/client";
          import Library from "/src/DsLibrary.tsx";
          import "/src/styles.css"; import "/src/chat.css"; import "/src/library.css"; import "/src/tide.css";
          createRoot(document.querySelector(".workspace")).render(React.createElement(Library,{context:"fixture",onStartChat:()=>{}}));
          </script></body></html>`)});
        if (request.url().includes("/api/chat/files/library")) return route.fulfill({json:{
          metered:!over,capacityBytes:over?1e9:2e9, usedBytes:1250000000,reservedBytes:0,overBytes:over?250000000:0,
          protectionDeadline:over?Date.now()+7200000:undefined,storageManagementUrl:"https://example.invalid/transfer",
          expiringAt:null,saveChatFiles:true,next:null,files:[{id:"fixture",name:"sample.txt",bytes:24,savedAt:1797692000}]}});
        return route.continue();
      });
      try {
        await page.goto(url);
        await page.getByText(text,{exact:false}).first().waitFor();
        const upload=page.getByRole("button",{name:"上传文件"});
        assert.ok(await upload.isDisabled());
        assert.match(await page.locator(".library-message").innerText(),/无需补缴|Nothing to repay|後払いは不要/);
        assert.equal(await page.locator(".library-message a").getAttribute("href"),"https://example.invalid/transfer");
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.screenshot({path:output+"/"+locale+"-"+width+".png"});
        const control=page.getByRole("button",{name:settings});
        if (mobile) await control.tap(); else await control.press("Enter");
        await page.getByRole("dialog").waitFor();
        assert.ok(await page.getByRole("switch").isDisabled());
        assert.match(await page.getByRole("dialog").innerText(),/10 GB/);
        assert.match(await page.getByRole("dialog").innerText(),/不享会员折扣|discounts do not apply|会員割引が適用されません/);
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({state:"hidden"});
        over=false;
        await page.locator(".library-message button").press("Enter");
        await page.locator(".library-message").waitFor({state:"hidden"});
        assert.ok(await upload.isEnabled());
        await control.press("Enter");
        const dialog=page.getByRole("dialog");
        await dialog.waitFor();
        assert.match(await dialog.innerText(),/八折|20%/);
        assert.doesNotMatch(await dialog.innerText(),/供应商|原価|supplier|1\.6|2×/);
        assert.equal(await dialog.locator("meter").count(),0);
        assert.ok(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
        await page.screenshot({path:output+"/meter-"+locale+"-"+width+".png"});
        assert.deepEqual(errors,[]);
        console.log("PASS",locale,width,theme);
      } catch (error) { console.error(errors);throw error; }
      finally {await page.close();}
    }
  }
} finally { await browser.close(); await server.close(); }
