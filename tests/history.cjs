// Run with Playwright and Chromium installed. All browser requests are intercepted.
const {chromium} = require("playwright");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const path = require("node:path");
const web = process.argv[2] || path.join(__dirname, "../web");

async function test(browser) {
  const page = await browser.newPage({viewport: {width: 375, height: 812}});
  const errors = [], starts = [], reads = [];
  const states = new Map();
  const origin = "http://127.0.0.1:8088";
  const defaults = {
    speed: 1, num_steps: 4, response_format: "wav", duration_scale: 1, min_seconds: .5,
    max_seconds: 60, num_candidates: 1, max_text_len: 1024, max_style_len: 256,
    trim_tail: true, chunking_enabled: true, chunk_min_chars: 150, first_sentence_chunk_min_chars: null,
    tail_window_size: 20, tail_std_threshold: .05, tail_mean_threshold: .1, ref_normalize_db: -16,
  };
  const wav = Buffer.alloc(32044);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(32000, 40);
  page.setDefaultTimeout(7000);
  page.on("pageerror", error => errors.push(error.message));
  const taggedId = randomUUID();
  let taggedBody, taggedReady = false;
  const handler = route => {
    const req = route.request();
    const url = new URL(req.url()).pathname;
    if (url === "/tagged") return route.fulfill({path: path.join(web, "index.html")});
    if (url === "/" || url.startsWith("/assets/")) {
      return route.fulfill({path: path.join(web, url === "/" ? "index.html" : path.basename(url))});
    }
    if (url === "/studio/config") return route.fulfill({json: {
      checkpoint: "Test", defaults, meanflow: true, formats: ["wav"], clip_seconds: 60,
    }});
    if (url === "/v1/audio/voices") return route.fulfill({json: {data: [{id:"mumu"}]}});
    if (url === "/studio/presets") return route.fulfill({json: {items: [], active:"studio_original"}});
    if (url === "/studio/tagged/jobs" && req.method() === "POST") {
      taggedBody = req.postDataJSON();
      return route.fulfill({status: 202, json: {id: taggedId}});
    }
    if (url === "/studio/tagged/jobs/" + taggedId) {
      if (taggedReady) return route.fulfill({body: wav, contentType: "audio/wav"});
      return route.fulfill({status: 202, headers: {"Retry-After": "1"}, json: {status:"pending",
        progress:{phase:"sampling", batch:2, batches:3, percent:44, batch_percent:40, step:2, steps:4}}});
    }
    if (url.startsWith("/studio/jobs") && req.headers().authorization !== "Bearer test") {
      return route.fulfill({status: 401, json: {}});
    }
    if (url === "/studio/jobs" && req.method() === "GET") {
      const items = starts.filter(job => states.get(job.id) !== 404).reverse().map(job => {
        const status = {200:"ready", 422:"failed"}[states.get(job.id)] || "pending";
        const values = {...job.body.studio_values};
        if (status === "ready") Object.assign(values, {seed:"8900123456789012345", voice:"studio_original"});
        return {id: job.id, values, status, favorite: job.favorite, created:job.created, checkpoint:"Test"};
      });
      return route.fulfill({json: {items}});
    }
    if (url === "/studio/jobs" && req.method() === "POST") {
      const id = randomUUID();
      starts.push({id, created: Date.now(), favorite:false, token: req.headers()["idempotency-key"], body: req.postDataJSON()});
      return route.fulfill({status: 202, json: {id}});
    }
    if (!url.startsWith("/studio/jobs/")) return route.abort();
    if (req.method() === "PUT" && url.endsWith("/favorite")) {
      const job = starts.find(job => job.id === url.split("/")[3]);
      job.favorite = req.postDataJSON().favorite;
      return route.fulfill({json: {favorite: job.favorite}});
    }
    const id = path.basename(url);
    if (req.method() === "DELETE") {
      states.set(id, 404);
      return route.fulfill({status: 204});
    }
    reads.push(id);
    const status = states.get(id) || 202;
    if (status === 200) return route.fulfill({body: wav, contentType: "audio/wav",
      headers: {"X-Irodori-Seed": "8900123456789012345", "X-Studio-Reference":"studio_original"}});
    return route.fulfill({status, json: {message: "test failure"}});
  };
  await page.route("**/*", handler);

  const rows = page.locator("#entries article");
  const button = (i, name) => rows.nth(i).getByRole("button", {name, exact:true});
  const waitRow = (i, status) => page.waitForFunction(([i, status]) => {
    const row = JSON.parse(localStorage.getItem("irodori.history.v1") || "[]")[i];
    return row?.id && row.status === status;
  }, [i, status]);
  const confirm = answer => page.once("dialog", d => answer ? d.accept() : d.dismiss());
  await page.goto(origin);
  await page.evaluate(() => localStorage.setItem("irodori.apiKey", "test"));
  await page.reload();
  await page.waitForSelector("#key-button.valid");
  await page.fill("#text", "テストです。");
  await page.fill("#style", "元気に");
  await page.click("#generate");
  await waitRow(0, "pending");
  await page.reload();
  await page.waitForSelector("#key-button.valid");
  await page.fill("#text", "編集中の入力");
  await page.click("#history");
  assert(await button(0, "生成中…").isDisabled());
  confirm(false);
  await button(0, "再生成").click();
  assert.equal(starts.length, 1);
  confirm(true);
  await button(0, "再生成").click();
  await rows.nth(1).waitFor();
  await waitRow(0, "pending");
  assert.notEqual(starts[0].id, starts[1].id);
  assert.notEqual(starts[0].token, starts[1].token);
  assert.deepEqual(starts[0].body, starts[1].body);
  states.set(starts[1].id, 200);
  await button(0, "再生").waitFor();
  assert(await button(1, "生成中…").isDisabled());
  await button(0, "再生").click();
  await page.waitForFunction(() => document.querySelector("#entries audio")?.currentTime > 0);
  states.set(starts[0].id, 422);
  await button(1, "生成失敗").waitFor();
  assert.equal(await page.inputValue("#text"), "編集中の入力");
  await page.waitForFunction(() => historyItems().length === 0);
  await button(0, "☆ お気に入り").click();
  await button(0, "★ お気に入り解除").waitFor();
  assert.equal(starts[1].favorite, true);
  const other = await browser.newPage();
  other.setDefaultTimeout(7000);
  other.on("pageerror", error => errors.push(error.message));
  await other.route("**/*", handler);
  await other.goto(origin);
  await other.click("#history");
  await other.waitForSelector("#key-dialog[open]");
  assert.equal(await other.locator("#entries article").count(), 0);
  await other.fill("#key", "test");
  await other.click("#apply-key");
  await other.waitForSelector("#key-button.valid");
  await other.click("#history");
  const first = other.locator("#entries article").first();
  await first.getByText("★ お気に入り解除").click();
  await first.getByText("☆ お気に入り").waitFor();
  assert.equal(starts[1].favorite, false);
  await first.getByText("再生", {exact:true}).click();
  await other.waitForSelector("#entries audio");
  await first.getByText("設定を復元").click();
  await other.waitForSelector("#library", {state:"hidden"});
  assert.equal(await other.inputValue("#text"), "テストです。");
  assert.equal(await other.inputValue("#seed"), "8900123456789012345");
  assert.equal(await other.inputValue("#style"), "元気に");
  await other.close();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.SHOT) await page.screenshot({path: process.env.SHOT});
  const count = reads.length;
  await page.reload();
  await page.waitForSelector("#key-button.valid");
  await page.click("#history");
  await button(0, "再生").click();
  await page.waitForSelector("#entries audio");
  assert.equal(reads.length, count + 1);
  confirm(true);
  await button(0, "再生成").click();
  await rows.nth(2).waitFor();
  await waitRow(0, "pending");
  assert.equal(starts[2].body.irodori.seed, "8900123456789012345");
  states.set(starts[2].id, 404);
  await page.reload();
  await page.click("#history");
  await button(0, "再生").waitFor();
  assert.equal(await rows.count(), 2);
  confirm(true);
  await button(1, "削除").click();
  await rows.nth(1).waitFor({state:"detached"});
  assert.equal(states.get(starts[0].id), 404);
  // Pre-upgrade private history stays accessible on the original device only.
  await page.evaluate(async ({id, values}) => {
    const ready = {id, values, checkpoint: "Test", created: 1000};
    localStorage.setItem(historyKey, JSON.stringify([ready]));
    await audioStore("readwrite", store => store.put(new Blob(["old"]), id));
  }, {id: randomUUID(), values: starts[0].body.studio_values});
  await page.reload();
  await page.click("#history");
  await button(1, "再生").waitFor();
  assert.match(await rows.nth(1).textContent(), /この端末のみ/);
  assert.equal(await page.evaluate(async () => (await historyAudio({...historyItems()[0], local:true})).text()), "old");
  assert.equal(starts.length, 3);
  await page.click("#close-library");
  await page.fill("#text", "通常の下書き");
  await page.click('a[href="/tagged"]');
  await page.waitForSelector("#key-button.valid");
  await page.fill("#text", "左");
  await page.locator("#text").selectText();
  await page.getByRole("button", {name:"左耳"}).click();
  assert.equal(await page.inputValue("#text"), "<left>左</left>");
  const taggedText = "<left>左</left>中央<right>右</right>";
  await page.fill("#text", taggedText);
  await page.click("#generate");
  await page.waitForSelector('#overall[value="44"]');
  assert.equal(taggedBody.input, taggedText);
  assert.equal(await page.textContent("#batch"), "バッチ 2 / 3");
  assert.equal(await page.getAttribute("#batch-bar", "value"), "40");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.TAG_SHOT) await page.screenshot({path: process.env.TAG_SHOT, fullPage:true});
  await page.click('a[href="/"]');
  await page.waitForSelector("#key-button.valid");
  assert.equal(await page.inputValue("#text"), "通常の下書き");
  assert(await page.isHidden("#progress"));
  assert(await page.isEnabled("#generate"));
  await page.click('a[href="/tagged"]');
  await page.waitForSelector('#overall[value="44"]');
  assert.equal(await page.inputValue("#text"), taggedText);
  await page.reload();
  await page.waitForSelector('#overall[value="44"]');
  taggedReady = true;
  await page.waitForSelector("#result:not([hidden])");
  assert.equal(await page.getAttribute("#overall", "value"), "100");
  assert.equal(starts.length, 3);
  console.log("Tagged jobs, progress, drafts, mode isolation and reconnection OK");
  assert.deepEqual(errors, []);
  console.log("Shared history, favorites, replay, restore, independent jobs, expiry, deletion and legacy audio OK");
}

(async () => {
  const browser = await chromium.launch();
  try { await test(browser); } finally { await browser.close(); }
})().catch(error => {console.error(error); process.exitCode = 1;});
