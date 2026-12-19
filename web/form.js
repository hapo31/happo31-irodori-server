"use strict";

const $ = selector => document.querySelector(selector);
const form = $("#studio");
const tagged = location.pathname === "/tagged";
const jobsUrl = tagged ? "/studio/tagged/jobs" : "/studio/jobs";
const draftKey = "irodori.draft." + location.pathname;
for (const link of document.querySelectorAll(".modes a")) {
  if (link.pathname === location.pathname) link.setAttribute("aria-current", "page");
  link.onclick = () => {
    if (config && initialValues) sessionStorage.setItem(draftKey, JSON.stringify(snapshot(true)));
  };
}
if (tagged) {
  document.title = "タグあり生成 · Irodori TTS";
  $("#tag-tools").hidden = false;
  const text = $("#text");
  text.placeholder = "<left><whisper>聞こえる？</whisper></left>\n<right>こっちだよ。</right>";
  for (const button of document.querySelectorAll("[data-tag]")) {
    button.onclick = () => {
      const tag = button.dataset.tag;
      const open = "<" + tag + ">";
      const close = tag.endsWith("/") ? "" : "</" + tag.split(" ")[0] + ">";
      const {selectionStart: start, selectionEnd: end} = text;
      const selected = text.value.slice(start, end);
      text.setRangeText(open + (close ? selected : "") + close, start, close ? end : start, "end");
      text.focus();
      if (close) text.setSelectionRange(start + open.length, end + open.length);
      text.dispatchEvent(new Event("input", {bubbles: true}));
    };
  }
}
const key = $("#key");
const keyDialog = $("#key-dialog");
const keyButton = $("#key-button");
const keyStorage = "irodori.apiKey";
let apiKey = "";
const voice = $("#voice");
const seed = $("#seed");
const generate = $("#generate");
const error = $("#error");
const field = name => form.querySelector('[name="' + name + '"]');
const enabled = name => field(name)?.checked && !field(name).disabled;
const conditions = [];
let config;

