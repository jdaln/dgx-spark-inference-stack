# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""Build gate of the vllm-node-ds4 image: ds4-lane in front of a fake engine (fake_ds4.py). No
GPU, no model, loopback only.

It proves what the lane relies on: only /health and chat answer, the key is required, the
engine gets an allowlisted environment and safe flags, requests are normalised, errors keep the
stack's contract, streams are relayed as they come, a client that leaves stops the engine's
work, requests queue one at a time with a bound, and nothing about a request is printed.

    python3 -I tests/selftest.py <ds4_lane.py> <fake_ds4.py>
"""
import base64
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

LANE, FAKE = sys.argv[1], sys.argv[2]
PORT, ENGINE_PORT = 18766, 18767
KEY = "selftest-key"
CANARY = "canary-5d2e77"
BASE = f"http://127.0.0.1:{PORT}"
FAILURES = []


def check(label, ok, detail=""):
    print(("OK:   " if ok else "FAIL: ") + label + (f" ({detail})" if detail and not ok else ""), flush=True)
    if not ok:
        FAILURES.append(label)


def chat_body(text, **extra):
    return {"model": "anything", "messages": [{"role": "user", "content": f"{text} {CANARY}"}], "max_tokens": 16, **extra}


def call(method, path, body=None, key=KEY, timeout=30):
    request = urllib.request.Request(BASE + path, method=method,
                                     data=None if body is None else json.dumps(body).encode())
    if body is not None:
        request.add_header("Content-Type", "application/json")
    if key:
        request.add_header("Authorization", f"Bearer {key}")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode("utf-8", "replace"), dict(response.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), dict(e.headers)


def raw_stream(body):
    """A streamed chat on a raw socket: returns the socket after the response head."""
    payload = json.dumps(body).encode()
    s = socket.create_connection(("127.0.0.1", PORT), timeout=30)
    s.sendall(b"POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
              + f"Authorization: Bearer {KEY}\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload)
    return s


def records(home):
    try:
        with open(os.path.join(home, "fake.jsonl")) as f:
            return [json.loads(line) for line in f]
    except OSError:
        return []


def start(home, model_dir, logging="0", context="8192", extra_env=None, extra_args=()):
    env = {"PATH": os.environ["PATH"], "VLLM_API_KEY": KEY, "DS4_LANE_LOGGING": logging,
           "DS4_LANE_ENGINE": FAKE, "DS4_LANE_RUN_DIR": home,
           # Settings the engine must never see.
           "DS4_TRACE_TOP": "1", "DS4_KV_OFFLOAD_DIR": "/tmp/x", "DS4_TOKEN_TRACE": "1", **(extra_env or {})}
    return subprocess.Popen([sys.executable, "-I", LANE, "--model-path", model_dir, "--served-model-name", "selftest",
                             "--host", "127.0.0.1", "--port", str(PORT), "--engine-port", str(ENGINE_PORT),
                             "--context-length", context, "--max-queue", "1", *extra_args],
                            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def wait_health(process, seconds=30):
    deadline = time.time() + seconds
    while time.time() < deadline and process.poll() is None:
        try:
            if call("GET", "/health", key=None, timeout=2)[0] == 200:
                return True
        except OSError:
            pass
        time.sleep(0.2)
    return False


def stop(process, label="stops on SIGTERM within 5 s"):
    t = time.time()
    process.send_signal(signal.SIGTERM)
    try:
        out, err = process.communicate(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        out, err = process.communicate()
    check(label, time.time() - t < 5 and process.returncode == 0, f"exit {process.returncode} after {time.time() - t:.1f} s")
    return out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


def main():
    home = tempfile.mkdtemp()
    model_dir = tempfile.mkdtemp()
    open(os.path.join(model_dir, "release.json"), "w").write("{}")

    lane = start(home, model_dir)
    check("health answers once the engine is ready", wait_health(lane))
    started = next((r for r in records(home) if r["kind"] == "start"), {})
    env, argv = set(started.get("env", [])), started.get("argv", [])
    check("the engine gets no trace or offload setting, nor the API key",
          not {"DS4_TRACE_TOP", "DS4_KV_OFFLOAD_DIR", "DS4_TOKEN_TRACE", "VLLM_API_KEY"} & env, sorted(env))
    check("the engine's lock file is in the run folder", "DS4_LOCK_FILE" in env)
    check("the engine runs its serial route", "DS4_SERVER_CONTINUOUS" in env)
    check("the engine listens on loopback, prefix reuse off, one sequence",
          argv[argv.index("--host") + 1] == "127.0.0.1" and argv[argv.index("--prefix-reuse") + 1] == "off"
          and argv[argv.index("--max-seqs") + 1] == "1" and "--trace" not in argv and "--kv-disk-dir" not in argv, argv)

    status, body, _ = call("POST", "/v1/chat/completions", chat_body("Hi"))
    seen = json.loads(json.loads(body)["choices"][0]["message"]["content"]) if status == 200 else {}
    check("chat answers", status == 200, body[:200])
    check("the model name is the lane's and the default effort is high",
          seen.get("model") == "selftest" and seen.get("reasoning_effort") == "high", seen)
    status, body, _ = call("POST", "/v1/chat/completions", chat_body("Hi", chat_template_kwargs={"enable_thinking": False}))
    seen = json.loads(json.loads(body)["choices"][0]["message"]["content"]) if status == 200 else {}
    check("chat_template_kwargs.enable_thinking false turns thinking off",
          seen.get("enable_thinking") is False and seen.get("reasoning_effort") is None, seen)
    status, body, _ = call("POST", "/v1/chat/completions", chat_body("Hi", reasoning_effort="low"))
    seen = json.loads(json.loads(body)["choices"][0]["message"]["content"]) if status == 200 else {}
    check("a named effort is kept", seen.get("reasoning_effort") == "low", seen)

    check("chat without a key is 401", call("POST", "/v1/chat/completions", chat_body("Hi"), key=None)[0] == 401)
    check("chat with a wrong key is 401", call("POST", "/v1/chat/completions", chat_body("Hi"), key="nope")[0] == 401)
    denied = [("GET", p) for p in ("/", "/v1/models", "/v1/models/selftest", "/metrics", "/v1/stats", "/tokenize")]
    denied += [("POST", p) for p in ("/v1/completions", "/v1/messages", "/v1/responses", "/tokenize", "/detokenize", "/health")]
    denied += [("OPTIONS", "/v1/chat/completions"), ("DELETE", "/v1/chat/completions"), ("PUT", "/health")]
    wrong = [f"{m} {p} -> {s}" for m, p in denied for k in (KEY, None)
             if (s := call(m, p, {"model": "x"} if m == "POST" else None, key=k)[0]) != 404]
    check(f"{len(denied)} other routes are 404, with or without the key", not wrong, "; ".join(wrong[:6]))

    image = {"model": "x", "messages": [{"role": "user", "content": [
        {"type": "text", "text": "what is this"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}]}]}
    status, body, _ = call("POST", "/v1/chat/completions", image)
    check("an image part is a 400", status == 400 and "text only" in body, f"{status} {body[:160]}")
    status, body, _ = call("POST", "/v1/chat/completions", chat_body("OVERFLOW"))
    check("a prompt over the context is a 400 with 'maximum context'", status == 400 and "maximum context" in body, f"{status} {body[:200]}")
    status, body, _ = call("POST", "/v1/chat/completions", chat_body("OVERFLOW", stream=True))
    check("the same, streamed, is a 400 too", status == 400 and "maximum context" in body, f"{status} {body[:200]}")
    s = socket.create_connection(("127.0.0.1", PORT), timeout=10)
    s.sendall(f"POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {KEY}\r\nContent-Length: {80 << 20}\r\n\r\n".encode())
    head = s.recv(200).decode("latin-1")
    s.close()
    check("a body over 64 MiB is a 413", " 413 " in head.split("\r\n")[0], head[:80])

    status, body, _ = call("POST", "/v1/chat/completions", chat_body("Count", stream=True))
    check("a stream ends with [DONE]", status == 200 and "data: [DONE]" in body, body[-160:])
    t0 = time.time()
    s = raw_stream(chat_body("SLOW", stream=True))
    first = b""
    while b"data:" not in first and time.time() - t0 < 5:
        first += s.recv(4096)
    check("a stream's first chunk arrives at once, not at the end", b"data:" in first and time.time() - t0 < 2.5,
          f"{time.time() - t0:.1f} s")
    s.close()
    time.sleep(3)
    check("a client that leaves mid-stream stops the engine's work",
          any(r["kind"] == "aborted" and r["label"] == "SLOW" for r in records(home)), records(home)[-2:])

    # One at a time, first come first served; one more waits, the next is a 503.
    order = []
    a = raw_stream(chat_body("SLOW", stream=True))
    a.recv(100)
    results = {}
    b = threading.Thread(target=lambda: results.update(b=call("POST", "/v1/chat/completions", chat_body("B"), timeout=60)))
    b.start()
    time.sleep(1)
    status, _, headers = call("POST", "/v1/chat/completions", chat_body("C"))
    check("past the queue bound a request is a 503 with Retry-After", status == 503 and "Retry-After" in headers, status)
    while a.recv(65536):
        pass
    a.close()
    b.join()
    time.sleep(0.5)
    for r in records(home):
        if r["kind"] in ("request", "finished"):
            order.append(f"{r['kind']}:{r['label']}")
    tail = order[-5:]
    check("a second request waits for the first, and each leaves a cleared context",
          results.get("b", (0,))[0] == 200
          and tail == ["request:SLOW", "finished:SLOW", "request:CLEAR", "request:plain", "request:CLEAR"], tail)

    out, err = stop(lane)
    check("nothing on stdout", out == "", out[:200])
    check("the ready line is on stderr", "ds4-lane: ready on" in err, err[-300:])
    check("no request line or prompt text in the log", CANARY not in err and "fake: request" not in err, err[-300:])

    # With logging on the engine's lines pass; prompt text still does not (the engine prints none).
    lane = start(home, model_dir, logging="1")
    wait_health(lane)
    call("POST", "/v1/chat/completions", chat_body("Hi"))
    out, err = stop(lane, "stops on SIGTERM with logging on")
    check("VLLM_LOGGING=1 shows the engine's lines", "fake: request" in err, err[-300:])
    check("no prompt text even with logging on", CANARY not in out + err)

    lane = start(home, model_dir)
    wait_health(lane)
    try:
        call("POST", "/v1/chat/completions", chat_body("DIE"), timeout=10)
    except OSError:
        pass
    try:
        lane.wait(10)
    except subprocess.TimeoutExpired:
        lane.kill()
    check("the lane exits non-zero when the engine dies", lane.returncode not in (0, None), lane.returncode)

    # --media on: checked images and audio reach the engine; others are a 400 before it.
    lane = start(home, model_dir, extra_args=("--media", "on", "--keep-tool-choice"))
    wait_health(lane)
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (64).to_bytes(4, "big") * 2
                           + b"\x08\x02\x00\x00\x00" + b"\x00" * 8).decode()
    pcm = b"\x00\x00" * 16000
    wav = base64.b64encode(b"RIFF" + (36 + len(pcm)).to_bytes(4, "little") + b"WAVEfmt " + (16).to_bytes(4, "little")
                           + (1).to_bytes(2, "little") + (1).to_bytes(2, "little") + (16000).to_bytes(4, "little")
                           + (32000).to_bytes(4, "little") + (2).to_bytes(2, "little") + (16).to_bytes(2, "little")
                           + b"data" + len(pcm).to_bytes(4, "little") + pcm).decode()
    media = {"model": "x", "messages": [{"role": "user", "content": [
        {"type": "text", "text": "what is this"}, {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{png}"}},
        {"type": "input_audio", "input_audio": {"data": wav, "format": "wav"}}]}]}
    status, body, _ = call("POST", "/v1/chat/completions", media)
    seen = json.loads(json.loads(body)["choices"][0]["message"]["content"]) if status == 200 else {}
    check("with --media on, a PNG and a WAV reach the engine", seen.get("parts") == ["text", "image_url", "input_audio"],
          f"{status} {body[:160]}")
    lie = media["messages"][0]["content"][2]["input_audio"]["data"]
    raw = bytearray(base64.b64decode(lie))
    raw[40:44] = (1 << 30).to_bytes(4, "little")
    bad = json.loads(json.dumps(media))
    bad["messages"][0]["content"][2]["input_audio"]["data"] = base64.b64encode(bytes(raw)).decode()
    status, body, _ = call("POST", "/v1/chat/completions", bad)
    check("a WAV whose header claims more data than it holds is a 400", status == 400 and "longer than the file" in body,
          f"{status} {body[:160]}")
    video = {"model": "x", "messages": [{"role": "user", "content": [
        {"type": "video_url", "video_url": {"url": "data:video/mp4;base64,AAAA"}}]}]}
    status, body, _ = call("POST", "/v1/chat/completions", video)
    check("a video part is a 400", status == 400, f"{status} {body[:160]}")
    tools = {"tools": [{"type": "function", "function": {"name": "f"}}], "tool_choice": "required"}
    status, body, _ = call("POST", "/v1/chat/completions", chat_body("Hi", **tools))
    seen = json.loads(json.loads(body)["choices"][0]["message"]["content"]) if status == 200 else {}
    check("--keep-tool-choice sends a required choice as given", seen.get("tool_choice") == "required", seen)
    stop(lane, "stops on SIGTERM with media on")

    lane = start(home, model_dir, context="4097")
    try:
        lane.wait(15)
    except subprocess.TimeoutExpired:
        lane.kill()
    err = lane.stderr.read().decode()
    check("a failed start exits non-zero and shows the engine's reason",
          lane.returncode == 1 and "memory quote cannot host" in err, f"{lane.returncode} {err[-200:]}")

    shutil.rmtree(home, ignore_errors=True)
    shutil.rmtree(model_dir, ignore_errors=True)
    if FAILURES:
        sys.exit(f"selftest: {len(FAILURES)} check(s) failed")
    print("selftest: all checks passed")


if __name__ == "__main__":
    main()
