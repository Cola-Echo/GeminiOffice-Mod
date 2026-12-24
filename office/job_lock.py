"""Cross-process Windows lock shared by durable office records."""
import hashlib
import msvcrt
import os
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path


class Busy(Exception):
    pass


@contextmanager
def locked(root, *, wait_seconds=2.5, busy_message="同一任务仍在执行，请用 office.status 查看"):
    lock_path = root / "job.lock"
    deadline = time.monotonic() + max(0.0, float(wait_seconds))
    while True:
        try:
            root.mkdir(parents=True, exist_ok=True)
            handle = lock_path.open("a+b")
            break
        except (FileNotFoundError, PermissionError) as e:
            if time.monotonic() >= deadline:
                raise Busy(busy_message) from e
            time.sleep(0.02)
    with handle as f:
        while True:
            try:
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError as e:
                if time.monotonic() >= deadline:
                    raise Busy(busy_message) from e
                time.sleep(0.04)
        try:
            # Only write the initial byte AFTER holding the byte-0 mandatory lock.
            f.seek(0, 2)
            if f.tell() == 0:
                f.write(b"1")
                f.flush()
            os.utime(lock_path, None)
            yield
        finally:
            try:
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass


@contextmanager
def locked_paths(lock_root, paths, *, lock_fn=None, wait_seconds=2.5, busy_message="同一文件仍在写入，请稍后重试"):
    """Acquire sorted per-canonical-path locks so disjoint file edits run concurrently without deadlocks."""
    acquire = locked if lock_fn is None else lock_fn
    canonical_keys = sorted({
        os.path.normcase(os.path.normpath(str(Path(p).resolve())))
        for p in paths
    })
    if not canonical_keys:
        yield
        return
    base = Path(lock_root) / ".path-locks"
    with ExitStack() as stack:
        for key in canonical_keys:
            digest = hashlib.sha256(key.encode("utf-8", errors="surrogatepass")).hexdigest()[:24]
            stack.enter_context(acquire(base / digest, wait_seconds=wait_seconds, busy_message=busy_message))
        yield
