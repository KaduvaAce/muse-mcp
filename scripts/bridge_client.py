#!/usr/bin/env python3
"""Plain REST client for the bridge, for testing from any machine.

  export MUSE_MCP_URL=https://muse-mcp.<subdomain>.workers.dev
  export MUSE_MCP_TOKEN=<MCP_TOKEN or MUSE_TOKEN>
  python3 scripts/bridge_client.py status
  python3 scripts/bridge_client.py send "hello from the terminal"
  python3 scripts/bridge_client.py inbox
"""

import json
import os
import sys
import urllib.request


def call(method: str, path: str, payload: dict | None = None) -> dict:
    base = os.environ.get("MUSE_MCP_URL", "").rstrip("/")
    token = os.environ.get("MUSE_MCP_TOKEN", "")
    if not base or not token:
        raise SystemExit("Set MUSE_MCP_URL and MUSE_MCP_TOKEN first.")
    request = urllib.request.Request(
        base + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        method=method,
        headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=40) as response:
        return json.loads(response.read().decode())


def main() -> int:
    command = sys.argv[1] if len(sys.argv) > 1 else "status"
    if command == "status":
        result = call("GET", "/v1/status")
    elif command == "inbox":
        result = call("GET", "/v1/messages?unread=1")
    elif command == "send":
        result = call("POST", "/v1/messages", {"body": " ".join(sys.argv[2:])})
    elif command == "ack":
        result = call("POST", f"/v1/messages/{sys.argv[2]}/ack", {})
    else:
        raise SystemExit(__doc__)
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
