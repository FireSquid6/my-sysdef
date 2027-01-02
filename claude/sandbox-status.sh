#!/bin/sh
if [ "${HERDR_SANDBOX:-}" = 1 ]; then
  printf '%s\n' '[Sandboxed]'
else
  printf '%s\n' '[Unsandboxed]'
fi
