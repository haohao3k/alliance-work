#!/usr/bin/env python3
"""Runs a command on a pseudo-terminal and relays bytes: our stdin -> the terminal, the terminal -> our stdout.
Used for harness login programs that insist on a TTY (claude setup-token). Usage: pty-run.py COMMAND [ARGS...]
Exit status is the command's. SIGTERM/SIGHUP stop the command's whole process group."""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

if len(sys.argv) < 2:
    sys.exit("usage: pty-run.py COMMAND [ARGS...]")

master, slave = pty.openpty()
# Wide enough that nothing the program prints (a URL, a token) is wrapped at a column.
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 500, 0, 0))
child = os.fork()
if child == 0:
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for target in (0, 1, 2):
        os.dup2(slave, target)
    if slave > 2:
        os.close(slave)
    os.close(master)
    try:
        os.execvp(sys.argv[1], sys.argv[1:])
    except OSError:
        os._exit(127)
os.close(slave)


def stop(_signal, _frame):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(child, sig)
        except OSError:
            break
    os._exit(143)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGHUP, stop)
reading = True
while True:
    ready, _, _ = select.select([master] + ([0] if reading else []), [], [], 1.0)
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b""
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            reading = False
        else:
            os.write(master, data)
    done, _status = os.waitpid(child, os.WNOHANG)
    if done:
        try:
            while True:
                rest = os.read(master, 65536)
                if not rest:
                    break
                os.write(1, rest)
        except OSError:
            pass
        sys.exit(os.waitstatus_to_exitcode(_status))
_pid, status = os.waitpid(child, 0)
sys.exit(os.waitstatus_to_exitcode(status))
