#!/usr/bin/env python3
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""ds4-lane: one ds4-dfm-rs model in the stack's hardened lane shape.

The engine (ds4-server) has no authentication, serves more routes than the lane offers and takes
about 950 DS4_* settings from the environment, some of which write prompts to disk. So it runs
unpatched on loopback, started with an allowlisted environment, and this wrapper is the only
server the network reaches:

    GET  /health                 200 once the engine is ready and while it runs, else 503
    POST /v1/chat/completions    bearer key required; one request at a time, FIFO
    anything else                404

Requests are normalised to what the engine reads (see normalise), the engine's errors to the
stack's contract (a prompt over the context is a 400 that says "maximum context"), and a client
that goes away closes the engine's connection, which stops its decoding. With --media on, PNG
and JPEG images and WAV audio are checked from their headers before the engine decodes them
(see check_image, check_wav); otherwise parts are text only. After each request a one-token
request clears the engine's live context: the engine answers an exact repeat of the previous
prompt from it, which would tell a client what the one before it sent. Nothing about a request
is printed: the engine's output is kept in memory until it is ready, then dropped, unless
DS4_LANE_LOGGING=1. Standard library only.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import collections
import hmac
import http.client
import http.server
import json
import os
import select
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

ENGINE = os.environ.get("DS4_LANE_ENGINE", "ds4-server")
RUN_DIR = Path(os.environ.get("DS4_LANE_RUN_DIR", "/run/ds4"))
MAX_BODY = 64 << 20               # what the request validator forwards at most
HEADER_TIMEOUT_S = 60             # a client has this long to send its request
ENGINE_TIMEOUT_S = 7200           # longest wait for engine bytes (a 240k prefill is about 4 min)
EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
# The one-token request that clears the live context waits behind a prompt the engine is still
# reading for a client that left, so it gets as long as any request.
CLEAR_TIMEOUT_S = ENGINE_TIMEOUT_S

# Media limits (--media on). The engine bounds decoded images by bytes only and trusts a WAV
# header's data length and sample rate, so a small file can make it allocate gigabytes: the
# wrapper reads each header first and refuses what is outside these.
MEDIA_ITEMS_MAX = 4               # images and clips across the whole conversation
MEDIA_BYTES_MAX = 20 << 20        # decoded bytes of all media in a request
IMAGE_BYTES_MAX = 8 << 20
IMAGE_SIDE_MAX = 8192
IMAGE_PIXELS_MAX = 4096 * 4096
IMAGE_ASPECT_MAX = 200
AUDIO_BYTES_MAX = 10 << 20
AUDIO_RATES = (16000, 48000)      # Hz, inclusive
AUDIO_SECONDS_MAX = 290           # the engine's own cap is 300 s, applied after resampling
MEDIA_HELP = "this model accepts text, PNG or JPEG images (base64 data URLs) and WAV audio"

# The engine's environment, whatever the container's says: these names and nothing else.
ENV_ALLOW = ("PATH", "LANG", "LC_ALL", "TZ", "LD_LIBRARY_PATH", "CUDA_VISIBLE_DEVICES",
             "NVIDIA_VISIBLE_DEVICES", "NVIDIA_DRIVER_CAPABILITIES", "CUDA_DEVICE_ORDER")
# Set on every start. The lock file is RAM; CUDA's kernel cache would be RAM emptied at each
# start, so it is off. One request at a time runs on the engine's serial route: its default
# route keeps a second context of the full length for media prompts.
ENV_FORCED = {"HOME": str(RUN_DIR), "DS4_LOCK_FILE": str(RUN_DIR / "ds4.lock"), "CUDA_CACHE_DISABLE": "1",
              "DS4_SERVER_CONTINUOUS": "0"}


