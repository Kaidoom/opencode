"""Create loopback sockets in the selected rootless network namespace only."""

import os
import socket
import sys


def main():
    control = socket.socket(fileno=0)
    path, identity = sys.argv[1:]
    fd = os.open(path, os.O_RDONLY)
    if os.fstat(fd).st_ino != int(identity) or os.path.samestat(os.fstat(fd), os.stat("/proc/self/ns/net")):
        raise RuntimeError("The lab network changed or is shared with the host")
    os.setns(fd, os.CLONE_NEWNET)
    os.close(fd)
    # Never read a program, address or port from the lab. Only the host holds the other end.
    while control.recv(1) == b"+":
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            socket.send_fds(control, [b"+"], [s.fileno()])


if __name__ == "__main__":
    main()
