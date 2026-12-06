# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""Unit tests of ds4_lane.py. No engine, no network.

    python3 -I -m unittest discover -s tests   (from custom-docker-containers/vllm-node-ds4)
"""
import importlib.util
import json
import socket
import threading
import time
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("ds4_lane", Path(__file__).resolve().parent.parent / "ds4_lane.py")
lane = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lane)


def args(**over):
    a = lane.parser().parse_args(["--model-path", "/models/x", "--served-model-name", "ernie", "--context-length", "262144"])
    for k, v in over.items():
        setattr(a, k, v)
    return a


def msg(content):
    return {"messages": [{"role": "user", "content": content}]}


class Flags(unittest.TestCase):
    def test_engine_argv_is_safe(self):
        argv = lane.engine_argv(args())
        self.assertEqual(argv[argv.index("--host") + 1], "127.0.0.1")
        self.assertEqual(argv[argv.index("--port") + 1], "8001")
        self.assertEqual(argv[argv.index("--prefix-reuse") + 1], "off")
        self.assertEqual(argv[argv.index("--max-seqs") + 1], "1")
        self.assertEqual(argv[argv.index("--mtp-mode") + 1], "off")
        self.assertEqual(argv[argv.index("-c") + 1], "262144")
        for never in ("--trace", "--kv-disk-dir", "--cors", "--role", "--coordinator", "--debug", "--layers"):
            self.assertNotIn(never, argv)

    def test_draft_and_floor(self):
        argv = lane.engine_argv(args(draft="on", mem_floor_gb=2))
        self.assertEqual(argv[argv.index("--mtp-mode") + 1], "on")
        self.assertEqual(argv[argv.index("--mem-floor-gb") + 1], "2")

    def test_engine_env_is_allowlisted(self):
        env = lane.engine_env({"PATH": "/bin", "VLLM_API_KEY": "k", "DS4_TRACE_TOP": "1", "DS4_KV_OFFLOAD_DIR": "/x",
                               "DS4_CUDA_WEIGHT_IPC": "1", "HF_HUB_CACHE": "/models", "NVIDIA_VISIBLE_DEVICES": "all"})
        self.assertEqual(env["PATH"], "/bin")
        self.assertEqual(env["NVIDIA_VISIBLE_DEVICES"], "all")
        self.assertTrue(env["DS4_LOCK_FILE"].startswith(env["HOME"]))
        self.assertEqual(env["CUDA_CACHE_DISABLE"], "1")
        for gone in ("VLLM_API_KEY", "DS4_TRACE_TOP", "DS4_KV_OFFLOAD_DIR", "DS4_CUDA_WEIGHT_IPC", "HF_HUB_CACHE"):
            self.assertNotIn(gone, env)
        self.assertEqual(env["DS4_SERVER_CONTINUOUS"], "0")
        self.assertFalse([k for k in env if k.startswith("DS4_") and k not in ("DS4_LOCK_FILE", "DS4_SERVER_CONTINUOUS")])

    def test_media_and_tool_choice_flags_default_off(self):
        a = args()
        self.assertEqual(a.media, "off")
        self.assertFalse(a.keep_tool_choice)


class Normalise(unittest.TestCase):
    def n(self, body, effort="high"):
        return lane.normalise(body, "ernie", effort)

    def test_model_and_default_effort(self):
        out = self.n({"model": "whatever", **msg("hi")})
        self.assertEqual(out["model"], "ernie")
        self.assertEqual(out["reasoning_effort"], "high")
        self.assertEqual(self.n(msg("hi"), "medium")["reasoning_effort"], "medium")

    def test_named_effort_kept(self):
        self.assertEqual(self.n({**msg("hi"), "reasoning_effort": "low"})["reasoning_effort"], "low")
        self.assertEqual(self.n({**msg("hi"), "reasoning_effort": "none"})["reasoning_effort"], "none")

    def test_template_switch_maps_to_engine_switch(self):
        out = self.n({**msg("hi"), "chat_template_kwargs": {"enable_thinking": False, "other": 1}})
        self.assertIs(out["enable_thinking"], False)
        self.assertNotIn("reasoning_effort", out)
        self.assertEqual(out["chat_template_kwargs"], {"other": 1})
        out = self.n({**msg("hi"), "chat_template_kwargs": {"enable_thinking": True}})
        self.assertEqual(out["reasoning_effort"], "high")

    def test_engine_switches_left_to_the_engine(self):
        out = self.n({**msg("hi"), "enable_thinking": False})
        self.assertNotIn("reasoning_effort", out)
        out = self.n({**msg("hi"), "thinking": {"type": "disabled"}})
        self.assertNotIn("reasoning_effort", out)

    def test_effort_wins_over_template_switch(self):
        out = self.n({**msg("hi"), "reasoning_effort": "low", "chat_template_kwargs": {"enable_thinking": False}})
        self.assertEqual(out["reasoning_effort"], "low")
        self.assertNotIn("enable_thinking", out)

    def test_text_parts_pass_images_do_not(self):
        self.n(msg([{"type": "text", "text": "hi"}]))
        for part in ({"type": "image_url", "image_url": {"url": "data:,"}}, {"type": "input_audio"}, "text"):
            with self.assertRaises(lane.RequestError) as e:
                self.n(msg([{"type": "text", "text": "hi"}, part]))
            self.assertEqual(e.exception.status, 400)

    def test_bad_messages(self):
        for body in ({}, {"messages": []}, {"messages": "hi"}, {"messages": ["hi"]}):
            with self.assertRaises(lane.RequestError):
                self.n(body)

    def test_forced_tool_choice_with_thinking_goes_as_auto(self):
        tools = [{"type": "function", "function": {"name": n}} for n in ("a", "b")]
        out = self.n({**msg("hi"), "tools": tools, "tool_choice": "required"})
        self.assertEqual(out["tool_choice"], "auto")
        self.assertEqual(len(out["tools"]), 2)
        out = self.n({**msg("hi"), "tools": tools, "reasoning_effort": "low",
                      "tool_choice": {"type": "function", "function": {"name": "b"}}})
        self.assertEqual(out["tool_choice"], "auto")
        self.assertEqual([t["function"]["name"] for t in out["tools"]], ["b"])
        self.assertEqual(len(tools), 2)

    def test_forced_tool_choice_without_thinking_is_kept(self):
        tools = [{"type": "function", "function": {"name": "a"}}]
        for off in ({"reasoning_effort": "none"}, {"enable_thinking": False}, {"thinking": {"type": "disabled"}},
                    {"chat_template_kwargs": {"enable_thinking": False}}):
            out = self.n({**msg("hi"), "tools": tools, "tool_choice": "required", **off})
            self.assertEqual(out["tool_choice"], "required", off)
        self.assertEqual(self.n({**msg("hi"), "tools": tools, "tool_choice": "none"})["tool_choice"], "none")

    def test_input_not_mutated(self):
        body = {**msg("hi"), "chat_template_kwargs": {"enable_thinking": False}}
        self.n(body)
        self.assertEqual(body["chat_template_kwargs"], {"enable_thinking": False})


class Errors(unittest.TestCase):
    def test_overflow_is_a_400_with_maximum_context(self):
        status, body = lane.engine_error(500, b'{"error":{"message":"ds4 bridge error 1: prompt exceeds context"}}', 262144)
        self.assertEqual(status, 400)
        error = json.loads(body)["error"]
        self.assertIn("maximum context", error["message"])
        self.assertIn("262144", error["message"])
        self.assertEqual(error["code"], "context_length_exceeded")

    def test_other_errors_keep_status_and_message(self):
        status, body = lane.engine_error(400, b'{"error":{"message":"numeric reasoning_effort requires DeepSeek V4.1"}}', 8)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["message"], "numeric reasoning_effort requires DeepSeek V4.1")
        status, body = lane.engine_error(500, b"not json", 8)
        self.assertEqual((status, json.loads(body)["error"]["code"]), (500, "server_error"))


class Auth(unittest.TestCase):
    def test_bearer(self):
        l = lane.Lane(args(), "secret", False)
        self.assertTrue(l.authorised("Bearer secret"))
        for header in (None, "", "Bearer ", "Bearer secre", "secret2", "Basic secret"):
            self.assertFalse(l.authorised(header), header)


class QueueOrder(unittest.TestCase):
    def test_fifo_and_bound(self):
        q = lane.Queue(waiting_max=2)
        self.assertTrue(q.enter(lambda: False))
        order = []

        def waiter(name):
            if q.enter(lambda: False):
                order.append(name)
                q.leave()

        threads = []
        for name in ("b", "c"):
            t = threading.Thread(target=waiter, args=(name,))
            t.start()
            threads.append(t)
            time.sleep(0.2)
        with self.assertRaises(lane.RequestError) as e:
            q.enter(lambda: False)
        self.assertEqual(e.exception.status, 503)
        q.leave()
        for t in threads:
            t.join(5)
        self.assertEqual(order, ["b", "c"])

    def test_a_waiter_that_leaves_frees_its_place(self):
        q = lane.Queue(waiting_max=1)
        q.enter(lambda: False)
        self.assertFalse(q.enter(lambda: True))
        self.assertEqual(len(q.tickets), 0)


class ClientGone(unittest.TestCase):
    def test_detects_a_closed_peer(self):
        a, b = socket.socketpair()
        self.assertFalse(lane.client_gone(a))
        b.close()
        self.assertTrue(lane.client_gone(a))
        a.close()

    def test_pipelined_bytes_are_not_a_close(self):
        a, b = socket.socketpair()
        b.sendall(b"GET")
        self.assertFalse(lane.client_gone(a))
        a.close()
        b.close()


def png(width, height, depth=8, colour=2):
    return (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + width.to_bytes(4, "big") + height.to_bytes(4, "big")
            + bytes([depth, colour, 0, 0, 0]) + b"\x00" * 8)


def jpeg(width, height, sof=0xC0, components=3):
    app0 = b"\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    frame = (b"\xff" + bytes([sof]) + (8 + 3 * components).to_bytes(2, "big") + b"\x08"
             + height.to_bytes(2, "big") + width.to_bytes(2, "big") + bytes([components]) + b"\x01\x11\x00" * components)
    return b"\xff\xd8" + app0 + frame + b"\xff\xda\x00\x02" + b"\x00" * 16 + b"\xff\xd9"


def wav(seconds=1, rate=16000, channels=1, tag=1, bits=16, claim=None):
    data = b"\x00" * int(seconds * rate * channels * bits // 8)
    size = len(data) if claim is None else claim
    fmt = (tag.to_bytes(2, "little") + channels.to_bytes(2, "little") + rate.to_bytes(4, "little")
           + (rate * channels * bits // 8).to_bytes(4, "little") + (channels * bits // 8).to_bytes(2, "little")
           + bits.to_bytes(2, "little"))
    return b"RIFF" + (36 + len(data)).to_bytes(4, "little") + b"WAVEfmt " + (16).to_bytes(4, "little") + fmt \
        + b"LIST" + (4).to_bytes(4, "little") + b"INFO" + b"data" + size.to_bytes(4, "little") + data


def image_part(raw, mime="image/png"):
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64," + lane.base64.b64encode(raw).decode()}}


def audio_part(raw):
    return {"type": "input_audio", "input_audio": {"data": lane.base64.b64encode(raw).decode(), "format": "wav"}}


class Media(unittest.TestCase):
    def refused(self, fn, *a):
        with self.assertRaises(lane.RequestError) as e:
            fn(*a)
        self.assertEqual(e.exception.status, 400)
        return e.exception.message

    def test_images(self):
        lane.check_image(png(1024, 768), "image/png")
        lane.check_image(png(4096, 4096, 16, 6), "image/png")
        lane.check_image(jpeg(640, 480), "image/jpeg")
        lane.check_image(jpeg(100, 50, 0xC2, 1), "image/jpeg")
        self.assertEqual(lane.jpeg_size(jpeg(321, 123)), (321, 123))
        for raw, mime in ((png(8193, 10), "image/png"), (png(4097, 4097), "image/png"), (png(10000, 1), "image/png"),
                          (png(0, 10), "image/png"), (png(10, 10, 7), "image/png"), (jpeg(10, 10), "image/png"),
                          (png(10, 10), "image/jpeg"), (jpeg(10, 10, 0xC3), "image/jpeg"),
                          (jpeg(10, 10, 0xC0, 4), "image/jpeg"), (b"GIF89a" + b"\x00" * 40, "image/gif"),
                          (png(10, 10) + b"\x00" * (8 << 20), "image/png")):
            self.refused(lane.check_image, raw, mime)

    def test_wav(self):
        lane.check_wav(wav())
        lane.check_wav(wav(2, 48000, 2, 3, 32))
        self.assertIn("longer than the file", self.refused(lane.check_wav, wav(claim=1 << 30)))
        for raw in (wav(rate=8000), wav(rate=96000), wav(channels=3), wav(bits=8), wav(tag=0xFFFE),
                    wav(tag=3, bits=16), wav(seconds=300, rate=16000), b"RIFF\x00\x00\x00\x00WAVE", b"OggS" + b"\x00" * 40):
            self.refused(lane.check_wav, raw)

    def n(self, content, role="user", **extra):
        return lane.normalise({"messages": [{"role": role, "content": content}], **extra}, "mimo", "high", media=True)

    def test_media_parts(self):
        out = self.n([{"type": "text", "text": "hi"}, image_part(png(64, 64)), image_part(jpeg(64, 64), "image/jpg"),
                      audio_part(wav())])
        self.assertEqual(len(out["messages"][0]["content"]), 4)
        for part in ({"type": "video_url", "video_url": {"url": "data:video/mp4;base64,AAAA"}},
                     {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}},
                     {"type": "image_url", "image_url": {"url": "data:image/png;base64,***"}},
                     {"type": "image_url", "image_url": {"url": "file:///etc/passwd"}},
                     {"type": "input_audio", "input_audio": {"data": "AAAA", "format": "mp3"}},
                     {"type": "input_file"}, "text"):
            self.refused(self.n, [part])
        self.refused(self.n, [image_part(png(64, 64))], "assistant")
        self.refused(self.n, [image_part(png(64, 64))] * 5)
        self.refused(self.n, [audio_part(wav(seconds=280, rate=16000))] * 3)   # 27 MiB in all

    def test_text_only_lane_still_refuses_media(self):
        with self.assertRaises(lane.RequestError):
            lane.normalise(msg([image_part(png(64, 64))]), "ernie", "high")

    def test_unnamed_budget_runs_to_the_context(self):
        self.assertEqual(lane.normalise(msg("hi"), "m", "high", max_tokens=262144)["max_tokens"], 262144)
        self.assertEqual(lane.normalise({**msg("hi"), "max_tokens": 50}, "m", "high", max_tokens=262144)["max_tokens"], 50)
        out = lane.normalise({**msg("hi"), "max_completion_tokens": 70}, "m", "high", max_tokens=262144)
        self.assertNotIn("max_tokens", out)

    def test_media_the_engine_refuses_is_a_400(self):
        status, body = lane.engine_error(500, b'{"error":{"message":"ds4 bridge error 1: MiMo-V2.6 contract: image"}}', 262144)
        self.assertEqual(status, 400)
        self.assertIn("image or audio", lane.json.loads(body)["error"]["message"])

    def test_keep_tool_choice(self):
        tools = [{"type": "function", "function": {"name": "a"}}]
        out = lane.normalise({**msg("hi"), "tools": tools, "tool_choice": "required"}, "mimo", "high", keep_tool_choice=True)
        self.assertEqual(out["tool_choice"], "required")


if __name__ == "__main__":
    unittest.main()
