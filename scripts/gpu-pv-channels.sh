#!/bin/sh
# PID 1 in the lab initramfs. No installer, login, network or host filesystem.
[ "$$" = 1 ] || exit 1
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
nonce=@NONCE@
dual=@WITH_GNOME@
mkdir -p /dev /sys /proc
mount -t devtmpfs devtmpfs /dev || poweroff -f
mount -t proc proc /proc || poweroff -f
mount -t sysfs sysfs /sys || poweroff -f

version=1
if [ -f /dxgkrnl.ko ]; then
    version=2
    if [ -f /runtime/gl.py ]; then version=3; fi
    if [ -f /runtime/play.py ]; then version=4; fi
    if [ -f /runtime/desktop.py ]; then
        [ "$version" = 3 ] && [ -f /runtime/link.py ] || { poweroff -f; exit 1; }
        version=6
    elif [ -f /runtime/link.py ]; then
        [ "$version" = 4 ] && [ -f /runtime/gl.py ] || { poweroff -f; exit 1; }
        version=5
    fi
    # Azure Linux has Hyper-V PCI, SCSI and AHCI built in. Never load DXG without Secure Boot.
    vars=/sys/firmware/efi/efivars
    mount -t efivarfs -o ro efivarfs "$vars" || poweroff -f
    # efivarfs prefixes the binary value with four attribute bytes.
    secure=$(dd if="$vars/SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c" bs=1 skip=4 count=1 2>/dev/null)
    [ "$secure" = "$(printf '\001')" ] || { echo 'Secure Boot not confirmed'; poweroff -f; }
    loaded=0
    insmod /dxgkrnl.ko && loaded=1
else
    modprobe hv_vmbus
    modprobe hv_storvsc
    # The offline control boots on AHCI. This initramfs has no udev to load it.
    modprobe ahci
    modprobe pci_hyperv
    modprobe dxgkrnl
fi
sleep 8

# The two VMBus classes and PCI IDs come from Microsoft's dxgkrnl driver.
bus=0 global=0 adapter=0 render=0 compute=0 dxg=0
for node in /sys/bus/vmbus/devices/*; do
    [ -d "$node" ] || continue
    class=$(cat "$node/class_id") || poweroff -f
    bus=1
    case "$(printf '%s' "$class" | tr -d '{}' | tr A-F a-f)" in
        dde9cbc0-5060-4436-9448-ea1254a5d177) global=1 ;;
        6e382d18-3336-4f4b-acc4-2b7703d4df4a) adapter=1 ;;
    esac
done
for slot in /sys/bus/pci/devices/*; do
    [ -r "$slot/vendor" ] && [ "$(cat "$slot/vendor")" = 0x1414 ] || continue
    case "$(cat "$slot/device")" in
        0x008e) render=1 ;;
        0x008a) compute=1 ;;
    esac
done
[ -c /dev/dxg ] && dxg=1

# SCSI discovery order is not guaranteed. Identify the writable result sector
# before mounting anything, and never assume the other disk is the probe.
marker="FCPV$version:$nonce:armed"
matches_probe() {
    part=${1}2
    [ -b "/dev/$part" ] && [ "$(cat "/sys/class/block/$part/start")" = @RESULT_START@ ] &&
    [ "$(cat "/sys/class/block/$part/size")" = 2048 ] &&
    [ "$(dd if="/dev/$part" bs=1 count=${#marker} 2>/dev/null)" = "$marker" ]
}

desktop_disks() {
    # The shared probe needs exactly three whole disks on one SCSI target.
    probe= root= storage= controller=
    for node in /sys/block/*; do
        disk=${node##*/}
        case "$disk" in
            ram*|loop*|sr*) continue ;;
            sd[a-z]*) ;;
            *) return 1 ;;
        esac
        [ -b "/dev/$disk" ] && IFS= read -r kind < "$node/device/type" && [ "$kind" = 0 ] || return 1
        set -- "$node"/device/scsi_device/*
        [ "$#" = 1 ] && [ -d "$1" ] || return 1
        address=${1##*/}
        printf '%s\n' "$address" | grep -Eq '^[0-9]+:[0-9]+:[0-9]+:[012]$' || return 1
        [ -z "$controller" ] || [ "$controller" = "${address%:*}" ] || return 1
        controller=${address%:*}
        IFS= read -r sectors < "$node/size" && IFS= read -r ro < "$node/ro" || return 1
        if [ "${address##*:}" != 0 ]; then
            set -- "$node"/"$disk"[0-9]*
            [ ! -e "$1" ] || return 1
        fi
        case "${address##*:}" in
            0)
                [ -z "$probe" ] && [ "$sectors" = "$((@RESULT_START@ + 4096))" ] &&
                [ "$ro" = 0 ] && matches_probe "$disk" || return 1
                probe=$disk ;;
            1)
                [ -z "$root" ] || return 1
                case "$sectors" in
                    @ROOT_SECTORS@) desktop=xfce ;;
                    @GNOME_ROOT_SECTORS@) desktop=gnome ;;
                    *) return 1 ;;
                esac
                root=$disk
                root_sectors=$sectors ;;
            2)
                [ -z "$storage" ] && [ "$ro" = 0 ] || return 1
                case "$sectors" in ''|0*|*[!0-9]*|??????????*) return 1 ;; esac
                [ "$((sectors % 2097152))" = 0 ] || return 1
                storage_gb=$((sectors / 2097152))
                [ "$storage_gb" -ge 4 ] && [ "$storage_gb" -le 64 ] || return 1
                IFS= read -r storage_seq < "$node/diskseq" && [ -n "$storage_seq" ] || return 1
                storage=$disk ;;
        esac
    done
    [ -n "$probe" ] && [ -n "$root" ] && [ -n "$storage" ]
}

