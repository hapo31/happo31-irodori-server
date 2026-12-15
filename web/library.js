"use strict";

const library = $("#library");
const entries = $("#entries");
const naming = $("#name-dialog");
const historyKey = "irodori.history.v1";
const historyLimit = 30;
const original = "studio_original";
let initialValues;
let dbPromise;

// Only the synthesis form is captured. The API key belongs to a different dialog.
function inputs() {
  return form.querySelectorAll("[name], #refs");
}

function snapshot(all = false) {
  const values = {};
  for (const node of inputs()) {
    if (!all && node.disabled) continue;
    values[node.name || node.id] = node.type === "checkbox" ? node.checked : node.value;
  }
  return values;
}

async function restore(record) {
  if (record.checkpoint !== config.checkpoint) {
    throw new Error(record.checkpoint + " に切り替えてから復元してください。");
  }
  if (apiKey) populateVoices(await fetchVoices(apiKey));
  fillForm(record.values);
  $("#result audio").pause();
  $("#result").hidden = true;
  report("");
  library.close();
  $("#text").focus();
}

function fillForm(saved) {
  const values = {...initialValues, ...saved};
  if (values.voice === original && !voice.querySelector('option[value="studio_original"]')) {
    values.voice = "mumu";
  }
  if (![...voice.options].some(option => option.value === values.voice)) {
    throw new Error("生成時の声が見つかりません。API キーと声を確認してください。");
  }
  for (const node of inputs()) {
    const value = values[node.name || node.id];
    if (node.type === "checkbox") node.checked = value === true;
    else node.value = value;
    if (node.type === "number") node.dispatchEvent(new Event("input"));
  }
  $("#text").dispatchEvent(new Event("input", {bubbles: true}));
}

function database() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const open = indexedDB.open("irodori", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("audio");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return dbPromise;
}

async function audioStore(mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("audio", mode);
    const request = action(tx.objectStore("audio"));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error);
  });
}

function historyItems() {
  return JSON.parse(localStorage.getItem(historyKey) || "[]");
}

function writeHistory(rows) {
  // Keep in-progress jobs until we can retrieve the result.
  const expired = [];
  while (rows.length > historyLimit) {
    const index = rows.findLastIndex(row => !pending(row));
    if (index < 0) break;
    expired.push(...rows.splice(index, 1));
  }
  localStorage.setItem(historyKey, JSON.stringify(rows));
  for (const row of expired) deleteAudio(row.id);
  updateGenerateButton();
  renderHistory();
}

const temporaryAudio = new Map();

async function saveAudio(id, blob) {
  try {
    await audioStore("readwrite", store => store.put(blob, id));
  } catch {
    temporaryAudio.set(id, blob);
    report("音声をブラウザに保存できませんでした。");
  }
}

async function deleteAudio(id) {
  if (!id) return;
  temporaryAudio.delete(id);
  await audioStore("readwrite", store => store.delete(id)).catch(() => {
    report("保存済みの音声を削除できませんでした。");
  });
}

async function localAudio(item) {
  const blob = temporaryAudio.get(item.id) || await audioStore("readonly", store => store.get(item.id));
  if (!blob) throw new Error("この履歴の音声は保存されていません。");
  return blob;
}

async function presetRequest(path, options = {}, token = apiKey) {
  const response = await fetch("/studio/presets" + path, {
    headers: auth(token), cache: "no-store", ...options,
  });
  if (response.status === 401) throw new Error("API キーを確認してください。");
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error?.message || "ボイスの処理に失敗しました。");
  }
  return response;
}

async function getPresets(token, signal) {
  return (await presetRequest("", {signal}, token)).json();
}

function labelVoices(voices, presets) {
  const names = new Map(presets.items.map(item => [item.id, item.name]));
  for (const v of voices) {
    if (names.has(v.id)) v.label = "★ " + names.get(v.id);
    if (v.id === "mumu" && presets.active !== original) v.label = "mumu · " + names.get(presets.active);
  }
  return voices;
}

function message(selector, text = "") {
  const target = $(selector);
  target.hidden = !text;
  target.textContent = text;
}

function nameVoice(item, blob) {
  if (!apiKey) return openKeyDialog();
  message("#name-error");
  const input = $("#preset-name");
  input.value = "";
  naming.showModal();
  $("#name-form").onsubmit = async event => {
    event.preventDefault();
    if (!input.value.trim()) return message("#name-error", "ボイス名を入力してください。");
    const body = new FormData();
    body.set("name", input.value.trim());
    body.set("snapshot", JSON.stringify(item));
    body.set("audio", blob, "speech." + item.values.response_format);
    $("#save-name").disabled = true;
    try {
      await presetRequest("", {method: "POST", body});
      naming.close();
      await showVoices();
    } catch (err) {
      message("#name-error", err.message);
    } finally {
      $("#save-name").disabled = false;
    }
  };
}

