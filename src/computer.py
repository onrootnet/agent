# Runs on the spare under its login account. The entire request arrives on stdin.
import base64
import json
import os
import signal
import subprocess
import sys
import tempfile

request = json.load(sys.stdin)
home = os.path.expanduser("~")
os.chdir(os.path.expanduser(request.get("cwd", home)))
venv = os.path.join(home, ".local/share/rootnet/computer")
os.environ["VIRTUAL_ENV"] = venv
os.environ["PATH"] = ":".join([venv + "/bin", home + "/.local/bin", "/opt/homebrew/bin",
                               "/usr/local/bin", os.environ["PATH"]])


def output(file):
    file.seek(0)
    data = file.read(32769)
    return data[:32768].decode("utf-8", "replace"), len(data) > 32768


def execute():
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(["/bin/zsh", "-c", request["command"]], start_new_session=True,
                                stdin=subprocess.DEVNULL, stdout=out, stderr=err)
        timed_out = False
        try:
            proc.wait(timeout=request.get("timeout", 120))
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
        stdout, out_cut = output(out)
        stderr, err_cut = output(err)
        return dict(stdout=stdout, stderr=stderr, exitCode=proc.returncode,
                    timedOut=timed_out, truncated=out_cut or err_cut)


result = execute()
if request.get("image"):
    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "preview.jpg")
        try:
            subprocess.run(["/usr/bin/sips", "-Z", "1800", "-s", "format", "jpeg",
                            "-s", "formatOptions", "85", os.path.abspath(os.path.expanduser(request["image"])),
                            "--out", path], capture_output=True, check=True, timeout=15)
            with open(path, "rb") as image:
                result["jpeg"] = base64.b64encode(image.read()).decode()
        except (OSError, subprocess.SubprocessError):
            result["imageError"] = "cannot read image; check its path and format"
print(json.dumps(result))