function element(tag, parent, text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function showWhen(container, condition) {
  if (condition) conditions.push(() => {
    container.hidden = !condition();
    for (const input of container.querySelectorAll("input, select, textarea")) {
      input.disabled = container.hidden;
    }
  });
}

function refresh() {
  conditions.forEach(update => update());
  for (const section of document.querySelectorAll("details section")) {
    section.hidden = !section.querySelector(".grid > :not([hidden])");
  }
}

function group(title) {
  const section = element("section", $("#advanced"));
  element("h2", section, title);
  const grid = element("div", section);
  grid.className = "grid";
  return grid;
}

function control(parent, name, title, kind, condition) {
  const label = element("label", parent, title);
  label.className = "field";
  label.title = name;
  const node = element(kind, label);
  node.name = name;
  showWhen(label, condition);
  return node;
}

function select(parent, name, label, choices, condition) {
  const node = control(parent, name, label, "select", condition);
  for (const [value, text] of Object.entries(choices)) node.add(new Option(text, value));
  node.value = config.defaults[name] ?? node.options[0].value;
}

function check(parent, name, label, condition, initial = config.defaults[name]) {
  const box = control(parent, name, label, "input", condition);
  box.type = "checkbox";
  box.checked = Boolean(initial);
  box.parentElement.className = "check";
  box.parentElement.prepend(box);
}

function slider(parent, name, title, min, max, step, condition, initial, unit = "") {
  const row = element("div", parent);
  row.className = "field";
  row.title = name;
  const head = element("div", row);
  head.className = "slider";
  element("label", head, title).htmlFor = name;
  const value = element("span", head);
  const number = element("input", value);
  Object.assign(number, {name, type: "number", min, max, step: Number.isInteger(step) ? 1 : "any",
    required: true, value: config.defaults[name] ?? initial});
  number.setAttribute("aria-label", title + "の値");
  if (unit) value.append(unit);
  const range = element("input", row);
  Object.assign(range, {id: name, type: "range", min, max, step});
  function sync() {
    range.value = number.value;
    range.style.setProperty("--fill", (range.valueAsNumber - min) / (max - min) * 100 + "%");
  }
  number.addEventListener("input", sync);
  range.addEventListener("input", () => {
    number.value = range.value;
    sync();
  });
  sync();
  showWhen(row, condition);
}

const voiceType = () => voice.selectedOptions[0]?.dataset.type;
const speaker = () => ["wav", "latent", "embed"].includes(voiceType());
const caption = () => voiceType() === "caption";
const styled = () => Boolean($("#style").value.trim());
const customReference = () => voice.value.startsWith("@ref_");

function populateVoices(voices) {
  const previous = voice.value;
  voice.replaceChildren();
  function add(value, label, type) {
    const option = new Option(label, value);
    option.dataset.type = type;
    voice.add(option);
  }
  for (const v of voices) {
    const type = v.no_ref ? "none" : v.ref_embed ? "embed" :
      v.ref_latent || v.ref_latents ? "latent" : "wav";
    add(v.id, v.label || (v.id === "none" ? "参照なし" : v.id), type);
  }
  if (config.voice_caption) add("@caption", "声質を文章で指定", "caption");
  add("@ref_wav", "参照音声のパス", "wav");
  add("@ref_latent", "参照潜在表現のパス", "latent");
  add("@ref_embed", "話者埋め込みのパス", "embed");
  voice.value = previous || "mumu";
  if (voice.selectedIndex < 0) voice.selectedIndex = 0;
  refresh();
}

function buildForm() {
  const d = config.defaults;
  $("#model").textContent = config.checkpoint.replace(/^Irodori-TTS-/, "").replaceAll("-", " ");
  showWhen($("#caption"), caption);
  showWhen($("#paths"), customReference);
  const basic = $("#basic");
  slider(basic, "speed", "話速", .25, 4, .05, null, 1, "×");
  slider(basic, "num_steps", "ステップ数", 1, config.meanflow ? 16 : 100, 1);

  const output = group("出力");
  select(output, "response_format", "音声形式",
    Object.fromEntries(config.formats.filter(fmt => !tagged || fmt !== "pcm").map(fmt => [fmt, fmt.toUpperCase()])));
  if (tagged && !field("response_format").value) field("response_format").value = "wav";
  check(output, "_fixed", tagged ? "1バッチの秒数を指定" : "秒数を指定");
  slider(output, "seconds", "長さ（話速適用前）", .1, config.clip_seconds, .1, () => enabled("_fixed"), 5, "秒");
  slider(output, "duration_scale", "推定時間の倍率", .1, 4, .05, () => !enabled("_fixed"), 1, "×");
  slider(output, "min_seconds", "最短時間", .1, config.clip_seconds, .1, null, .5, "秒");
  slider(output, "max_seconds", "最長時間", .1, config.clip_seconds, .1, null, 60, "秒");
  slider(output, "num_candidates", "候補数（先頭のみ出力）", 1, 8, 1);
  select(output, "decode_mode", "デコード", {sequential: "逐次", batch: "一括"},
    () => field("num_candidates").valueAsNumber > 1);
  check(output, "context_kv_cache", "コンテキスト KV キャッシュ");
  control(output, "lora_adapter", "LoRA アダプターのパス", "input");

  const ref = group("参照音声");
  const wav = () => voiceType() === "wav";
  slider(ref, "max_ref_seconds", "参照上限（0 で無制限）", 0, 300, .1,
    () => wav() || voiceType() === "latent", 30, "秒");
  check(ref, "ref_ensure_max", "ピーク制限", wav);
  check(ref, "_normalize", "音量を正規化", wav, d.ref_normalize_db !== null);
  slider(ref, "ref_normalize_db", "正規化レベル", -60, 0, .5, () => enabled("_normalize"), -16, "dB");

  const continuation = group("続きの生成");
  select(continuation, "_continue", "直前の音声", {
    "": "なし", continuation_wav: "音声ファイル", continuation_latent: "潜在表現",
  });
  const continuing = () => Boolean(field("_continue").value);
  control(continuation, "_source", "ファイルのパス", "input", continuing).required = true;
  control(continuation, "original_text", "直前のテキスト", "textarea", continuing).required = true;

  const text = group("テキスト");
  check(text, "chunking_enabled", "長文を分割", () => !enabled("_fixed") && !continuing());
  const splitting = () => enabled("chunking_enabled");
  slider(text, "chunk_min_chars", "分割の最小文字数", 1, 4096, 1, splitting);
  check(text, "_first", "最初の文を個別に設定", splitting, d.first_sentence_chunk_min_chars !== null);
  slider(text, "first_sentence_chunk_min_chars", "最初の文の最小文字数", 1, 4096, 1, () => enabled("_first"), 30);
  slider(text, "max_text_len", "本文の最大トークン数", 1, 4096, 1);
  slider(text, "max_style_len", "話し方の最大トークン数", 1, 1024, 1, styled);
  if (config.voice_caption) slider(text, "max_voice_len", "声質の最大トークン数", 1, 1024, 1, caption);

  const tail = group("末尾の無音");
  check(tail, "trim_tail", "無音をカット");
  const trim = () => enabled("trim_tail");
  slider(tail, "tail_window_size", "判定フレーム数", 1, 120, 1, trim);
  slider(tail, "tail_std_threshold", "標準偏差のしきい値", 0, 1, .005, trim);
  slider(tail, "tail_mean_threshold", "平均のしきい値", 0, 1, .005, trim);

  if (!config.meanflow) buildRfControls();
  defaultVoices();
}

function defaultVoices() {
  populateVoices([{id: "mumu"}, {id: "none", no_ref: true}]);
}

function buildRfControls() {
  const cfg = group("CFG");
  select(cfg, "cfg_guidance_mode", "ガイダンス", {independent: "独立", alternating: "交互"});
  slider(cfg, "cfg_scale_text", "テキストの強度", 0, 15, .1);
  slider(cfg, "cfg_scale_speaker", "話者の強度", 0, 15, .1, speaker);
  slider(cfg, "cfg_min_t", "適用範囲の下限", 0, 1, .01);
  slider(cfg, "cfg_max_t", "適用範囲の上限", 0, 1, .01);
  for (const [key, label, active] of [
    ["voice", "声質", caption], ["style", "話し方", styled], ["tag", "タグ", null],
  ]) {
    slider(cfg, "cfg_scale_" + key, label + "の強度", 0, 15, .1, active);
    slider(cfg, "cfg_min_t_" + key, label + "の下限", 0, 1, .01, active);
  }
  const rf = group("サンプリング");
  select(rf, "t_schedule_mode", "スケジュール", {linear: "Linear", sway: "Sway"});
  slider(rf, "sway_coeff", "Sway 係数", -1, 1, .01, () => field("t_schedule_mode").value === "sway");
  check(rf, "_truncate", "初期ノイズを制限");
  slider(rf, "truncation_factor", "切り詰め係数", .01, 5, .01, () => enabled("_truncate"), 1);
  check(rf, "_rescale", "スコアを再調整");
  slider(rf, "rescale_k", "Rescale K", .01, 10, .01, () => enabled("_rescale"), 1);
  slider(rf, "rescale_sigma", "Rescale σ", .01, 10, .01, () => enabled("_rescale"), 1);
  const kv = group("話者");
  select(kv, "speaker_uncond_mode", "無条件モード", {mask: "Mask", noise: "Noise"}, speaker);
  check(kv, "_kv", "話者 KV を調整", speaker);
  const scale = () => enabled("_kv");
  slider(kv, "speaker_kv_scale", "KV 倍率", .01, 5, .01, scale, 1);
  slider(kv, "speaker_kv_min_t", "KV 下限", 0, 1, .01, scale, .9);
  check(kv, "_layers", "適用層数を制限", scale);
  slider(kv, "speaker_kv_max_layers", "最大層数", 0, 64, 1, () => enabled("_layers"), 1);
}

function payload(values = snapshot()) {
  const options = {};
  const request = {irodori: options};
  for (const node of form.querySelectorAll("[name]")) {
    const name = node.name;
    if (!(name in values) || name.startsWith("_") || name === "voice") continue;
    let value = values[name];
    if (typeof value === "string") value = value.trim();
    if (node.type === "number") value = Number(value);
    if (value === "") continue;
    if (["input", "speed", "response_format"].includes(name)) request[name] = value;
    // Keep the full decimal seed. JavaScript numbers lose precision above 2^53.
    else if (value !== config.defaults[name]) options[name] = value;
  }
  if (values.voice.startsWith("@ref_")) {
    const paths = values.refs.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!paths.length || (values.voice === "@ref_embed" && paths.length !== 1)) {
      throw new Error("参照パスの件数を確認してください。");
    }
    const name = values.voice.slice(1);
    if (paths.length === 1) options[name] = paths[0];
    else options[name + "s"] = paths;
  } else if (values.voice !== "@caption") {
    request.voice = values.voice;
  } else if (!options.voice_caption) {
    throw new Error("声質を入力してください。");
  }
  if (values._normalize === false) options.ref_normalize_db = null;
  if (values.chunking_enabled && !values._first) options.first_sentence_chunk_min_chars = null;
  if (values._continue) {
    const path = values._source.trim();
    if (!path || !options.original_text) throw new Error("直前の音声とテキストを入力してください。");
    options[values._continue] = path;
  }
  if (Number(values.min_seconds) > Number(values.max_seconds)) {
    throw new Error("最長時間は最短時間以上にしてください。");
  }
  if (options.seed && (BigInt(options.seed) < -(2n ** 63n) || BigInt(options.seed) >= 2n ** 64n)) {
    throw new Error("シードが範囲外です。");
  }
  return request;
}

