#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
import getpass, json, os, pathlib, stat, sys, urllib.request
def main():
    if not sys.stdin.isatty() or not sys.stdout.isatty() or os.geteuid() != 0:
        sys.exit("Local administrator terminal required")
    origin = os.environ["HELIOSTAT_PUBLIC_ORIGIN"]
    path = pathlib.Path(os.environ["HELIOSTAT_BOOTSTRAP_FILE"])
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid or st.st_mode & 0o077:
        sys.exit("Unsafe bootstrap file permissions")
    name = input("First administrator username: ").strip()
    password = getpass.getpass("New password (12–128 characters): ")
    if not 12 <= len(password) <= 128 or getpass.getpass("Repeat password: ") != password:
        sys.exit("Invalid password or mismatch")
    if input("Create first administrator? Type YES: ") != "YES":
        sys.exit("Cancelled")
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args): return None
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    data = json.dumps(dict(username=name,password=password,code=path.read_text().strip())).encode()
    req = urllib.request.Request("http://127.0.0.1:8787/auth/bootstrap", data=data,
        headers={"Origin":origin,"Content-Type":"application/json"})
    try:
        with op.open(req,timeout=12) as response:
            if json.load(response).get("role") != "admin": sys.exit("Not initialized")
    except (OSError, ValueError): sys.exit("Initialization rejected or unavailable")
    print("Administrator initialized.")
if __name__ == "__main__": main()
