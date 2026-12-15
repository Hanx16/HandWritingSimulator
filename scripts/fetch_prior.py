"""Install optional MakeMeAHanzi graphics and its upstream notices using Git."""
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory

REV = "bddc96d41bef78427ed0e034e9f7e31d71fd1b92"
SOURCE = "https://github.com/skishore/makemeahanzi.git"
DEST = Path(__file__).resolve().parents[1] / "experiments/priors/makemeahanzi"


def install(repo):
    def git(*args):
        return run(["git", "-C", repo, *args], check=True, stdout=-1).stdout

    files = git("ls-tree", "-r", "--name-only", REV, "--", "COPYING", "APL", "graphics.txt").decode().splitlines()
    if "graphics.txt" not in files or "APL/english/ARPHICPL.TXT" not in files:
        raise RuntimeError("Missing prior or license")
    for name in files:
        dst = DEST / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(git("show", REV + ":" + name))
    print("Installed MakeMeAHanzi graphics under the Arphic Public License:", DEST)


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        run(["git", "init", "-q", tmp], check=True)
        run(["git", "-C", tmp, "fetch", "--depth=1", SOURCE, REV], check=True)
        install(tmp)
