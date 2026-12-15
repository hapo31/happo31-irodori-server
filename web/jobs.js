"use strict";

const pendingKey = "irodori.pending.v1";
const jobLabel = $("#generate span");
const uuid4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const timers = new Map();
const checking = new Set();
const jobKey = job => job?.token || job?.id;
const pending = job => job?.status === "pending";
const currentJob = key => historyItems().find(row => jobKey(row) === key);

function updateGenerateButton() {
  const newest = historyItems()[0];
  generate.disabled = Boolean(apiKey && pending(newest));
  jobLabel.textContent = !generate.disabled ? "音声を生成" :
    newest.id ? "生成中…" : "送信中…";
}

// Older clients stored one in-progress request separately from finished rows.
function migrateHistory() {
  const previous = JSON.parse(localStorage.getItem(pendingKey) || "null");
  const rows = historyItems();
  if (!previous && rows.every(row => row.status)) return;
  for (const row of rows) row.status ??= "ready";
  if (previous && !rows.some(row => (previous.id && row.id === previous.id) ||
      (previous.token && row.token === previous.token))) {
    rows.unshift({...previous, status: "pending"});
  }
  writeHistory(rows);
  localStorage.removeItem(pendingKey);
}

function resumeJobs() {
  const rows = historyItems();
  updateGenerateButton();
  if (!apiKey) return;
  for (const row of rows) {
    if (pending(row)) checkJob(jobKey(row));
  }
  // Completed audio remains playable after the server's retention period.
  // Only request it again if our local copy has disappeared.
  audioStore("readonly", store => store.getAllKeys()).then(keys => {
    for (const row of rows) {
      if (row.status !== "ready" || keys.includes(row.id) || temporaryAudio.has(row.id)) continue;
      if (uuid4.test(row.id) && currentJob(jobKey(row))?.status === "ready") {
        updateJob(row, {status: "pending"});
        checkJob(jobKey(row));
      } else if (!uuid4.test(row.id)) {
        updateJob(row, {status: "expired"});
      }
    }
  }).catch(() => report("保存済みの音声を確認できませんでした。"));
  return pending(rows[0]) ? rows[0] : null;
}

function updateJob(job, changes) {
  const rows = historyItems();
  const index = rows.findIndex(row => jobKey(row) === jobKey(job));
  // Never reinsert a deleted row or overwrite another tab's completed result.
  if (index < 0 || rows[index].status !== job.status || rows[index].id !== job.id) return;
  rows[index] = {...rows[index], ...changes};
  writeHistory(rows);
  return rows[index];
}

// A failed POST may already have reached the server. Reuse its submission token
// until we have the server UUID, then only fetch that UUID.
async function exchange(job) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const options = {headers: auth(apiKey), cache: "no-store", signal: controller.signal};
    let url = "/studio/jobs";
    if (job.id) {
      url += "/" + job.id;
    } else {
      options.method = "POST";
      options.headers["Idempotency-Key"] = job.token;
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(job.request);
    }
    const response = await fetch(url, options);
    if (response.status === 200 && job.id) return {response, blob: await response.blob()};
    if (response.status >= 500 || response.status === 408) return null;
    return {response, body: await response.json()};
  } catch (err) {
    if (err.name === "AbortError" || err instanceof TypeError) return null;
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function checkJob(key, delay = 1000) {
  if (checking.has(key)) return;
  clearTimeout(timers.get(key));
  timers.delete(key);
  const job = currentJob(key);
  if (!apiKey || !pending(job)) return;
  checking.add(key);
  let next = 2000;
  try {
    if (job.id ? !uuid4.test(job.id) : !job.request || !job.token || Date.now() - job.created >= 86400000) {
      updateJob(job, {status: "expired"});
      return;
    }
    const result = await exchange(job);
    if (!result) {
      next = delay;
      if (jobKey(historyItems()[0]) === key) jobLabel.textContent = "再接続中…";
      return;
    }
    const {response, body, blob} = result;
    if (response.status === 401) {
      next = 0;
      throw new Error("API キーを確認してください。");
    }
    if (response.status === 202) {
      if (!job.id) {
        if (!uuid4.test(body.id)) throw new Error("ジョブ ID を取得できませんでした。");
        updateJob(job, {id: body.id, request: undefined});
      }
      return;
    }
    if (!blob?.size || !blob.type.startsWith("audio/")) {
      const error = body?.message || body?.error?.message || "生成に失敗しました。";
      updateJob(job, {status: response.status === 404 ? "expired" : "failed", error, request: undefined});
      if (jobKey(historyItems()[0]) === key) report(error);
      return;
    }
    if (!pending(currentJob(key))) return;
    const values = {...job.values, seed: response.headers.get("X-Irodori-Seed")};
    values.voice = response.headers.get("X-Studio-Reference") || values.voice;
    await saveAudio(job.id, blob);
    const record = updateJob(job, {status: "ready", values});
    if (!currentJob(key)) await deleteAudio(job.id);
    if (record && historyItems()[0]?.id === job.id) preview(blob, record);
  } catch (err) {
    report(err.message);
  } finally {
    checking.delete(key);
    if (next && apiKey && pending(currentJob(key))) {
      timers.set(key, setTimeout(() => checkJob(key, Math.min(next * 2, 15000)), next));
    }
  }
}

function startJob(values) {
  const request = payload(values);
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    n => n.toString(16).padStart(2, "0")).join("");
  const job = {token, request, values, status: "pending",
    checkpoint: config.checkpoint, created: Date.now()};
  report("");
  writeHistory([job, ...historyItems()]);
  checkJob(token);
}

async function regenerate(item) {
  if (!apiKey) return openKeyDialog();
  if (item.checkpoint !== config.checkpoint) {
    throw new Error(item.checkpoint + " に切り替えてから再生成してください。");
  }
  if (!confirm(pending(item)
    ? "元の生成を続けたまま、同じ設定でもう一度生成しますか？"
    : "元の履歴を残して、同じ設定でもう一度生成しますか？")) return;
  const values = {...item.values};
  if (values.voice === original) {
    const voices = await fetchVoices(apiKey);
    if (!voices.some(v => v.id === original)) values.voice = "mumu";
  }
  startJob(values);
  library.scrollTop = 0;
}

form.addEventListener("submit", event => {
  event.preventDefault();
  if (generate.disabled) return;
  if (!apiKey) return openKeyDialog();
  try {
    startJob(snapshot());
  } catch (err) {
    report(err.message);
  }
});

window.addEventListener("online", resumeJobs);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && apiKey) resumeJobs();
});
window.addEventListener("storage", event => {
  if (event.key === historyKey) {
    renderHistory();
    resumeJobs();
  }
});
