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
        self.assertFalse([k for k in env if k.startswith("DS4_") and k != "DS4_LOCK_FILE"])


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


if __name__ == "__main__":
    unittest.main()
