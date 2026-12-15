"""Single-process synthesis jobs. Only completed files and job metadata survive restart."""
import asyncio
import hashlib
import json
import logging
import os
import sqlite3
import stat
import time
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import UUID, uuid4

from fastapi import HTTPException
from fastapi.responses import FileResponse, JSONResponse

from irodori_openai_tts.audio import CONTENT_TYPES, normalize_response_format
from irodori_openai_tts.config import get_settings

ROOT = Path("/app/job_results")
RETENTION = 24 * 3600
MAX_PENDING = 8
NO_CACHE = {"Cache-Control": "private, no-store"}
PENDING = {**NO_CACHE, "Retry-After": "2"}
logger = logging.getLogger(__name__)


class SpeechJobs:
    def __init__(self, root=ROOT):
        self.root = root
        self.tasks = set()

    @asynccontextmanager
    async def lifespan(self, app):
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        # SQLite operations run on the single ASGI event loop. No await between
        # looking up a submission key, reserving a slot and registering the task.
        self.db = sqlite3.connect(self.root / "jobs.db", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY, token TEXT UNIQUE, digest TEXT, format TEXT,
                state TEXT, updated REAL, headers TEXT, error TEXT
            )
        """)
        self.db.execute("UPDATE jobs SET state='failed', error=? WHERE state='pending'",
                        ("サーバーの再起動で生成が中断されました。",))
        self.cleanup()
        cleaner = asyncio.create_task(self.periodic_cleanup())
        try:
            yield
        finally:
            tasks = [cleaner, *self.tasks]
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.db.close()

    def cleanup(self):
        expired = self.db.execute("SELECT id FROM jobs WHERE state!='pending' AND updated < ?",
                                  (time.time() - RETENTION,)).fetchall()
        for row in expired:
            path = self.root / str(UUID(row["id"]))
            path.unlink(missing_ok=True)
            path.with_suffix(".part").unlink(missing_ok=True)
            self.db.execute("DELETE FROM jobs WHERE id=?", (row["id"],))

    async def periodic_cleanup(self):
        while True:
            await asyncio.sleep(1800)
            try:
                self.cleanup()
            except (OSError, sqlite3.Error):
                logger.exception("Failed to expire speech jobs")

    def start(self, payload, token, synthesize):
        if payload.stream_format is not None:
            raise HTTPException(400, "ジョブではストリーミングを指定できません。")
        try:
            fmt = normalize_response_format(payload.response_format,
                                            default=get_settings().default_response_format)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

        digest = hashlib.sha256(payload.model_dump_json(exclude_unset=True).encode()).hexdigest()
        if token:
            row = self.db.execute("SELECT id, digest FROM jobs WHERE token=?", (token,)).fetchone()
            if row:
                if row["digest"] != digest:
                    raise HTTPException(409, "同じ送信キーに異なる生成条件が指定されました。")
                return self.accepted(row["id"])
        if len(self.tasks) >= MAX_PENDING:
            raise HTTPException(429, "生成待ちが多いため、少し待ってからお試しください。")

        job_id = str(uuid4())
        self.db.execute("INSERT INTO jobs(id, token, digest, format, state, updated) "
                        "VALUES (?, ?, ?, ?, 'pending', ?)", (job_id, token, digest, fmt, time.time()))
        task = asyncio.create_task(self.run(job_id, payload, synthesize))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return self.accepted(job_id)

    @staticmethod
    def accepted(job_id):
        return JSONResponse({"id": job_id}, status_code=202,
                            headers={**PENDING, "Location": f"/studio/jobs/{job_id}"})

    def publish(self, job_id, data):
        path = self.root / job_id
        temp = path.with_suffix(".part")
        try:
            with temp.open("xb") as output:
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)

    async def run(self, job_id, payload, synthesize):
        try:
            result = await synthesize(payload)
            headers = {k: result.headers[k] for k in
                       ("X-Irodori-Seed", "X-Irodori-Total-To-Decode", "X-Studio-Reference")
                       if k in result.headers}
            await asyncio.to_thread(self.publish, job_id, result.body)
            self.db.execute("UPDATE jobs SET state='ready', updated=?, headers=? WHERE id=?",
                            (time.time(), json.dumps(headers), job_id))
            return
        except HTTPException as exc:
            error = str(exc.detail) if exc.status_code < 500 else "音声の生成に失敗しました。"
        except Exception:
            logger.exception("Speech job %s failed", job_id)
            error = "音声の生成に失敗しました。"
        self.db.execute("UPDATE jobs SET state='failed', updated=?, error=? WHERE id=?",
                        (time.time(), error, job_id))

    def result(self, job_id):
        # Only a parsed UUID and a registered job can identify a file. No client
        # filename, extension, or directory is ever used in the path.
        name = str(job_id)
        row = self.db.execute("SELECT * FROM jobs WHERE id=?", (name,)).fetchone()
        if not row or (row["state"] != "pending" and row["updated"] < time.time() - RETENTION):
            raise HTTPException(404, "ジョブが見つからないか、保存期限が切れています。")
        if row["state"] == "pending":
            return JSONResponse({"status": "pending"}, status_code=202, headers=PENDING)
        if row["state"] == "failed":
            return JSONResponse({"status": "failed", "message": row["error"]},
                                status_code=422, headers=NO_CACHE)
        path = self.root / name
        try:
            info = path.lstat()
        except FileNotFoundError:
            raise HTTPException(404, "生成ファイルが見つかりません。") from None
        if not stat.S_ISREG(info.st_mode):
            raise HTTPException(404, "生成ファイルが見つかりません。")
        fmt = row["format"]
        return FileResponse(path, media_type=CONTENT_TYPES[fmt], filename=f"{name}.{fmt}",
                            stat_result=info, headers={**NO_CACHE, **json.loads(row["headers"])})
