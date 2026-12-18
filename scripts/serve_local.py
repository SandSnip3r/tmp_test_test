#!/usr/bin/env python3
"""Serve the mobile GitHub Pages UI locally in Mock Sandbox mode."""

from __future__ import annotations

import argparse
import functools
import http.server
import socketserver
from pathlib import Path

DOCS_DIR = Path(__file__).resolve().parent.parent / "docs"


def main() -> int:
    parser = argparse.ArgumentParser(description="Run local sandbox server for the Nomic web UI.")
    parser.add_argument("--port", type=int, default=8000, help="Port to serve on (default: 8000)")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1; use 0.0.0.0 to test from your phone on LAN)")
    args = parser.parse_args()

    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(DOCS_DIR))
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer((args.host, args.port), handler) as httpd:
        print(f"🎲 Nomic Local Sandbox running at http://{args.host}:{args.port}/?mock=1")
        print("   (Press Ctrl+C to stop)")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
