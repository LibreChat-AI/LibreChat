#!/usr/bin/env python3
"""Stand-in for `docker` in the stub tests. Keeps containers and three data stores in STUB_STATE.

STUB_FAIL: glob; a matching command line fails without doing anything.
STUB_HAND: glob; a matching command line is followed by a start of LibreChat by somebody else.
STUB_RUN: glob; a matching command line is followed by a "docker compose run" of somebody else.
STUB_DURING / STUB_DURING_RUN: glob, and a shell command to run at a matching command line.
STUB_KILL / STUB_KILL_WHEN: glob and before|during|after; kills the librechat command that holds the
lock. "during" is for "compose run": its container stays, as with real Docker.
STUB_PULL_DELAY: seconds between two lines of "compose --progress json pull".
The file "accounts" in STUB_STATE holds how many accounts there are, or something else for no answer.
"""
import fnmatch, gzip, io, json, os, re, signal, subprocess, sys, tarfile, time

STATE = os.environ["STUB_STATE"]
ARGS = sys.argv[1:]
LINE = "docker " + " ".join(ARGS)
SERVICES = ["api", "admin-panel", "mongodb", "meilisearch", "vectordb", "rag_api"]
NAMES = {"api": "LibreChat", "mongodb": "chat-mongodb", "meilisearch": "chat-meilisearch"}
HEADER_END = "GRANT USAGE ON SCHEMA public TO PUBLIC;\n"


def path(name):
    return os.path.join(STATE, name)


def load():
    with open(path("containers.json")) as f:
        return json.load(f)


def save(state):
    with open(path("containers.json"), "w") as f:
        json.dump(state, f)


def kill(when):
    pattern = os.environ.get("STUB_KILL", "")
    if pattern and os.environ.get("STUB_KILL_WHEN", "before") == when and fnmatch.fnmatchcase(LINE, pattern):
        with open(os.path.join(os.environ["STUB_INSTALL"], ".librechat.lock")) as f:
            os.kill(int(f.readline().strip().split("=")[1]), getattr(signal, "SIGKILL", signal.SIGTERM))
        sys.exit(137)


def fail(text, code=1):
    print(text, file=sys.stderr)
    sys.exit(code)


def services_of(files):
    """Service name to image, later files win. Reads only the simple layout used here."""
    found = {}
    for name in files:
        block = service = None
        for line in open(name):
            if re.match(r"^[a-z]", line):
                block = line.split(":")[0]
            elif block == "services" and re.match(r"^  [A-Za-z0-9_-]+:", line):
                service = line.strip().rstrip(":").split(":")[0]
                found.setdefault(service, "")
            elif block == "services" and service and re.match(r"^    image:", line):
                found[service] = line.split("image:", 1)[1].strip()
    return found


def database_of(files, folder):
    """MONGO_URI and extra_hosts of the service api, later files win. Reads only the forms that the tests use."""
    found, env_files = {"uri": None, "hosts": []}, []
    for name in files:
        service = key = None
        lines = open(name, encoding="utf-8").read().replace("\\x5f", "_").splitlines()
        for line, following in zip(lines, lines[1:] + [""]):
            if re.match(r"^  \S", line):
                service = line.strip().rstrip(":")
            elif re.match(r"^    [a-z]", line):
                key = line.strip().split(":")[0]
                if service == "api" and line == "    environment: !override {}":
                    found["uri"] = None
            uri = re.match(r"""^      (?:- )?"?MONGO_URI"?[:=] *(.*)$""", line)
            if service == "api" and key == "environment" and uri:
                found["uri"] = uri.group(1) or following.strip()
            elif service == "api" and key == "env_file":
                env_files += re.findall(r"[^\s,\[\]-][^\s,\[\]]*", line.replace("env_file:", ""))
            elif service == "api" and key == "extra_hosts" and line.startswith("      "):
                found["hosts"].append(line.strip(' -"').replace(":", "=", 1))
    # As with Compose: the last env_file wins, and "environment" wins over all of them.
    named = [u for f in env_files for u in re.findall(r"(?m)^MONGO_URI=(.*)$", open(os.path.join(folder, f)).read())]
    if found["uri"] is None and named:
        found["uri"] = named[-1]
    return found