def say(text: str) -> None:
    print(f"ds4-lane: {text}", file=sys.stderr, flush=True)


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="ds4-lane", description=__doc__.split("\n\n")[0])
    p.add_argument("--model-path", required=True, help="snapshot folder of the weights release")
    p.add_argument("--served-model-name", required=True)
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--engine-port", type=int, default=8001, help="the engine's loopback port")
    p.add_argument("--context-length", type=int, required=True)
    p.add_argument("--reasoning-effort", choices=EFFORTS, default="high",
                   help="effort when a request names none (the model's own default is high)")
    p.add_argument("--mem-floor-gb", type=int, default=4, help="memory the engine leaves free")
    p.add_argument("--draft", choices=("on", "off"), default="off", help="the release's drafter (MTP)")
    p.add_argument("--max-queue", type=int, default=16, help="requests waiting; more are a 503")
    p.add_argument("--media", choices=("on", "off"), default="off",
                   help="accept PNG/JPEG images and WAV audio, checked first (off: text only)")
    p.add_argument("--keep-tool-choice", action="store_true",
                   help="send a required or named tool_choice as given, also with thinking on")
    return p


def engine_argv(a) -> list[str]:
    # Never --trace, --kv-disk-dir, --cors, --role, --coordinator or --debug: see README.md.
    return [ENGINE, "--cuda", "-m", a.model_path, "--host", "127.0.0.1", "--port", str(a.engine_port),
            "--model-id", a.served_model_name, "--max-seqs", "1", "--mtp-mode", a.draft,
            "-c", str(a.context_length), "--prefix-reuse", "off", "--mem-floor-gb", str(a.mem_floor_gb)]


def engine_env(environ) -> dict[str, str]:
    env = {k: environ[k] for k in ENV_ALLOW if k in environ}
    env.update(ENV_FORCED)
    return env


class RequestError(Exception):
    def __init__(self, status: int, message: str, code: str = "invalid_request_error"):
        super().__init__(message)
        self.status, self.message, self.code = status, message, code


def b64(data, what: str) -> bytes:
    try:
        return base64.b64decode(data, validate=True) if isinstance(data, str) else b""
    except (binascii.Error, ValueError):
        raise RequestError(400, f"the {what} is not valid base64") from None


def check_image(raw: bytes, mime: str) -> None:
    """Refuse an image whose header is not a plain PNG or JPEG within the limits."""
    if len(raw) > IMAGE_BYTES_MAX:
        raise RequestError(400, f"an image is larger than {IMAGE_BYTES_MAX >> 20} MiB")
    if mime == "image/png":
        if raw[:8] != b"\x89PNG\r\n\x1a\n" or raw[12:16] != b"IHDR" or len(raw) < 33:
            raise RequestError(400, "the image is not a PNG")
        width, height = int.from_bytes(raw[16:20], "big"), int.from_bytes(raw[20:24], "big")
        depth, colour = raw[24], raw[25]
        if depth not in (1, 2, 4, 8, 16) or colour not in (0, 2, 3, 4, 6):
            raise RequestError(400, "the PNG header is not valid")
    elif mime == "image/jpeg":
        width, height = jpeg_size(raw)
    else:
        raise RequestError(400, MEDIA_HELP)
    if (not 1 <= width <= IMAGE_SIDE_MAX or not 1 <= height <= IMAGE_SIDE_MAX
            or width * height > IMAGE_PIXELS_MAX or max(width, height) > IMAGE_ASPECT_MAX * min(width, height)):
        raise RequestError(400, f"an image is {width}x{height}: at most {IMAGE_SIDE_MAX} per side, "
                                f"{IMAGE_PIXELS_MAX} pixels and an aspect of {IMAGE_ASPECT_MAX}:1")


