"use strict";

const pendingKey = "irodori.pending.v1";
const jobLabel = $("#generate span");
const uuid4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const timers = new Map();
const checking = new Set();
const jobKey = job => job?.token || job?.id;
const pending = job => job?.status === "pending";
const currentJob = key => historyItems().find(row => jobKey(row) === key);

const phaseNames = {
  queued: "生成待ち", preparing: "参照音声を準備中", finishing: "音声を仕上げ中", sampling: "音声を生成中", decoding: "音声に変換中",
  generated: "生成済み", mixing: "定位を調整・結合中", encoding: "音声ファイルに変換中", saving: "保存中",
};

function progressSummary(p) {
  return "バッチ " + p.batch + " / " + p.batches + " · " + phaseNames[p.phase] + " · " + p.percent + "%";
}

function showProgress(p) {
  $("#progress").hidden = false;
  $("#phase").textContent = p ? phaseNames[p.phase] : "生成リクエストを処理中";
  $("#percent").textContent = p ? "全体 " + p.percent + "%（目安）" : "";
  $("#batch-info").hidden = $("#batch-bar").hidden = !p;
  if (!p) {
    $("#overall").removeAttribute("value");
    return;
  }
  $("#overall").value = p.percent;
  const mixing = p.phase === "mixing" && p.total_frames;
  const percent = mixing ? Math.floor(100 * p.frames / p.total_frames) : p.batch_percent;
  const chunk = p.chunks > 1 && percent < 100 ? " · 分割 " + p.chunk + " / " + p.chunks : "";
  $("#batch").textContent = "バッチ " + p.batch + " / " + p.batches + chunk;
  const steps = p.steps && p.phase === "sampling" ? p.step + " / " + p.steps + " ステップ · " : "";
  $("#steps").textContent = (mixing ? "結合 " : p.estimated ? "推定 " : steps) + percent + "%";
  $("#batch-bar").value = percent;
}

function updateGenerateButton() {
  const newest = historyItems()[0];
  generate.disabled = Boolean(apiKey && pending(newest) && !newest.background);
  if (!generate.disabled) $("#progress").hidden = true;
  else if ($("#progress").dataset.key !== jobKey(newest) || $("#progress").hidden) {
    $("#progress").dataset.key = jobKey(newest);
    showProgress(null);
  }
  jobLabel.textContent = !generate.disabled ? "音声を生成" :
    newest.id ? "生成中…" : "送信中…";
}

// Older clients stored one in-progress request separately from finished rows.
function migrateHistory() {
  if (tagged) return;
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
  refreshHistory();
  return pending(rows[0]) && !rows[0].background ? rows[0] : null;
}

function updateJob(job, changes) {
  const rows = historyItems();
  const index = rows.findIndex(row => jobKey(row) === jobKey(job));
  // Never reinsert a deleted row or overwrite another tab's completed result.
  if (index < 0 || rows[index].status !== job.status || rows[index].id !== job.id) return;
  if (changes) rows[index] = {...rows[index], ...changes};
  else rows.splice(index, 1);
  writeHistory(rows);
}

// A failed POST may already have reached the server. Reuse its submission token
// until we have the server UUID, then only fetch that UUID.
async function exchange(job) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const options = {headers: auth(apiKey), cache: "no-store", signal: controller.signal};
    let url = jobsUrl;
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
    const foreground = !currentJob(key)?.background && jobKey(historyItems()[0]) === key;
    if (!result) {
      next = delay;
      if (foreground) jobLabel.textContent = "再接続中…";
      return;
    }
    const {response, body, blob} = result;
    if (response.status === 401) {
      next = 0;
      throw new Error("API キーを確認してください。");
    }
    if (response.status === 202) {
      next = Math.max(1, Number(response.headers.get("Retry-After")) || 2) * 1000;
      if (foreground) {
        jobLabel.textContent = "生成中…";
        showProgress(body.progress);
      }
      if (!job.id) {
        if (!uuid4.test(body.id)) throw new Error("ジョブ ID を取得できませんでした。");
        updateJob(job, {id: body.id, request: undefined});
      }
      return;
    }
    if (!blob?.size || !blob.type.startsWith("audio/")) {
      const error = body?.message || body?.error?.message || (typeof body?.detail === "string" && body.detail) || "生成に失敗しました。";
      if (foreground) report(error);
      // Once accepted, the server owns both terminal states and deletion.
      updateJob(job, job.id ? null : {status: "failed", error, request: undefined});
      return;
    }
    if (!pending(currentJob(key))) return;
    const values = {...job.values, seed: response.headers.get("X-Irodori-Seed")};
    values.voice = response.headers.get("X-Studio-Reference") || values.voice;
    if (apiKey && foreground) {
      preview(blob, {id: job.id, status: "ready", created: job.created, checkpoint: job.checkpoint, values});
    }
    updateJob(job, null);
    if (foreground && apiKey && tagged) {
      $("#progress").hidden = false;
      $("#phase").textContent = "生成完了";
      $("#percent").textContent = "全体 100%";
      $("#overall").value = 100;
      $("#batch-info").hidden = $("#batch-bar").hidden = true;
    }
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
  const request = {...payload(values), studio_values: values};
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    n => n.toString(16).padStart(2, "0")).join("");
  const job = {token, request, values, status: "pending",
    checkpoint: config.checkpoint, created: Date.now()};
  report("");
  const rows = historyItems();
  // Finishing this request must not promote an older job back into the preview.
  for (const row of rows) if (pending(row)) row.background = true;
  writeHistory([job, ...rows]);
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
  if (event.key === historyKey) resumeJobs();
  if (event.key === keyStorage || event.key === null) location.reload();
});
