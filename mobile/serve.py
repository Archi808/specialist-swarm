#!/usr/bin/env python3
"""Dev server for the mobile app.

Serves mobile/ at /, the repo's fixtures/ at /fixtures/, and proxies /api/* (SSE included)
to the Bun backend. Run: python3 mobile/serve.py  [--port 5173] [--backend http://127.0.0.1:8787]
"""
import argparse, http.client, os, urllib.parse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ap = argparse.ArgumentParser()
ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 5173)))
ap.add_argument("--backend", default=os.environ.get("BACKEND", "http://127.0.0.1:8787"))
args = ap.parse_args()
BACKEND = urllib.parse.urlparse(args.backend)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=HERE, **kw)

    def translate_path(self, path):
        p = urllib.parse.urlparse(path).path
        if p.startswith("/fixtures/") and p.endswith(".jsonl") and ".." not in p:
            return os.path.join(ROOT, "fixtures", os.path.basename(p))
        return super().translate_path(path)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        self.proxy() if self.path.startswith("/api/") else super().do_GET()

    def do_POST(self):
        self.proxy() if self.path.startswith("/api/") else self.send_error(405)

    def proxy(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)) or None
        headers = {k: v for k, v in self.headers.items() if k.lower() in ("content-type", "accept", "last-event-id")}
        try:
            conn = http.client.HTTPConnection(BACKEND.hostname, BACKEND.port or 80, timeout=300)
            conn.request(self.command, self.path, body=body, headers=headers)
            resp = conn.getresponse()
        except OSError:
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":"Backend not reachable"}')
            return
        self.send_response(resp.status)
        for k, v in resp.getheaders():
            if k.lower() in ("content-type", "content-disposition"):
                self.send_header(k, v)
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            while chunk := resp.read1(65536):
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            conn.close()
        self.close_connection = True


if __name__ == "__main__":
    print(f"Mobile app on http://127.0.0.1:{args.port}  (API -> {args.backend})")
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
