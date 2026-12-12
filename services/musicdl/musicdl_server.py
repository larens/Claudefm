import json
import os
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from musicdl import musicdl as musicdl_package


DEFAULT_SOURCES = [
    "MiguMusicClient",
    "KuwoMusicClient",
]

_client = None
_client_lock = threading.Lock()


def _configured_sources():
    raw = os.environ.get("MUSICDL_SOURCES", "").strip()
    if not raw:
        return DEFAULT_SOURCES
    return [
        item.strip()
        for item in raw.split(",")
        if item.strip() and item.strip() in DEFAULT_SOURCES
    ] or DEFAULT_SOURCES


def _search_size():
    try:
        return max(1, min(20, int(os.environ.get("MUSICDL_SEARCH_SIZE", "10"))))
    except (TypeError, ValueError):
        return 10


def _client_for_sources(sources):
    global _client
    requested = [source for source in sources if source in DEFAULT_SOURCES]
    if not requested:
        requested = DEFAULT_SOURCES
    with _client_lock:
        if _client is None:
            config = {
                source: {
                    "search_size_per_source": _search_size(),
                    "disable_print": True,
                }
                for source in requested
            }
            _client = musicdl_package.MusicClient(
                music_sources=requested,
                init_music_clients_cfg=config,
                clients_threadings={source: 1 for source in requested},
            )
        return _client


def _song_info_to_dict(item):
    if isinstance(item, dict):
        source = item
    elif hasattr(item, "__dict__"):
        source = vars(item)
    else:
        return {}
    download_url = source.get("download_url", "")
    if not isinstance(download_url, str):
        download_url = str(download_url or "")
    return {
        "song_name": source.get("song_name") or "",
        "singers": source.get("singers") or "",
        "album": source.get("album") or "",
        "source": source.get("source") or "",
        "root_source": source.get("root_source") or "",
        "identifier": source.get("identifier") or "",
        "duration_s": source.get("duration_s") or 0,
        "cover_url": source.get("cover_url") or "",
        "streamUrl": download_url,
        "ext": source.get("ext") or "",
        "file_size_bytes": source.get("file_size_bytes") or 0,
    }


def search_tracks(keyword):
    keyword = str(keyword or "").strip()
    if not keyword:
        return {"ok": False, "error": "missing keyword", "results": []}
    try:
        results = _client_for_sources(_configured_sources()).search(keyword=keyword)
        songs = []
        for source_results in results.values():
            for item in source_results or []:
                song = _song_info_to_dict(item)
                if song.get("song_name") and song.get("singers") and song.get("streamUrl"):
                    songs.append(song)
        return {"ok": True, "results": songs}
    except Exception as error:
        return {"ok": False, "error": str(error), "results": []}


class Handler(BaseHTTPRequestHandler):
    def _send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._send_json({"ok": True, "service": "musicdl", "port": int(os.environ.get("MUSICDL_PORT", "3001"))})
            return
        if parsed.path == "/audio/proxy":
            self._proxy_audio(parsed)
            return
        if parsed.path != "/search":
            self._send_json({"ok": False, "error": "not found"}, 404)
            return
        keyword = (parse_qs(parsed.query).get("keyword") or [""])[0]
        self._send_json(search_tracks(keyword))

    def _proxy_audio(self, parsed):
        target = (parse_qs(parsed.query).get("url") or [""])[0]
        if not target.startswith(("http://", "https://")):
            self._send_json({"ok": False, "error": "invalid audio url"}, 400)
            return
        request_headers = {"User-Agent": "ClaudefmMusicDL/1.0"}
        range_header = self.headers.get("Range")
        if range_header:
            request_headers["Range"] = range_header
        try:
            request = urllib.request.Request(target, headers=request_headers)
            upstream = urllib.request.urlopen(request, timeout=30)
            status = upstream.status
            if status not in (200, 206):
                self._send_json({"ok": False, "error": "audio unavailable"}, status)
                return
            self.send_response(status)
            for name in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"):
                value = upstream.headers.get(name)
                if value:
                    self.send_header(name, value)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            while True:
                chunk = upstream.read(128 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except Exception as error:
            if not self.headers_sent:
                self._send_json({"ok": False, "error": str(error)}, 502)


if __name__ == "__main__":
    port = int(os.environ.get("MUSICDL_PORT", "3001"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"[MusicDL] listening on http://localhost:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
