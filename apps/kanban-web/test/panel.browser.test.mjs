import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFile} from "node:fs/promises";

const enabled = process.env.PLAYWRIGHT_PATH && process.env.CHROME_PATH;
test("painel confirma exclusão, preserva cards, trata erro e acompanha a reunião ao vivo",
  {skip: !enabled, timeout: 30000}, async () => {
    const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
    const browser = await chromium.launch({executablePath:process.env.CHROME_PATH, headless:true});
    try {
      const page = await browser.newPage();
      const state = {status:"live", exists:true, deleteStatus:409};
      const methods = [];
      const meeting = () => ({id:"m", title:"Revisão", project_board:"personal",
        started_at:"2026-01-01T10:05:00Z", status:state.status});
      await page.addInitScript(() => {
        window.sockets = [];
        window.WebSocket = class { constructor() { window.sockets.push(this); } close() {} };
      });
      await page.route("http://localhost/**", async route => {
        const path = new URL(route.request().url()).pathname;
        const method = route.request().method();
        if (path.startsWith("/api/")) {
          methods.push([method,path]);
          let json;
          if (path.endsWith("/kanban/boards")) json = {boards:[{name:"Pessoal",slug:"personal"}]};
          else if (path.endsWith("/kanban/board")) json = {columns:["triage"],
            tasks:[{id:"card",title:"Card aceito",assignee:"human",status:"triage"}]};
          else if (path.endsWith("/inbox")) json = {suggestions:[]};
          else if (path.endsWith("/meetings/meetings")) json = {meetings:state.exists ? [meeting()] : []};
          else if (path.endsWith("/meetings/m") && method === "DELETE") {
            if (state.deleteStatus !== 200) return route.fulfill({status:state.deleteStatus, json:{}});
            state.exists = false;
            json = {deleted:true};
          } else if (path.endsWith("/meetings/m") && state.exists) {
            json = {meeting:meeting(), segments:[], suggestions:[]};
          } else return route.fulfill({status:404, json:{}});
          return route.fulfill({json});
        }
        const file = new URL("../dist/" + (path === "/" ? "index.html" : path.slice(1)), import.meta.url);
        return route.fulfill({body:await readFile(file), contentType:path.endsWith(".css") ? "text/css" :
          path.endsWith(".js") ? "text/javascript" : path.endsWith(".woff2") ? "font/woff2" : "text/html"});
      });
      await page.goto("http://localhost/?board=personal&meeting=m&seq=0");
      const remove = page.getByRole("button", {name:"Excluir reunião"});
      await remove.waitFor();
      assert.ok(await remove.isDisabled());
      assert.match(await page.locator("#meeting-delete-hint").innerText(), /Encerre a gravação/);
      state.status = "ended";
      await page.evaluate(() => window.sockets.at(-1).onmessage({data:'{"id":1}'}));
      await page.waitForFunction(() => !document.querySelector("#transcript button[aria-describedby]"));
      await page.waitForFunction(() => [...document.querySelectorAll("#transcript button")].some(b => b.textContent === "Excluir reunião" && !b.disabled));
      page.once("dialog", async dialog => {
        assert.match(dialog.message(), /Revisão/);
        assert.match(dialog.message(), /cards já aceitos/);
        await dialog.dismiss();
      });
      await remove.click();
      assert.ok(!methods.some(([method])=>method === "DELETE"));
      page.once("dialog", dialog=>dialog.accept());
      await remove.click();
      await page.getByText(/sugestão está sendo aceita/).waitFor();
      assert.equal(await page.locator("#transcript h3").textContent(), "Revisão");
      state.deleteStatus = 500;
      page.once("dialog", dialog=>dialog.accept());
      await remove.click();
      await page.getByText(/HTTP 500/).waitFor();
      state.deleteStatus = 200;
      page.once("dialog", dialog=>dialog.accept());
      await remove.click();
      await page.getByText(/Reunião “Revisão” excluída/).waitFor();
      assert.equal(await page.locator("#transcript h3").count(), 0);
      assert.equal(await page.locator("#meeting-list .meeting").count(), 0);
      assert.equal(new URL(page.url()).searchParams.get("meeting"), null);
      assert.ok(await page.getByText("Card aceito").isVisible());
      assert.ok(methods.every(([method,path])=>method !== "DELETE" || path === "/api/plugins/meetings/meetings/m"));
    } finally { await browser.close(); }
});
