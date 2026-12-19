"""Local test form sharing the upstream API's model, queue and authentication."""
import logging
import secrets
from pathlib import Path

import uvicorn
from fastapi import APIRouter, Depends, Header
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import UUID4, BaseModel, Field, StrictBool

from irodori_openai_tts.app import (
    IrodoriOptions, SpeechRequest, app, create_speech, require_auth,
    runtime_manager, settings, voice_registry,
)
from irodori_openai_tts.audio import CONTENT_TYPES
from irodori_tts.checkpoint import meanflow_supports_voice_caption
from irodori_tts.codec import FRAMES_PER_SECOND
from irodori_tts.request import SamplingRequest, resolve_num_steps
import presets
import spatial
from speech_jobs import SpeechJobs

if not settings.api_key or not settings.api_key.strip():
    raise RuntimeError("Set IRODORI_API_KEY in .env before starting the server")

WEB = Path(__file__).with_name("web")
app.include_router(presets.router)
app.mount("/assets", StaticFiles(directory=WEB), name="assets")


@app.get("/tagged", include_in_schema=False)
@app.get("/", include_in_schema=False)
def form():
    return FileResponse(WEB / "index.html", headers={
        "Cache-Control": "no-store",
        "Content-Security-Policy": (
            "default-src 'self'; media-src blob:; frame-ancestors 'none'; "
            "base-uri 'none'; form-action 'none'"
        ),
    })


@app.get("/studio/config")
def config():
    runtime = runtime_manager.get()
    limits = runtime.defaults
    sample = SamplingRequest(text="")
    # Only expose synthesis defaults, never the server settings object.
    defaults = {
        key: getattr(settings, f"default_{key}", getattr(sample, key, None))
        for key in IrodoriOptions.model_fields
    }
    clip = limits.max_clip_frames / FRAMES_PER_SECOND
    defaults.update(
        num_steps=defaults["num_steps"] or resolve_num_steps(sample, is_meanflow=runtime.is_meanflow),
        max_seconds=defaults["max_seconds"] or clip,
        max_ref_seconds=limits.max_ref_seconds if defaults["max_ref_seconds"] is None
        else defaults["max_ref_seconds"],
        max_text_len=limits.max_text_len,
        max_voice_len=limits.max_voice_len,
        max_style_len=limits.max_style_len,
        speed=1.0,
        response_format=settings.default_response_format,
    )
    return {
        "checkpoint": settings.hf_checkpoint.split("/")[-1],
        "meanflow": runtime.is_meanflow,
        "voice_caption": meanflow_supports_voice_caption(runtime.model_cfg, runtime.train_cfg),
        "clip_seconds": clip,
        "formats": list(CONTENT_TYPES),
        "defaults": defaults,
    }


class TestSpeech(SpeechRequest):
    model: str = settings.model_name


class JobSpeech(TestSpeech):
    studio_values: dict[str, str | StrictBool] | None = Field(default=None, max_length=100)

    def history_values(self):
        # Persist only synthesis fields, never arbitrary OpenAI request extras.
        allowed = IrodoriOptions.model_fields.keys() | {
            "input", "voice", "speed", "refs", "_fixed", "_normalize", "_continue", "_source",
            "_first", "_truncate", "_rescale", "_kv", "_layers",
        }
        values = {k: v for k, v in (self.studio_values or {}).items() if k in allowed}
        if not isinstance(values.get("input"), str) or values["input"].strip() != self.input.strip():
            values["input"] = self.input
        return values


class Favorite(BaseModel):
    favorite: StrictBool


jobs = SpeechJobs()
job_api = APIRouter(prefix="/studio", dependencies=[Depends(require_auth)], lifespan=jobs.lifespan)


def register_jobs(path, *, tagged):
    @job_api.post(path, status_code=202)
    async def start_job(payload: JobSpeech, idempotency_key: str | None = Header(
        default=None, pattern=r"^[0-9a-f]{32}$"
    )) -> Response:
        if not tagged:
            return jobs.start(payload, idempotency_key, test_speech)
        plan = spatial.plan(payload)

        async def render(request):
            reference = prepare_speech(request)
            response = await plan.synthesize(request)
            if reference:
                response.headers["X-Studio-Reference"] = reference
            return response

        return jobs.start(payload, idempotency_key, render, tagged=True, progress=plan.snapshot)

    @job_api.get(path)
    async def history() -> Response:
        return jobs.history(tagged)

    @job_api.put(path + "/{job_id}/favorite")
    async def favorite(job_id: UUID4, change: Favorite) -> Response:
        return jobs.set_favorite(job_id, change.favorite, tagged)

    @job_api.delete(path + "/{job_id}")
    async def delete_job(job_id: UUID4) -> Response:
        return jobs.delete(job_id, tagged)

    @job_api.get(path + "/{job_id}")
    async def get_job(job_id: UUID4) -> Response:
        return jobs.result(job_id, tagged)


register_jobs("/jobs", tagged=False)
register_jobs("/tagged/jobs", tagged=True)
app.include_router(job_api)


def prepare_speech(payload: TestSpeech):
    if payload.voice is None and not payload.irodori.voice_caption:
        voices = [v.voice_id for v in voice_registry.list()]
        payload.voice = settings.default_voice or ("mumu" if "mumu" in voices else "none")
    # Give every chunk the same reproducible seed, including on the first run.
    if payload.irodori.seed is None and "seed" not in (payload.model_extra or {}):
        payload.irodori.seed = secrets.randbits(63)
    reference = None
    if payload.voice == "mumu":
        data = presets.aliases()
        reference = presets.active_id(data)
        if reference in data:
            payload.voice = reference
    return reference


@app.post("/studio/speech", dependencies=[Depends(require_auth)], response_class=Response)
async def test_speech(payload: TestSpeech) -> Response:
    reference = prepare_speech(payload)
    response = await create_speech(payload)
    if reference:
        response.headers["X-Studio-Reference"] = reference
    return response


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s:%(name)s:%(message)s")
    uvicorn.run(app, host=settings.host, port=settings.port)
