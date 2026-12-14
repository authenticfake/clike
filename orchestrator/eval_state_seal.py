"""Sealed state of the eval judge on a volume the checks can write.

The eval runner keeps two memories on the eval volume, next to the work directories the checks
write: the results of a promoted REQ's checks on the promoted tree alone ("already failing": a
failure there is a warning, not a regression) and the final cases of a regression it may reuse.
A check runs as the same user, so it could plant either and turn a regression into a warning or
skip it.

Each file is written with an HMAC whose key exists only in this process's memory (random at start,
never in the environment or on disk), and a file whose HMAC does not match is ignored: the checks
then simply run again. ``protect_process`` makes the process non-dumpable, so a check (a child
process without CAP_SYS_PTRACE) cannot read the key from its memory. A restart forgets every
sealed file: they are caches, the next eval runs the checks.
"""

from __future__ import annotations

import ctypes
import hashlib
import hmac
import json
import logging
import os
import sys
from typing import Any, Optional

log = logging.getLogger(__name__)

_KEY = os.urandom(32)
_PR_SET_DUMPABLE = 4


def _mac(body: str) -> str:
    return hmac.new(_KEY, body.encode("utf-8"), hashlib.sha256).hexdigest()


def dumps(data: Any) -> str:
    """The sealed JSON text of ``data``."""
    body = json.dumps(data, sort_keys=True, default=str)
    return json.dumps({"sealed": 1, "mac": _mac(body), "body": body})


def loads(text: str) -> Optional[Any]:
    """The data of a sealed text, or None when it is not sealed by this process (planted, altered,
    written before a restart or by an older version)."""
    try:
        outer = json.loads(text)
        body, mac = outer["body"], outer["mac"]
    except (ValueError, TypeError, KeyError):
        return None
    if not isinstance(body, str) or not isinstance(mac, str) or not hmac.compare_digest(mac, _mac(body)):
        return None
    try:
        return json.loads(body)
    except ValueError:
        return None


def protect_process() -> bool:
    """Make this process non-dumpable (Linux): its memory, and the key, unreadable to its children."""
    if not sys.platform.startswith("linux"):
        return False
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(_PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
            log.warning("eval state seal: prctl(PR_SET_DUMPABLE) failed errno=%s", ctypes.get_errno())
            return False
        return True
    except (OSError, AttributeError) as exc:
        log.warning("eval state seal: process not protected: %s", exc)
        return False
