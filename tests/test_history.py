"""Run in the Studio image with python -m unittest discover -s tests."""
import asyncio
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from fastapi.testclient import TestClient

import studio
from speech_jobs import RETENTION, SpeechJobs


async def synthesize(payload):
    if payload.input == "failure":
        raise HTTPException(400, "invalid")
    if payload.input == "pending":
        await asyncio.Event().wait()
    return Response(b"audio", headers={"X-Irodori-Seed": "18446744073709551615",
                                       "X-Studio-Reference": "studio_original"})


class SharedHistory(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.app = FastAPI()
        self.app.include_router(studio.job_api)
        self.auth = {"Authorization": "Bearer " + studio.settings.api_key}
        self.enterContext(patch.object(studio.jobs, "root", self.root))
        self.enterContext(patch.object(studio, "test_speech", synthesize))

    def test_api(self):
        with TestClient(self.app) as client:
            body = {
                "input": "こんにちは", "response_format": "wav",
                "studio_values": {"voice": "mumu", "num_steps": "4", "apiKey": "secret", "_fixed": True},
            }
            token = uuid4().hex
            headers = {**self.auth, "Idempotency-Key": token}
            url = "/studio/jobs"
            job_id = client.post(url, json=body, headers=headers).json()["id"]
            self.assertEqual(client.post(url, json=body, headers=headers).json()["id"], job_id)
            self.assertEqual(client.post(url, json={"input": "new"}, headers=headers).status_code, 409)
            path = url + "/" + job_id
            fav = path + "/favorite"
            self.assertEqual(client.get(url).status_code, 401)
            self.assertEqual(client.get(path).status_code, 401)
            self.assertEqual(client.put(fav, json={"favorite": True}).status_code, 401)
            self.assertEqual(client.delete(path).status_code, 401)
            client.headers.update(self.auth)
            for _ in range(100):
                if client.get(path).status_code == 200:
                    break
                time.sleep(.01)
            self.assertEqual(client.get(path).content, b"audio")
            self.assertEqual(client.put(fav, json={"favorite": True}).status_code, 200)
            result = client.get(url)
            self.assertIn("no-store", result.headers["cache-control"])
            self.assertNotIn(token, result.text)
            self.assertNotIn("secret", result.text)
            item, = result.json()["items"]
            self.assertTrue(item["favorite"])
            self.assertEqual(item["values"], {"input": "こんにちは", "response_format": "wav",
                                              "voice": "studio_original", "num_steps": "4",
                                              "_fixed": True, "seed": "18446744073709551615"})
            for value in ("failure", "pending"):
                other = client.post(url, json={"input": value}).json()["id"]
                other_path = url + "/" + other
                self.assertEqual(client.put(other_path + "/favorite", json={"favorite": True}).status_code, 409)
                self.assertEqual(client.delete(other_path).status_code, 204)
            self.assertEqual(client.delete(path).status_code, 204)
            self.assertEqual(client.get(path).status_code, 404)
            self.assertFalse((self.root / job_id).exists())
            self.assertEqual(client.get(url).json()["items"], [])


class Retention(unittest.IsolatedAsyncioTestCase):
    async def test_upgrade_cleanup_and_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            saved, normal = uuid4(), uuid4()
            db = sqlite3.connect(root / "jobs.db")
            db.execute("""CREATE TABLE jobs (id TEXT PRIMARY KEY, token TEXT UNIQUE, digest TEXT,
                          format TEXT, state TEXT, updated REAL, headers TEXT, error TEXT)""")
            for job in (saved, normal):
                db.execute("INSERT INTO jobs(id, format, state, updated, headers) VALUES (?, 'wav', 'ready', ?, '{}')",
                           (str(job), time.time()))
                (root / str(job)).write_bytes(b"audio")
            db.commit()
            db.close()
            jobs = SpeechJobs(root)
            async with jobs.lifespan(None):
                jobs.set_favorite(saved, True)
                jobs.db.execute("UPDATE jobs SET updated=?", (time.time() - RETENTION - 1,))
                with self.assertRaises(HTTPException):
                    jobs.result(normal)
                jobs.cleanup()
                self.assertFalse((root / str(normal)).exists())
            async with jobs.lifespan(None):
                item, = json.loads(jobs.history().body)["items"]
                self.assertTrue(item["favorite"])
                self.assertEqual(jobs.result(saved).path.read_bytes(), b"audio")
                jobs.set_favorite(saved, False)
                self.assertEqual(json.loads(jobs.history().body)["items"], [])
                jobs.cleanup()
                self.assertFalse((root / str(saved)).exists())