function report(message) {
  error.textContent = message;
  error.hidden = !message;
}

const auth = value => ({Authorization: "Bearer " + value});
async function fetchVoices(value, signal, presets) {
  const response = await fetch("/v1/audio/voices", {headers: auth(value), cache: "no-store", signal});
  if (response.status === 401) throw new Error("API キーを確認してください。");
  if (!response.ok) throw new Error("声の一覧を取得できませんでした。");
  const voices = (await response.json()).data;
  return labelVoices(voices, presets || await getPresets(value, signal));
}

function keyError(message) {
  $("#key-error").textContent = message;
  $("#key-error").hidden = !message;
}

function openKeyDialog() {
  key.value = apiKey;
  keyError("");
  $("#remove-key").hidden = !apiKey;
  keyDialog.showModal();
  key.select();
}

function saveKey(value, voices) {
  try {
    if (value) localStorage.setItem(keyStorage, value);
    else localStorage.removeItem(keyStorage);
  } catch {
    keyError("ブラウザの保存設定を確認してください。");
    return;
  }
  if (value !== apiKey) {
    library.close();
    clearPreview();
  }
  apiKey = value;
  keyButton.classList.toggle("valid", Boolean(value));
  if (voices) populateVoices(voices);
  else defaultVoices();
  report("");
  keyDialog.close();
  resumeJobs();
}

