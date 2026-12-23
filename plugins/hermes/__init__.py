"""Cardinal Hermes plugin package: SDK-first entry with legacy register fallback."""

from .plugin import plugin, register
from .runtime import CardinalRuntime

__all__ = ["plugin", "register", "CardinalRuntime"]