if [ "$dual" = 1 ]; then
    [ "$version" = 6 ] && [ -s /runtime/gnome.py ] && desktop_disks || {
        echo 'FastCompute: unexpected desktop disks or runtime.'; poweroff -f; exit 1;
    }
else
    probe=
    root_sectors=@ROOT_SECTORS@
    for disk in sda sdb; do
        matches_probe "$disk" || continue
        [ -z "$probe" ] || { poweroff -f; exit 1; }
        probe=$disk
        if [ "$disk" = sda ]; then root=sdb; else root=sda; fi
    done
    [ -n "$probe" ] || { echo 'FastCompute: no matching report partition.'; poweroff -f; exit 1; }
fi
receipt=/dev/${probe}2

viewer_config() (
    # The initramfs root is RAM-only, outside the Ubuntu overlay. Never put the
    # binary record into a shell variable, argument, environment or receipt.
    umask 077
    set -C
    copied=0
    dd if="$receipt" bs=1 skip=512 count=36 > /fc-renter 2>/dev/null && copied=1
    if [ "$dual" = 1 ]; then
        dd if="$receipt" bs=1 skip=548 count=476 > /fc-selection 2>/dev/null || copied=0
    fi
    # Clear the whole sector even on a short read, before any workload runs.
    dd if=/dev/zero of="$receipt" bs=512 seek=1 count=1 conv=notrunc || exit 1
    sync || exit 1
    [ "$copied" = 1 ] && [ -f /fc-renter ] && [ "$(wc -c < /fc-renter)" -eq 36 ] &&
    [ "$(dd if="$receipt" bs=512 skip=1 count=1 2>/dev/null | tr -cd '\000' | wc -c)" -eq 512 ] || exit 1
    if [ "$dual" = 1 ]; then
        # Only the public, zero-padded selection can leave this subshell. Reject
        # mismatched disks before formatting anything. Windows checks the exact
        # static RAM allocation; Linux excludes memory reserved by the kernel.
        LD_LIBRARY_PATH=/usr/lib timeout 5 python3.12 -I -S -B -c '
import os, sys
data = sys.stdin.buffer.read()
text = data.rstrip(b"\0").decode("ascii")
parts = text.split(":")
if len(data) != 476 or len(parts) != 5:
    raise SystemExit(1)
digest, desktop, cores, ram, storage = parts
roots = {"xfce": "@XFCE_ROOT_HASH@", "gnome": "@GNOME_ROOT_HASH@"}
layout = "xfce" if desktop == "server" else desktop
if (not digest or digest != roots.get(layout)
        or [layout, storage] != sys.argv[1:] or cores != str(os.cpu_count())
        or not 2 <= int(cores) <= 64 or ram not in {str(n) for n in range(4, 257)}):
    raise SystemExit(1)
usable = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
assigned = int(ram) << 30
if not assigned * 7 // 8 <= usable <= assigned:
    raise SystemExit(1)
print(text)
' "$desktop" "$storage_gb" < /fc-selection && rm /fc-selection || exit 33
    fi
)
config_ok=1
if [ "$version" -ge 5 ]; then
    selection=$(viewer_config) || {
        # Only a rejected public selection after key erasure can be reported.
        [ "$?" = 33 ] && [ "$version" = 6 ] || { poweroff -f; exit 1; }
        config_ok=0
    }
    if [ "$dual" = 1 ] && [ "$config_ok" = 1 ]; then
        # Server shares the smaller root. Only the validated record selects it.
        case "$selection" in *:server:*) desktop=server ;; esac
    fi
