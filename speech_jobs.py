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
from fastapi.responses import FileResponse, JSONResponse, Response

from irodori_openai_tts.audio import CONTENT_TYPES, normalize_response_format
from irodori_openai_tts.config import get_settings

ROOT = Path("/app/job_results")
RETENTION = 24 * 3600
MAX_PENDING = 8
NO_CACHE = {"Cache-Control": "private, no-store"}
PENDING = {**NO_CACHE, "Retry-After": "2"}
logger = logging.getLogger(__name__)
VISIBLE = "state != 'deleted' AND (state = 'pending' OR favorite = 1 OR updated >= ?)"
NOT_FOUND = "ジョブが見つからないか、保存期限が切れています。"


class SpeechJobs:
    def __init__(self, root=ROOT):
        self.root = root
        self.tasks = set()
        self.progress = {}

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
        # Existing volumes have only job metadata. Keep their audio available
        # even though the original form was stored only on the submitting device.
        columns = {row["name"] for row in self.db.execute("PRAGMA table_info(jobs)")}
        for name, kind in (("created", "REAL"), ("checkpoint", "TEXT"), ("form_values", "TEXT"),
                           ("favorite", "INTEGER NOT NULL DEFAULT 0"), ("tagged", "INTEGER NOT NULL DEFAULT 0")):
            if name not in columns:
                self.db.execute(f"ALTER TABLE jobs ADD COLUMN {name} {kind}")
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
        expired = self.db.execute(f"SELECT id FROM jobs WHERE NOT ({VISIBLE})",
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

    def start(self, payload, token, synthesize, *, tagged=False, progress=None):
        if payload.stream_format is not None:
            raise HTTPException(400, "ジョブではストリーミングを指定できません。")
        try:
            fmt = normalize_response_format(payload.response_format,
                                            default=get_settings().default_response_format)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

        digest = hashlib.sha256(payload.model_dump_json(exclude_unset=True).encode()).hexdigest()
        if token:
            if tagged:
                token = "tagged:" + token
            row = self.db.execute("SELECT id, digest FROM jobs WHERE token=?", (token,)).fetchone()
            if row:
                if row["digest"] != digest:
                    raise HTTPException(409, "同じ送信キーに異なる生成条件が指定されました。")
                return self.accepted(row["id"], tagged)
        if len(self.tasks) >= MAX_PENDING:
            raise HTTPException(429, "生成待ちが多いため、少し待ってからお試しください。")

        values = payload.history_values()
        encoded = json.dumps(values, ensure_ascii=False)
        if len(encoded) > 65536:
            raise HTTPException(400, "履歴に保存する生成設定が大きすぎます。")
        checkpoint = get_settings().hf_checkpoint.split("/")[-1]
        now = time.time()
        job_id = str(uuid4())
        self.db.execute("""
            INSERT INTO jobs(id, token, digest, format, state, updated, created, checkpoint, form_values, tagged)
            VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
        """, (job_id, token, digest, fmt, now, now, checkpoint, encoded, tagged))
        if progress is not None:
            self.progress[job_id] = progress
        task = asyncio.create_task(self.run(job_id, payload, synthesize))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return self.accepted(job_id, tagged)

    def pending(self, job_id, **body):
        headers = PENDING
        if job_id in self.progress:
            body["progress"] = self.progress[job_id]()
            headers = {**PENDING, "Retry-After": "1"}
        return JSONResponse(body, status_code=202, headers=headers)

    def accepted(self, job_id, tagged):
        response = self.pending(job_id, id=job_id)
        prefix = "/studio/tagged/jobs" if tagged else "/studio/jobs"
        response.headers["Location"] = f"{prefix}/{job_id}"
        return response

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
            changed = self.db.execute("""
                UPDATE jobs SET state='ready', updated=?, headers=? WHERE id=? AND state='pending'
            """, (time.time(), json.dumps(headers), job_id))
            if not changed.rowcount:  # Removed from history while synthesis was running.
                (self.root / job_id).unlink(missing_ok=True)
            return
        except HTTPException as exc:
            error = str(exc.detail) if exc.status_code < 500 else "音声の生成に失敗しました。"
        except Exception:
            logger.exception("Speech job %s failed", job_id)
            error = "音声の生成に失敗しました。"
        finally:
            self.progress.pop(job_id, None)
        self.db.execute("UPDATE jobs SET state='failed', updated=?, error=? WHERE id=? AND state='pending'",
                        (time.time(), error, job_id))

    def history(self, tagged=False):
        rows = self.db.execute(f"""
            SELECT id, state, created, updated, checkpoint, form_values, headers, format, error, favorite
            FROM jobs WHERE tagged=? AND {VISIBLE} ORDER BY COALESCE(created, updated) DESC, rowid DESC
        """, (tagged, time.time() - RETENTION))
        items = []
        for row in rows:
            values = json.loads(row["form_values"]) if row["form_values"] else {}
            values["response_format"] = row["format"]
            headers = json.loads(row["headers"] or "{}")
            if "X-Irodori-Seed" in headers:
                values["seed"] = headers["X-Irodori-Seed"]
            if "X-Studio-Reference" in headers:
                values["voice"] = headers["X-Studio-Reference"]
            items.append({
                "id": row["id"], "created": int((row["created"] or row["updated"]) * 1000),
                "status": row["state"], "checkpoint": row["checkpoint"], "values": values,
                "favorite": bool(row["favorite"]), "error": row["error"],
            })
            if row["id"] in self.progress:
                items[-1]["progress"] = self.progress[row["id"]]()
        return JSONResponse({"items": items}, headers=NO_CACHE)

    def lookup(self, job_id, tagged=False):
        row = self.db.execute(f"SELECT * FROM jobs WHERE id=? AND tagged=? AND {VISIBLE}",
                              (str(job_id), tagged, time.time() - RETENTION)).fetchone()
        if not row:
            raise HTTPException(404, NOT_FOUND)
        return row

    def set_favorite(self, job_id, favorite, tagged=False):
        row = self.lookup(job_id, tagged)
        if row["state"] != "ready":
            raise HTTPException(409, "生成が完了した音声だけをお気に入りにできます。")
        self.db.execute("UPDATE jobs SET favorite=? WHERE id=?", (favorite, str(job_id)))
        return JSONResponse({"favorite": favorite}, headers=NO_CACHE)

    def delete(self, job_id, tagged=False):
        self.lookup(job_id, tagged)
        name = str(job_id)
        self.db.execute("""
            UPDATE jobs SET state='deleted', favorite=0, form_values=NULL, error=NULL WHERE id=?
        """, (name,))
        (self.root / name).unlink(missing_ok=True)
        return Response(status_code=204, headers=NO_CACHE)

    def result(self, job_id, tagged=False):
        # Only a parsed UUID and a registered job can identify a file.
        row = self.lookup(job_id, tagged)
        name = str(job_id)
        if row["state"] == "pending":
            return self.pending(name, status="pending")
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
