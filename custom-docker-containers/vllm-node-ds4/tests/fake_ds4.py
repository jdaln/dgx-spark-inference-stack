#!/usr/bin/env python3
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""A stand-in for ds4-server in selftest.py: same flags, the behaviour the probe measured
(tmp/ds4-probe on the real engine), and a record of what it was sent in $HOME/fake.jsonl.

A prompt containing OVERFLOW is refused as the engine refuses a prompt over its context; SLOW
streams 40 chunks 0.25 s apart; DIE ends the process. -c 4097 refuses to start."""
import http.server
import json
import os
import signal
import sys
import threading
import time

args = sys.argv[1:]
flag = lambda name: args[args.index(name) + 1]   # noqa: E731
HOME = os.environ.get("HOME", "/tmp")
LOCK = threading.Lock()


def record(**entry):
    with LOCK, open(os.path.join(HOME, "fake.jsonl"), "a") as f:
        f.write(json.dumps({"t": time.time(), **entry}) + "\n")


record(kind="start", argv=args, env=sorted(os.environ))
print("fake: starting", flush=True)
if flag("-c") == "4097":
    print("fake: refusing to start: memory quote cannot host the mix", flush=True)
    sys.exit(2)
time.sleep(1)


class Engine(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_json(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/v1/models":
            return self.send_json(200, {"data": [{"id": flag("--model-id")}]})
        self.send_json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        text = json.dumps(body["messages"])
        seen = {k: body.get(k) for k in ("model", "reasoning_effort", "enable_thinking", "thinking",
                                         "chat_template_kwargs", "tool_choice")}
        seen["parts"] = [p.get("type") for m in body["messages"] if isinstance(m.get("content"), list) for p in m["content"]]
        label = ("SLOW" if "SLOW" in text else
                 "CLEAR" if body["messages"] == [{"role": "user", "content": "."}] and body.get("max_tokens") == 1 else "plain")
        record(kind="request", label=label, seen=seen)
        print("fake: request", flush=True)
        if "DIE" in text:
            os._exit(3)
        stream = bool(body.get("stream"))
        if "OVERFLOW" in text:
            if not stream:
                return self.send_json(500, {"error": {"message": "ds4 bridge error 1: prompt exceeds context", "type": "server_error"}})
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'event: error\ndata: {"error":{"message":"ds4 bridge error 1: prompt exceeds context","type":"server_error"}}\n\n')
            return
        if not stream:
            return self.send_json(200, {"id": "x", "object": "chat.completion", "model": body["model"],
                                        "choices": [{"index": 0, "message": {"role": "assistant", "content": json.dumps(seen)},
                                                     "finish_reason": "stop"}],
                                        "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8}})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunks = 40 if label == "SLOW" else 3
        try:
            for i in range(chunks):
                delta = {"id": "x", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"content": f"t{i} "}}]}
                self.wfile.write(f"data: {json.dumps(delta)}\n\n".encode())
                self.wfile.flush()
                if label == "SLOW":
                    time.sleep(0.25)
            self.wfile.write(b"data: [DONE]\n\n")
            record(kind="finished", label=label)
        except (BrokenPipeError, ConnectionResetError):
            record(kind="aborted", label=label)


signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
server = http.server.ThreadingHTTPServer((flag("--host"), int(flag("--port"))), Engine)
server.daemon_threads = True
print("fake: listening", flush=True)
server.serve_forever()
