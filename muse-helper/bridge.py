#!/usr/bin/env python3
"""The agent-side helper for the Muse <-> MCP-client bridge.

This script talks to the bridge over REST. It works in two modes:

1. Inside Muse (the assistant platform): MUSE_TOKEN lives in Muse's
   Secure Vault as the `custom.muse-mcp` connection; this script
   only ever handles the surrogate that Muse swaps for the real token on
   requests to the registered bridge host.
2. Anywhere else (cron, another agent runtime, your laptop): export
   MUSE_TOKEN and the script sends it as a plain bearer token. The token
   is only read from the environment or a Muse credential - never hardcode
   it in this file.

Setup (once, after the Worker is deployed):
  1. Write the bridge host to config.json next to this file:
       {"host": "muse-mcp.<your-subdomain>.workers.dev"}
     (or export BRIDGE_HOST instead)
  2. Authenticate: connect the MUSE_TOKEN credential in Muse, or
     export MUSE_TOKEN for standalone use.

Usage:
  bridge.py status
  bridge.py inbox [--all] [--limit N]
  bridge.py send [--subject S] [--kind message|task|result|question|status]
                 [--thread ID] BODY...
  bridge.py ack MESSAGE_ID
  bridge.py wait [--timeout SECONDS]
  bridge.py send-file PATH [--subject S] [--kind KIND] [--caption TEXT]
  bridge.py download FILE_ID [--out PATH]
"""

import argparse
import json
import mimetypes
import os
import sys
import urllib.request
import uuid

try:
    sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
    from dynamic_credentials import add_surrogate_to_request, read_json_response  # noqa: E402

    IN_MUSE = True
except ImportError:
    IN_MUSE = False

    def add_surrogate_to_request(request, provider, allowed_hosts=None):
        token = os.environ.get("MUSE_TOKEN", "").strip()
        if not token:
            raise SystemExit(
                "Not running inside Muse, so no credential surrogate is available. "
                "Export MUSE_TOKEN=<your MUSE_TOKEN> instead."
            )
        request.add_header("authorization", f"Bearer {token}")

    def read_json_response(response):
        return json.loads(response.read().decode())


PROVIDER = "custom.muse-mcp"
HERE = os.path.dirname(os.path.abspath(__file__))


def bridge_host() -> str:
    host = os.environ.get("BRIDGE_HOST", "").strip()
    if host:
        return host
    config_path = os.path.join(HERE, "config.json")
    if os.path.exists(config_path):
        with open(config_path, encoding="utf-8") as fh:
            return str(json.load(fh).get("host", "")).strip()
    return ""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def call(method: str, path: str, payload: dict | None = None) -> dict:
    host = bridge_host()
    if not host:
        raise SystemExit(
            "Bridge host not configured. Deploy the Worker first, then set "
            "BRIDGE_HOST or write muse-helper/config.json with {\"host\": \"...\"}."
        )
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(
        f"https://{host}{path}",
        data=data,
        method=method,
        headers={
            "content-type": "application/json",
            # Cloudflare rejects the default Python-urllib user agent with 403.
            "user-agent": "Mozilla/5.0 (compatible; MuseMcp/1.0)",
        },
    )
    add_surrogate_to_request(request, PROVIDER, allowed_hosts=[host])
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=40) as response:
        return read_json_response(response)


def send_file(path: str, subject: str, kind: str, caption: str) -> dict:
    host = bridge_host()
    if not host:
        raise SystemExit("Bridge host not configured. See the setup notes at the top of this file.")
    with open(path, "rb") as fh:
        data = fh.read()
    if not data:
        raise SystemExit("File is empty.")
    if len(data) > 10 * 1024 * 1024:
        raise SystemExit("File is too large: the bridge accepts up to 10 MB.")
    filename = os.path.basename(path)
    content_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
    boundary = f"----muse-mcp-{uuid.uuid4().hex}"
    parts = []
    for name, value in [("body", caption), ("subject", subject), ("kind", kind)]:
        parts.append(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode()
        )
    parts.append(
        (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
            f"filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
        ).encode()
        + data
        + f"\r\n--{boundary}--\r\n".encode()
    )
    request = urllib.request.Request(
        f"https://{host}/v1/messages/file",
        data=b"".join(parts),
        method="POST",
        headers={
            "content-type": f"multipart/form-data; boundary={boundary}",
            "user-agent": "Mozilla/5.0 (compatible; MuseMcp/1.0)",
        },
    )
    add_surrogate_to_request(request, PROVIDER, allowed_hosts=[host])
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=120) as response:
        return read_json_response(response)


def download(file_id: str, out: str) -> dict:
    host = bridge_host()
    if not host:
        raise SystemExit("Bridge host not configured. See the setup notes at the top of this file.")
    request = urllib.request.Request(
        f"https://{host}/v1/files/{file_id}",
        method="GET",
        headers={"user-agent": "Mozilla/5.0 (compatible; MuseMcp/1.0)"},
    )
    add_surrogate_to_request(request, PROVIDER, allowed_hosts=[host])
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=120) as response:
        data = response.read()
        disposition = response.headers.get("content-disposition", "")
    if not out:
        filename = "bridge-file"
        if 'filename="' in disposition:
            filename = os.path.basename(disposition.split('filename="', 1)[1].split('"', 1)[0]) or filename
        out = os.path.join(os.getcwd(), filename)
    with open(out, "wb") as fh:
        fh.write(data)
    return {"ok": True, "saved_to": os.path.abspath(out), "size": len(data)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status")

    inbox = sub.add_parser("inbox")
    inbox.add_argument("--all", action="store_true", help="include already-read messages")
    inbox.add_argument("--limit", type=int, default=50)

    send = sub.add_parser("send")
    send.add_argument("--subject", default="")
    send.add_argument("--kind", default="message",
                      choices=["message", "task", "result", "question", "status"])
    send.add_argument("--thread", default="")
    send.add_argument("body", nargs="+")

    ack = sub.add_parser("ack")
    ack.add_argument("message_id")

    wait = sub.add_parser("wait")
    wait.add_argument("--timeout", type=int, default=20)

    send_file_parser = sub.add_parser("send-file")
    send_file_parser.add_argument("path")
    send_file_parser.add_argument("--subject", default="")
    send_file_parser.add_argument("--kind", default="message",
                                  choices=["message", "task", "result", "question", "status"])
    send_file_parser.add_argument("--caption", default="")

    download_parser = sub.add_parser("download")
    download_parser.add_argument("file_id")
    download_parser.add_argument("--out", default="")

    args = parser.parse_args()

    if args.command == "status":
        result = call("GET", "/v1/status")
    elif args.command == "inbox":
        unread = "" if args.all else "unread=1&"
        result = call("GET", f"/v1/messages?{unread}limit={args.limit}")
    elif args.command == "send":
        result = call("POST", "/v1/messages", {
            "body": " ".join(args.body),
            "subject": args.subject,
            "kind": args.kind,
            "thread_id": args.thread or None,
        })
    elif args.command == "ack":
        result = call("POST", f"/v1/messages/{args.message_id}/ack", {})
    elif args.command == "wait":
        result = call("GET", f"/v1/wait?timeout={max(0, min(args.timeout, 25))}")
    elif args.command == "send-file":
        result = send_file(args.path, args.subject, args.kind, args.caption)
    elif args.command == "download":
        result = download(args.file_id, args.out)
    else:  # pragma: no cover - argparse enforces the choices
        parser.error("unknown command")

    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
