#!/usr/bin/env python3
"""The new look of install.sh in a real pseudo terminal. test-unix.sh prepares the state and calls one case:

    test-terminal.py CASE command...

Only the Python standard library. A case prints what is wrong and ends with 1.
"""
import fcntl, os, pty, re, select, signal, struct, sys, termios, time

UP, DOWN, ENTER, CTRL_C = "\x1b[A", "\x1b[B", "\r", "\x03"
INSTALL = os.environ["STUB_INSTALL"]
PLAIN = {"TERM": "xterm", "LC_ALL": "C.UTF-8", "CI": "", "NO_COLOR": "", "SSH_CONNECTION": "x", "BASH_ENV": ""}


class Terminal:
    """Runs a command and keeps what the screen shows, line by line. Knows only the codes that install.sh uses."""

    def __init__(self, command, cols=80, rows=24, controlling=True, **env):
        self.lines, self.row, self.col, self.cols, self.hidden, self.raw = [""], 0, 0, cols, False, ""
        self.frames, self.code, self.rest = [], None, b""
        self.master, self.slave = pty.openpty()
        self.resize(cols, rows)
        self.before = self.mode()
        self.status, report = os.pipe()
        hold, self.hold = os.pipe()
        self.pid = os.fork()
        if self.pid == 0:
            os.setsid()
            if controlling:
                fcntl.ioctl(self.slave, termios.TIOCSCTTY, 0)
            elif os.fork():
                # The first process of a session must not be the shell: bash, which is sh on macOS, would take the terminal.
                os.closerange(3, 64)
                os.wait()
                os._exit(0)
            for stream in (0, 1, 2):
                os.dup2(self.slave, stream)
            kept = [fcntl.fcntl(pipe, fcntl.F_DUPFD_CLOEXEC, 100) for pipe in (hold, report)]
            os.closerange(3, 64)
            os.dup2(kept[0], 8)
            os.dup2(kept[1], 9)
            # The shell of the user stays there after the command, until end() has looked at everything. macOS takes the
            # terminal away when it ends. After a kill the command needs a moment to give the terminal back.
            shell = ["sh", "-c", 'trap : INT; "$@" 8<&- 9>&-; rc=$?; [ $rc != 137 ] || sleep 3; echo $rc >&9; read -r _ <&8', "sh"]
            os.execvpe("sh", shell + command, {**os.environ, **PLAIN, **env})
        os.close(report)
        os.close(hold)

    def mode(self):
        mode = termios.tcgetattr(self.slave)
        # macOS notes here that typed keys wait to be read again. That is no setting.
        mode[3] &= ~(0x20000000 if sys.platform == "darwin" else 0)
        return mode

    def resize(self, cols, rows):
        self.cols = cols
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def draw(self, text):
        for code, args, kind, char in re.findall(r"(\x1b\[([?0-9;]*)([A-Za-z]))|([\s\S])", text):
            if char == "\r":
                self.col = 0
            elif char == "\n":
                self.row += 1
                self.lines += [""] * (self.row + 1 - len(self.lines))
            elif char:
                line = self.lines[self.row].ljust(self.col)
                self.lines[self.row] = line[:self.col] + char + line[self.col + 1:]
                self.col += 1
            elif kind in "KJ":
                self.lines[self.row] = self.lines[self.row][:self.col]
                if kind == "J":
                    del self.lines[self.row + 1:]
            elif kind == "A":
                self.row = max(0, self.row - int(args))
            elif args == "?25":
                self.hidden = kind == "l"
        self.frames.append(self.text())

    def text(self):
        return "\n".join(line.rstrip() for line in self.lines)

    def read(self, seconds=0.1):
        """False when the command has ended and nothing is left."""
        if self.code is None and select.select([self.status], [], [], 0)[0]:
            self.code = int(os.read(self.status, 16) or b"-1")
        if self.code == -1 or not select.select([self.master], [], [], seconds)[0]:
            return self.code is None
        self.rest += os.read(self.master, 65536)
        try:
            text, self.rest = self.rest.decode(), b""
        except UnicodeDecodeError as error:
            text, self.rest = self.rest[:error.start].decode(), self.rest[error.start:]
        self.raw += text
        self.draw(text)
        return True

    def see(self, pattern, seconds=60):
        end = time.time() + seconds
        while not re.search(pattern, self.text()):
            if not self.read() or time.time() > end:
                check(re.search(pattern, self.text()), "never showed: " + pattern, self)
                return

    def press(self, *keys, slow=False):
        for key in keys:
            for part in (key if slow else [key]):
                os.write(self.master, part.encode())
                end = time.time() + (0.7 if slow else 0.1)
                while time.time() < end:
                    self.read(0.05)

    def end(self, code, seconds=90):
        """Waits for the end: the exit code is right and the terminal is as it was."""
        end = time.time() + seconds
        while self.read():
            if time.time() > end:
                os.killpg(self.pid, signal.SIGKILL)
                check(False, "did not end", self)
                return
        check(self.code == code, "ended with %s, expected %s" % (self.code, code), self)
        check(self.mode() == self.before, "the terminal mode is not the one from before", self)
        check(not self.hidden, "the cursor stays hidden", self)
        os.close(self.hold)
        os.waitpid(self.pid, 0)


