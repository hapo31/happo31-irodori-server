"""Studio tagged jobs. One spoken region = one batch, even with long-text splitting."""
import asyncio
import math
import re
import time
from dataclasses import dataclass, replace
from xml.etree import ElementTree

import numpy as np
import torch
from fastapi import HTTPException
from fastapi.responses import Response

from irodori_openai_tts import app as tts
from irodori_openai_tts.audio import CONTENT_TYPES, encode_audio, normalize_response_format

POSITIONS = {"left": -1., "center": 0., "right": 1.}
MAX_BATCHES = 64
MAX_SECONDS = 600
TOKEN = re.compile(r"\[[^\[\]]*\]|</?[a-zA-Z][^<>]*(?:>|(?=<|$))")


@dataclass(frozen=True)
class Segment:
    text: str
    start: float = 0.
    end: float = 0.
    silence_ms: int = 0


def position(value):
    if value in POSITIONS:
        return POSITIONS[value]
    try:
        number = float(value)
        if -1 <= number <= 1:
            return number
    except ValueError:
        pass
    raise ValueError("定位には -1〜1 または left / center / right を指定してください。")


def parse_segments(text):
    """Strip spatial markup only. Reopen native delivery scopes at region boundaries."""
    segments = []
    scopes = []
    buf = []
    active = None
    start = end = 0.

    def flush():
        content = "".join(buf).strip()
        if tts.SCOPED_TAG_PATTERN.sub("", content).strip():
            segments.append(Segment(content + "".join(f"</{name}>" for name in reversed(scopes)),
                                    start, end))
        elif active:
            raise ValueError(f"<{active}> 内に読み上げるテキストを入力してください。")
        buf[:] = [f"<{name}>" for name in scopes]

    offset = 0
    for match in TOKEN.finditer(text):
        buf.append(text[offset:match.start()])
        offset = match.end()
        token = match.group()
        native = tts.SCOPED_TAG_PATTERN.fullmatch(token)
        if native:
            closing, name = native.groups()
            if closing:
                if not scopes or scopes.pop() != name:
                    raise ValueError(f"{token} に対応する開始タグがありません。")
            else:
                scopes.append(name)
            buf.append(token)
            continue
        if token.startswith("["):
            buf.append(token)
            continue
        if token.startswith("</"):
            if not active or token != f"</{active}>":
                raise ValueError(f"終了タグ {token} が一致しません。")
            flush()
            active = None
            start = end = 0.
            continue
        if active:
            raise ValueError("定位タグの内側に別の定位や無音は指定できません。")
        flush()
        empty = token.endswith("/>")
        try:
            tag = ElementTree.fromstring(token if empty else token[:-1] + "/>")
        except ElementTree.ParseError:
            raise ValueError(f"タグの書式を確認してください。 {token}") from None
        name, attrs = tag.tag, tag.attrib
        if name == "silence" and empty and attrs.keys() == {"ms"}:
            if not attrs["ms"].isdecimal() or not 1 <= int(attrs["ms"]) <= 10000:
                raise ValueError("無音の長さは 1〜10000 ミリ秒の整数で指定してください。")
            segments.append(Segment("", silence_ms=int(attrs["ms"])))
            continue
        if empty or not token.endswith(">"):
            raise ValueError(f"開始タグを確認してください。 {token}")
        if name in POSITIONS and not attrs:
            start = end = POSITIONS[name]
        elif name == "pan" and attrs.keys() == {"value"}:
            start = end = position(attrs["value"])
        elif name == "move" and attrs.keys() == {"from", "to"}:
            start, end = position(attrs["from"]), position(attrs["to"])
        else:
            raise ValueError(f"タグ名と属性を確認してください。 {token}")
        active = name
    if active or scopes:
        raise ValueError(f"</{active or scopes[-1]}> が必要です。")
    buf.append(text[offset:])
    flush()
    return segments


def plan(payload):
    tts._validate_speech_payload(payload)
    try:
        fmt = normalize_response_format(payload.response_format, default=tts.settings.default_response_format)
        if fmt == "pcm":
            raise ValueError("タグあり生成では WAV などのステレオ音声形式を選んでください。")
        segments = parse_segments(payload.input)
        count = sum(bool(s.text) for s in segments)
        if not 1 <= count <= MAX_BATCHES:
            raise ValueError(f"読み上げ区間を 1〜{MAX_BATCHES} 個指定してください。")
        if sum(s.silence_ms for s in segments) >= MAX_SECONDS * 1000:
            raise ValueError("無音の合計が長すぎます。")
        return Plan(segments, count, fmt)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


