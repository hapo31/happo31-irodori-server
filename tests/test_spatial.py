import io
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import numpy as np
import torch
from fastapi import FastAPI
from fastapi.testclient import TestClient

import spatial
import studio


class SpatialTests(unittest.TestCase):
    def test_regions(self):
        parts = spatial.parse_segments(
            '<whisper>前<pan value="-0.5">左</pan><silence ms="10"/>'
            '<move from="right" to="-1">[soft]移動</move>後</whisper>')
        self.assertEqual(parts, [
            spatial.Segment("<whisper>前</whisper>"),
            spatial.Segment("<whisper>左</whisper>", -.5, -.5),
            spatial.Segment("", silence_ms=10),
            spatial.Segment("<whisper>[soft]移動</whisper>", 1., -1.),
            spatial.Segment("<whisper>後</whisper>"),
        ])

    def test_bad_markup(self):
        for text in ('<left>文', '<left>文</right>', '<left></left>', '<left>文<right>文</right></left>',
                     '<pan value="NaN">文</pan>', '<move from="2" to="left">文</move>',
                     '<silence ms="10001"/>文', '<silence ms="0"/>文', '<left', '<bad>文</bad>'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                spatial.parse_segments(text)

    def test_estimate_stays_in_phase(self):
        plan = spatial.Plan([], 2, "wav")
        plan.update("decoding", 2, .3, chunk=1, chunks=1)
        with patch.object(spatial.time, "monotonic", side_effect=[0, 1, 10]):
            plan.start_estimate("decoding", 2, .3, .9)
            first, late = plan.snapshot(), plan.snapshot()
        self.assertTrue(first["estimated"])
        self.assertEqual(first["batch_percent"], 60)
        self.assertLess(first["percent"], late["percent"])
        self.assertLess(late["batch_percent"], 90)
        plan.update("generated", 2, 1.)
        self.assertNotIn("estimated", plan.snapshot())
        self.assertEqual(plan.snapshot()["percent"], 95)

    def test_motion(self):
        audio = np.ones(96000, dtype=np.float32)
        audio[1000] = 0
        frames = []
        result = spatial.render([(spatial.Segment("text", -1., 1.), audio)], 48000,
                                lambda n, total: frames.append((n, total)))
        self.assertEqual(frames, [(48000, 96000), (96000, 96000)])
        self.assertEqual(result.shape, (2, 96000))
        self.assertAlmostEqual(float(result[0, 500] / result[1, 500]), 4, delta=.01)
        self.assertLess(float(result[1, 1024]), .02)
        self.assertAlmostEqual(float(result[0, 48000]), float(result[1, 48000]), places=4)
        self.assertAlmostEqual(float(result[1, -500] / result[0, -500]), 4, delta=.01)

    def test_job(self):
        app = FastAPI()
        app.include_router(studio.job_api)
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(studio.jobs, "root", Path(tmp)))
        entered, release = threading.Event(), threading.Event()
        spoken = []

        def synthesize(request, step_callback, log_fn):
            spoken.append(request.text)
            step_callback(2, 4)
            entered.set()
            release.wait(5)
            step_callback(4, 4)
            return SimpleNamespace(audio=torch.ones(1, 4800) * .5, sample_rate=48000,
                                   total_to_decode=.1, used_seed=request.seed, stage_timings=[])

        runtime = SimpleNamespace(synthesize=synthesize)
        self.enterContext(patch.object(studio.runtime_manager, "get", return_value=runtime))
        with TestClient(app) as client:
            url = "/studio/tagged/jobs"
            body = dict(input='<left><whisper>左</whisper></left><silence ms="100"/><right>右</right>',
                        voice="none", response_format="wav", irodori=dict(seed=123))
            self.assertEqual(client.post(url, json=body).status_code, 401)
            client.headers["Authorization"] = "Bearer " + studio.settings.api_key
            for invalid in ({"input": "<left>未完"}, {"input": '<silence ms="10"/>'},
                            {"response_format": "pcm"}, {"input": "<left>あ</left>" * 65}):
                self.assertEqual(client.post(url, json={**body, **invalid}).status_code, 400)
            token = {"Idempotency-Key": uuid4().hex}
            accepted = client.post(url, json=body, headers=token)
            self.assertEqual(accepted.status_code, 202, accepted.text)
            self.assertEqual(accepted.json()["progress"]["batches"], 2)
            path = accepted.headers["location"]
            uid = accepted.json()["id"]
            self.assertEqual(path, url + "/" + uid)
            try:
                self.assertTrue(entered.wait(3))
                self.assertEqual(client.post(url, json=body, headers=token).json()["id"], uid)
                progress = client.get(path).json()["progress"]
                self.assertEqual((progress["batch"], progress["step"], progress["steps"]), (1, 2, 4))
                self.assertEqual(client.get(url).json()["items"][0]["progress"], progress)
                self.assertEqual(client.get("/studio/jobs").json()["items"], [])
                self.assertEqual(client.get("/studio/jobs/" + uid).status_code, 404)
            finally:
                release.set()
            for _ in range(100):
                result = client.get(path)
                if result.status_code != 202:
                    break
                time.sleep(.01)
            self.assertEqual(result.status_code, 200, result.content[:120])
            self.assertEqual(spoken, ["<whisper>左</whisper>", "右"])
            self.assertEqual(result.headers["X-Irodori-Seed"], "123")
            self.assertNotIn(uid, studio.jobs.progress)
            with wave.open(io.BytesIO(result.content)) as wav:
                self.assertEqual(wav.getnchannels(), 2)
                self.assertEqual(wav.getnframes(), 14400)
                samples = np.frombuffer(wav.readframes(14400), "<i2").reshape(-1, 2)
                self.assertTrue((samples[4800:9600] == 0).all())
                self.assertGreater(*samples[1000])
                self.assertLess(*samples[-1000])
            self.assertEqual(client.put(path + "/favorite", json={"favorite": True}).status_code, 200)
            row, = client.get(url).json()["items"]
            self.assertTrue(row["favorite"])
            self.assertEqual(row["values"]["input"], body["input"])
            self.assertEqual(client.delete(path).status_code, 204)
            self.assertEqual(client.get(path).status_code, 404)
