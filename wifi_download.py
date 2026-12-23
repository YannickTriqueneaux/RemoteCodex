"""Share Tower2's Wi-Fi listener with the APK download and the Codex TLS gateway."""

import argparse
import http.client
import http.server
import importlib.util
import json
from pathlib import Path
import re
import select
import shutil
import socket
import threading
from urllib.parse import urlsplit


BOOKS = {"zelie": ("Z", "03"), "basile": ("B", "01|03|13"), "moka": ("M", "06|09|10|13")}
LIBRARY = {"index.html": "text/html; charset=utf-8", "videos/village.jpg": "image/jpeg",
           "videos/basile.jpg": "image/jpeg", "videos/moka.jpg": "image/jpeg"}
SITE_PREFIX = "/destiny-lore/"
SITE_TYPES = {
    "index.html": "text/html; charset=utf-8",
    "style.css": "text/css; charset=utf-8",
    "app.js": "text/javascript; charset=utf-8",
    "lore-data.js": "text/javascript; charset=utf-8",
    "lore-images.js": "text/javascript; charset=utf-8",
    "lore-bios.js": "text/javascript; charset=utf-8",
}
IMAGE_TYPES = {"jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "webp": "image/webp"}


def file_handler(video_module, root, nonce, legacy, apk, tls_port, destiny_lore=None, grimgar_port=None):
    spec = importlib.util.spec_from_file_location("tower2_video", video_module)
    videos = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(videos)

    class Handler(videos.handler(root, nonce, legacy)):
        def serve(self, body):
            path = urlsplit(self.path).path
            if path == "/health":
                data = json.dumps({
                    "service": "tower2-video", "nonce": nonce,
                    "codex_lan": True, "tls_port": tls_port,
                    **{name: (root.parent / name / "index.html").is_file() for name in BOOKS},
                    "histoires": (root.parent / "histoires" / "index.html").is_file(),
                    "voyages": (root.parent / "voyages").is_dir(),
                    "destiny_lore": destiny_lore is not None,
                    "grimgar_port": grimgar_port,
                }).encode()
                return self.reply(data, "application/json", body)
            if grimgar_port is not None:
                if path == "/grimgar":
                    self.send_response(302)
                    self.send_header("Location", "/grimgar/")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if path.startswith("/grimgar/"):
                    return self.serve_grimgar(path, body)
            slug, slash, relative = path[1:].partition("/")
            if slug == "voyages":
                number, separator, name = relative.partition("/")
                if not re.fullmatch(r"0[1-9]|1[0-9]|20", number):
                    return self.send_error(404)
                slug = f"voyages/{number}"
                if separator:
                    return self.serve_voyage(slug, name or "index.html", body)
            if slug == "histoires" and slash:
                name = relative or "index.html"
                return self.serve_asset(slug, name, LIBRARY.get(name), body)
            if slug in BOOKS and slash:
                return self.serve_book(slug, relative, body)
            if slug in BOOKS or slug == "histoires" or slug.startswith("voyages/"):
                self.send_response(302)
                self.send_header("Location", f"/{slug}/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if destiny_lore is not None and path == SITE_PREFIX[:-1]:
                self.send_response(302)
                self.send_header("Location", SITE_PREFIX)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if destiny_lore is not None and path.startswith(SITE_PREFIX):
                return self.serve_destiny_lore(path[len(SITE_PREFIX):], body)
            if path != "/codex-remote.apk":
                return super().serve(body)
            try:
                data = apk.read_bytes()
            except FileNotFoundError:
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.android.package-archive")
            self.send_header("Content-Disposition", 'attachment; filename="codex-remote.apk"')
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            if body:
                self.wfile.write(data)

        def serve_grimgar(self, path, body):
            upstream = http.client.HTTPConnection("127.0.0.1", grimgar_port, timeout=8)
            try:
                try:
                    upstream.request("GET" if body else "HEAD", path)
                    response = upstream.getresponse()
                except (OSError, http.client.HTTPException):
                    return self.send_error(502, "Grimgar est arrêté sur le PC")
                with response:
                    self.send_response(response.status, response.reason)
                    for field in ("Content-Type", "Content-Length", "Content-Disposition",
                                  "Cache-Control", "Content-Security-Policy",
                                  "X-Content-Type-Options", "Referrer-Policy"):
                        value = response.getheader(field)
                        if value is not None:
                            self.send_header(field, value)
                    self.end_headers()
                    if body:
                        try:
                            shutil.copyfileobj(response, self.wfile, length=65536)
                        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                            pass
            finally:
                upstream.close()

        def serve_book(self, slug, name, body):
            prefix, cards = BOOKS[slug]
            name = name or "index.html"
            mime = {"index.html": "text/html; charset=utf-8", "livre.js": "text/javascript; charset=utf-8"}.get(name)
            if re.fullmatch(rf"videos/{prefix}(?:00|\d\d-P\d\d|(?:{cards})-C[12])\.jpg", name):
                mime = "image/jpeg"
            if re.fullmatch(rf"audio/{prefix}(?:00|\d\d-(?:P\d\d|Q))\.mp3", name):
                mime = "audio/mpeg"
            return self.serve_asset(slug, name, mime, body)

        def serve_voyage(self, slug, name, body):
            # Accept only known formats AND entries in the current book's publication list.
            mime = {"index.html": "text/html; charset=utf-8", "livre.js": "text/javascript; charset=utf-8"}.get(name)
            if re.fullmatch(r"videos/[A-Z](?:00|[0-9]{2}-(?:P[0-9]{2}|C[12]))\.jpg", name):
                mime = "image/jpeg"
            if re.fullmatch(r"audio/[A-Z](?:00|[0-9]{2}-(?:P[0-9]{2}|Q))\.mp3", name):
                mime = "audio/mpeg"
            if not mime:
                return self.send_error(404)
            listing = root.parent / slug / "public.json"
            try:
                if listing.resolve() != root.parent.resolve() / slug / "public.json":
                    return self.send_error(404)
                files = json.loads(listing.read_text(encoding="utf-8"))
            except (OSError, ValueError, RuntimeError):
                return self.send_error(404)
            if not isinstance(files, list) or name not in files:
                return self.send_error(404)
            return self.serve_asset(slug, name, mime, body)

        def serve_asset(self, slug, name, mime, body):
            if not mime:
                return self.send_error(404)
            book = root.parent / slug
            asset = book / name
            if asset.resolve() != root.parent.resolve() / slug / name or not asset.is_file():
                return self.send_error(404)
            with asset.open("rb") as stream:
                stat = asset.stat()
                size = stat.st_size
                etag = f'"{stat.st_mtime_ns:x}-{size:x}"'
                if self.headers.get("If-None-Match") == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                start, end = 0, size - 1
                partial = self.headers.get("Range")
                if partial:
                    span = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", partial)
                    if not span or not any(span.groups()):
                        return self.unsatisfied(size)
                    first, last = span.groups()
                    if first:
                        start = int(first)
                        if last:
                            end = min(end, int(last))
                    else:
                        start = max(0, size - int(last))
                    if start > end:
                        return self.unsatisfied(size)
                self.send_response(206 if partial else 200)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(end - start + 1))
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Accept-Ranges", "bytes")
                if partial:
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
                self.end_headers()
                if body:
                    stream.seek(start)
                    try:
                        self.wfile.write(stream.read(end - start + 1))
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        pass

        def serve_destiny_lore(self, name, body):
            name = name or "index.html"
            content_type = SITE_TYPES.get(name)
            if content_type is None:
                image = re.fullmatch(r"media/[0-9a-f]{16}\.(jpg|jpeg|png|webp)", name)
                if image is None:
                    return self.send_error(404)
                content_type = IMAGE_TYPES[image[1]]
            asset = (destiny_lore / name).resolve()
            if not asset.is_relative_to(destiny_lore) or not asset.is_file():
                return self.send_error(404)
            return self.reply(asset.read_bytes(), content_type, body)

    return Handler


class WifiServer(http.server.ThreadingHTTPServer):
    def __init__(self, address, handler, backend):
        self.backend = backend
        super().__init__(address, handler)

    def process_request_thread(self, request, client_address):
        try:
            request.settimeout(5)
            first = request.recv(1, socket.MSG_PEEK)
        except OSError:
            self.shutdown_request(request)
            return
        request.settimeout(30)
        if first != b"\x16":
            return super().process_request_thread(request, client_address)
        try:
            with socket.create_connection(self.backend, timeout=5) as upstream:
                upstream.settimeout(30)
                self.forward_tls(request, upstream)
        except OSError:
            pass
        finally:
            self.shutdown_request(request)

    @staticmethod
    def forward_tls(client, upstream):
        peers = {client: upstream, upstream: client}
        while peers:
            ready, _, _ = select.select(peers, [], [], 90)
            if not ready:
                return
            for source in ready:
                data = source.recv(65536)
                target = peers[source]
                if data:
                    target.sendall(data)
                else:
                    del peers[source]
                    target.shutdown(socket.SHUT_WR)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--video-module", type=Path, required=True)
    parser.add_argument("--nonce", required=True)
    parser.add_argument("--legacy-video")
    parser.add_argument("--shutdown-file", type=Path, required=True)
    parser.add_argument("--apk", type=Path, required=True)
    parser.add_argument("--tls-port", type=int, required=True)
    parser.add_argument("--destiny-lore", type=Path)
    parser.add_argument("--grimgar-port", type=int)
    args = parser.parse_args()
    destiny_lore = args.destiny_lore.resolve() if args.destiny_lore else None
    if destiny_lore and not (destiny_lore / "index.html").is_file():
        parser.error("--destiny-lore must contain index.html")
    handler = file_handler(
        args.video_module, args.root, args.nonce, args.legacy_video, args.apk, args.tls_port, destiny_lore, args.grimgar_port,
    )
    with WifiServer((args.address, 8765), handler, (args.address, args.tls_port)) as server:
        def stop_on_signal():
            while not args.shutdown_file.exists():
                threading.Event().wait(0.25)
            server.shutdown()

        threading.Thread(target=stop_on_signal, daemon=True).start()
        server.serve_forever()


if __name__ == "__main__":
    main()
