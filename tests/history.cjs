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
  await page.route("**/*", route => {
    const req = route.request();
    const url = new URL(req.url()).pathname;
    if (url === "/" || url.startsWith("/assets/")) {
      return route.fulfill({path: path.join(web, url === "/" ? "index.html" : path.basename(url))});
    }
    if (url === "/studio/config") return route.fulfill({json: {
      checkpoint: "Test", defaults, meanflow: true, formats: ["wav"], clip_seconds: 60,
    }});
    if (url === "/v1/audio/voices") return route.fulfill({json: {data: [{id:"mumu"}]}});
    if (url === "/studio/presets") return route.fulfill({json: {items: [], active:"studio_original"}});
    if (url === "/studio/jobs" && req.method() === "POST") {
      const id = randomUUID();
      starts.push({id, token: req.headers()["idempotency-key"], body: req.postDataJSON()});
      return route.fulfill({status: 202, json: {id}});
    }
    if (!url.startsWith("/studio/jobs/")) return route.abort();
    const id = path.basename(url);
    reads.push(id);
    const status = states.get(id) || 202;
    if (status === 200) return route.fulfill({body: wav, contentType: "audio/wav",
      headers: {"X-Irodori-Seed": "8900123456789012345", "X-Studio-Reference":"studio_original"}});
    return route.fulfill({status, json: {message: "test failure"}});
  });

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
  await waitRow(0, "ready");
  await waitRow(1, "failed");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.SHOT) await page.screenshot({path: process.env.SHOT});
  const count = reads.length;
  await page.reload();
  await page.waitForSelector("#key-button.valid");
  await page.click("#history");
  await button(0, "再生").click();
  await page.waitForSelector("#entries audio");
  assert.equal(reads.length, count);
  confirm(true);
  await button(0, "再生成").click();
  await rows.nth(2).waitFor();
  await waitRow(0, "pending");
  assert.equal(starts[2].body.irodori.seed, "8900123456789012345");
  states.set(starts[2].id, 404);
  await page.reload();
  await page.click("#history");
  await button(0, "期限切れ").waitFor();
  // Upgrade a pre-status history and the previous single pending-job slot.
  const legacy = randomUUID();
  states.set(legacy, 200);
  await page.evaluate(async id => {
    const ready = historyItems()[1];
    delete ready.status;
    delete ready.token;
    localStorage.setItem(historyKey, JSON.stringify([ready]));
    localStorage.setItem(pendingKey, JSON.stringify({...ready, id, token: "0".repeat(32)}));
    await audioStore("readwrite", store => store.delete(ready.id));
  }, legacy);
  await page.reload();
  await page.click("#history");
  await button(0, "再生").waitFor();
  await button(1, "再生").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem(pendingKey)), null);
  assert(reads.includes(legacy));
  await button(1, "再生").click();
  await page.waitForSelector("#entries audio");
  assert.equal(starts.length, 3);
  assert.deepEqual(errors, []);
  console.log("History status, reload, playback, confirm/cancel, independent jobs, failure and expiry OK");
}

(async () => {
  const browser = await chromium.launch();
  try { await test(browser); } finally { await browser.close(); }
})().catch(error => {console.error(error); process.exitCode = 1;});