def jpeg_size(raw: bytes) -> tuple[int, int]:
    """Width and height from a baseline or progressive JPEG with one or three components."""
    if raw[:2] != b"\xff\xd8":
        raise RequestError(400, "the image is not a JPEG")
    i = 2
    while i + 4 <= len(raw):
        if raw[i] != 0xFF:
            break
        marker = raw[i + 1]
        if marker == 0xFF:          # fill byte
            i += 1
            continue
        if marker in (0x01,) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        length = int.from_bytes(raw[i + 2:i + 4], "big")
        if length < 2:
            break
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            if marker not in (0xC0, 0xC1, 0xC2) or i + 10 > len(raw) or raw[i + 9] not in (1, 3):
                raise RequestError(400, "the JPEG is not baseline or progressive, grey or colour")
            return int.from_bytes(raw[i + 7:i + 9], "big"), int.from_bytes(raw[i + 5:i + 7], "big")
        if marker in (0xD9, 0xDA):  # end of image, or scan data before any frame header
            break
        i += 2 + length
    raise RequestError(400, "the JPEG has no frame header")


def check_wav(raw: bytes) -> None:
    """Refuse a WAV that is not PCM16 or float32, 1-2 channels, 16-48 kHz, within the limits,
    or whose data chunk claims more bytes than were sent."""
    if len(raw) > AUDIO_BYTES_MAX:
        raise RequestError(400, f"an audio clip is larger than {AUDIO_BYTES_MAX >> 20} MiB")
    if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise RequestError(400, "the audio is not a WAV file")
    fmt = None
    i = 12
    while i + 8 <= len(raw):
        chunk, size = raw[i:i + 4], int.from_bytes(raw[i + 4:i + 8], "little")
        start = i + 8
        if chunk == b"fmt ":
            if size < 16 or start + 16 > len(raw):
                break
            tag, channels = int.from_bytes(raw[start:start + 2], "little"), int.from_bytes(raw[start + 2:start + 4], "little")
            rate = int.from_bytes(raw[start + 4:start + 8], "little")
            align, bits = int.from_bytes(raw[start + 12:start + 14], "little"), int.from_bytes(raw[start + 14:start + 16], "little")
            if (tag, bits) not in ((1, 16), (3, 32)) or channels not in (1, 2) \
                    or not AUDIO_RATES[0] <= rate <= AUDIO_RATES[1] or align != channels * bits // 8:
                raise RequestError(400, "the WAV must be 16-bit PCM or 32-bit float, 1-2 channels, 16-48 kHz")
            fmt = (rate, align)
        elif chunk == b"data":
            if fmt is None:
                break
            if size > len(raw) - start:
                raise RequestError(400, "the WAV's data chunk is longer than the file")
            if size / (fmt[0] * fmt[1]) > AUDIO_SECONDS_MAX:
                raise RequestError(400, f"an audio clip is longer than {AUDIO_SECONDS_MAX} s")
            return
        i = start + size + (size & 1)
    raise RequestError(400, "the WAV has no valid format and data chunks")


def check_media(messages: list) -> None:
    """With --media on: text, image and audio parts only, media only from the user, bounded."""
    items, total = 0, 0
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            kind = part.get("type") if isinstance(part, dict) else None
            if kind == "text":
                continue
            if kind not in ("image_url", "input_audio"):
                raise RequestError(400, MEDIA_HELP)
            if message.get("role") != "user":
                raise RequestError(400, "images and audio are accepted in user messages only")
            if kind == "image_url":
                url = part.get("image_url")
                url = url.get("url") if isinstance(url, dict) else url
                head, sep, data = url.partition(",") if isinstance(url, str) else ("", "", "")
                mime = head.removeprefix("data:").removesuffix(";base64")
                if not sep or not head.startswith("data:") or not head.endswith(";base64"):
                    raise RequestError(400, "images are accepted as base64 data URLs only")
                raw = b64(data, "image")
                check_image(raw, "image/jpeg" if mime == "image/jpg" else mime)
            else:
                audio = part.get("input_audio")
                if not isinstance(audio, dict) or audio.get("format") != "wav":
                    raise RequestError(400, MEDIA_HELP)
                raw = b64(audio.get("data"), "audio")
                check_wav(raw)
            items += 1
            total += len(raw)
    if items > MEDIA_ITEMS_MAX:
        raise RequestError(400, f"at most {MEDIA_ITEMS_MAX} images or audio clips per conversation")
    if total > MEDIA_BYTES_MAX:
        raise RequestError(400, f"images and audio come to more than {MEDIA_BYTES_MAX >> 20} MiB")


