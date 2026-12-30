#!/bin/sh
##################################################################################
#    This file is part of System Monitor Gnome extension.
#    System Monitor Gnome extension is free software: you can redistribute it and/or modify
#    it under the terms of the GNU General Public License as published by
#    the Free Software Foundation, either version 3 of the License, or
#    (at your option) any later version.
#    System Monitor Gnome extension is distributed in the hope that it will be useful,
#    but WITHOUT ANY WARRANTY; without even the implied warranty of
#    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
#    GNU General Public License for more details.
#    You should have received a copy of the GNU General Public License
#    along with System Monitor.  If not, see <http://www.gnu.org/licenses/>.
#    Copyright 2017 Fran Glais, David King, indigohedgehog@github.
##################################################################################

##################################
#                                #
#   Check for GPU memory usage   #
#                                #
##################################

checkcommand()
{
	command -v "$1" > /dev/null 2>&1
}

# Output contract: three value lines (vRAM total in MB, vRAM used in MB, GPU
# usage in %), then one backend tag line (nvidia, amdgpu or glx). The extension
# keeps the tag and passes it back as the first argument on later ticks, so
# only the known backend runs. Re-probing lsmod and glxinfo every refresh
# spawned processes and kept the dGPU awake.
#
# With no argument the backends are tried in order. A backend prints nothing
# unless all of its values were read, so a failed probe never leaves a partial
# result behind.

# One nvidia-smi call instead of two (--list-gpus probe + query): every call
# initialises NVML and wakes the dGPU out of runtime D3.
emit_nvidia()
{
	checkcommand nvidia-smi || return 1
	nv_out=$(nvidia-smi -i 0 --query-gpu=memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits 2>/dev/null) || return 1
	[ -n "$nv_out" ] || return 1
	printf '%s\n' "$nv_out" | while IFS=', ' read -r a b c; do echo "$a"; echo "$b"; echo "$c"; done
	echo nvidia
}

emit_amdgpu()
{
	# /proc/modules avoids forking lsmod on every probe.
	grep -q '^amdgpu ' /proc/modules 2>/dev/null || return 1

	# Scan every DRM card: on hybrid/multi-GPU or simpledrm systems the AMD GPU
	# may sit on card1 or card2 rather than card0.
	dev=""
	for candidate in /sys/class/drm/card[0-9]*/device; do
		if [ -r "$candidate/mem_info_vram_total" ] && \
		   [ -r "$candidate/mem_info_vram_used" ] && \
		   [ -r "$candidate/gpu_busy_percent" ]; then
			dev=$candidate
			break
		fi
	done
	[ -n "$dev" ] || return 1

	total=$(cat "$dev/mem_info_vram_total" 2>/dev/null) || return 1
	used=$(cat "$dev/mem_info_vram_used" 2>/dev/null) || return 1
	busy=$(cat "$dev/gpu_busy_percent" 2>/dev/null) || return 1

	echo $((total / 1024 / 1024))
	echo $((used / 1024 / 1024))
	echo "$busy"
	echo amdgpu
}

emit_glx()
{
	checkcommand glxinfo || return 1
	# glxinfo is slow, so run it once and parse the saved output.
	glx_out=$(glxinfo 2>/dev/null) || return 1

	TOTALVRAM=$(printf '%s\n' "$glx_out" | grep -A2 -i GL_NVX_gpu_memory_info | grep -E -i 'dedicated')
	TOTALVRAM=${TOTALVRAM##*:[[:blank:]]}
	TOTALVRAM=${TOTALVRAM%%[[:blank:]]MB*}
	AVAILVRAM=$(printf '%s\n' "$glx_out" | grep -A4 -i GL_NVX_gpu_memory_info | grep -E -i 'available dedicated')
	AVAILVRAM=${AVAILVRAM##*:[[:blank:]]}
	AVAILVRAM=${AVAILVRAM%%[[:blank:]]MB*}
	[ -n "$TOTALVRAM" ] || return 1

	# GLX exposes no usage counter, so report 0 rather than leave the slot empty.
	echo "$TOTALVRAM"
	echo $((TOTALVRAM - AVAILVRAM))
	echo 0
	echo glx
}

case "$1" in
	nvidia) emit_nvidia ;;
	amdgpu) emit_amdgpu ;;
	glx)    emit_glx ;;
	*)      emit_nvidia || emit_amdgpu || emit_glx ;;
esac
