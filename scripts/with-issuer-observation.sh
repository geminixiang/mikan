#!/bin/bash
# Usage: bash with-issuer-observation.sh /absolute/trusted-observer /absolute/command [args...]
set -eu
if (( $# < 2 )) || [[ $1 != /* || $2 != /* ]]; then
  echo 'Expected absolute observer and daemon commands; see docs/testing/issuer-startup.md. Personal features stay off.' >&2
  exit 64
fi
observer=$1
shift
if ! observation=$("$observer") || [[ -z $observation || ${#observation} -gt 1024 ]]; then
  echo 'Fresh issuer observation failed. Personal features stay off; see docs/testing/issuer-startup.md in the installed package.' >&2
  exit 1
fi
exec 3< <(printf '%s' "$observation")
unset observation
export OPENCONNECTOR_PREFLIGHT_FD=3
exec "$@"