fi

health_pid=
if [ "$version" = 6 ]; then
    # A private PID 1 child, outside /ubuntu. Pass only the checked marker on
    # stdin; no broker descriptors, environment, diagnostics or report pipe.
    (
        ulimit -c 0 || exit 1
        export LD_LIBRARY_PATH=/usr/lib
        exec python3.12 -I -S -B /health.py "$receipt" "$root" "${storage-}"
    ) 3<&- 4<&- 5<&- >/dev/null 2>&1 <<EOF &
$marker
EOF
    health_pid=$!
fi

desktop_runtime() {
    # Only link the pinned runtime into Ubuntu's RAM overlay. Never replace a
    # system library or depend on a probe-specific LD_LIBRARY_PATH.
    for file in /runtime/lib/lib*.so* /runtime/drivers/@ARC_DIRECTORY@/lib*.so*; do
        [ -f "$file" ] &&
        ln -s "/usr/lib/wsl/${file#/runtime/}" "/ubuntu/usr/lib/x86_64-linux-gnu/${file##*/}" || return 1
    done
    if [ "$desktop" = server ]; then
        [ -s /runtime/server.py ] || return 1
        # The small root has Gallium and GLX but no EGL loader or vendor.
        for lib in libEGL.so.1 libEGL_mesa.so.0; do
            [ -s "/runtime/egl/$lib" ] &&
            ln -s "/usr/lib/wsl/egl/$lib" "/ubuntu/usr/lib/x86_64-linux-gnu/$lib" || return 1
        done
        [ -s /runtime/egl/50_mesa.json ] && mkdir -p /ubuntu/usr/share/glvnd/egl_vendor.d &&
        ln -s /usr/lib/wsl/egl/50_mesa.json /ubuntu/usr/share/glvnd/egl_vendor.d/50_mesa.json || return 1
        tools=arc-check
        shortcut=
    elif [ "$desktop" = gnome ]; then
        # GNOME runs without Xwayland. Its applications cannot use the Xvnc bridge.
        tools=arc-check
        shortcut=fastcompute-arc.desktop
    else
        tools='glxinfo glxgears arc-check'
        shortcut=glxgears.desktop
        mkdir /ubuntu/usr/share/doc/mesa-utils-bin &&
        ln -s /usr/lib/wsl/mesa-utils-copyright /ubuntu/usr/share/doc/mesa-utils-bin/copyright || return 1
    fi
    for tool in $tools; do
        [ -x "/runtime/$tool" ] && ln -s "/usr/lib/wsl/$tool" "/ubuntu/usr/local/bin/$tool" || return 1
    done
    [ -n "$shortcut" ] || return 0
    [ -s "/runtime/$shortcut" ] &&
    ln -s "/usr/lib/wsl/$shortcut" "/ubuntu/usr/share/applications/$shortcut"
}

guest_storage() (
    target=/ubuntu/home/fc/Storage
    [ ! -L /ubuntu/home ] && [ ! -L /ubuntu/home/fc ] && mkdir "$target" || exit 1
    # Keep the same disk open through verification, format and mount. Check
    # every byte, not just filesystem signatures or an empty partition table.
    exec 5<"/dev/$storage" || exit 1
    LD_LIBRARY_PATH=/usr/lib timeout 120 python3.12 -I -S -B -c '
import sys
zero = bytes(4 << 20)
block = bytearray(len(zero))
for _ in range(int(sys.argv[1]) * 512 // len(zero)):
    if sys.stdin.buffer.readinto(block) != len(block) or block != zero:
        raise SystemExit(1)
if sys.stdin.buffer.read(1):
    raise SystemExit(1)
' "$((storage_gb * 2097152))" <&5 &&
    sequence=$(cat "/sys/block/$storage/diskseq") && [ "$sequence" = "$storage_seq" ] || exit 1
    timeout 20 chroot /ubuntu /usr/sbin/mkfs.ext4 -q -m 0 -E nodiscard /proc/self/fd/5 </dev/null || exit 51
    mount -t ext4 -o rw,nosuid,nodev /proc/self/fd/5 "$target" &&
    chown 1000:1000 "$target" && chmod 700 "$target" || exit 52
)

dual_desktop() {
    mount -o remount,bind,ro,nosuid,nodev /runtime /ubuntu/usr/lib/wsl || return 1
    if [ "$desktop" = gnome ]; then
        # The stock image deliberately leaves this empty. Write only to the overlay.
        setup_failure=machine-id-failed
        id=/ubuntu/etc/machine-id
        [ -f "$id" ] && [ ! -L "$id" ] && [ ! -s "$id" ] || return 1
        machine=$(tr -d '-' < /proc/sys/kernel/random/uuid) || return 1
        [ "${#machine}" = 32 ] || return 1
        case "$machine" in *[!0-9a-f]*|00000000000000000000000000000000) return 1 ;; esac
        printf '%s\n' "$machine" > "$id" && chmod 444 "$id" || return 1
    fi
    guest_storage || {
        case "$?" in
            51) setup_failure=storage-format-failed ;;
            52) setup_failure=storage-mount-failed ;;
            *) setup_failure=storage-check-failed ;;
        esac
        return 1
    }
}