def normalise(body: dict, served: str, default_effort: str, media: bool = False,
              keep_tool_choice: bool = False, max_tokens: int | None = None) -> dict:
    """The request as the engine reads it. Raises RequestError for what the lane refuses."""
    if not isinstance(body.get("messages"), list) or not body["messages"]:
        raise RequestError(400, "messages must be a non-empty list")
    for message in body["messages"]:
        if not isinstance(message, dict):
            raise RequestError(400, "each message must be an object")
        content = message.get("content")
        if isinstance(content, list) and not media:
            for part in content:
                if not isinstance(part, dict) or part.get("type") != "text":
                    raise RequestError(400, "this model accepts text only")
    if media:
        check_media(body["messages"])
    body = dict(body)
    body["model"] = served
    # A request that names no budget runs to the context: the engine's default is the release's
    # generation_config (MiMo: 2,048 tokens, which cuts long thinking short).
    if max_tokens and body.get("max_tokens") is None and body.get("max_completion_tokens") is None:
        body["max_tokens"] = max_tokens
    # Clients that speak vLLM switch thinking through the chat template; this engine reads
    # reasoning_effort (none is off) and a top-level enable_thinking.
    kwargs = body.get("chat_template_kwargs")
    if isinstance(kwargs, dict) and "enable_thinking" in kwargs:
        kwargs = dict(kwargs)
        enabled = kwargs.pop("enable_thinking")
        body["chat_template_kwargs"] = kwargs
        if "reasoning_effort" not in body and "enable_thinking" not in body:
            body["enable_thinking"] = bool(enabled)
    named = "reasoning_effort" in body or "enable_thinking" in body or "thinking" in body
    if not named:
        body["reasoning_effort"] = default_effort
    elif body.get("enable_thinking") is True and "reasoning_effort" not in body:
        body["reasoning_effort"] = default_effort
    # ERNIE: a required or named tool_choice makes the engine start its answer with the
    # tool-call marker, which with thinking on lands inside the reasoning: no tool call comes
    # back. With thinking on such a request goes as "auto", with only the named tool for a named
    # choice. Lanes whose model handles it (MiMo) pass --keep-tool-choice.
    choice = body.get("tool_choice")
    if not keep_tool_choice and thinking_on(body) and (choice == "required" or isinstance(choice, dict)):
        name = ((choice.get("function") or {}).get("name") if isinstance(choice, dict) else None)
        if name and isinstance(body.get("tools"), list):
            body["tools"] = [t for t in body["tools"]
                             if isinstance(t, dict) and (t.get("function") or {}).get("name") == name]
        body["tool_choice"] = "auto"
    return body


def thinking_on(body: dict) -> bool:
    """Whether the engine thinks for this (normalised) request."""
    if body.get("reasoning_effort") == "none" or body.get("enable_thinking") is False:
        return False
    thinking = body.get("thinking")
    return not (isinstance(thinking, dict) and thinking.get("type") == "disabled")


def error_body(status: int, message: str, code: str | None = None) -> bytes:
    code = code or ("invalid_request_error" if status < 500 else "server_error")
    return json.dumps({"error": {"message": message, "type": code, "code": code}}).encode()


