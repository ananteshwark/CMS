"""SQLAlchemy engine / session setup."""
from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, sessionmaker

from .config import settings

connect_args = {}
if settings.DATABASE_URL.startswith("sqlite"):
    connect_args = {"check_same_thread": False}

engine = create_engine(settings.DATABASE_URL, connect_args=connect_args, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


# Seal each audit entry into the hash chain as it is written (R12). Attached
# here rather than in each caller: the value of the chain is having no gaps, so
# a call site that could forget must not exist.
def _install_integrity_hooks() -> None:
    from .services.integrity import install
    install(SessionLocal)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


_install_integrity_hooks()
