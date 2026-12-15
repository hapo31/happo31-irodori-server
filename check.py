"""Local API checks and reproducible Mumu samples. Run from the project root."""
import argparse
import io
import json
import re
import time
import uuid
import wave
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    """Never forward a Bearer token to a redirect target."""

    def redirect_request(self, *args, **kwargs):
        return None


BASE = "Aratako/Irodori-TTS-v5-Small"
STYLE = "朝の挨拶らしく、明るく元気に、楽しそうに話す。"
CAPTIONS = (
    "明るく元気な若い女性の声。少し高めで丸みがあり、可愛らしい。",
    "元気で親しみやすい女の子の声。はきはきしていて、笑顔が浮かぶような明るさ。",
    "柔らかく優しい若い女性の声。少し甘えた感じで、聞き取りやすい。",
)
GREETING = "おはよう、{name}！今日もいい一日にしようね。ムムだよ。"
DAILY = "おはよう、{name}。今日は火曜日だよ。缶とビンのごみ出しを忘れないでね。"
BENCH = DAILY + "出かける前に、今日の予定も一緒に確認しようね。"
OUT = Path("outputs")
HTTP = build_opener(ProxyHandler({}), NoRedirect())


def verify(url, key):
    with HTTP.open(url + "/health", timeout=10) as response:
        health = json.load(response)
        print("GET /health", response.status, health, flush=True)
    model = health["model"]
    if (health["status"] != "ok" or not health["runtime"]["loaded"]
            or model["model_device"] != "cpu" or model["codec_device"] != "cpu"):
        raise SystemExit("Expected a preloaded CPU model")
    request = Request(url + "/v1/audio/speech", data=b'{"input":"test","voice":"none"}',
                      headers={"Content-Type": "application/json"})
    try:
        with HTTP.open(request, timeout=10):
            raise SystemExit("Speech endpoint accepted an unauthenticated request")
    except HTTPError as error:
        if error.code != 401:
            raise
        print("POST /v1/audio/speech without key", error.code)
    with HTTP.open(Request(url + "/v1/models", headers={"Authorization": "Bearer " + key}),
                   timeout=10) as response:
        print("GET /v1/models with key", response.status, flush=True)
    return model["hf_checkpoint"]


def verify_studio(url, key):
    for path in ("/", "/assets/form.js", "/assets/library.js", "/assets/jobs.js", "/assets/style.css",
                 "/assets/mark.svg", "/studio/config"):
        with HTTP.open(url + path, timeout=10) as response:
            data = response.read()
            if not data or key.encode() in data:
                raise SystemExit(f"Empty response or API key in {path}")
            if path == "/studio/config":
                config = json.loads(data)
                if config["defaults"]["num_steps"] < 1 or "wav" not in config["formats"]:
                    raise SystemExit("Invalid form defaults")
    for body, authorized, expected in [
        ({"input": "test"}, False, 401),
        ({"input": " "}, True, 400),
        ({"input": "test", "speed": 0}, True, 422),
    ]:
        headers = {"Content-Type": "application/json"}
        if authorized:
            headers["Authorization"] = "Bearer " + key
        request = Request(url + "/studio/speech", data=json.dumps(body).encode(), headers=headers)
        try:
            with HTTP.open(request, timeout=10):
                raise SystemExit(f"Expected HTTP {expected}")
        except HTTPError as error:
            if error.code != expected:
                raise
    for path, method in [("", "GET"), ("", "POST"), ("/studio_original/audio", "GET"),
                         ("/studio_missing/apply", "POST")]:
        req = Request(url + "/studio/presets" + path, method=method)
        try:
            with HTTP.open(req, timeout=10):
                raise SystemExit("Preset endpoint accepted a request without a key")
        except HTTPError as error:
            if error.code != 401:
                raise
    headers = {"Authorization": "Bearer " + key}
    with HTTP.open(Request(url + "/studio/presets", headers=headers), timeout=10) as response:
        library = json.load(response)
    if library["items"] and library["active"] not in {v["id"] for v in library["items"]}:
        raise SystemExit("Active voice missing from presets")
    print("Studio assets, presets, defaults, authentication and validation OK")
    synthesize(url, key, "studio", "こんにちは。", studio=True, seconds=2, trim_tail=False)


