#!/usr/bin/env bash
# Long-lived GPU reader for the topbar system monitor (see gpuReader.js).
#
# gnome-shell starts this once instead of one process per refresh: every
# spawn from the shell forks a process of several hundred MB and blocks the
# compositor for 13-30 ms, which was a dropped-frame hitch every 5 s.
#
# Protocol: one request per stdin line. The answer is the command's stdout,
# then one line "@@gpu-end <exit status>".
#   nvidia        nvidia-smi query, one line "total, used, utilization"
#   probe         gpu_usage.sh with no argument (tries every backend)
#   amdgpu | glx  gpu_usage.sh <backend>
# A command runs only when asked: between requests nothing holds an NVIDIA
# device handle, so a runtime-suspended dGPU stays in D3 (the shell does not
# ask while it is suspended).
#
# Exits on EOF on stdin: the shell closed the pipe, or the shell is gone.

here=$(dirname "$0")
limit=${GPU_READER_TIMEOUT:-15}

# A wedged nvidia-smi (driver hang) must not wedge the reader: stop it after
# $limit seconds, then kill it 2 s later if it ignored SIGTERM.
if command -v timeout >/dev/null 2>&1; then
    run() { timeout -k 2 "$limit" "$@"; }
else
    run() { "$@"; }
fi

while IFS= read -r mode; do
    # stdin is /dev/null for the commands: they must not eat later requests
    case "$mode" in
        nvidia)
            run nvidia-smi -i 0 --query-gpu=memory.total,memory.used,utilization.gpu \
                --format=csv,noheader,nounits ;;
        probe)
            run bash "$here/gpu_usage.sh" ;;
        amdgpu|glx)
            run bash "$here/gpu_usage.sh" "$mode" ;;
        *)
            false ;;
    esac </dev/null 2>/dev/null
    echo "@@gpu-end $?"
done
