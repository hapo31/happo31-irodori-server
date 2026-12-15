"""Named reference WAVs. The upstream voice registry rereads aliases on every request."""
import json
import subprocess
import threading
import wave
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, ValidationError

from irodori_openai_tts.app import require_auth, settings

router = APIRouter(prefix="/studio/presets", dependencies=[Depends(require_auth)])
ALIASES = settings.voice_aliases_file
STORE = ALIASES.parent
ORIGINAL = settings.voices_dir.resolve() / "mumu.wav"
ORIGINAL_ID = "studio_original"
LOCK = threading.Lock()
MAX_BYTES = 64 * 1024 * 1024
FORMATS = {"wav": "wav", "mp3": "mp3", "flac": "flac", "opus": "ogg", "aac": "aac", "pcm": "s16le"}


class Snapshot(BaseModel):
    checkpoint: str = Field(min_length=1, max_length=256)
    created: int = Field(ge=0, le=8640000000000000)
    values: dict[str, str | bool]


def aliases():
    return json.loads(ALIASES.read_text()) if ALIASES.exists() else {}


def write_aliases(data):
    # Publish a complete mapping in one rename. In-flight requests keep their old WAV.
    tmp = STORE / ".aliases.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    tmp.replace(ALIASES)


def active_id(data):
    return Path(data["mumu"]).stem if "mumu" in data else ORIGINAL_ID


def preset_path(voice_id, data):
    if voice_id == ORIGINAL_ID and ORIGINAL.is_file():
        return ORIGINAL
    if voice_id.startswith("studio_") and voice_id in data:
        return Path(data[voice_id])
    raise HTTPException(404, "ボイスが見つかりません。")


@router.get("")
def list_presets():
    data = aliases()
    items = []
    if ORIGINAL.is_file():
        items.append({"id": ORIGINAL_ID, "name": "元のムム"})
    for voice_id, path in data.items():
        if voice_id.startswith("studio_") and voice_id != ORIGINAL_ID:
            items.append(json.loads(Path(path).with_suffix(".json").read_text()))
    return {"active": active_id(data), "items": items}


@router.get("/{voice_id}/audio")
def audio(voice_id: str):
    return FileResponse(preset_path(voice_id, aliases()), media_type="audio/wav",
                        headers={"Cache-Control": "private, no-store"})


@router.post("/{voice_id}/apply")
def apply(voice_id: str):
    with LOCK:
        data = aliases()
        path = preset_path(voice_id, data)
        if not path.is_file():
            raise HTTPException(404, "参照音声が見つかりません。")
        if voice_id == ORIGINAL_ID:
            data.pop("mumu", None)
        else:
            data["mumu"] = str(path)
        write_aliases(data)
    return {"active": voice_id}


def convert(source, fmt, output):
    if fmt not in FORMATS:
        raise HTTPException(400, "音声形式を確認してください。")
    pcm = ["-ar", "48000", "-ac", "1"] if fmt == "pcm" else []
    try:
        subprocess.run([
            "ffmpeg", "-v", "error", "-xerror", "-protocol_whitelist", "pipe",
            "-f", FORMATS[fmt], *pcm, "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "48000",
            "-c:a", "pcm_s16le", "-fs", str(MAX_BYTES + 1), str(output),
        ], input=source, timeout=30, check=True, stderr=subprocess.DEVNULL)
        if output.stat().st_size > MAX_BYTES:
            raise HTTPException(413, "参照音声が長すぎます。")
        with wave.open(str(output)) as wav:
            if not wav.getnframes():
                raise ValueError
    except (subprocess.SubprocessError, wave.Error, EOFError, ValueError) as exc:
        raise HTTPException(400, "音声を読み込めませんでした。") from exc


@router.post("", status_code=201)
def save(name: str = Form(max_length=80), snapshot: str = Form(max_length=65536),
         audio: UploadFile = File()):
    name = name.strip()
    if not name:
        raise HTTPException(400, "ボイス名を入力してください。")
    try:
        record = Snapshot.model_validate_json(snapshot)
    except ValidationError as exc:
        raise HTTPException(400, "生成設定を確認してください。") from exc
    source = audio.file.read(MAX_BYTES + 1)
    if len(source) > MAX_BYTES:
        raise HTTPException(413, "音声ファイルが大きすぎます。")
    voice_id = "studio_" + uuid4().hex
    item = {"id": voice_id, "name": name, **record.model_dump()}
    with TemporaryDirectory(dir=STORE) as tmp:
        wav = Path(tmp) / "voice.wav"
        convert(source, record.values.get("response_format"), wav)
        meta = wav.with_suffix(".json")
        meta.write_text(json.dumps(item, ensure_ascii=False))
        with LOCK:
            data = aliases()
            path = STORE / f"{voice_id}.wav"
            wav.replace(path)
            meta.replace(path.with_suffix(".json"))
            if ORIGINAL.is_file():
                data[ORIGINAL_ID] = str(ORIGINAL)
            data[voice_id] = str(path)
            write_aliases(data)
    return item