keyButton.onclick = openKeyDialog;
$("#cancel-key").onclick = () => keyDialog.close();
$("#remove-key").onclick = () => saveKey("");
keyDialog.onclose = () => { key.value = ""; };
$("#key-form").onsubmit = async event => {
  event.preventDefault();
  const value = key.value.trim();
  if (!value) return keyError("API キーを入力してください。");
  const apply = $("#apply-key");
  const controller = new AbortController();
  keyDialog.addEventListener("close", () => controller.abort(), {once: true});
  apply.disabled = true;
  key.readOnly = true;
  keyError("");
  try {
    const voices = await fetchVoices(value, controller.signal);
    if (keyDialog.open) saveKey(value, voices);
  } catch (err) {
    if (!controller.signal.aborted) keyError(err.message);
  } finally {
    apply.disabled = false;
    key.readOnly = false;
  }
};

// The local codec returns mono 48 kHz signed 16-bit PCM. Wrap only the preview.
function pcmPreview(blob) {
  const header = new DataView(new ArrayBuffer(44));
  function tag(offset, text) {
    for (let i = 0; i < text.length; i++) header.setUint8(offset + i, text.charCodeAt(i));
  }
  tag(0, "RIFF");
  header.setUint32(4, blob.size + 36, true);
  tag(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, 48000, true);
  header.setUint32(28, 96000, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  tag(36, "data");
  header.setUint32(40, blob.size, true);
  return new Blob([header, blob], {type: "audio/wav"});
}

function playable(blob, format) {
  if (format === "pcm") return pcmPreview(blob);
  if (format === "opus") return blob.slice(0, blob.size, "audio/ogg; codecs=opus");
  return blob;
}

function clearPreview() {
  const audio = $("#result audio");
  audio.pause();
  if (audio.src) URL.revokeObjectURL(audio.src);
  if ($("#save").href) URL.revokeObjectURL($("#save").href);
  audio.removeAttribute("src");
  $("#save").removeAttribute("href");
  $("#result").hidden = true;
  $("#result").removeAttribute("data-id");
  $("#save-voice").onclick = $("#favorite").onclick = $("#reuse").onclick = null;
}

function preview(blob, record) {
  const {response_format: format, seed: usedSeed} = record.values;
  const audio = $("#result audio");
  const save = $("#save");
  clearPreview();
  $("#result").dataset.id = record.id;
  save.href = URL.createObjectURL(blob);
  save.download = "irodori-" + usedSeed + "." + format;
  audio.src = URL.createObjectURL(playable(blob, format));
  favoriteButton($("#favorite"), record);
  $("#save-voice").onclick = () => nameVoice(record, blob);
  $("#reuse").textContent = "シード " + usedSeed + " を再利用";
  $("#reuse").onclick = () => { seed.value = usedSeed; };
  $("#result").hidden = false;
  $("#result").scrollIntoView({block: "nearest"});
}

$("#text").addEventListener("input", event => {
  const text = event.target;
  const length = [...text.value].length;
  $("#count").textContent = length;
  text.setCustomValidity(!text.value.trim() ? "文章を入力してください。" :
    length > 4096 ? "4096文字以内で入力してください。" : "");
});
$("#dice").onclick = () => { seed.value = crypto.getRandomValues(new Uint32Array(1))[0]; };
form.addEventListener("input", refresh);
form.addEventListener("invalid", event => {
  if (event.target.closest("details")) $("#advanced").open = true;
}, true);

async function init() {
  const response = await fetch("/studio/config");
  if (!response.ok) throw new Error("設定を読み込めませんでした。");
  config = await response.json();
  buildForm();
  initLibrary();
  const draft = JSON.parse(sessionStorage.getItem(draftKey) || "null");
  sessionStorage.removeItem(draftKey);
  keyButton.disabled = false;
  generate.disabled = false;
  let saved;
  try {
    migrateHistory();
    saved = localStorage.getItem(keyStorage);
  } catch {
    return report("ブラウザの保存設定を確認してください。");
  }
  if (!saved) {
    if (draft) fillForm(draft);
    return;
  }
  apiKey = saved;
  const pending = resumeJobs();
  try {
    const voices = await fetchVoices(saved);
    if (apiKey !== saved) return;
    populateVoices(voices);
    if (draft && !$("#text").value) fillForm(draft);
    else if (pending && !$("#text").value && pending.checkpoint === config.checkpoint) {
      fillForm(pending.values);
    }
    keyButton.classList.add("valid");
  } catch (err) {
    if (apiKey === saved) report(err.message);
  }
}
document.addEventListener("DOMContentLoaded", () => init().catch(err => report(err.message)));
