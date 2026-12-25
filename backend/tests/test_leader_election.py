"""Only one worker runs the background services (R4).

`uvicorn --workers 1` was load-bearing, not a default nobody changed: the folder
watcher, Drive poller, extraction worker and scheduler all started in the
FastAPI lifespan, so a second worker meant a second scheduler and the nightly
reminder run going out twice. The API therefore could not be scaled, one slow
extraction blocked web requests, and a crash took everything down until a person
noticed.

These tests run the election for real — two `Leadership` objects against one
database, which is what two uvicorn workers are — rather than mocking the lock
and asserting the mock was called. A lock that is only ever exercised by one
holder has not been tested at all.
"""
import os
import threading

import pytest
from sqlalchemy import create_engine

from app.services.leader import BackgroundServices, Leadership


@pytest.fixture
def engine(tmp_path):
    """A database of this test's own, so leadership here cannot disturb the
    application's own lock or another test's."""
    made = create_engine(f"sqlite:///{tmp_path}/leader.db")
    yield made
    made.dispose()


class TestOnlyOneWins:
    def test_the_first_asker_becomes_leader(self, engine):
        one = Leadership(engine)
        try:
            assert one.acquire() is True
            assert one.is_leader is True
        finally:
            one.release()

    def test_the_second_asker_does_not(self, engine):
        """The whole point. Two workers, one lock."""
        one, two = Leadership(engine), Leadership(engine)
        try:
            assert one.acquire() is True
            assert two.acquire() is False
            assert two.is_leader is False
        finally:
            one.release()
            two.release()

    def test_releasing_lets_the_next_one_in(self, engine):
        """Failover: the leader goes and another worker takes over."""
        one, two = Leadership(engine), Leadership(engine)
        try:
            assert one.acquire() is True
            assert two.acquire() is False
            one.release()
            assert two.acquire() is True
        finally:
            one.release()
            two.release()

    def test_acquiring_twice_is_idempotent(self, engine):
        """A worker that asks again must not deadlock against itself."""
        one = Leadership(engine)
        try:
            assert one.acquire() is True
            assert one.acquire() is True
        finally:
            one.release()

    def test_releasing_something_never_held_is_harmless(self, engine):
        Leadership(engine).release()          # must not raise

    def test_only_one_of_many_racing_workers_wins(self, engine):
        """Four workers booting together, which is exactly what `--workers 4`
        does. A lock that is merely usually right is not a lock."""
        contenders = [Leadership(engine) for _ in range(4)]
        won = []
        barrier = threading.Barrier(len(contenders))

        def race(leadership):
            barrier.wait()
            if leadership.acquire():
                won.append(leadership)

        threads = [threading.Thread(target=race, args=(c,)) for c in contenders]
        try:
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=5)
            assert len(won) == 1, f"{len(won)} workers think they are the leader"
        finally:
            for c in contenders:
                c.release()


