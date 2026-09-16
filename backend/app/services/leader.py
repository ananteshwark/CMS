"""Exactly one process runs the background services (R4).

The folder watcher, the Drive poller, the extraction worker and the scheduler
were started in the FastAPI lifespan, which meant `--workers 1` was load-bearing
rather than a default somebody forgot to change: a second worker would have
started a second watcher, a second poller and a second scheduler, and the
nightly reminder run would have gone out twice. So the API could not be scaled,
one slow extraction blocked web requests, and a crash took everything down
until a person noticed.

This is the lock that fixes it. Every worker starts identically and asks to be
the leader; one wins and runs the background services, the rest serve HTTP only.
A worker that loses the lease — because it was recycled, or crashed — releases
it, and another picks the work up on its next attempt. Nothing is lost in the
gap: the extraction worker re-queues whatever was mid-flight when it starts, and
the folder watcher reconciles the directory, both of which already existed for
restarts and turn out to be exactly what failover needs.

Two implementations, because the lock has to mean the same thing on both
supported databases:

*Postgres* uses a session advisory lock held on a dedicated connection. The
database releases it when that connection goes away, so a killed process stops
being the leader without anyone having to notice or clean up — which is the
property that makes this safe rather than merely tidy.

*SQLite* uses an exclusive lock on a file beside the database. A SQLite install
is one machine by definition, so a file lock covers it, and the kernel drops
the lock when the process dies for the same reason.
"""
from __future__ import annotations

import logging
import os
import threading
from pathlib import Path

log = logging.getLogger(__name__)

# Arbitrary but fixed: two different applications sharing one Postgres database
# must not collide, and the same application must agree with itself across
# restarts. Derived from the name so it is reproducible and greppable.
ADVISORY_LOCK_KEY = 0x434D5342           # "CMSB"

# How often a worker that is not the leader asks again. Short enough that a
# failover is a minute rather than an outage, long enough that four workers
# polling cost nothing.
RETRY_SECONDS = 30


class Leadership:
    """A lease on the background services. Not reentrant, not shared."""

    def __init__(self, engine):
        self._engine = engine
        self._connection = None
        self._file = None
        self._held = False
        self._lock = threading.Lock()

    @property
    def is_leader(self) -> bool:
        return self._held

    @property
    def backend(self) -> str:
        return "postgres" if self._engine.dialect.name == "postgresql" else "file"

    # -- acquiring ---------------------------------------------------------
    def acquire(self) -> bool:
        """Try to become the leader. Never blocks and never raises.

        A failure to acquire is an ordinary outcome — some other worker holds
        it — so it is reported by the return value. A failure of the *lock
        itself* is different and is logged, but still returns False: running
        the background services without knowing whether anybody else is doing
        the same is the outcome this exists to prevent.
        """
        with self._lock:
            if self._held:
                return True
            try:
                self._held = (self._acquire_postgres() if self.backend == "postgres"
                              else self._acquire_file())
            except Exception:
                log.exception("Could not determine leadership; staying a follower")
                self._held = False
            if self._held:
                log.info("This worker is the background-services leader (pid %s, %s lock)",
                         os.getpid(), self.backend)
            return self._held

    def _acquire_postgres(self) -> bool:
        from sqlalchemy import text

        # A dedicated connection, held for as long as we are the leader: a
        # session advisory lock lives and dies with its session, so borrowing
        # one from the pool would release the lock the moment it was returned.
        connection = self._engine.connect()
        try:
            got = connection.execute(
                text("SELECT pg_try_advisory_lock(:key)"), {"key": ADVISORY_LOCK_KEY}
            ).scalar()
        except Exception:
            connection.close()
            raise
        if not got:
            connection.close()
            return False
        self._connection = connection
        return True

    def _acquire_file(self) -> bool:
        import fcntl

        path = self._lock_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        handle = open(path, "w")
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            return False
        handle.write(f"{os.getpid()}\n")
        handle.flush()
        self._file = handle
        return True

    def _lock_path(self) -> Path:
        url = self._engine.url
        if url.database and url.get_backend_name() == "sqlite":
            return Path(str(url.database)).with_suffix(".leader.lock")
        return Path(os.environ.get("TMPDIR", "/tmp")) / "cms-background.leader.lock"

    # -- keeping and losing ------------------------------------------------
    def still_leader(self) -> bool:
        """Whether the lock is still genuinely held by this session.

        Asks Postgres which session holds the lock rather than asking whether
        the connection answers. Those are different questions: SQLAlchemy
        transparently reconnects a connection dropped by a network blip, so a
        liveness ping succeeds on a *new* session — one that holds no advisory
        lock at all. A leader trusting that ping would keep running the
        scheduler while another worker, having found the lock free, started a
        second one. That is precisely the failure this class exists to prevent,
        so the check has to name the lock.
        """
        if not self._held:
            return False
        if self.backend != "postgres" or self._connection is None:
            return True
        from sqlalchemy import text
        try:
            still_ours = self._connection.execute(text(
                "SELECT count(*) FROM pg_locks "
                "WHERE locktype = 'advisory' AND objid = :key "
                "AND pid = pg_backend_pid()"
            ), {"key": ADVISORY_LOCK_KEY}).scalar()
        except Exception:
            log.warning("Lost the leader lock — the connection holding it went away")
            self._drop()
            return False
        if not still_ours:
            log.warning("Lost the leader lock — this session no longer holds it")
            self._drop()
            return False
        return True

    def _drop(self) -> None:
        self._held = False
        if self._connection is not None:
            try:
                self._connection.close()
            except Exception:
                pass
            self._connection = None

    def release(self) -> None:
        with self._lock:
            if self._connection is not None:
                try:
                    from sqlalchemy import text
                    self._connection.execute(
                        text("SELECT pg_advisory_unlock(:key)"), {"key": ADVISORY_LOCK_KEY})
                except Exception:
                    pass          # closing the connection releases it anyway
                finally:
                    try:
                        self._connection.close()
                    except Exception:
                        pass
                    self._connection = None
            if self._file is not None:
                try:
                    import fcntl
                    fcntl.flock(self._file.fileno(), fcntl.LOCK_UN)
                except Exception:
                    pass
                finally:
                    try:
                        self._file.close()
                    except Exception:
                        pass
                    self._file = None
            if self._held:
                log.info("Released background-services leadership (pid %s)", os.getpid())
            self._held = False