WRONG = []


def check(good, text, terminal=None):
    if not good:
        WRONG.append(text)
        print("WRONG: %s\n%s" % (text, terminal.text() if terminal else ""))


def case_update(command):
    """The steps, real numbers that only go up, no details on the screen, and all of them in the log file."""
    t = Terminal(command, STUB_PULL_DELAY="0.02")
    t.end(0)
    for text in ("0.8.9 → 0.9.0", "✓ Downloaded", "✓ Backed up", "✓ Running 0.9.0", "http://localhost:3080"):
        check(text in t.text(), "does not show: " + text, t)
    check("Saving MongoDB" not in t.raw, "shows details", t)
    numbers = [int(n) for frame in t.frames for n in re.findall(r"Downloading.* (\d+)%$", frame, re.M)]
    check(numbers and numbers == sorted(numbers) and numbers[-1] < 100, "the percentage is missing or goes back: %s" % numbers)
    log = INSTALL + "/librechat-command.log"
    text = open(log).read()
    check("Saving MongoDB" in text, "the log file has no details")
    check(os.stat(log).st_mode & 0o777 == 0o600, "mode of the log file")
    check('"id":' not in text, "the log file has the numbers of the bar")


def case_failed(command):
    """What happened, what it means for the data, and a choice."""
    t = Terminal(command, LC_ALL="C", cols=40)
    t.see("Leave it")
    for text in ("! 0.9.0 did not start", "+ Running 0.8.9 again", "Your data is as it was before the", "> See what went wrong"):
        check(text in t.text(), "does not show: " + text, t)
    check(t.raw.isascii(), "signs that this terminal may not have", t)
    t.press(ENTER)
    # The next Enter of somebody in a hurry must not start the update again.
    t.see(r"and the last words[\s\S]*> Leave it")
    t.press(ENTER)
    t.end(1)
    text = open(INSTALL + "/librechat-command.log").read()
    check("and the last words" in text, "the log file has no words of LibreChat")
    check("plainlogsecret" not in text + t.raw, "shows a secret")
    check("as far as they are known" in text.split("\n")[0], "the log file promises too much, or nothing")


def case_home(command):
    """Keys that come byte by byte, a new size, closing sign-up without an account, and Stop."""
    t = Terminal(command, cols=40)
    t.see("Update +0.9.0 is ready")
    check(all(len(line) < 40 for line in t.lines), "a line is wider than the window", t)
    t.resize(100, 12)
    t.see("a change restarts LibreChat")
    t.press(DOWN, UP, slow=True)
    t.see("❯ Sign-up +open")
    t.press(ENTER)
    t.see("❯ Keep it as it is")
    check("no account yet" in t.text(), "does not say why closing is a bad idea", t)
    t.press(UP + ENTER)
    t.see(r"✓ Sign-up is closed[\s\S]*❯ Sign-up +closed")
    t.press(UP, ENTER)
    t.see("❯ Keep it running")
    t.press(ENTER)
    t.see(r"Keep it|running[\s\S]*❯ Stop")
    t.press("q")
    t.end(0)


def case_stop_keys(command):
    """Ctrl+C in a menu, during the work, and a kill that leaves no time for anything."""
    t = Terminal(command)
    t.see("❯")
    t.press(CTRL_C)
    t.end(130)
    t = Terminal(command + ["backup"])
    t.see("Backing up")
    t.press(CTRL_C)
    t.end(130)
    check("Your data was not changed." in t.text(), "does not say what it means for the data", t)
    # Between two steps, when nothing is drawn.
    t = Terminal(command + ["update"], STUB_KILL="mv *pin.env.next *")
    t.end(137)


def case_plain(command):
    """No colours, no menu, no waiting: the same text as in a pipe."""
    for env in ({"NO_COLOR": "1"}, {"TERM": "dumb"}, {"CI": "true"}):
        for args, text in (([], "Usage: librechat <command>"), (["stop"], "LibreChat is stopped."), (["start", "--no-open"], "is ready at http://localhost:3080")):
            t = Terminal(command + args, **env)
            t.end(0)
            check(text in t.text() and "\x1b" not in t.raw, "%s is not plain: %s" % (env, args), t)


