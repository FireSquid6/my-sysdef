"""Fixed offline FIFO peer; proves framing volume, not Git object validity."""
import base64
import json
import os
import sys

reader = os.fdopen(3, "rb")
for count, line in enumerate(reader, 1):
    request = json.loads(line)
    print("request " + str(count), flush=True)
    if request.get("argv", [None])[0] == "issue":
        print("held", flush=True)
        continue
    if request["kind"] == "git-fetch":
        response = {"commit": "a" * 40, "pack": base64.b64encode(b"A" * (6 * 1024 ** 2)).decode("ascii")}
    elif request["kind"] == "git-push":
        response = {"ok": True}
    else:
        response = {"stdout": "FIFO fixture", "exitCode": 0}
    payload = memoryview((json.dumps(response) + "\n").encode("utf-8"))
    while payload:
        written = os.write(4, payload[:65536])
        payload = payload[written:]
print("eof", flush=True)
sys.exit(0)