ubuntu() {
    # Neither desktop modifies the stock ext4 filesystem. Its overlay lives in RAM.
    setup_failure=mount-failed
    [ -b "/dev/$root" ] && [ "$(cat "/sys/class/block/$root/size")" = "$root_sectors" ] &&
    mount -t ext4 -o ro,noload "/dev/$root" /base &&
    mount -t tmpfs -o size=768m tmpfs /ram &&
    mkdir /ram/upper /ram/work &&
    mount -t overlay -o lowerdir=/base,upperdir=/ram/upper,workdir=/ram/work overlay /ubuntu &&
    mkdir -p /ubuntu/usr/lib/wsl /ubuntu/tmp/.X11-unix /dev/shm &&
    chmod 1777 /ubuntu/tmp/.X11-unix &&
    mount --bind /runtime /ubuntu/usr/lib/wsl &&
    mount --bind /dev /ubuntu/dev &&
    mount -t tmpfs -o mode=1777,size=128m tmpfs /ubuntu/dev/shm &&
    mount -t proc proc /ubuntu/proc &&
    mount --bind /sys /ubuntu/sys || return 1
    [ "$version" = 6 ] || return 0
    setup_failure=runtime-setup-failed
    desktop_runtime || return 1
    [ "$dual" != 1 ] || dual_desktop
}

workload() {
    ulimit -c 0
    # Run as the unprivileged desktop user, not the initramfs or a login session.
    chown 1000:1000 /dev/dxg && chmod 600 /dev/dxg || return 31
    set -- timeout 90
    program=gl.py
    if [ "$version" -ge 5 ]; then
        [ ! -L /ubuntu/run ] && mkdir -p /ubuntu/run &&
        mkdir /ubuntu/run/fc-pv && chmod 700 /ubuntu/run/fc-pv &&
        chown 1000:1000 /ubuntu/run/fc-pv || return 32
        set -- timeout 125
    fi
    if [ "$version" = 6 ]; then
        # Both Bash and VTE need devpts; the guest has no udev or systemd.
        mkdir -p /ubuntu/dev/pts &&
        mount -t devpts -o nosuid,noexec,ptmxmode=0666,mode=0620,gid=5 devpts /ubuntu/dev/pts &&
        ln -s /proc/self/fd /ubuntu/dev/fd &&
        ln -s /proc/self/fd/0 /ubuntu/dev/stdin &&
        ln -s /proc/self/fd/1 /ubuntu/dev/stdout &&
        ln -s /proc/self/fd/2 /ubuntu/dev/stderr || return 34
        if [ "$dual" = 1 ]; then
            export FC_PV_DESKTOP="$desktop" FC_PV_STORAGE_GB="$storage_gb" FC_PV_SELECTION="$selection"
        fi
        program=desktop.py
        # The desktop is tied to the renewable host lease.
        # Its startup and the shutdown after a link cut remain bounded.
        set --
    fi
    set -- "$@" chroot /ubuntu /usr/bin/setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs
    if [ "$version" != 6 ]; then
        set -- "$@" /usr/bin/env LD_LIBRARY_PATH=/usr/lib/wsl/lib:/usr/lib/wsl/drivers/@ARC_DIRECTORY@
    fi
    set -- "$@" /usr/bin/python3 -I -S -B "/usr/lib/wsl/$program" "$version"
    if [ "$version" -ge 5 ]; then
        # Redirect the group, not exec: a failed special-builtin redirect can
        # kill the receipt writer before it reports 33. Only the broker gets fd 4.
        {
            rm /fc-renter 4<&- || return 33
            HOME=/home/fc USER=fc LC_ALL=C "$@" </dev/null
            return "$?"
        } 4</fc-renter || return 33
    fi
    HOME=/home/fc USER=fc LC_ALL=C "$@" </dev/null
}