def engine_error(status: int, raw: bytes, context_length: int) -> tuple[int, bytes]:
    """An engine error in the stack's contract."""
    try:
        message = str(json.loads(raw)["error"]["message"])
    except (ValueError, KeyError, TypeError):
        message = raw.decode("utf-8", "replace")[:300] or f"engine error {status}"
    if "exceeds context" in message:
        return 400, error_body(400, f"This model's maximum context length is {context_length} tokens; "
                                    "the prompt and its completion budget exceed it.", "context_length_exceeded")
    if "contract:" in message:      # media the engine could not use (MiMo: a 1x1 grey-alpha PNG)
        return 400, error_body(400, f"the model could not use an image or audio clip in the request ({message})")
    return status, error_body(status, message)


def client_gone(sock: socket.socket) -> bool:
    """True once the client closed its side (it sends nothing after its request)."""
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        return bool(readable) and sock.recv(1, socket.MSG_PEEK) == b""
    except (OSError, ValueError):
        return True


class Queue:
    """One request at a time, first come first served, a bounded wait."""

    def __init__(self, waiting_max: int):
        self.cond = threading.Condition()
        self.tickets: collections.deque = collections.deque()
        self.busy = False
        self.waiting_max = waiting_max

    def enter(self, gone) -> bool:
        """Wait for the turn. False when the queue is full or the client left."""
        ticket = object()
        with self.cond:
            if self.busy and len(self.tickets) >= self.waiting_max:
                raise RequestError(503, "the model is busy; retry later", "service_unavailable_error")
            self.tickets.append(ticket)
            while self.busy or self.tickets[0] is not ticket:
                self.cond.wait(0.5)
                if gone():
                    self.tickets.remove(ticket)
                    self.cond.notify_all()
                    return False
            self.tickets.popleft()
            self.busy = True
            return True

    def leave(self) -> None:
        with self.cond:
            self.busy = False
            self.cond.notify_all()


class Lane:
    def __init__(self, a, key: str, logging_on: bool):
        self.a, self.key, self.logging_on = a, key, logging_on
        self.queue = Queue(a.max_queue)
        self.ready = threading.Event()
        self.stopping = threading.Event()
        self.child: subprocess.Popen | None = None
        self.kept: collections.deque = collections.deque(maxlen=400)

    # ---- engine ---------------------------------------------------------------------------
    def start_engine(self) -> None:
        RUN_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.child = subprocess.Popen(engine_argv(self.a), env=engine_env(os.environ), stdin=subprocess.DEVNULL,
                                      stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self) -> None:
        """The engine's output: kept to explain a failed start, then dropped (or passed on)."""
        for line in iter(self.child.stdout.readline, b""):
            text = line.decode("utf-8", "replace").rstrip("\n")
            if self.logging_on:
                print(f"engine: {text}", file=sys.stderr, flush=True)
            elif not self.ready.is_set():
                self.kept.append(text)

    def wait_ready(self) -> bool:
        while not self.stopping.is_set():
            if self.child.poll() is not None:
                return False
            try:
                conn = http.client.HTTPConnection("127.0.0.1", self.a.engine_port, timeout=5)
                conn.request("GET", "/v1/models")
                if conn.getresponse().status == 200:
                    conn.close()
                    return True
                conn.close()
            except OSError:
                pass
            time.sleep(1)
        return False

    def stop_engine(self, grace: float = 3.5) -> None:
        if self.child and self.child.poll() is None:
            self.child.send_signal(signal.SIGTERM)
            try:
                self.child.wait(grace)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait()

    def healthy(self) -> bool:
        return self.ready.is_set() and self.child is not None and self.child.poll() is None

    def clear_context(self) -> None:
        """Replace the engine's live context with a one-token prompt. The engine answers an exact
        repeat of the previous prompt from its live context, at once, whatever --prefix-reuse
        says: the timing would tell the next client what the last one sent."""
        if not self.healthy():
            return
        body = json.dumps({"model": self.a.served_model_name, "max_tokens": 1, "reasoning_effort": "none",
                           "messages": [{"role": "user", "content": "."}]}).encode()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", self.a.engine_port, timeout=CLEAR_TIMEOUT_S)
            conn.request("POST", "/v1/chat/completions", body=body, headers={"Content-Type": "application/json"})
            conn.getresponse().read()
            conn.close()
        except (http.client.HTTPException, OSError):
            pass

    # ---- one request ----------------------------------------------------------------------
    def authorised(self, header: str | None) -> bool:
        given = (header or "").removeprefix("Bearer ").strip()
        return bool(given) and hmac.compare_digest(given.encode(), self.key.encode())


