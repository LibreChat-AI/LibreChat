#!/usr/bin/env python3
"""Runs a command in a terminal and types at it, because a question is only asked there.

    type-keys.py EARLY QUESTION ANSWER command...

EARLY is typed at the first output, so before QUESTION is there. ANSWER is typed at the moment QUESTION shows up. Prints
what the command printed and ends with its exit code.
"""
import os, pty, queue, sys, threading, time


def unix(command):
    pid, master = pty.fork()
    if pid == 0:
        os.execvp(command[0], command)

    def read():
        try:
            return os.read(master, 65536)
        except OSError:  # Linux says so when the command is gone
            return b""

    return read, lambda text: os.write(master, text.encode() + b"\r"), lambda: os.WEXITSTATUS(os.waitpid(pid, 0)[1])


def main(early, question, answer, *command):
    read, write, wait = unix(command)
    chunks = queue.Queue()

    def pump():
        chunk = b" "
        while chunk:
            chunk = read()
            chunks.put(chunk)

    threading.Thread(target=pump, daemon=True).start()
    seen, asked, end = b"", False, time.time() + 120
    while time.time() < end:
        try:
            chunk = chunks.get(timeout=0.2)
        except queue.Empty:
            continue
        if not chunk:
            break
        if not seen:
            write(early)
        seen += chunk
        if question.encode() in seen and not asked:
            write(answer)
            asked = True
    sys.stdout.buffer.write(seen.replace(b"\r\n", b"\n"))
    sys.stdout.flush()
    return wait() if time.time() < end else 124


sys.exit(main(*sys.argv[1:]))
