#!/usr/bin/env python3
"""Runs a command in a terminal and types at it, because a question is only asked there.

    type-keys.py EARLY QUESTION ANSWER command...

EARLY is typed at the first output, so before QUESTION is there. ANSWER is typed at the moment QUESTION shows up. Prints
what the command printed and ends with its exit code. PowerShell on Windows writes a question to the console and not into
the output, so there ANSWER is typed whenever nothing else is said for three seconds.
"""
import os, queue, subprocess, sys, threading, time


def unix(command):
    import pty

    pid, master = pty.fork()
    if pid == 0:
        os.execvp(command[0], command)

    def read():
        try:
            return os.read(master, 65536)
        except OSError:  # Linux says so when the command is gone
            return b""

    return read, lambda text: os.write(master, text.encode() + b"\r"), lambda: os.WEXITSTATUS(os.waitpid(pid, 0)[1])


def windows(command):
    """The command gets a console of its own for the keys. Its output comes through a pipe."""
    import ctypes, msvcrt
    from ctypes import wintypes

    class Key(ctypes.Structure):
        _fields_ = [("type", wintypes.WORD), ("down", wintypes.BOOL), ("repeat", wintypes.WORD), ("code", wintypes.WORD),
                    ("scan", wintypes.WORD), ("char", wintypes.WCHAR), ("state", wintypes.DWORD)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.FreeConsole()
    if not kernel.AllocConsole():
        raise ctypes.WinError(ctypes.get_last_error())
    console = os.open("CONIN$", os.O_RDWR)
    process = subprocess.Popen(command, stdin=console, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def write(text):
        keys = [Key(1, down, 1, 13 if c == "\r" else ord(c.upper()), 0, c, 0) for c in text + "\r" for down in (True, False)]
        if not kernel.WriteConsoleInputW(wintypes.HANDLE(msvcrt.get_osfhandle(console)), (Key * len(keys))(*keys), len(keys),
                                         ctypes.byref(wintypes.DWORD())):
            raise ctypes.WinError(ctypes.get_last_error())

    return lambda: os.read(process.stdout.fileno(), 65536), write, process.wait


def main(early, question, answer, *command):
    read, write, wait = (windows if os.name == "nt" else unix)(command)
    chunks = queue.Queue()

    def pump():
        chunk = b" "
        while chunk:
            chunk = read()
            chunks.put(chunk)

    threading.Thread(target=pump, daemon=True).start()
    seen, asked, end, said = b"", False, time.time() + 120, time.time()
    while time.time() < end:
        try:
            chunk = chunks.get(timeout=0.2)
        except queue.Empty:
            if os.name == "nt" and time.time() - said > 3:
                write(answer)
                said = time.time()
            continue
        if not chunk:
            break
        if not seen:
            write(early)
        seen, said = seen + chunk, time.time()
        if question.encode() in seen and not asked:
            write(answer)
            asked = True
    sys.stdout.buffer.write(seen.replace(b"\r\n", b"\n"))
    sys.stdout.flush()
    return wait() if time.time() < end else 124


sys.exit(main(*sys.argv[1:]))
