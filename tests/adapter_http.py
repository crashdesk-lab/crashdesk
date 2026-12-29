"""Bridge urllib to the local Worker when the test runner cannot listen on TCP."""
import io
import json
from pathlib import Path
import runpy
import sys
import time
import urllib.error
import urllib.request


def urlopen(request, timeout):
    outgoing = folder / "request.tmp"
    outgoing.write_text(json.dumps({
        "url": request.full_url,
        "method": request.get_method(),
        "headers": dict(request.header_items()),
        "body": request.data.decode() if request.data is not None else None,
    }), encoding="utf-8")
    outgoing.replace(folder / "request")
    reply = folder / "reply"
    deadline = time.monotonic() + timeout
    while not reply.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError("Local Worker did not reply")
        time.sleep(0.002)
    status, body = json.loads(reply.read_text(encoding="utf-8"))
    reply.unlink()
    response = io.BytesIO(body.encode())
    if status >= 400:
        raise urllib.error.HTTPError(request.full_url, status, "Worker error", {}, response)
    response.status = status
    return response


if __name__ == "__main__":
    folder = Path(sys.argv[1])
    sys.argv = sys.argv[2:]
    urllib.request.urlopen = urlopen
    runpy.run_path(sys.argv[0], run_name="__main__")