class TestTheServicesFollowTheLock:
    def _services(self, engine, log):
        return BackgroundServices(
            engine,
            start=lambda: log.append("start"),
            stop=lambda: log.append("stop"),
        )

    def test_the_leader_starts_them(self, engine):
        log = []
        services = self._services(engine, log)
        try:
            services.begin()
            assert services.running is True
            assert log == ["start"]
        finally:
            services.end()

    def test_a_follower_does_not(self, engine):
        """A second worker serves HTTP and starts nothing — no second watcher,
        no second scheduler, no duplicated reminder run."""
        first_log, second_log = [], []
        first = self._services(engine, first_log)
        second = self._services(engine, second_log)
        try:
            first.begin()
            second.begin()
            assert first.running is True and second.running is False
            assert second_log == []
        finally:
            first.end()
            second.end()

    def test_shutting_down_stops_them_and_frees_the_lock(self, engine):
        log = []
        services = self._services(engine, log)
        services.begin()
        services.end()
        assert log == ["start", "stop"]
        # And the lock is genuinely free, not merely marked so.
        other = Leadership(engine)
        try:
            assert other.acquire() is True
        finally:
            other.release()

    def test_a_failure_to_start_gives_the_lock_back(self, engine):
        """Holding the lock while running nothing would mean no worker ever
        runs the background services — worse than not taking it."""
        def explode():
            raise RuntimeError("the watcher could not start")

        services = BackgroundServices(engine, start=explode, stop=lambda: None)
        try:
            services.begin()
            assert services.running is False
            other = Leadership(engine)
            try:
                assert other.acquire() is True, "the lock was kept after a failed start"
            finally:
                other.release()
        finally:
            services.end()

    def test_the_leader_also_watches_its_own_lease(self, engine):
        """A leader that stopped watching would carry on after losing the lock,
        which is the second scheduler this exists to prevent."""
        services = self._services(engine, [])
        try:
            services.begin()
            names = {t.name for t in threading.enumerate()}
            assert "leader-election" in names
        finally:
            services.end()


POSTGRES_URL = os.environ.get("CMS_TEST_DATABASE_URL", "")
needs_postgres = pytest.mark.skipif(
    not POSTGRES_URL.startswith("postgresql"),
    reason="set CMS_TEST_DATABASE_URL to a Postgres URL to exercise the advisory lock")


@needs_postgres
class TestTheAdvisoryLock:
    """The production path. The file lock above is the SQLite/dev one, and the
    two fail differently enough that testing only the easy one proves little."""

    def test_two_sessions_cannot_both_hold_it(self):
        one = Leadership(create_engine(POSTGRES_URL))
        two = Leadership(create_engine(POSTGRES_URL))
        try:
            assert one.acquire() is True
            assert two.acquire() is False
        finally:
            one.release()
            two.release()

    def test_a_lost_session_is_noticed(self):
        """SQLAlchemy transparently reconnects a dropped connection, so a
        liveness ping succeeds on a *new* session holding no lock. A leader
        trusting that ping keeps running the scheduler while another worker,
        finding the lock free, starts a second one.
        """
        one = Leadership(create_engine(POSTGRES_URL))
        try:
            assert one.acquire() is True
            assert one.still_leader() is True
            one._connection.invalidate()          # the network blip
            assert one.still_leader() is False, (
                "a reconnected session was mistaken for a held lock")
        finally:
            one.release()

    def test_after_a_lost_session_another_worker_takes_over(self):
        one = Leadership(create_engine(POSTGRES_URL))
        two = Leadership(create_engine(POSTGRES_URL))
        try:
            one.acquire()
            one._connection.invalidate()
            one.still_leader()
            assert two.acquire() is True
        finally:
            one.release()
            two.release()


class TestWhichLockIsUsed:
    def test_sqlite_uses_a_file_lock(self, engine):
        assert Leadership(engine).backend == "file"

    def test_the_lock_file_sits_beside_the_database(self, engine, tmp_path):
        one = Leadership(engine)
        try:
            one.acquire()
            assert (tmp_path / "leader.leader.lock").exists()
        finally:
            one.release()

    def test_postgres_uses_an_advisory_lock(self):
        """Named rather than inferred: the two have different failure modes, and
        an operator reading the status panel needs to know which one is in play."""
        from unittest.mock import MagicMock
        fake = MagicMock()
        fake.dialect.name = "postgresql"
        assert Leadership(fake).backend == "postgres"

    def test_a_broken_lock_leaves_the_worker_a_follower(self):
        """Failing open — running the background services without knowing
        whether anyone else is — is the outcome this exists to prevent."""
        from unittest.mock import MagicMock
        fake = MagicMock()
        fake.dialect.name = "postgresql"
        fake.connect.side_effect = RuntimeError("database is down")
        leadership = Leadership(fake)
        assert leadership.acquire() is False
        assert leadership.is_leader is False