function action(parent, label, run) {
  const button = element("button", parent, label);
  button.type = "button";
  button.onclick = async () => {
    button.disabled = true;
    message("#library-error");
    try {
      await run();
    } catch (err) {
      message("#library-error", err.message);
      library.scrollTop = 0;
    } finally {
      button.disabled = false;
    }
  };
  return button;
}

function stopPreview() {
  const player = entries.querySelector("audio");
  if (!player) return;
  player.pause();
  URL.revokeObjectURL(player.src);
  player.remove();
}

function openLibrary(title) {
  stopPreview();
  $("#result audio").pause();
  entries.replaceChildren();
  message("#library-error");
  $("#library-title").textContent = title;
  if (!library.open) library.showModal();
  library.scrollTop = 0;
}

function rowFor(item, getAudio, format, history = false) {
  const article = element("article", entries);
  element("strong", article, item.name || item.values.input);
  if (item.created) {
    const date = new Date(item.created).toLocaleString("ja-JP");
    element("small", article, date + " · " + item.checkpoint.replace(/^Irodori-TTS-/, "") +
      " · " + item.values.num_steps + " ステップ");
  }
  const buttons = element("div", article);
  buttons.className = "row-actions";
  const play = action(buttons, history ? "再生" : "試聴", async () => {
    const blob = await getAudio();
    if (!library.open || !article.isConnected) return;
    stopPreview();
    const player = element("audio", article);
    player.controls = true;
    player.src = URL.createObjectURL(playable(blob, format));
    await player.play();
  });
  if (history) {
    if (item.status !== "ready") {
      play.disabled = true;
      play.textContent = {pending: "生成中…", failed: "生成失敗", expired: "期限切れ"}[item.status];
      play.className = item.status;
    }
    action(buttons, "再生成", () => regenerate(item));
  }
  if (item.values) action(buttons, "設定を復元", () => restore(item));
  return buttons;
}

function historyRow(item) {
  const buttons = rowFor(item, () => localAudio(item), item.values.response_format, true);
  const article = buttons.parentElement;
  article.dataset.key = jobKey(item);
  article.dataset.status = item.status;
  article.dataset.id = item.id || "";
  if (item.status === "ready") {
    action(buttons, "☆ ボイスとして保存", async () => nameVoice(item, await localAudio(item)));
  } else if (item.error) {
    element("small", article, item.error).className = "failure";
  }
  action(buttons, "削除", () => {
    if (!confirm(pending(item) ? "生成を止めずに履歴から削除しますか？" : "この生成履歴を削除しますか？")) return;
    const latest = currentJob(jobKey(item));
    writeHistory(historyItems().filter(row => jobKey(row) !== jobKey(item)));
    return deleteAudio(latest?.id);
  }).className = "delete";
  return article;
}

function renderHistory() {
  if (!library.open || $("#library-title").textContent !== "生成履歴") return;
  // Replace only changed rows so a different job finishing won't interrupt playback.
  entries.querySelector(".empty")?.remove();
  const items = historyItems();
  const byKey = new Map(items.map(item => [jobKey(item), item]));
  for (const row of [...entries.children]) {
    const item = byKey.get(row.dataset.key);
    if (item && row.dataset.status === item.status && row.dataset.id === (item.id || "")) continue;
    if (row.querySelector("audio")) stopPreview();
    row.remove();
  }
  items.forEach((item, index) => {
    const row = entries.children[index];
    if (row?.dataset.key !== jobKey(item)) entries.insertBefore(historyRow(item), row || null);
  });
  if (!items.length) element("p", entries, "履歴はありません").className = "empty";
}

function showHistory() {
  openLibrary("生成履歴");
  renderHistory();
  resumeJobs();
}

async function showVoices() {
  if (!apiKey) return openKeyDialog();
  openLibrary("ボイス");
  try {
    const presets = await getPresets(apiKey);
    const voices = await fetchVoices(apiKey, undefined, presets);
    populateVoices(voices);
    if (!library.open || $("#library-title").textContent !== "ボイス") return;
    entries.replaceChildren();
    if (!presets.items.length) element("p", entries, "ボイスはありません").className = "empty";
    for (const item of presets.items.reverse()) {
      const path = "/" + item.id;
      const buttons = rowFor(item, async () => (await presetRequest(path + "/audio")).blob(), "wav");
      if (presets.active === item.id) {
        element("span", buttons, "Muse に適用中").className = "active-label";
      } else {
        action(buttons, item.id === original ? "元の声に戻す" : "Muse に適用", async () => {
          await presetRequest(path + "/apply", {method: "POST"});
          await showVoices();
        });
      }
    }
  } catch (err) {
    message("#library-error", err.message);
  }
}

function initLibrary() {
  initialValues = snapshot(true);
  $("#history").disabled = $("#voices").disabled = false;
  $("#history").onclick = showHistory;
  $("#voices").onclick = showVoices;
  $("#close-library").onclick = () => library.close();
  library.onclose = stopPreview;
  $("#cancel-name").onclick = () => naming.close();
  naming.onclose = () => { $("#name-form").onsubmit = null; };
}
