"use strict";

const library = $("#library");
const entries = $("#entries");
const naming = $("#name-dialog");
const historyKey = tagged ? "irodori.tagged.history.v1" : "irodori.history.v1";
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
  clearPreview();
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
  // Only unfinished submissions, rejected requests and pre-upgrade rows live here.
  localStorage.setItem(historyKey, JSON.stringify(rows));
  updateGenerateButton();
  refreshHistory();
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

function stopHistory() {
  ++revision;
  clearTimeout(historyTimer);
  stopPreview();
  entries.replaceChildren();
}

function openLibrary(title) {
  stopHistory();
  $("#history-info").hidden = title !== "生成履歴";
  $("#result audio").pause();
  message("#library-error");
  $("#library-title").textContent = title;
  if (!library.open) library.showModal();
  library.scrollTop = 0;
}

function rowFor(item, getAudio, format, history = false) {
  const article = element("article", entries);
  element("strong", article, item.name || item.values.input || "更新前の音声");
  if (item.created) {
    const date = new Date(item.created).toLocaleString("ja-JP");
    const steps = item.values.num_steps;
    element("small", article, [date, item.checkpoint?.replace(/^Irodori-TTS-/, ""),
      steps && steps + " ステップ"].filter(Boolean).join(" · "));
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
    // Jobs submitted outside the form may have only text and an output format.
    if (!item.values.num_steps) return buttons;
    action(buttons, "再生成", () => regenerate(item));
  }
  if (item.values) action(buttons, "設定を復元", () => restore(item));
  return buttons;
}

async function jobRequest(path, method = "GET", data) {
  if (!apiKey) throw new Error("API キーを設定してください。");
  const headers = auth(apiKey);
  if (data) headers["Content-Type"] = "application/json";
  const response = await fetch(jobsUrl + path, {
    method, headers, body: JSON.stringify(data), cache: "no-store",
  });
  if (response.status === 401) throw new Error("API キーを確認してください。");
  if (response.status === 404) throw new Error("音声は削除済みか、期限切れです。");
  if (!response.ok) throw new Error("生成履歴を処理できませんでした。");
  return response;
}

async function historyAudio(item) {
  if (item.local) {
    const blob = await audioStore("readonly", store => store.get(item.id));
    if (blob) return blob;
    throw new Error("この端末に音声が残っていません。");
  }
  const response = await jobRequest("/" + item.id);
  if (response.status !== 200) throw new Error("音声を取得できませんでした。");
  return response.blob();
}

function favoriteButton(button, item) {
  button.setAttribute("aria-pressed", Boolean(item.favorite));
  button.textContent = item.favorite ? "★ お気に入り解除" : "☆ お気に入り";
  button.onclick = async () => {
    const favorite = !item.favorite;
    if (!favorite && Date.now() - item.created >= 86400000 &&
        !confirm("生成から24時間が経過しています。解除すると音声が期限切れになる場合があります。解除しますか？")) return;
    button.disabled = true;
    try {
      await jobRequest("/" + item.id + "/favorite", "PUT", {favorite});
      item.favorite = favorite;
      favoriteButton(button, item);
      if ($("#result").dataset.id === item.id) favoriteButton($("#favorite"), item);
      refreshHistory();
    } catch (err) {
      if (library.open) message("#library-error", err.message);
      else report(err.message);
    } finally {
      button.disabled = false;
    }
  };
}

const historyRowKey = item => item.local ? "local:" + jobKey(item) : item.id;

function historyRow(item) {
  const buttons = rowFor(item, () => historyAudio(item), item.values.response_format, true);
  const article = buttons.parentElement;
  article.dataset.key = historyRowKey(item);
  article.dataset.status = item.status;
  if (item.status === "ready") {
    if (!item.local) favoriteButton(element("button", buttons), item);
    if (item.checkpoint && item.values.num_steps) {
      action(buttons, "ボイスとして保存", async () => nameVoice(item, await historyAudio(item)));
    }
  } else if (item.error) {
    element("small", article, item.error).className = "failure";
  }
  if (item.local) element("small", article, "この端末のみ");
  action(buttons, "削除", async () => {
    if (item.local) {
      if (!confirm("この端末の履歴から削除しますか？")) return;
      if (item.id) await audioStore("readwrite", store => store.delete(item.id));
    } else {
      if (!confirm(pending(item) ? "生成は続きますが、全員の履歴から削除しますか？" :
          "全員の履歴からこの音声と設定を削除しますか？")) return;
      await jobRequest("/" + item.id, "DELETE");
      if ($("#result").dataset.id === item.id) clearPreview();
    }
    writeHistory(historyItems().filter(row => item.id ? row.id !== item.id : jobKey(row) !== jobKey(item)));
  }).className = "delete";
  return article;
}

let historyTimer;
let revision = 0;

async function refreshHistory() {
  if (!library.open || $("#history-info").hidden || !apiKey) return;
  clearTimeout(historyTimer);
  const current = ++revision;
  try {
    const {items} = await (await jobRequest("")).json();
    if (current !== revision) return;
    message("#library-error");
    const local = historyItems();
    const shared = new Set(items.map(item => item.id));
    for (const item of items) {
      if (!item.checkpoint) {
        // Pre-upgrade jobs have no server-side form. Never upload old private history.
        const previous = local.find(row => row.id === item.id);
        if (previous) {
          item.checkpoint = previous.checkpoint;
          item.values = {...previous.values, ...item.values};
        }
      }
      if ($("#result").dataset.id === item.id) favoriteButton($("#favorite"), item);
    }
    for (const row of local) {
      if (shared.has(row.id) || pending(row)) continue;
      items.push({...row, local: true});
    }
    items.sort((a, b) => b.created - a.created);
    renderHistory(items);
    historyTimer = setTimeout(refreshHistory, items.some(pending) ? 2000 : 10000);
  } catch (err) {
    if (current !== revision) return;
    stopPreview();
    entries.replaceChildren();
    message("#library-error", err.message);
    historyTimer = setTimeout(refreshHistory, 10000);
  }
}

function renderHistory(items) {
  // Move existing rows in place so another job finishing won't interrupt playback.
  entries.querySelector(".empty")?.remove();
  const previous = new Map([...entries.children].map(row => [row.dataset.key, row]));
  items.forEach((item, index) => {
    const key = historyRowKey(item);
    let row = previous.get(key);
    if (row && row.dataset.status !== item.status) {
      row.remove();
      row = null;
    }
    if (!row) row = historyRow(item);
    else if (item.status === "ready" && !item.local) {
      favoriteButton(row.querySelector("[aria-pressed]"), item);
    }
    if (item.progress) {
      const info = row.querySelector(".job-progress") || element("small", row);
      info.className = "job-progress";
      info.textContent = progressSummary(item.progress);
    }
    previous.delete(key);
    if (row !== entries.children[index]) entries.insertBefore(row, entries.children[index]);
  });
  for (const row of previous.values()) {
    if (row.querySelector("audio")) stopPreview();
    row.remove();
  }
  if (!items.length) element("p", entries, "履歴はありません").className = "empty";
}

function showHistory() {
  if (!apiKey) return openKeyDialog();
  openLibrary("生成履歴");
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
  library.onclose = stopHistory;
  $("#cancel-name").onclick = () => naming.close();
  naming.onclose = () => { $("#name-form").onsubmit = null; };
}