def handler_for(lane: Lane):
    class Handler(http.server.BaseHTTPRequestHandler):
        server_version = "ds4-lane"
        sys_version = ""
        timeout = HEADER_TIMEOUT_S

        def log_message(self, fmt, *args):   # no access log
            pass

        def reply(self, status: int, body: bytes, extra: dict | None = None) -> None:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            for name, value in (extra or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def not_found(self):
            self.reply(404, error_body(404, "not found"))

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = not_found

        def do_GET(self):
            if self.path != "/health":
                return self.not_found()
            if lane.healthy():
                self.reply(200, b'{"status":"ok"}')
            else:
                self.reply(503, error_body(503, "the model is starting", "service_unavailable_error"))

        def do_POST(self):
            if self.path.split("?", 1)[0] != "/v1/chat/completions":
                return self.not_found()
            if not lane.authorised(self.headers.get("Authorization")):
                return self.reply(401, error_body(401, "missing or wrong API key", "authentication_error"))
            started = time.time()
            status = 0
            try:
                status = self.chat()
            except RequestError as e:
                status = e.status
                extra = {"Retry-After": "30"} if e.status == 503 else None
                self.reply(e.status, error_body(e.status, e.message, e.code), extra)
            except (BrokenPipeError, ConnectionResetError):
                status = 499
            finally:
                if lane.logging_on:
                    say(f"chat {status} in {time.time() - started:.1f} s")

        def read_body(self) -> dict:
            if self.headers.get("Transfer-Encoding"):
                raise RequestError(411, "send the body with a Content-Length")
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                raise RequestError(411, "send the body with a Content-Length") from None
            if length > MAX_BODY:
                raise RequestError(413, f"the request is larger than {MAX_BODY >> 20} MiB")
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw)
            except ValueError:
                raise RequestError(400, "the body is not JSON") from None
            if not isinstance(body, dict):
                raise RequestError(400, "the body must be a JSON object")
            return body

        def chat(self) -> int:
            a = lane.a
            body = normalise(self.read_body(), a.served_model_name, a.reasoning_effort,
                             media=a.media == "on", keep_tool_choice=a.keep_tool_choice,
                             max_tokens=a.context_length)
            if not lane.healthy():
                raise RequestError(503, "the model is starting", "service_unavailable_error")
            sock = self.connection
            sock.settimeout(None)
            if not lane.queue.enter(lambda: client_gone(sock)):
                self.close_connection = True
                return 499
            try:
                return self.forward(json.dumps(body).encode(), bool(body.get("stream")), sock)
            finally:
                lane.clear_context()
                lane.queue.leave()

        def forward(self, payload: bytes, stream: bool, sock: socket.socket) -> int:
            conn = http.client.HTTPConnection("127.0.0.1", lane.a.engine_port, timeout=ENGINE_TIMEOUT_S)
            done = threading.Event()
            answered = False

            def watch():
                # A client that leaves closes the engine's connection: the engine stops decoding.
                while not done.wait(0.5):
                    if client_gone(sock):
                        try:
                            conn.sock.shutdown(socket.SHUT_RDWR)
                        except (OSError, AttributeError):
                            pass
                        return

            try:
                conn.request("POST", "/v1/chat/completions", body=payload,
                             headers={"Content-Type": "application/json", "Accept": "text/event-stream" if stream else "application/json"})
                threading.Thread(target=watch, daemon=True).start()
                resp = conn.getresponse()
                if resp.status >= 400:
                    status, out = engine_error(resp.status, resp.read(), lane.a.context_length)
                    answered = True
                    self.reply(status, out)
                    return status
                if not stream:
                    out = resp.read()
                    answered = True
                    self.reply(resp.status, out)
                    return resp.status
                # The engine answers 200 at once and reports a refused prompt as the first event.
                first = []
                while True:
                    line = resp.readline()
                    first.append(line)
                    if not line or line in (b"\n", b"\r\n"):
                        break
                head = b"".join(first)
                if not head:
                    raise http.client.IncompleteRead(b"")
                if head.startswith(b"event: error"):
                    data = next((ln[5:].strip() for ln in first if ln.startswith(b"data:")), b"")
                    status, out = engine_error(500, data, lane.a.context_length)
                    answered = True
                    self.reply(status, out)
                    return status
                answered = True
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                self.wfile.write(head)
                while True:
                    chunk = resp.read1(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                return 200
            except (http.client.HTTPException, OSError):
                if client_gone(sock):
                    return 499
                if not answered:
                    try:
                        self.reply(502, error_body(502, "the engine did not answer"))
                    except OSError:
                        pass
                return 502
            finally:
                done.set()
                conn.close()

    return Handler


def serve(a, key: str, logging_on: bool) -> int:
    lane = Lane(a, key, logging_on)

    def on_signal(signum, _frame):
        lane.stopping.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    httpd = http.server.ThreadingHTTPServer((a.host, a.port), handler_for(lane))
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.5}, daemon=True).start()

    started = time.time()
    lane.start_engine()
    if not lane.wait_ready():
        if lane.stopping.is_set():
            lane.stop_engine()
            return 0
        for line in lane.kept:
            print(f"engine: {line}", file=sys.stderr)
        say(f"the engine stopped before it was ready (exit {lane.child.poll()})")
        return 1
    lane.ready.set()
    lane.kept.clear()
    mem = meminfo()
    say(f"ready on {a.host}:{a.port} after {time.time() - started:.0f} s: {a.served_model_name}, context "
        f"{a.context_length}, drafter {a.draft}, media {a.media}; {mem.get('MemAvailable', 0) / (1 << 20):.1f} GB available"
        + ("" if logging_on else "; request logging is off (VLLM_LOGGING=1 turns it on)"))

    while not lane.stopping.is_set() and lane.child.poll() is None:
        time.sleep(0.5)
    if lane.stopping.is_set():
        httpd.shutdown()
        lane.stop_engine()
        return 0
    say(f"the engine exited (code {lane.child.returncode})")
    return lane.child.returncode or 1


