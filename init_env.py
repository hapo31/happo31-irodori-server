"""Create the local credentials once. Never print or overwrite a key."""
import os
import secrets
from pathlib import Path

template = Path(".env.example").read_text()
placeholder = "IRODORI_API_KEY=\n"
if template.count(placeholder) != 1:
    raise SystemExit("Expected one empty IRODORI_API_KEY in .env.example")
try:
    fd = os.open(".env", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
except FileExistsError:
    raise SystemExit("Keeping existing .env unchanged.") from None

with os.fdopen(fd, "w") as env:
    env.write(template.replace(placeholder, f"IRODORI_API_KEY={secrets.token_hex(32)}\n"))
