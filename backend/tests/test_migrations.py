"""The additive migrations, on a database that already exists.

Every other test in this suite starts from an empty database, where
``create_all`` builds each table with every column and the ADD COLUMN branch in
``_run_migrations`` is skipped by its own "does this column exist" guard. So the
statements in ``_ADD_COLUMNS`` were, until this file, never executed by any
test — on either dialect.

That is not a hypothetical gap. ``users.mfa_enabled BOOLEAN DEFAULT 0`` is valid
on SQLite, where a boolean is an integer, and invalid on Postgres, which will
not coerce the default. It shipped, and it took a production deployment down —
not by failing to add that one column, but because all 94 statements shared one
transaction: on Postgres the first error aborts the transaction, so every later
statement failed too and the commit rolled back the ones that had worked. The
database came up with none of the columns, and the application died on the first
query naming one of them.

The two properties worth holding are therefore:

  * a statement that fails takes only itself down, and
  * every statement is valid on the dialect being tested.

The second is what catches the next ``DEFAULT 0``. It only bites on Postgres, so
it is only meaningful when the suite runs with CMS_TEST_DATABASE_URL set — which
CI does, as a second pass.
"""
import pytest
from sqlalchemy import inspect, text

from app.database import engine
from app import migrations


# A fragment both dialects refuse, so these tests mean the same thing on each.
# It is a syntax error rather than a type error on purpose: SQLite's type
# affinity accepts almost any type name and an out-of-type DEFAULT without
# complaint — "INTEGER DEFAULT 'not an integer'" is fine there and rejected by
# Postgres, which is the whole reason the real bug survived the suite. A
# statement that will not parse is refused by both.
BAD_DDL = "INTEGER DEFAULT"


@pytest.fixture
def scratch():
    """A throwaway table to migrate, and its columns on demand."""
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS migration_probe"))
        conn.execute(text("CREATE TABLE migration_probe (id INTEGER PRIMARY KEY)"))
    yield "migration_probe"
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS migration_probe"))


def columns(table):
    return {c["name"] for c in inspect(engine).get_columns(table)}


@pytest.fixture
def only_these(monkeypatch):
    """Run the migration pass over a chosen list and nothing else."""
    def apply(add_columns):
        monkeypatch.setattr(migrations, "_ADD_COLUMNS", add_columns)
        monkeypatch.setattr(migrations, "_ADD_INDEXES", [])
        monkeypatch.setattr(migrations, "_WIDEN_COLUMNS", [])
        migrations._run_migrations()
    return apply


class TestOneFailureDoesNotTakeTheRest:
    def test_the_columns_around_a_bad_one_are_still_added(self, scratch, only_these):
        # The shape of the outage: a good statement, a statement the database
        # refuses, and another good one. Before savepoints, on Postgres, the
        # database ended up with neither of the good columns.
        with pytest.raises(RuntimeError):
            only_these([
                (scratch, "before_it", "INTEGER"),
                (scratch, "the_bad_one", BAD_DDL),
                (scratch, "after_it", "INTEGER"),
            ])

        present = columns(scratch)
        assert "before_it" in present, "a failure rolled back the column added before it"
        assert "after_it" in present, "a failure stopped the columns after it"
        assert "the_bad_one" not in present

    def test_a_column_that_cannot_be_added_stops_the_boot(self, scratch, only_these):
        # Booting without it means crashing later on the first query that names
        # the column, with a traceback a long way from the cause. That is how
        # this was found, and it cost an outage to read.
        with pytest.raises(RuntimeError) as exc:
            only_these([(scratch, "impossible", BAD_DDL)])

        message = str(exc.value)
        assert "impossible" in message, "the error does not name the column"
        assert scratch in message

    def test_a_clean_run_raises_nothing(self, scratch, only_these):
        only_these([(scratch, "fine_one", "INTEGER"), (scratch, "fine_two", "TEXT")])
        assert {"fine_one", "fine_two"} <= columns(scratch)

    def test_an_index_that_fails_is_not_fatal(self, scratch, monkeypatch):
        # An index is how fast a query is, not whether it answers. Refusing to
        # boot over one would turn a slow page into an outage.
        monkeypatch.setattr(migrations, "_ADD_COLUMNS", [])
        monkeypatch.setattr(migrations, "_WIDEN_COLUMNS", [])
        monkeypatch.setattr(migrations, "_ADD_INDEXES",
                            [("ix_probe_nope", scratch, "no_such_column")])
        migrations._run_migrations()          # must not raise


class TestEveryStatementIsValidHere:
    def test_every_add_column_ddl_is_accepted_by_this_database(self, scratch):
        """The guard that would have caught ``BOOLEAN DEFAULT 0``.

        Each DDL fragment is applied to a throwaway table under its own
        savepoint, so one bad one neither hides the next nor leaves the
        connection unusable. Column names are positional because the real ones
        collide — several tables have a ``phi_shared``.
        """
        rejected = []
        with engine.begin() as conn:
            for i, (table, column, ddl) in enumerate(migrations._ADD_COLUMNS):
                try:
                    with conn.begin_nested():
                        conn.execute(text(
                            f"ALTER TABLE {scratch} ADD COLUMN probe_{i} {ddl}"))
                except Exception as exc:
                    first_line = str(exc).strip().splitlines()[0]
                    rejected.append(f"{table}.{column} — {ddl} — {first_line}")

        assert not rejected, (
            f"{len(rejected)} migration(s) are invalid on "
            f"{engine.dialect.name} and would abort the migration pass:\n  "
            + "\n  ".join(rejected)
        )