guest_failure() {
    # Only a shell status can enter the receipt, never the child's output.
    case "$1" in
        129|1[3-8][0-9]|19[0-2]) status="guest-signal-$(($1 - 128))" ;;
        [1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5]) status="guest-exit-$1" ;;
        *) status=guest-exit-1 ;;
    esac
}

desktop_status() {
    # A shell substitution drops trailing newlines and NULs. Neither is an
    # empty error receipt; append the exit code before capturing the bytes.
    response=$({
        desktop_exit=0
        workload || desktop_exit=$?
        printf ':%s' "$desktop_exit"
    } | tr '\000' '?') || { guest_failure "$?"; return; }
    case "$response" in
        *:0)
            status=$(printf '%s' "${response%:0}")
            # A zero exit without the success receipt fails validation here.
            [ "$status" = desktop-closed ] || { guest_failure "$?"; return; }
            if [ "$dual" = 1 ]; then status="$status:$selection"; fi ;;
        :21) status=arc-failed ;;
        :22) status=display-failed ;;
        :23) status=xfce-failed ;;
        :24) status=terminal-failed ;;
        :25) status=link-failed ;;
        :26) status=glx-failed ;;
        :27) status=gnome-failed ;;
        :31) status=device-access-failed ;;
        :32) status=workspace-failed ;;
        :33) status=config-failed ;;
        :34) status=devpts-failed ;;
        :1|:35|:126|:127) status=broker-failed ;;
        :36) status=isolation-failed ;;
        :37) status=vsock-failed ;;
        :38) status=auth-failed ;;
        :41) status=gnome-setup-failed ;;
        :42) status=pipewire-failed ;;
        :43) status=gnome-shell-failed ;;
        :44) status=gnome-capture-failed ;;
        :45) status=gnome-app-failed ;;
        :46) status=gnome-viewer-failed ;;
        :47) status=gnome-input-failed ;;
        *) guest_failure "${response##*:}" ;;
    esac
}

report="FCPV$version:$nonce:$(uname -r):$bus:$global:$adapter:$render:$compute:$dxg"
if [ "$version" != 1 ]; then
    result=$(LD_LIBRARY_PATH=/usr/lib timeout 15 python3.12 -I -S -B /dxg.py) || result=probe-failed
    report="$report:1:$loaded:$result"
    if [ "$version" -ge 3 ]; then
        status=no-arc
        case "$bus:$global:$adapter:$render:$dxg:$loaded:$result" in
            1:1:1:1:1:1:id-00008086-00007d55-????????:active)
                if [ "$config_ok" != 1 ]; then
                    status=config-failed
                elif ubuntu; then
                    if [ "$version" = 4 ] || [ "$version" = 5 ]; then
                        status=$(workload 3>/ram/sheet.bgrx) || guest_failure "$?"
                    elif [ "$version" = 6 ]; then
                        desktop_status
                    else
                        status=$(workload) || guest_failure "$?"
                    fi
                else
                    status=$setup_failure
                fi ;;
        esac
        report="$report:$status"
    fi
fi
if [ -n "$health_pid" ]; then
    # Wake for one last sample, then reap before the independent final receipt.
    kill -TERM "$health_pid" 2>/dev/null
    wait "$health_pid" || echo 'FastCompute: guest health sampling unavailable.' >&2
fi
echo "$report"

has_sheet() {
    case "$version:$status" in
        4:*:motion-3:circuit-21-3:orbit-320x200:*) return 0 ;;
        5:*)
            case "$status" in *[!a-z0-9:-]*) return 1 ;; esac
            printf '%s\n' "$status" | grep -Eq '^d3d12-arc:65536:[0-9a-f]{64}:motion-3:pointer-(2[4-9]|3[0-9]|40)-(13[4-9]|14[0-9]|150):circuit-19-3:orbit-320x200:[0-9a-f]{64}$' ;;
        *) return 1 ;;
    esac
}

[ "${#report}" -le 512 ] && [ "$(dd if="$receipt" bs=1 count=${#marker} 2>/dev/null)" = "$marker" ] || { poweroff -f; exit 1; }
if has_sheet; then
    if [ "$version" = 5 ]; then
        [ "$(wc -c < /ram/sheet.bgrx)" -eq 1024000 ] || { poweroff -f; exit 1; }
    fi
    # Four raw pictures fit after the receipt in its single 1 MiB result block.
    dd if=/ram/sheet.bgrx of="$receipt" bs=512 seek=1 count=2000 conv=notrunc || { poweroff -f; exit 1; }
fi
printf '%s' "$report" | dd of="$receipt" bs=512 conv=sync,notrunc || poweroff -f
sync
poweroff -f