def verify_jobs(url, key):
    endpoint = url + "/studio/jobs"
    token = uuid.uuid4().hex
    body = {"input": "こんにちは。", "response_format": "wav",
            "irodori": {"seed": "8900123456789012345", "seconds": 2, "trim_tail": False}}

    def request(path="", data=None, expected=202, authorized=True):
        headers = {"Authorization": "Bearer " + key} if authorized else {}
        if data is not None:
            headers.update({"Content-Type": "application/json", "Idempotency-Key": token})
            data = json.dumps(data).encode()
        try:
            response = HTTP.open(Request(endpoint + path, data=data, headers=headers), timeout=15)
        except HTTPError as exc:
            response = exc
        with response:
            content = response.read()
            if response.status != expected:
                raise SystemExit(f"Expected HTTP {expected}, received {response.status} at {path}")
            return response.headers, content

    request(data=body, expected=401, authorized=False)
    request("/invalid", expected=422)
    request("/" + str(uuid.uuid4()), expected=404)
    request(data={**body, "stream_format": "sse"}, expected=400)
    headers, started = request(data=body)
    job_id = json.loads(started)["id"]
    path = "/" + job_id
    if uuid.UUID(job_id).version != 4 or headers["Location"] != "/studio/jobs" + path:
        raise SystemExit("Invalid job identifier")
    request(path, expected=401, authorized=False)
    if request(data=body)[1] != started:
        raise SystemExit("Duplicate submission created another job")
    request(data={**body, "input": "別の文章"}, expected=409)
    request(path)
    print("Job accepted, authentication, validation and duplicate handling OK", flush=True)
    deadline = time.monotonic() + 1800
    while time.monotonic() < deadline:
        time.sleep(2)
        with HTTP.open(Request(endpoint + path, headers={"Authorization": "Bearer " + key}),
                       timeout=15) as result:
            if result.status == 202:
                continue
            data = result.read()
            if result.headers.get("X-Irodori-Seed") != body["irodori"]["seed"]:
                raise SystemExit("Job lost its seed")
            break
    else:
        raise SystemExit("Job timed out")
    with wave.open(io.BytesIO(data)) as wav:
        if wav.getnframes() != 2 * wav.getframerate() or not any(wav.readframes(wav.getnframes())):
            raise SystemExit("Unexpected job audio")
    if request(path, expected=200)[1] != data:
        raise SystemExit("Re-fetch returned different audio")
    print("Job completed, 2s WAV, seed and repeated download OK")


def synthesize(url, key, name, text, *, studio=False, save=True, **options):
    payload = {
        "response_format": "wav", "input": text,
        "irodori": {"style_caption": STYLE, "seed": 31, **options},
    }
    if not studio:
        payload["model"] = "irodori-tts"
        payload["voice"] = "none" if "voice_caption" in options else "mumu"
    endpoint = "/studio/speech" if studio else "/v1/audio/speech"
    request = Request(url + endpoint, data=json.dumps(payload).encode(),
                      headers={"Content-Type": "application/json", "Authorization": "Bearer " + key})
    print("Generating", name, flush=True)
    start = time.perf_counter()
    try:
        with HTTP.open(request, timeout=1800) as response:
            data = response.read()
            if response.headers.get("X-Irodori-Seed") != str(payload["irodori"]["seed"]):
                raise SystemExit("Unexpected synthesis seed")
    except HTTPError as error:
        raise SystemExit(f"Speech request failed with HTTP {error.code}") from error
    elapsed = time.perf_counter() - start
    with wave.open(io.BytesIO(data)) as wav:
        frames = wav.getnframes()
        duration = frames / wav.getframerate()
        pcm = wav.readframes(frames)
        if len(pcm) != frames * wav.getnchannels() * wav.getsampwidth() or not any(pcm):
            raise SystemExit(f"Truncated or silent audio: {name}")
    if "seconds" in options and abs(duration - options["seconds"]) > 0.2:
        raise SystemExit(f"Unexpected duration: {duration}")
    if save:
        path = OUT / (name + ".wav")
        path.write_bytes(data)
    print(f"{path if save else endpoint} HTTP {response.status} {elapsed:.3f}s elapsed, {duration:.3f}s audio, "
          f"{len(data)} bytes, {wav.getframerate()} Hz", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["health", "https", "studio", "jobs", "design", "daily", "bench"])
    mode = parser.parse_args().mode
    env = dict(line.split("=", 1) for line in Path(".env").read_text().splitlines()
               if "=" in line and not line.startswith("#"))
    if mode == "https":
        host = env.get("IRODORI_SERVE_HOST", "").strip()
        if not re.fullmatch(r"[a-zA-Z0-9-]+\.[a-zA-Z0-9-]+\.ts\.net", host):
            parser.error("Set IRODORI_SERVE_HOST in .env to the Tailscale Serve hostname")
        url = "https://" + host
    else:
        url = "http://127.0.0.1:" + str(int(env["IRODORI_PORT"]))
    key = env["IRODORI_API_KEY"]
    model = verify(url, key)
    if mode == "health":
        return
    if mode == "https":
        synthesize(url, key, "HTTPS", "おはよう、ムムだよ。", save=False)
        return
    if mode == "jobs":
        verify_jobs(url, key)
        return
    OUT.mkdir(exist_ok=True)
    if mode == "studio":
        verify_studio(url, key)
        return
    name = env.get("IRODORI_SAMPLE_NAME", "").strip() or "みなさん"
    if mode == "design":
        if model != BASE:
            raise SystemExit("Voice design requires v5-Small")
        for i, caption in enumerate(CAPTIONS, 1):
            synthesize(url, key, f"mumu-{i}", GREETING.format(name=name), voice_caption=caption)
        return
    if not Path("voices/mumu.wav").is_file():
        raise SystemExit("Select a synthetic candidate for voices/mumu.wav first")
    if mode == "daily" and model == BASE + "-MF":
        synthesize(url, key, "daily", DAILY.format(name=name))
    elif mode == "bench" and model in (BASE, BASE + "-MF"):
        variant = "mf" if model.endswith("-MF") else "rf"
        synthesize(url, key, "bench-" + variant, BENCH.format(name=name), seconds=10, trim_tail=False)
    else:
        raise SystemExit(f"Unexpected model for {mode}: {model}")


if __name__ == "__main__":
    main()
