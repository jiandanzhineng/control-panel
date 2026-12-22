"""Operate the game review socket over existing SSH authorization (Python 3.10+)."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys


CONFIG = Path.home() / ".config" / "game-review" / "ssh.json"
REMOTE = ("curl -q --silent --show-error --max-time 155 --noproxy '*' "
          "--unix-socket /run/game-platform/review.sock "
          "-H 'Content-Type: application/json' --data-binary @- http://localhost/review")


def rpc(request):
    settings = json.loads(CONFIG.read_text(encoding="utf-8-sig"))
    target = settings["target"]
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*", target):
        raise ValueError("invalid SSH target")
    key = Path(settings["identityFile"]).expanduser().resolve(strict=True)
    cmd = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
           "-o", "ConnectTimeout=8", "-o", "ClearAllForwardings=yes",
           "-o", "ForwardAgent=no", "-o", "IdentitiesOnly=yes", "-i", str(key), target, REMOTE]
    # All variable fields go over stdin, never into a shell or the SSH command.
    result = subprocess.run(cmd, input=json.dumps(request).encode(), stdout=subprocess.PIPE,
                            timeout=175, check=True)
    data = json.loads(result.stdout)
    if isinstance(data, dict) and "error" in data:
        raise ValueError(data["error"]["message"])
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("pending", "releases", "inspect", "source", "stage",
                   "publish", "changes_requested", "rejected"):
        p = commands.add_parser(action, allow_abbrev=False)
        if action not in ("pending", "releases", "stage"):
            p.add_argument("id")
        if action == "stage":
            p.add_argument("zip", type=Path)
            mode = p.add_mutually_exclusive_group()
            mode.add_argument("--new-official", dest="newOfficial", action="store_true",
                              default=argparse.SUPPRESS,
                              help="first release of an entirely unused official game ID")
            mode.add_argument("--community-update", dest="communityUpdate", action="store_true",
                              default=argparse.SUPPRESS,
                              help="update an existing community game for its current owner")
        if action == "source":
            p.add_argument("--out", type=Path, required=True)
        if action in ("changes_requested", "rejected"):
            p.add_argument("--note", required=True)
        if action in ("publish", "changes_requested", "rejected"):
            p.add_argument("--revision", required=True)
        if action not in ("pending", "releases", "inspect", "source"):
            p.add_argument("--game", dest="gameId", required=True)
            p.add_argument("--version", required=True)
            p.add_argument("--apply", action="store_true", required=True)
        if action not in ("pending", "releases", "inspect"):
            p.add_argument("--sha256", type=str.lower, required=True)
    args = parser.parse_args()
    body = vars(args).copy()
    if "id" in body and not re.fullmatch("sub_[0-9a-f]{32}", args.id):
        parser.error("expected an exact submission ID")
    if "sha256" in body and not re.fullmatch("[0-9a-f]{64}", args.sha256):
        parser.error("expected a full source SHA-256")
    if "revision" in body and not re.fullmatch("[0-9a-f]{64}", args.revision):
        parser.error("expected the reviewed revision")
    if args.action == "stage":
        path = body.pop("zip")
        if not path.is_file() or not 0 < path.stat().st_size <= 20 * 1024**2:
            parser.error("expected a ZIP of at most 20 MiB")
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != args.sha256:
            parser.error("wrong local source digest")
        body["archive"] = base64.b64encode(raw).decode("ascii")
    dest = body.pop("out", None)
    data = rpc(body)
    if dest is not None:
        raw = base64.b64decode(data["archive"], validate=True)
        if hashlib.sha256(raw).hexdigest() != args.sha256:
            raise ValueError("download digest mismatch")
        with dest.open("xb") as output:
            output.write(raw)
        data = {"id": args.id, "sha256": args.sha256, "file": str(dest)}
    print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(f"Review request failed: {exc}. Check status before retrying a write.")
