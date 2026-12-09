"""Pytest configuration: ensure deterministic mock mode is active.

The test suite is designed to run under ``TRANSCRIBE_MOCK=1``. Setting it here
as well guarantees the tests behave identically even when the environment
variable is not exported by the caller (e.g. when pytest is invoked without a
shell env-var prefix).
"""

import os

os.environ.setdefault("TRANSCRIBE_MOCK", "1")