class BackgroundServices:
    """Starts the background services when this worker is the leader, and keeps
    trying if it is not.

    The retry is what turns the lock from a scaling fix into an availability
    one: a leader that dies is replaced without anybody restarting anything.
    """

    def __init__(self, engine, start, stop):
        self.leadership = Leadership(engine)
        self._start = start
        self._stop = stop
        self._running = False
        self._shutdown = threading.Event()
        self._thread: threading.Thread | None = None

    @property
    def running(self) -> bool:
        return self._running

    def begin(self) -> None:
        """Take the lock if it is free, then keep an eye on it either way.

        The watch thread starts whether or not this worker won. A follower uses
        it to take over when the leader goes; the leader uses it to notice that
        its own lease has gone — which it must, because a leader carrying on
        without the lock is the second scheduler this whole mechanism exists to
        prevent.
        """
        if not self._try_start():
            log.info("Another worker is running the background services; standing by")
        self._thread = threading.Thread(target=self._watch, daemon=True,
                                        name="leader-election")
        self._thread.start()

    def _try_start(self) -> bool:
        if not self.leadership.acquire():
            return False
        try:
            self._start()
        except Exception:
            # Starting failed, so the lock must go back: holding it while doing
            # nothing would mean no worker ever runs the background services.
            log.exception("Background services failed to start; releasing leadership")
            self.leadership.release()
            return False
        self._running = True
        return True

    def _watch(self) -> None:
        while not self._shutdown.wait(RETRY_SECONDS):
            if self._running:
                # Already leading: the job here is to notice if the lease went.
                if not self.leadership.still_leader():
                    log.warning("Stopping background services after losing leadership")
                    self._safely_stop()
                continue
            if self._try_start():
                log.info("Took over the background services from a previous leader")

    def _safely_stop(self) -> None:
        try:
            self._stop()
        except Exception:
            log.exception("Background services did not stop cleanly")
        self._running = False

    def end(self) -> None:
        self._shutdown.set()
        if self._running:
            self._safely_stop()
        self.leadership.release()