def signup_of(files, folder, name="ALLOW_REGISTRATION"):
    """This setting as LibreChat gets it: "environment" of the service api wins over an env_file, and that over
    .env, which it reads when its container is made."""
    found, named, service = None, None, None
    for file in files:
        for line in open(file, encoding="utf-8").read().splitlines():
            if re.match(r"^  \S", line):
                service = line.strip().rstrip(":")
            match = re.match(r"""^      (?:- %s=|%s: *)["']?([^"']*)""" % (name, name), line)
            if service == "api" and match:
                found = match.group(1)
            if service == "api" and re.match(r"^    env_file:", line):
                for own in re.findall(r"[^\s,\[\]]+", line.split(":")[1]):
                    text = open(os.path.join(folder, own), encoding="utf-8", errors="replace").read()
                    named = (re.findall(r"(?m)^%s=(.*)$" % name, text) or [named])[-1]
    found = named if found is None else found
    own = re.findall(r"""(?m)^\s*(?:export\s+)?%s\s*=\s*["']?([A-Za-z]*)""" % name, open(os.path.join(folder, ".env"), encoding="utf-8", errors="replace").read())
    # LibreChat ignores spaces and tabs at both ends. In the Compose files a tab is written as \t.
    return found, (found if found is not None else (own or [""])[-1]).replace("\\t", "\t").strip().lower() == "true"


