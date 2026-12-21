#!/bin/sh
# A GLX result only describes the X display. Never infer Wayland acceleration
# or override an explicit renderer or accessibility setting.
set -eu
[ -n "${DISPLAY:-}" ] || exit 0
[ "${ROSTERLOOM_SOFTWARE_MOTION:-auto}" = auto ] || exit 0
x11=false
for flag in "$@"; do
    case "$flag" in
        --ozone-platform=x11) x11=true ;;
        --ozone-platform*|--*reduced-motion*|--use-gl*|--use-angle*|--disable-gpu*|--ignore-gpu-blocklist*) exit 0 ;;
    esac
done
if [ "$x11" != true ] && [ "${XDG_SESSION_TYPE:-}" != x11 ]; then exit 0; fi
command -v glxinfo >/dev/null 2>&1 || exit 0
command -v timeout >/dev/null 2>&1 || exit 0
info=$(LC_ALL=C timeout -k 0.2s 1s glxinfo -B 2>/dev/null) || exit 0
if printf '%s\n' "$info" | grep -Eq '^[[:space:]]*Accelerated:[[:space:]]*no[[:space:]]*$' &&
   printf '%s\n' "$info" | grep -Eq '^OpenGL renderer string: (SVGA3D|VMware SVGA3D)([ ;]|$)'; then
    printf '%s\n' 'electron-arg --force-prefers-reduced-motion'
fi
