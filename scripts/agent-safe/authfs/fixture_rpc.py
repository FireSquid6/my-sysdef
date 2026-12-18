"""Private fixture controller; no control descriptor or reply is passed into a guest."""
import hashlib
import json
import subprocess

from store import MAX_BYTES


class Control:
    def __init__(self, process, client="pi", provider="anthropic", auth_type="oauth"):
        self.process = process
        self.sequence = 0
        self.violation = False
        ready = self.read_record()
        assert ready == {"type": "ready", "schema": 2, "client": client, "provider": provider,
                         "authType": auth_type, "receiptBound": True, "inferenceBound": True}, "Unsupported fixture helper"

    def read_record(self):
        while True:
            raw = self.process.stdout.readline(MAX_BYTES + 2)
            assert raw.endswith(b"\n") and len(raw) <= MAX_BYTES + 1, "Control channel failed"
            if raw == b"AUTHFS_VIOLATION\n":
                self.violation = True
                continue
            return json.loads(raw)

    def call(self, operation, arguments):
        self.sequence += 1
        request = {"id": self.sequence, "op": operation, "args": arguments}
        self.process.stdin.write(json.dumps(request).encode() + b"\n")
        self.process.stdin.flush()
        reply = self.read_record()
        assert reply["id"] == self.sequence, "Control reply mismatch"
        if not reply["ok"]:
            raise PermissionError("Fixture control request refused")
        return reply["result"]

    def authorize(self, old_refresh, receipt, scope=None):
        args = {"oldRefreshSha256": hashlib.sha256(old_refresh.encode()).hexdigest()}
        if scope is not None:
            args["requestedScope"] = scope
        nonce = self.call("beginRefresh", args)
        self.call("commitReceipt", {"nonce": nonce, "tokens": receipt})
        return nonce


def normalize(bun, script, client, provider, previous, response, scopes):
    child = subprocess.run([bun, "--no-env-file", "--config=/dev/null", script], input=json.dumps({"client": client, "provider": provider,
        "previous": previous, "response": response, "scopes": scopes}).encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"})
    assert child.returncode == 0, "Trusted fixture normalization failed"
    return json.loads(child.stdout)
