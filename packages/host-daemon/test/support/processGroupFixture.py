"""
A process group whose leader has ended and is not reaped, for processGroup.test.ts.

    test (writes to stdin) -> keeper -> parent -> leader -> member -> ...

The test starts the keeper, in a session of its own. All others descend from it:
- The leader leads the group, starts what the case asks for and ends.
- The parent never asks how the leader ended, so that stays a zombie.
- The keeper is the subreaper of them all: a process whose own parent has ended
  becomes a child of the keeper, not of process 1, which may never reap it. It
  reaps at once, as process 1 should. With `--unreaped` the parent is the nearest
  subreaper, so these stay zombies, too.

At the end of the keeper's stdin, when the case is over or the test itself is
gone, or when the keeper fails, it kills each child it has, until the kernel says
that it has none left (ECHILD). A process it had started, or one of theirs, would
be its child by then or have a parent that is, so none is left, no zombie either.
It exits with 0 only then, and only if none of them failed. If that takes longer
than `PATIENCE`, it names those that are left and exits all the same.

It does not look for its children in `/proc`, whose numbers can be those of
another PID namespace. Each process tells the keeper its number on a pipe before
it does anything else, and the keeper asks the kernel whether it is a child of
its own (`is_child`). Only then is it killed: nobody but the keeper can reap it,
so the number cannot have become somebody else's. Stdin is theirs, too, and each
also ends by itself at the end of it: without the keeper, if that was killed.

The test does look at `/proc`. So nothing is started if that is not of this PID
namespace.

    processGroupFixture.py [--unreaped] [stubborn] [relay-exit | relay-setsid]

Writes the numbers of the processes to files in the working directory: `leader`,
`stubborn`, and `member1`, `member2`, ... for those of a relay.
"""
import ctypes
import os
import re
import signal
import sys
import time

PR_SET_CHILD_SUBREAPER = 36
# Seconds the keeper takes to end the others. The test waits longer for the keeper.
PATIENCE = 5

# Where the keeper reads the numbers of the processes, and where each writes its own.
numbers, number = os.pipe()
os.set_blocking(numbers, False)


def check_namespace():
    """`/proc` has to know this process by its own number, and by no other (see `procListsAll`)."""
    with open("/proc/self/status", "rb") as file:
        known = re.search(rb"^NSpid:\s*(.+)$", file.read(), re.MULTILINE)
    if not known or known[1].split() != [b"%d" % os.getpid()]:
        sys.exit("/proc is not of the PID namespace of the test: nothing was started.")


def become_subreaper():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl(PR_SET_CHILD_SUBREAPER)")


def start(run, *args):
    """Run it in a new process, which ends with it and never returns to who called."""
    pid = os.fork()
    if pid:
        return pid
    code = 1
    try:
        os.write(number, b"%d " % os.getpid())
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        run(*args)
        code = 0
    except BaseException:
        sys.excepthook(*sys.exc_info())
    finally:
        os._exit(code)


def tell(name):
    with open(name + ".part", "w") as file:
        file.write(str(os.getpid()))
    os.rename(name + ".part", name)


def until_the_end():
    """Nothing is ever written to stdin."""
    while os.read(0, 1):
        pass


def stubborn():
    tell("stubborn")
    until_the_end()


class Turn(Exception):
    """The test has continued this member."""


def its_turn(*_):
    raise Turn


def member(turn, goes):
    """When the test sends it SIGCONT, starts the next one and is no longer a running member itself."""
    signal.signal(signal.SIGCONT, its_turn)
    try:
        tell("member%d" % turn)
        until_the_end()
    except Turn:
        start(member, turn + 1, goes)
        if goes == "relay-setsid":
            os.setsid()
            until_the_end()


def leader(wanted):
    os.setsid()
    tell("leader")
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    for each in wanted:
        if each == "stubborn":
            start(stubborn)
        else:
            start(member, 1, each)


def parent(unreaped, wanted):
    if unreaped:
        become_subreaper()
    start(leader, wanted)
    until_the_end()


def is_child(pid):
    """Whether it is a child of this process that was not reaped, by the kernel's own account."""
    try:
        os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        return True
    except ChildProcessError:
        return False


def keep(unreaped, wanted):
    """Returns whether one of the others failed. How is on stderr."""
    failures = []

    def reap():
        """All children that have ended. Returns whether there are others."""
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                return False
            if not pid:
                return True
            if os.WIFEXITED(status) and os.WEXITSTATUS(status):
                failures.append(pid)

    def end_all():
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        told = set()
        deadline = time.monotonic() + PATIENCE
        # A child that ends leaves its own to the keeper, and one just started tells its number soon.
        while reap():
            try:
                told.update(map(int, os.read(numbers, 65536).split()))
            except BlockingIOError:
                pass  # no more were started
            left = list(filter(is_child, told))
            if time.monotonic() > deadline:
                raise TimeoutError("Not ended within %d s: %s" % (PATIENCE, left or "a process that did not tell its number"))
            for pid in left:
                os.kill(pid, signal.SIGKILL)
            time.sleep(0.002)

    become_subreaper()
    signal.signal(signal.SIGCHLD, lambda *_: reap())
    try:
        start(parent, unreaped, wanted)
        until_the_end()
    finally:
        end_all()
    return bool(failures)


check_namespace()
arguments = sys.argv[1:]
sys.exit(keep("--unreaped" in arguments, [each for each in arguments if each != "--unreaped"]))