def pull(images):
    """What Compose 2.29 and later write with --progress json: every image, then its parts, then the numbers."""
    def say(**fields):
        print(json.dumps(fields, separators=(",", ":")), flush=True)
        time.sleep(float(os.environ.get("STUB_PULL_DELAY", "0")))
    parts = [(image, "%012x" % (i * 16 + n + 1), (i + 2) * (n + 1) * 9000000) for i, image in enumerate(images) for n in range(2)]
    for image in images:
        say(id="Image " + image, text="Pulling")
    for image, part, size in parts:
        say(id=part, parent_id="Image " + image, text="Pulling fs layer")
    for step in range(1, 9):
        for image, part, size in parts:
            say(id=part, parent_id="Image " + image, text="Downloading", current=size * step // 8, total=size)
    for image, part, size in parts:
        say(id=part, parent_id="Image " + image, text="Download complete")
    for image, part, size in parts:
        say(id=part, parent_id="Image " + image, text="Pull complete")
    for image in images:
        say(id="Image " + image, text="Pulled")


def mounts_of(files, service, folder):
    """Target to source of the lines "- SOURCE:TARGET" of a service, later files win, folders in full."""
    found = {}
    for name in files:
        current = key = None
        for line in open(name, encoding="utf-8").read().splitlines():
            if re.match(r"^  \S", line):
                current = line.strip().rstrip(":")
            elif re.match(r"^    [a-z]", line):
                key = line.strip().split(":")[0]
            elif current == service and key == "volumes" and re.match(r"^      - .*:/", line):
                source, target = line.strip()[2:].rsplit(":", 1)
                found[target] = os.path.normpath(os.path.join(folder, source)) if re.match(r"^\.|^/|^[A-Za-z]:", source) else source
    return found


def quoted(text):
    """A path as Compose writes it."""
    if max(map(ord, text)) > 0xFFFF:
        return '"%s"' % "".join(c if ord(c) <= 0xFFFF else "\\U%08X" % ord(c) for c in text)
    return "'%s'" % text if " #" in text else text


def flag_values(args, name):
    return [args[i + 1] for i, a in enumerate(args) if a == name]


def labels_of(c):
    return {"project": c["project"], "service": c["service"], "oneoff": c.get("oneoff", "False"),
            "working_dir": c.get("dir", ""), "job": c.get("job", "")}


def ps(args):
    rows = []
    for c in load():
        labels = labels_of(c)
        if not c["running"] and not any(re.match(r"^-[aq]*a[aq]*$", a) for a in args):
            continue
        wanted = [f.split("=", 1)[1] for f in flag_values(args, "--filter")]
        if all(labels[w.split("=")[0].rsplit(".", 1)[1]] == w.split("=")[1] for w in wanted):
            rows.append(c)
    fmt = (flag_values(args, "--format") or ["ID"])[0]
    for c in rows:
        name = c.get("name", c["service"])
        if fmt == "ID":
            print("cid-" + c["id"])
        elif fmt.startswith("table"):
            print(name, c["image"], "Up" if c["running"] else "Exited")
        else:
            text = re.sub(r'{{\.Label "[^"]*?([a-z_]+)"}}', lambda m: labels_of(c)[m.group(1)], fmt)
            print(text.replace("{{.Names}}", name))


def by_id(state, ids):
    return [c for c in state if "cid-" + c["id"] in ids]


def compose(args):
    files, project, folder, progress = [], "", "", ""
    while args and args[0].startswith("-"):
        if args[0] in ("-f", "--env-file") and not os.path.isfile(args[1]):
            fail("no such file: " + args[1])
        if args[0] == "-f":
            files.append(args[1])
        if args[0] == "-p":
            project = args[1]
        if args[0] == "--progress":
            progress = args[1]
            if tuple(map(int, os.environ.get("STUB_COMPOSE_VERSION", "5.8.1").split("."))) < (2, 29):
                fail('unsupported --progress value "json"')
        if args[0] == "--project-directory":
            folder = args[1]
        args = args[2:]
    command, args = args[0], args[1:]
    if command == "version":
        print(os.environ.get("STUB_COMPOSE_VERSION", "5.8.1"))
        return
    if not project:
        fail("a Compose call without a project name")
    known = services_of(files)
    folder = folder or os.path.dirname(os.path.abspath(files[0]))
    if command == "config" and not args:
        found = database_of(files, folder)
        print("name: x\nservices:\n  api:\n    environment:\n      HOST: 0.0.0.0")
        if found["uri"] is not None:
            print("      MONGO_URI: " + found["uri"])
        for name in ("ALLOW_REGISTRATION", "ALLOW_SOCIAL_REGISTRATION"):
            value = signup_of(files, folder, name)[0]
            if value is not None:
                print('      %s: "%s"' % (name, value))
        print("\n".join(["    extra_hosts:"] + ["      - " + h for h in found["hosts"]]))
        for service in known:
            print("  %s:\n    volumes:" % service if service != "api" else "    volumes:") if service in ("api", "librechat-folders") else None
            for target, source in mounts_of(files, service, folder).items() if service in ("api", "librechat-folders") else []:
                print("      - type: bind\n        source: %s\n        target: %s" % (quoted(source), quoted(target)))
        print('  rag_api:\n    environment:\n      MONGO_URI: ""')
    elif command == "config":
        values = known.values() if "--images" in args else known.keys()
        print("\n".join(sorted(set(values))))
    elif command == "up":
        wanted = [a for a in args if not a.startswith("-")] or list(known)
        state = load()
        for service in wanted:
            old = [c for c in state if c["service"] == service and c["project"] == project and not c.get("oneoff")]
            state = [c for c in state if c not in old]
            # A container that is made again is another one.
            new = service + "x" if old and old[0]["id"] == service and "--force-recreate" in args else service
            state.append({"id": new, "service": service, "project": project, "name": NAMES.get(service, service),
                          "image": os.environ.get("STUB_API_IMAGE") if service == "api" and os.environ.get("STUB_API_IMAGE") else known[service],
                          "running": True, "dir": folder,
                          **({**database_of(files, folder), "signup": signup_of(files, folder)[1]} if service == "api" else {})})
        save(state)
    elif command == "exec":
        execute([a for a in args if a != "-T"], project)
    elif command == "run":
        job = {"id": "run-%d" % os.getpid(), "service": "api", "project": project, "oneoff": "True", "image": "i", "running": True,
               "job": "".join(v.split("=")[1] for v in flag_values(args, "--label") if v.startswith("ai.librechat.job="))}
        save(load() + [job])
        kill("during")
        run_script(args[-1], path("live-data"))
        save([c for c in load() if c["id"] != job["id"]])
    elif command == "logs":
        print(os.environ.get("STUB_LOGS", "api log line"), flush=True)
        while "-f" in args:
            time.sleep(0.2)
    elif command == "pull":
        if progress == "json":
            pull(sorted(set(known.values())))
    else:
        fail("stub: unknown compose command " + command)


def run_script(script, data):
    if os.name != "nt":
        if subprocess.run(["sh", "-c", script.replace("/app/data", data)]).returncode:
            fail("the script failed")
    elif "-czf" in script:
        with tarfile.open(fileobj=sys.stdout.buffer, mode="w|gz") as tar:
            tar.add(data, arcname=".")
    else:
        for root, dirs, names in os.walk(data, topdown=False):
            for n in names:
                os.remove(os.path.join(root, n))
            for n in dirs:
                os.rmdir(os.path.join(root, n))
        with tarfile.open(fileobj=io.BytesIO(sys.stdin.buffer.read())) as tar:
            tar.extractall(data)


def execute(args, project):
    service, text = args[0], " ".join(args[1:])
    if not any(c["service"] == service and c["project"] == project and c["running"] for c in load()):
        fail("service is not running: " + service)
    store = path("live-mongo" if service == "mongodb" else "live-pg")
    if "countDocuments" in text:
        print(open(path("accounts")).read().strip() if os.path.exists(path("accounts")) else "0")
    elif "mongodump" in text:
        sys.stdout.buffer.write(gzip.compress(open(store, "rb").read()))
    elif "dropDatabase" in text:
        open(store, "w").close()
    elif "mongorestore" in text:
        with open(store, "ab") as f:
            f.write(gzip.decompress(sys.stdin.buffer.read()))
        # The saved chats carry the mark "already in the search index".
        with open(path("live-marks"), "w") as f:
            f.write("indexed")
    elif all(word in text for word in ("_meiliIndex: false", "messages", "conversations")):
        with open(path("live-marks"), "w") as f:
            f.write("build again")
    elif "pg_dump" in text:
        sys.stdout.write(open(store).read())
    elif "psql" in text:
        sql = sys.stdin.read()
        old = "" if HEADER_END in sql else open(store).read()
        with open(store, "w") as f:
            f.write(old + sql.split(HEADER_END)[-1])


def main():
    with open(path("docker.log"), "a") as f:
        f.write(LINE.replace("\n", " ") + "\n")
    if fnmatch.fnmatchcase(LINE, os.environ.get("STUB_FAIL") or "-"):
        fail(os.environ.get("STUB_FAIL_TEXT", "stub: this command fails"))
    if fnmatch.fnmatchcase(LINE, os.environ.get("STUB_DURING") or "-"):
        hook = {k: v for k, v in os.environ.items() if not k.startswith(("STUB_DURING", "STUB_KILL"))}
        subprocess.run(os.environ["STUB_DURING_RUN"], shell=True, env=hook, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    kill("before")
    command, args = (ARGS or [""])[0], ARGS[1:]
    if command == "ps":
        ps(args)
    elif command == "compose":
        compose(args)
    elif command in ("stop", "start", "rm"):
        state = load()
        for c in by_id(state, args):
            if command == "rm" and c["running"] and "-f" not in args:
                fail("container is running: " + c["id"])
            if command == "start" and c.get("dir") and not os.path.isdir(c["dir"]):
                fail("the folder of this container does not exist: " + c["dir"])
            c["running"] = command == "start"
            if c["running"]:
                c["started"] = c.get("started", 0) + 1
        save([c for c in state if c not in by_id(state, args)] if command == "rm" else state)
    elif command == "inspect":
        for c in by_id(load(), args):
            if "MONGO_URI" in args[1]:
                print("\n".join(["URI MONGO_URI=" + str(c.get("uri"))] + ["HOST " + h.replace("=", ":", 1) for h in c.get("hosts", [])]))
                continue
            values = {"{{.Config.Image}}": c["image"], "{{.Image}}": "sha256:local", "{{.State.Status}}": "running" if c["running"] else "exited"}
            print(values.get(args[1]) or "%s %s %s" % (c["id"], str(c["running"]).lower(), c.get("started", 0)))
    elif command == "volume":
        wanted = flag_values(args, "--filter")[0].split("=")[-1].rstrip("_")
        for name in open(path("volumes")).read().split():
            if name.startswith(wanted + "_"):
                print(name)
    elif command == "version":
        print(os.environ.get("STUB_ENGINE_VERSION", "29.0.0"))
    sys.stdout.flush()
    if fnmatch.fnmatchcase(LINE, os.environ.get("STUB_HAND") or "-"):
        state = load()
        for c in state:
            if c["service"] == "api":
                c.update(running=True, started=c.get("started", 0) + 1)
        save(state)
    if fnmatch.fnmatchcase(LINE, os.environ.get("STUB_RUN") or "-"):
        state = load()
        project = next(c["project"] for c in state if c["service"] == "api")
        state.append({"id": "manual", "service": "api", "project": project, "name": "chat-api-run-1", "oneoff": "True",
                      "image": "b", "running": True})
        save(state)
    kill("after")


main()