def meminfo(path: str = "/proc/meminfo") -> dict[str, int]:
    out = {}
    try:
        for line in Path(path).read_text().splitlines():
            name, _, rest = line.partition(":")
            out[name] = int(rest.split()[0])
    except (OSError, ValueError, IndexError):
        pass
    return out


def main(argv: list[str] | None = None) -> int:
    a = parser().parse_args(argv)
    key = os.environ.get("VLLM_API_KEY", "")
    logging_on = os.environ.get("DS4_LANE_LOGGING", "0").strip().lower() in ("1", "on", "true", "yes")
    if not key:
        say("VLLM_API_KEY is not set: the lane does not serve without an API key")
        return 2
    if not (Path(a.model_path) / "release.json").is_file():
        say(f"no release.json in {a.model_path}: download the weights with tools/download-weights.sh {a.served_model_name}")
        return 2
    if a.context_length < 4096 or a.max_queue < 0 or a.engine_port == a.port:
        say("--context-length takes 4096 or more, --max-queue 0 or more, and the engine port is not the lane's")
        return 2
    if not logging_on:
        sys.stdout.flush()
        os.dup2(os.open(os.devnull, os.O_WRONLY), 1)
    return serve(a, key, logging_on)


if __name__ == "__main__":
    sys.exit(main())
