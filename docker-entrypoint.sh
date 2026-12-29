#!/bin/sh
set -e
# Volumes mount as root. Fix ownership, then drop to the unprivileged `node` user:
# Claude Code refuses to skip permission prompts as root, and agents shouldn't run as root anyway.
mkdir -p "${DATA_DIR:-/data}"
chown -R node:node "${DATA_DIR:-/data}"
export HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups "$@"