def render(parts, rate, report):
    """Pan at constant power with up to 0.5 ms of fractional delay at the far ear."""
    frames = sum(len(audio) if audio is not None else round(seg.silence_ms * rate / 1000)
                 for seg, audio in parts)
    stereo = np.zeros((2, frames), dtype=np.float32)
    offset = 0
    for seg, audio in parts:
        if audio is None:
            offset += round(seg.silence_ms * rate / 1000)
            report(offset, frames)
            continue
        size = len(audio)
        fade = min(round(rate * .004), size // 2)
        if fade:
            ramp = np.linspace(0, 1, fade, dtype=np.float32)
            audio[:fade] *= ramp
            audio[-fade:] *= ramp[::-1]
        samples = np.arange(size)
        for i in range(0, size, rate):
            j = min(size, i + rate)
            t = samples[i:j]
            pan = seg.start + (seg.end - seg.start) * (.5 - .5 * np.cos(np.pi * t / max(size - 1, 1)))
            angle = math.pi / 4 + pan * (math.pi / 4 - math.atan(.25))
            for channel, side, gain in ((0, pan, np.cos(angle)), (1, -pan, np.sin(angle))):
                delayed = t - np.maximum(side, 0) * rate * .0005
                stereo[channel, offset+i:offset+j] = gain * np.interp(delayed, samples, audio, left=0)
            report(offset + j, frames)
        offset += size
    return torch.from_numpy(stereo)


async def synthesize_chunk(runtime, request, callback, log):
    # Follow the OpenAI server's device queue. Dynamic batching has no per-request
    # callback, so report only completed chunks in that configuration.
    if tts.settings.max_batch_size > 1:
        return (await tts._synthesize_batched(runtime, [request]))[0]
    slot = await tts._acquire_synthesis_slot()
    try:
        def run():
            try:
                return runtime.synthesize(request, step_callback=callback, log_fn=log)
            finally:
                if tts._empty_cache_due():
                    tts._release_device_cache(runtime)
        return await tts._run_stream_blocking(run)
    finally:
        tts._release_synthesis_slot(slot)


class Plan:
    def __init__(self, segments, count, fmt):
        self.segments = segments
        self.count = count
        self.fmt = fmt
        # Cold-start weights from CPU measurements. Refine with each chunk's real timings.
        self.decode_per_second = 1.2
        self.watermark_per_second = .3
        self.sampling_weight = None
        self.estimate = None
        self.progress = dict(phase="queued", batch=1, batches=count, batch_percent=0, percent=0)

    def snapshot(self):
        data = self.progress.copy()
        if self.estimate:
            started, seconds, low, high = self.estimate
            # Decoding has no step callbacks. Never cross its end before the actual signal.
            ratio = min(.97, (time.monotonic() - started) / seconds)
            fraction = (data["chunk"] - 1 + low + (high - low) * ratio) / data["chunks"]
            data.update(batch_percent=int(fraction * 100), estimated=True,
                        percent=int(95 * (data["batch"] - 1 + fraction) / self.count))
        return data

    def update(self, phase, batch, fraction, **details):
        self.estimate = None
        # Relative work, not elapsed time. Reserve the last 5% for mixing and writing.
        self.progress.update(phase=phase, batch=batch, batch_percent=int(fraction * 100),
                             percent=int(95 * (batch - 1 + fraction) / self.count),
                             step=0, steps=0)
        self.progress.update(details)

    def start_estimate(self, phase, seconds, low, high):
        self.progress["phase"] = phase
        self.estimate = (time.monotonic(), max(.01, seconds), low, high)

    def calibrate(self, result, seconds):
        stages = dict(result.stage_timings)
        sample = stages.get("sample_meanflow", stages.get("sample_rf", 0))
        decode = stages.get("decode_latent", 0)
        watermark = stages.get("silentcipher_watermark", 0)
        if seconds and sample and decode:
            self.sampling_weight = sample / (sample + decode + watermark)
            self.decode_per_second = decode / seconds
            self.watermark_per_second = watermark / seconds

    async def synthesize(self, payload):
        try:
            request = tts._build_sampling_request(payload, tts._resolve_voice(payload))
            tts._validate_sampling_request(request)
            if self.count > 1 and (request.continuation_wav or request.continuation_latent):
                raise ValueError("続きの生成は読み上げ区間が1個のときに利用できます。")
            return await self.generate(payload, request)
        except (FileNotFoundError, TypeError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc

    async def generate(self, payload, request):
        runtime = await asyncio.to_thread(tts.runtime_manager.get)
        loop = asyncio.get_running_loop()
        parts = []
        batch = rate = 0
        elapsed = 0.
        duration = sum(seg.silence_ms for seg in self.segments) / 1000
        for seg in self.segments:
            if not seg.text:
                parts.append((seg, None))
                continue
            batch += 1
            chunks = tts._speech_chunks(payload.model_copy(update={"input": seg.text}), request)
            audio = []
            for index, chunk in enumerate(chunks):
                self.update("queued", batch, index / len(chunks), chunk=index + 1, chunks=len(chunks))

                # The runtime only exposes target length and decoder boundaries via log_fn.
                # Keep these hints optional. Missing events must not affect the audio.
                seconds = request.seconds
                weight = self.sampling_weight

                def step(done, total):
                    nonlocal weight
                    if weight is None:
                        weight = total / (total + 10)
                    phase = "decoding" if done == total else "sampling"
                    fraction = (index + weight * done / total) / len(chunks)
                    loop.call_soon_threadsafe(self.update_step, phase, batch, fraction, done, total)
                    if done == total and seconds:
                        loop.call_soon_threadsafe(self.start_estimate, "decoding",
                                                  seconds * self.decode_per_second, weight, weight + .8 * (1 - weight))

                def log(message):
                    nonlocal seconds
                    tts._log_runtime_message(message)
                    if message.startswith("[runtime] start synthesize"):
                        loop.call_soon_threadsafe(self.progress.update, {"phase": "preparing"})
                    elif message.startswith(("info: predicted duration", "info: using manual duration")):
                        target = re.search(r"(\d+\.\d+)s\)?\.$", message)
                        if target:
                            seconds = float(target[1])
                    elif message.startswith("[runtime] decode_latent") and seconds and weight:
                        loop.call_soon_threadsafe(self.start_estimate, "finishing",
                                                  seconds * self.watermark_per_second, weight + .8 * (1 - weight), 1.)

                result = await synthesize_chunk(runtime, replace(request, text=chunk), step, log)
                self.calibrate(result, seconds)
                if rate and rate != result.sample_rate:
                    raise ValueError("サンプルレートが一致しません。")
                rate = result.sample_rate
                mono = tts._audio_as_channels_first(result.audio)
                if mono.shape[0] != 1 or mono.shape[1] == 0:
                    raise ValueError("モノラルの音声を取得できませんでした。")
                duration += mono.shape[1] / rate
                if duration > MAX_SECONDS:
                    raise ValueError("タグあり生成は無音を含めて10分までです。")
                audio.append(mono[0].detach().cpu().float().numpy())
                elapsed += result.total_to_decode
            parts.append((seg, np.concatenate(audio)))
            self.update("generated", batch, 1.)

        def mixed(done, total):
            loop.call_soon_threadsafe(self.progress.update, dict(
                phase="mixing", frames=done, total_frames=total, percent=95 + int(3 * done / total)))

        self.progress.update(phase="mixing")
        stereo = await asyncio.to_thread(render, parts, rate, mixed)
        self.progress.update(phase="encoding", percent=98)
        data = await asyncio.to_thread(encode_audio, stereo, rate, self.fmt)
        self.progress.update(phase="saving", percent=99)
        return Response(data, media_type=CONTENT_TYPES[self.fmt], headers={
            "X-Irodori-Seed": str(result.used_seed),
            "X-Irodori-Total-To-Decode": f"{elapsed:.6f}",
        })

    def update_step(self, phase, batch, fraction, done, total):
        self.update(phase, batch, fraction, step=done, steps=total)
