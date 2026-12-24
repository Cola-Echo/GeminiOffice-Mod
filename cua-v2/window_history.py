"""Expire bulky finished receipts while keeping durable request identity."""
import hashlib
from contextlib import closing
import json
import re
import sqlite3
import time


last_cleanup={}

def request_key(request, owner=None):
    return owner + "/" + request if owner else request


def ticket_for(hwnd, request, owner=None):
    return hashlib.sha256(f"{hwnd}/{request_key(request, owner)}".encode()).hexdigest()


def archived(folder, *, ticket=None, request=None):
    path=folder/"archive.sqlite"
    if not path.exists():
        return None
    try:
        with closing(sqlite3.connect(path, timeout=2.0)) as db:
            if request is not None:
                row=db.execute("select hwnd from receipts where id_hash=?",(hashlib.sha256(request.encode()).hexdigest(),)).fetchone()
                return row[0] if row else None
            row=db.execute("select data from receipts where ticket=?",(ticket,)).fetchone()
            return json.loads(row[0]) if row else None
    except (sqlite3.Error, OSError, ValueError):
        return None


def _open_archive(folder):
    db = sqlite3.connect(folder / "archive.sqlite", timeout=5.0)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA auto_vacuum=INCREMENTAL")
    db.execute(
        "create table if not exists receipts("
        "ticket text primary key, id_hash text unique not null, "
        "hwnd integer not null, data text not null, archived_at real default 0)"
    )
    cols = {row[1] for row in db.execute("PRAGMA table_info(receipts)").fetchall()}
    if "archived_at" not in cols:
        db.execute("alter table receipts add column archived_at real default 0")
    return db


def expire(folder, *, pinned_tickets=None, force=False, max_items=None):
    """Expire old finished receipts with bounded batching and independent 30-day archive pruning."""
    now = time.time()
    if not force and now - last_cleanup.get(folder, 0) < 3600:
        return
    gate = None
    gate_acquired = False
    try:
        import win32event
        gate = win32event.CreateMutex(None, False, "Local\\GeminiOffice.CuaWindowHistoryExpire")
        gate_acquired = win32event.WaitForSingleObject(gate, 0) in (0, 128)
        if not gate_acquired:
            return
    except Exception:
        gate = None
        gate_acquired = False
    pinned = set(pinned_tickets or ())
    db = None
    processed = 0
    hit_cap = False
    try:
        for file in folder.glob("*.json"):
            if max_items is not None and processed >= max_items:
                hit_cap = True
                break
            if not re.fullmatch("[a-f0-9]{64}", file.stem) or file.is_symlink():
                continue
            if file.stem in pinned:
                continue
            resume_file = file.with_suffix(".resume")
            try:
                mtime = file.stat().st_mtime
                if resume_file.exists():
                    # Expire orphaned .resume checkpoints older than 24h when not pinned.
                    if mtime < now - 86400:
                        resume_file.unlink(missing_ok=True)
                    else:
                        continue
                if mtime > now - 7 * 86400:
                    continue
                row = json.loads(file.read_text("utf8"))
                request = row["request_id"]
                hwnd = row["hwnd"]
                owner = row.get("writer_session")
                scoped = bool(owner and ticket_for(hwnd, request, owner) == file.stem)
                if (row.get("pending_step") or row.get("phase") not in {"completed", "waited", "dispatched", "rejected", "stopped", "needs_observation"}
                        or not scoped and file.stem != ticket_for(hwnd, request)):
                    continue
                key = hashlib.sha256(request_key(request, owner if scoped else None).encode()).hexdigest()
                info = {k: row[k] for k in ("ok", "phase", "signature", "request_id", "hwnd", "error", "field_session", "writer_session") if k in row}
                if "field_session" in info:
                    observation = next((s.get("observation") for s in row.get("completed", []) if s.get("via") == "observed_field"), None)
                    if observation:
                        info["field_observation"] = observation
                info.update(archived=True, completed_steps=len(row.get("completed", [])))
                if db is None:
                    db = _open_archive(folder)
                with db:
                    db.execute(
                        "insert or ignore into receipts(ticket,id_hash,hwnd,data,archived_at) values(?,?,?,?,?)",
                        (file.stem, key, hwnd, json.dumps(info, ensure_ascii=False), now),
                    )
                    retained = db.execute("select hwnd,ticket from receipts where id_hash=?", (key,)).fetchone()
                if retained != (hwnd, file.stem):
                    continue
                file.unlink()
                for suffix in (".cancel", ".handoff", ".resume"):
                    file.with_suffix(suffix).unlink(missing_ok=True)
                (folder / "ids" / (key + ".json")).unlink(missing_ok=True)
                processed += 1
            except (OSError, ValueError, TypeError, KeyError, sqlite3.Error):
                continue
        for rf in folder.glob("*.resume"):
            if not re.fullmatch("[a-f0-9]{64}", rf.stem) or rf.is_symlink() or rf.stem in pinned:
                continue
            try:
                if rf.stat().st_mtime < now - 86400:
                    rf.unlink(missing_ok=True)
            except OSError:
                continue
        # Run 30-day archive prune independently of whether any >7d JSON files were archived in this run!
        if db is None and (folder / "archive.sqlite").exists():
            try:
                db = _open_archive(folder)
            except sqlite3.Error:
                db = None
        if db is not None:
            try:
                with db:
                    db.execute("delete from receipts where archived_at > 0 and archived_at < ?", (now - 30 * 86400,))
                db.execute("PRAGMA incremental_vacuum(64)")
            except sqlite3.Error:
                pass
        if not hit_cap:
            last_cleanup[folder] = now
    finally:
        if db is not None:
            db.close()
        if gate_acquired and gate is not None:
            try:
                win32event.ReleaseMutex(gate)
            except Exception:
                pass
        if gate is not None:
            try:
                gate.Close()
            except Exception:
                pass
