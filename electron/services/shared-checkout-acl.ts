// Run on the Linux host alongside the descriptor-based checkout walk.
// Numeric IDs keep group and user names out of both the parser and setfacl.
export const checkoutAcl = String.raw`import os, re, subprocess
os.environ["LC_ALL"] = "C"
os.environ.pop("POSIXLY_CORRECT", None)
rights = ("---", "--x", "-w-", "-wx", "r--", "r-x", "rw-", "rwx")

def parse_acls(output, paths):
    result = {}
    current = None
    for line in output.splitlines():
        if line.startswith("# file: "):
            path = line[8:]
            if path not in paths or path in result:
                raise ValueError()
            current = result[path] = ({}, {})
        elif line and not line.startswith(("# owner: ", "# group: ", "# flags: ")):
            entry = re.fullmatch(r"(default:)?(user:[0-9]*|group:[0-9]*|mask:|other:):([r-][w-][x-])", line)
            if current is None or not entry:
                raise ValueError()
            default, key, value = entry.groups()
            acl = current[1 if default else 0]
            if key in acl:
                raise ValueError()
            acl[key] = rights.index(value)
    if result.keys() != set(paths):
        raise ValueError()
    return result

def check_acl(acl):
    if not {"user:", "group:", "other:"}.issubset(acl):
        raise ValueError()
    if len(acl) > 3 and "mask:" not in acl:
        raise ValueError()

def grant_entries(acl, user, requested):
    # The mask limits the owning group, named users and named groups together.
    # Clear only bits that widening it would expose on another entry.
    mask = acl.get("mask:", acl["group:"])
    added = requested & ~mask
    changes = {}
    for key, value in acl.items():
        if key not in ("user:", "other:", "mask:", user) and value & added:
            changes[key] = value & ~added
    if user not in acl or requested & ~acl[user]:
        changes[user] = acl.get(user, 0) | requested
    if "mask:" not in acl or added:
        changes["mask:"] = mask | requested
    return changes

def checkout_changes(entries, user, kind):
    access, default = entries
    check_acl(access)
    if default:
        check_acl(default)
    if kind == "parent":
        requested = 1
    elif kind == "directory":
        requested = 7
    else:
        # Match rwX without turning a masked execute bit into an executable file.
        mask = access.get("mask:", 7)
        executable = any(value & 1 and (key in ("user:", "other:") or mask & 1)
                         for key, value in access.items() if key != "mask:")
        requested = 7 if executable else 6
    changes = grant_entries(access, user, requested)
    if kind == "directory":
        if not default:
            # Start inheritance from the effective base entries, never the widened mask.
            default = {"user:": access["user:"], "group:": access["group:"] & access.get("mask:", 7),
                       "other:": access["other:"]}
            changes.update(("default:" + key, value) for key, value in default.items())
        changes.update(("default:" + key, value) for key, value in grant_entries(default, user, 7).items())
    return "".join(key + ":" + rights[value] + "\n" for key, value in changes.items())

def apply_acls(fds, user, kind):
    paths = ["/proc/self/fd/" + str(fd) for fd in fds]
    output = subprocess.check_output(["getfacl", "-pnE", "--", *paths], pass_fds=fds)
    current = parse_acls(output.decode("ascii"), paths)
    batches = {}
    for path in paths:
        changes = checkout_changes(current[path], user, kind)
        if changes:
            batches.setdefault(changes, []).append(path)
    # A single update per ACL prevents a temporarily wider mask. Never let
    # setfacl recompute it from entries that still have hidden permissions.
    for changes, targets in batches.items():
        subprocess.run(["setfacl", "-n", "-M", "-", "--", *targets],
                       input=changes.encode("ascii"), check=True, pass_fds=fds)`;