def case_piped(command):
    """curl | bash: the choice comes from the terminal. Without one it ends by itself."""
    pipe = ["sh", "-c", 'script="$1"; shift; cat "$script" | bash -s -- "$@"', "sh"] + command
    t = Terminal(pipe, SSH_CONNECTION="", DISPLAY=":9")
    t.see("❯ Open LibreChat")
    check("The first account you create is the admin." in t.text(), "does not name the admin", t)
    t.press(DOWN, ENTER)
    t.end(0)
    t = Terminal(pipe, controlling=False, SSH_CONNECTION="", DISPLAY=":9")
    t.end(0)
    check("✓ Running" in t.text() and "❯" not in t.raw, "asks without a terminal", t)


def case_outside(command):
    """Text of Docker, of labels and of pin.env can neither control the terminal nor show a secret, also with --verbose."""
    for args, text, code in ((["start", "--no-open", "--verbose"], "docker says", 1), (["backup"], "keep running: bad", 1)):
        t = Terminal(command + args)
        t.see(text)
        t.see("❯")
        t.press("q")
        t.end(code)
        check("\x1b]" not in t.raw and "\x07" not in t.raw and "\x1b[2J" not in t.raw, "%s lets codes through" % args, t)
        check("plainlogsecret" not in t.raw, "%s shows a secret" % args, t)
        check("--verbose" not in args or "⠋" not in t.raw, "a moving sign with --verbose", t)


def case_outside_home(command):
    t = Terminal(command)
    t.see("❯")
    t.press("q")
    t.end(0)
    check("\x1b]" not in t.raw and "\x07" not in t.raw, "home lets codes through", t)


def case_outside_doctor(command):
    """A problem that stands on the line of its area."""
    t = Terminal(command, cols=240)
    t.end(1)
    check("! Files and permissions  this folder is a copy of" in t.text(), "does not show the problem on one line", t)
    check("\x1b]" not in t.raw and "\x07" not in t.raw, "doctor lets codes through", t)


def case_early(command):
    """What was typed before the question is there is no answer to it."""
    for env in ({}, {"NO_COLOR": "1"}):
        t = Terminal(command, STUB_DURING="*config*", STUB_DURING_RUN="sleep 0.3", **env)
        t.press("RESTORE\r")
        t.see('Type "RESTORE"')
        for _ in range(20):
            t.read()
        check(t.code is None, "%s: the restore did not wait for an answer" % env, t)
        t.press("no\r")
        t.end(1)
        check("Nothing was changed." in t.text(), "does not say that it was cancelled", t)


def case_apart(command):
    """What a backup leaves out is said before it starts."""
    t = Terminal(command)
    t.end(0)
    first = next((frame for frame in t.frames if "Backing up" in frame), "")
    check("Not in the backup: images" in first, "the warning comes after the start of the backup", t)


def case_narrow(command):
    """No line is wider than the window. Without room for a menu there is none. Pasted text is no answer."""
    t = Terminal(command, cols=30)
    t.see("❯ Sign-up")
    t.press(DOWN, "q")
    t.end(0)
    check(max(len(line) for frame in t.frames for line in frame.split("\n")) < 30, "a line is wider than the window", t)
    t = Terminal(command[:1], cols=20)
    t.end(0)
    check("Usage: librechat" in t.text() and "\x1b" not in t.raw, "draws in a window without room", t)
    t = Terminal(command)
    t.see("❯ Sign-up")
    t.press("hello\n", "\x1b[200~hel", "lo\n")
    for _ in range(10):
        t.read()
    t.press("\n", "\x1b[201~")
    for _ in range(10):
        t.read()
    check("Checking sign-up" not in t.raw and "❯ Sign-up" in t.text(), "pasted text chose something", t)
    t.press("q")
    t.end(0)


def case_database(command):
    """After a rollback that may use another database, nothing is claimed about the data."""
    t = Terminal(command)
    t.see("❯ See what went wrong")
    t.press(UP, ENTER)
    t.end(1)
    check("may use another database" in t.text(), "does not warn", t)
    check("data was deleted" not in t.text() and "data is as it was" not in t.text(), "claims something about the data", t)


def case_safety(command):
    """Bringing back the safety copy is never the marked line, and it needs a second yes."""
    t = Terminal(command)
    t.see("Bring back the safety copy")
    t.press("q")
    t.end(0)
    check("❯ Bring back" not in t.raw, "home marks it", t)
    for keys, code in (([ENTER], 1), ([UP, UP, ENTER], 1), ([UP, UP, ENTER, UP, ENTER], 0)):
        t = Terminal(command + ["start", "--no-open"])
        t.see("Bring back the safety copy")
        t.see("❯")
        t.press(*keys[:3])
        if len(keys) > 1:
            t.see(r"replaces all LibreChat data in ~/chat[\s\S]*❯ Leave it")
            t.press(*keys[3:] or [ENTER])
        t.end(code)
        check(("The data is in place" in t.text()) == (code == 0), "%s: wrong choice" % keys, t)


globals()["case_" + sys.argv[1]](sys.argv[2:])
sys.exit(1 if WRONG else 0)
