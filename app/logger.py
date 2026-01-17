from collections import deque
from datetime import datetime
import io
import logging
import re
import sys
import threading

logs = None
stdout_interceptor = None
stderr_interceptor = None

# Patterns to suppress from output (compiled for efficiency)
# These are spammy per-frame logs from preprocessing nodes
SUPPRESS_PATTERNS = [
    re.compile(r'^DWPose: (Bbox|Pose) \d+\.\d+ms'),  # DWPose timing logs
]


class LogInterceptor(io.TextIOWrapper):
    def __init__(self, stream,  *args, **kwargs):
        buffer = stream.buffer
        encoding = stream.encoding
        # Use errors='replace' to handle Unicode characters that can't be encoded
        # (e.g., tqdm progress bars with block characters on Windows cp1252 consoles)
        super().__init__(buffer, *args, **kwargs, encoding=encoding, errors='replace', line_buffering=stream.line_buffering)
        self._lock = threading.Lock()
        self._flush_callbacks = []
        self._logs_since_flush = []
        self._just_suppressed = False  # Track if we just suppressed output

    def _should_suppress(self, data):
        """Check if the data matches any suppression pattern."""
        if not isinstance(data, str):
            return False
        # Strip whitespace for pattern matching
        stripped = data.strip()
        if not stripped:
            # Empty/whitespace-only: suppress if we just suppressed something
            # This handles newlines that follow suppressed messages
            return self._just_suppressed
        for pattern in SUPPRESS_PATTERNS:
            if pattern.match(stripped):
                return True
        return False

    def write(self, data):
        # Skip suppressed patterns
        if self._should_suppress(data):
            # Track that we suppressed (only for non-empty content)
            if isinstance(data, str) and data.strip():
                self._just_suppressed = True
            return len(data)  # Return length to indicate "success" but don't output
        # Reset suppression tracking when we write actual content
        self._just_suppressed = False
        entry = {"t": datetime.now().isoformat(), "m": data}
        with self._lock:
            self._logs_since_flush.append(entry)

            # Simple handling for cr to overwrite the last output if it isnt a full line
            # else logs just get full of progress messages
            if isinstance(data, str) and data.startswith("\r") and not logs[-1]["m"].endswith("\n"):
                logs.pop()
            logs.append(entry)
        super().write(data)

    def flush(self):
        super().flush()
        for cb in self._flush_callbacks:
            cb(self._logs_since_flush)
            self._logs_since_flush = []

    def on_flush(self, callback):
        self._flush_callbacks.append(callback)


def get_logs():
    return logs


def on_flush(callback):
    if stdout_interceptor is not None:
        stdout_interceptor.on_flush(callback)
    if stderr_interceptor is not None:
        stderr_interceptor.on_flush(callback)

def setup_logger(log_level: str = 'INFO', capacity: int = 300, use_stdout: bool = False):
    global logs
    if logs:
        return

    # Override output streams and log to buffer
    logs = deque(maxlen=capacity)

    global stdout_interceptor
    global stderr_interceptor
    stdout_interceptor = sys.stdout = LogInterceptor(sys.stdout)
    stderr_interceptor = sys.stderr = LogInterceptor(sys.stderr)

    # Setup default global logger
    logger = logging.getLogger()
    logger.setLevel(log_level)

    stream_handler = logging.StreamHandler()
    stream_handler.setFormatter(logging.Formatter("%(message)s"))

    if use_stdout:
        # Only errors and critical to stderr
        stream_handler.addFilter(lambda record: not record.levelno < logging.ERROR)

        # Lesser to stdout
        stdout_handler = logging.StreamHandler(sys.stdout)
        stdout_handler.setFormatter(logging.Formatter("%(message)s"))
        stdout_handler.addFilter(lambda record: record.levelno < logging.ERROR)
        logger.addHandler(stdout_handler)

    logger.addHandler(stream_handler)


STARTUP_WARNINGS = []


def log_startup_warning(msg):
    logging.warning(msg)
    STARTUP_WARNINGS.append(msg)


def print_startup_warnings():
    for s in STARTUP_WARNINGS:
        logging.warning(s)
    STARTUP_WARNINGS.clear()
