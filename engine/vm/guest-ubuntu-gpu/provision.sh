#!/bin/sh
# Turns a finished FastCompute Ubuntu 26.04 or 26.10 desktop into one that also starts through Windows' Host Compute
# System (the way WSL starts) and can use the host's graphics card there. It runs as root INSIDE that desktop PC, which was
# started the normal way in QEMU and has internet, with the files of this folder next to it:
#   bash /root/fc-gpu-build/provision.sh         does the work and leaves the results in /root/fc-gpu-build/out:
#                                                vmlinuz, initrd.img and result.json (vmlinux, lsinitrd.txt are extras)
#   bash /root/fc-gpu-build/provision.sh clean   AFTER the results were copied out, as the very last thing: removes
#                                                logins, password, host keys, logs, caches and /root/fc-gpu-build.
#                                                Then switch the PC off (nobody can log in again).
# Lines "FCB:<percent>:<text>" tell how far it is, "FCB:failed:<why>" comes before a non-zero exit code. After a
# failure start again with a fresh copy of the desktop's disk.
#
# WHAT IT NEEDS FROM THE INTERNET: downloads.json has every address, size and SHA-256 (the "guest" ones). It takes
# them from the folder dl next to it, fetches what is missing there, and stops at a file with a wrong hash:
#   asb-dxgkrnl       the /dev/dxg driver, as source code     github.com/jamesstringer90/asb-dxgkrnl   GPL-2.0
#                     (changed by dxgkrnl.patch, which says why)
#   wsl-mesa.tar.zst  Mesa 26.2.6 with d3d12 and dzn (Vulkan)  github.com/jamesstringer90/appsandbox    MIT
#   MESA-LICENSE.txt  its licence text                         the same place
#   5 .deb packages   Intel's OpenCL/Level Zero 26.44.40734.8  github.com/intel/compute-runtime and     MIT
#                     and compiler 2.43.9                      github.com/intel/intel-graphics-compiler
# From Ubuntu's own archive, checked by apt's signatures: gcc, make and patch (removed again), Ubuntu's newest Mesa, libze1,
# libze-intel-gpu-raytracing, ocl-icd-libopencl1, libllvm21, mesa-utils, vulkan-tools and clinfo.
# From this folder: fc-mesa.tar.xz, Ubuntu's Mesa 26.2.4 with FastCompute's repairs for Intel cards (the changes and the
# licences are in it).
# NEVER in the image: the host's graphics driver files and Microsoft's libd3d12 and libdxcore (the "wsl-lib" ones in
# downloads.json). They stay on the host, which shares them read-only with the running PC.
set -eu
umask 022
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a LC_ALL=C
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# name, SHA-256, SHA-256 of the unpacked tar (GitHub makes that archive anew, so its packing could change) or -, address
downloads() {
	python3 -I - "$SRC/downloads.json" <<'EOF'
import json, sys
for d in json.load(open(sys.argv[1], encoding="utf-8")):
    if d["for"] == "guest":
        print(d["name"], d["sha256"], d.get("tarSha256", "-"), d["url"])
EOF
}
INTEL="intel-igc-core-2 intel-igc-opencl-2 intel-opencl-icd libigdgmm12 libze-intel-gpu1"

SRC=$(cd "$(dirname "$0")" && pwd)
W=$SRC/work
OUT=$SRC/out
K=$(uname -r)
KV=${K%-*}
APT="apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o Acquire::Retries=3 -o DPkg::Lock::Timeout=300"
WHY=

step() { echo "FCB:$1:$2"; }
die() {
	WHY=$1
	exit 1
}

# Ubuntu's mirrors are sometimes a few minutes out of step with each other: read the lists again and retry.
apt_try() {
	n=1
	until "$@"; do
		[ "$n" -lt 4 ] || return 1
		n=$((n + 1))
		sleep 5
		apt-get -q update >/dev/null 2>&1 || true
	done
}

right() { # <file> <hash> <hash of the unpacked tar, or ->
	[ -f "$1" ] || return 1
	is=$(sha256sum <"$1")
	[ "${is%% *}" != "$2" ] || return 0
	[ "$3" != - ] || return 1
	is=$(gzip -dc "$1" 2>/dev/null | sha256sum)
	[ "${is%% *}" = "$3" ]
}

get() { # <name> <hash> <hash of the unpacked tar, or -> <address>: puts the checked file into $W/dl
	if right "$SRC/dl/$1" "$2" "$3"; then
		cp "$SRC/dl/$1" "$W/dl/$1"
		return 0
	fi
	PROXY=
	eval "$(apt-config shell PROXY Acquire::https::Proxy)"
	for t in 1 2 3 4; do
		if curl -fsSL --proto '=https' ${PROXY:+--proxy "$PROXY"} --connect-timeout 30 --speed-limit 1000 --speed-time 60 -o "$W/dl/$1" "$4" &&
			right "$W/dl/$1" "$2" "$3"; then
			return 0
		fi
		rm -f "$W/dl/$1"
		sleep $((t * 3))
	done
	die "could not download $1, or it isn't the expected file"
}

installed() { # <pattern>: names of the installed packages
	dpkg-query -W -f '${Package} ${db:Status-Abbrev}\n' "$1" 2>/dev/null | awk '$2 == "ii" { print $1 }' | sort -u
}

setup() {
	[ "$(id -u)" = 0 ] || die "this needs root"
	[ -x /usr/local/bin/fc-desktop ] && [ -f /usr/local/sbin/fc-seed-apply ] || die "this isn't a FastCompute Ubuntu desktop"
	grep -Eq '^VERSION_ID="26\.(04|10)"' /etc/os-release || die "this isn't Ubuntu 26.04 or 26.10"
	[ -f "/boot/vmlinuz-$K" ] || die "the kernel file of $K is missing"
	rm -rf "$W" "$OUT"
	install -d -m 0755 "$W" "$W/dl" "$W/empty" "$OUT"

	step 2 "getting ready"
	# snapd would log in to its store and keep that login in the image; the others take apt's lock.
	systemctl stop snapd.socket snapd.service packagekit.service fwupd.service fwupd-refresh.timer apt-daily.timer \
		apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service unattended-upgrades.service >/dev/null 2>&1 || true
	apt_try apt-get -q update || die "Ubuntu's package lists could not be read"

	step 8 "downloading the graphics parts"
	downloads >"$W/list"
	[ -s "$W/list" ] || die "downloads.json lists nothing"
	while read -r name hash tar url; do get "$name" "$hash" "$tar" "$url" </dev/null; done <"$W/list"

	step 25 "building the graphics card driver"
	[ -d "/lib/modules/$K/build" ] || apt_try $APT install --no-install-recommends "linux-headers-$K" || die "the kernel headers are missing"
	dpkg-query -W -f '${Package}\n' | sort -u >"$W/before"
	apt_try $APT install --no-install-recommends gcc make patch >"$W/log" 2>&1 || { tail -n 20 "$W/log"; die "the compiler could not be installed"; }
	dpkg-query -W -f '${Package}\n' | sort -u >"$W/after"
	install -d "$W/dxg"
	tar -xzf "$W/dl/asb-dxgkrnl.tar.gz" -C "$W/dxg" --strip-components=1 --no-same-owner
	patch --no-backup-if-mismatch -p1 -d "$W/dxg" <"$SRC/dxgkrnl.patch" >"$W/log" 2>&1 || { tail -n 20 "$W/log"; die "the graphics card driver could not be changed"; }
	cp -a "$W/dxg" "$W/dxg-src"
	make -C "/lib/modules/$K/build" "M=$W/dxg/src" "-j$(nproc)" modules >"$W/log" 2>&1 || { tail -n 40 "$W/log"; die "the graphics card driver could not be built"; }
	strip --strip-debug "$W/dxg/src/dxgkrnl.ko"
	install -D -m 0644 "$W/dxg/src/dxgkrnl.ko" "/lib/modules/$K/updates/dxgkrnl.ko"
	depmod -a "$K"
	case "$(modinfo -k "$K" -F vermagic dxgkrnl)" in "$K "*) ;; *) die "the graphics card driver doesn't match the kernel" ;; esac
	DXG=$(modinfo -k "$K" -F version dxgkrnl)
	# The source stays in the image: the GPL asks for it, and it is small.
	rm -rf "/usr/src/dxgkrnl-$DXG"
	mv "$W/dxg-src" "/usr/src/dxgkrnl-$DXG"
	chown -R root:root "/usr/src/dxgkrnl-$DXG"
	# shellcheck disable=SC2046
	$APT purge $(comm -13 "$W/before" "$W/after") >"$W/log" 2>&1 || { tail -n 20 "$W/log"; die "the compiler could not be removed"; }
	echo "dxgkrnl $DXG for $K"

	step 40 "updating Mesa"
	# Ubuntu's own Mesa draws OpenGL through /dev/dxg (d3d12), and gets security updates.
	mesa=$(dpkg-query -W -f '${Package} ${source:Package} ${db:Status-Abbrev}\n' | awk '$2 == "mesa" && $3 == "ii" { print $1 }' | sort -u)
	# shellcheck disable=SC2086
	apt_try $APT install --only-upgrade $mesa >"$W/log" 2>&1 || { tail -n 20 "$W/log"; die "Mesa could not be updated"; }
	[ -e /usr/lib/x86_64-linux-gnu/dri/d3d12_dri.so ] || die "Ubuntu's Mesa has no d3d12 driver"
	MESA=$(dpkg-query -W -f '${Version}' mesa-libgallium)

	step 55 "installing the compute parts"
	# Intel's own packages: Blender hides the card when the Intel driver is older than 26.x build 37435, as Ubuntu's is.
	apt_try $APT install --no-install-recommends "$W"/dl/*.deb ocl-icd-libopencl1 libze1 libze-intel-gpu-raytracing libllvm21 \
		mesa-utils vulkan-tools clinfo >"$W/log" 2>&1 || { tail -n 30 "$W/log"; die "the compute parts could not be installed"; }
	old=$(installed 'libigc2'; installed 'libigdfcl2')
	# shellcheck disable=SC2086
	[ -z "$old" ] || $APT purge $old >/dev/null
	# shellcheck disable=SC2086
	apt-mark hold $INTEL >/dev/null
	for p in $INTEL; do echo "$p $(dpkg-query -W -f '${Version}' "$p")"; done

	step 65 "installing Vulkan for the card"
	# Ubuntu's Mesa leaves out dzn (Vulkan on Direct3D 12), so that one comes from here. Only fc-gpu's settings use it.
	install -d "$W/mesa"
	tar --zstd -xf "$W/dl/wsl-mesa.tar.zst" -C "$W/mesa" --no-same-owner
	[ -f "$W/mesa/opt/wsl-mesa/share/vulkan/icd.d/dzn_icd.x86_64.json" ] || die "the Mesa archive has no Vulkan driver"
	rm -rf /opt/wsl-mesa
	mv "$W/mesa/opt/wsl-mesa" /opt/wsl-mesa
	(cd /opt/wsl-mesa && rm -rf include bin lib/x86_64-linux-gnu/pkgconfig lib/x86_64-linux-gnu/libspirv_to_dxil.a)
	install -m 0644 "$W/dl/MESA-LICENSE.txt" /opt/wsl-mesa/MESA-LICENSE.txt
	chown -R root:root /opt/wsl-mesa

	step 67 "installing the repaired OpenGL"
	# For Intel cards only, fc-gpu-mount decides. mesa-placed.patch in it says what is repaired and why.
	rm -rf /opt/fc-mesa
	tar -xJf "$SRC/fc-mesa.tar.xz" -C /opt --no-same-owner
	L=/opt/fc-mesa/lib/x86_64-linux-gnu
	for f in "$L"/libgallium-*.so "$L/libGLX_mesa.so.0" "$L/libEGL_mesa.so.0"; do
		[ -f "$f" ] || die "the repaired Mesa has no $(basename "$f")"
		if LD_LIBRARY_PATH=$L ldd "$f" | grep -F 'not found'; then die "the repaired Mesa needs a library that is missing"; fi
	done
	chown -R root:root /opt/fc-mesa

	step 70 "installing FastCompute's parts"
	cd "$SRC"
	S=/etc/systemd/system
	install -d -m 0755 /usr/local/libexec /etc/systemd/user-environment-generators /etc/systemd/system-generators
	install -m 0755 fc-find-disk fc-hv-modules fc-gpu-probe fc-gpu-launch /usr/local/libexec/
	install -m 0755 fc-seed-apply fc-unlock fc-swap fc-gpu-mount /usr/local/sbin/
	install -m 0755 fc-gpu fc-gpu-report /usr/local/bin/
	install -m 0644 fc-hv-modules.service fc-vsock-ssh.socket fc-vsock-ssh.service fc-vsock-poweroff.socket \
		'fc-vsock-poweroff@.service' fc-gpu-mount.service fc-gpu-wait.service "$S/"
	install -D -m 0644 fc-gnome-session.conf "$S/fc-gnome-session.service.d/10-fc-gpu.conf"
	for u in org.gnome.Shell@ gnome-remote-desktop-headless; do
		install -D -m 0644 cpu-drawn.conf "/etc/systemd/user/$u.service.d/10-fc-gpu.conf"
	done
	for u in NetworkManager-wait-online systemd-networkd-wait-online; do
		install -D -m 0644 no-network-wait.conf "$S/$u.service.d/10-fc-hv.conf"
	done
	install -m 0755 50-fc-gpu /etc/systemd/user-environment-generators/50-fc-gpu
	install -m 0644 fc-gpu.sh /etc/profile.d/fc-gpu.sh
	install -m 0644 fc-gpu.default /etc/default/fc-gpu
	# systemd's own "SSH over vsock" would take the same kind of socket with other rules.
	ln -sfn /dev/null /etc/systemd/system-generators/systemd-ssh-generator
	systemctl daemon-reload
	systemctl enable fc-hv-modules.service fc-vsock-ssh.socket fc-vsock-poweroff.socket fc-gpu-mount.service 2>&1
	systemd-analyze verify "$S/fc-hv-modules.service" "$S/fc-vsock-ssh.socket" "$S/fc-vsock-ssh.service" \
		"$S/fc-vsock-poweroff.socket" "$S/fc-vsock-poweroff@.service" "$S/fc-gpu-mount.service" "$S/fc-gpu-wait.service" 2>&1 | head -n 20
	ldconfig
	/usr/local/bin/fc-gpu-report | python3 -I -c 'import json, sys; json.load(sys.stdin)' || die "fc-gpu-report doesn't work"

	step 80 "fixing the kernel"
	# The kernel file lies on the host, so exactly this kernel's modules must stay: no update may replace or remove it.
	drop=$(installed 'linux-*' | grep -E -- '-[0-9]+\.[0-9]+\.[0-9]+-[0-9]+' | grep -vF -- "-$KV" || true)
	# shellcheck disable=SC2086
	[ -z "$drop" ] || $APT purge $drop >"$W/log" 2>&1 || { tail -n 20 "$W/log"; die "the old kernel could not be removed"; }
	keep=$(for p in "linux-image-$K" "linux-modules-$K" "linux-modules-extra-$K" "linux-headers-$K" "linux-headers-$KV"; do installed "$p"; done)
	# shellcheck disable=SC2086
	apt-mark manual $keep >/dev/null
	# shellcheck disable=SC2046,SC2086
	apt-mark hold $keep $(installed 'linux-*' | grep -E '^linux-(image-|headers-)?generic') >/dev/null
	[ -f "/boot/vmlinuz-$K" ] && [ -f "/lib/modules/$K/updates/dxgkrnl.ko" ] || die "the kernel's files are gone"
	echo "kept: $(apt-mark showhold | tr '\n' ' ')"

	step 85 "making the boot file"
	dracut --force --kver "$K" --conf "$SRC/initrd.conf" --confdir "$W/empty" "$OUT/initrd.img" >"$W/log" 2>&1 || { tail -n 30 "$W/log"; die "the boot file could not be made"; }
	lsinitrd "$OUT/initrd.img" >"$OUT/lsinitrd.txt" 2>&1
	for m in hv_vmbus hv_storvsc scsi_transport_fc hv_sock hv_utils hv_balloon vsock 9p 9pnet 9pnet_fd dxgkrnl sd_mod ext4 virtio_blk virtio_scsi virtio_pci virtio_net; do
		if tr - _ <"$OUT/lsinitrd.txt" | grep -q "/$m\.ko"; then
			echo "boot file has $m"
		elif tr - _ <"/lib/modules/$K/modules.builtin" | grep -q "/$m\.ko"; then
			echo "the kernel itself has $m"
		else
			die "the boot file has no $m"
		fi
	done
	cp "/boot/vmlinuz-$K" "$OUT/vmlinuz"
	sh "/usr/src/linux-headers-$KV/scripts/extract-vmlinux" "/boot/vmlinuz-$K" >"$OUT/vmlinux" || die "the kernel could not be unpacked"

	step 95 "cleaning up"
	apt-get clean
	rm -rf /var/lib/apt/lists/* /root/.cache/mesa_shader_cache*
	cd /
	VK=$(basename "$(ls /opt/wsl-mesa/lib/x86_64-linux-gnu/libgallium-*.so)" .so)
	OWN=$(basename "$(ls /opt/fc-mesa/lib/x86_64-linux-gnu/libgallium-*.so)" .so)
	# shellcheck disable=SC2046
	python3 -I - "$OUT/result.json" "$K" "$(findmnt -no PARTUUID /)" "$DXG" "$(modinfo -k "$K" -F vermagic dxgkrnl)" "$MESA" "${VK#libgallium-}" "${OWN#libgallium-}" \
		$(for p in $INTEL libze1 libze-intel-gpu-raytracing; do dpkg-query -W -f '${Package}=${Version}\n' "$p"; done) <<'EOF'
import json, os, re, sys
out, kernel, part, dxg, magic, mesa, vulkan, own = sys.argv[1:9]
if not re.fullmatch(r"[0-9a-fA-F-]{36}", part):
    sys.exit("the root partition has no PARTUUID")
result = {
    "kernel": kernel,
    # The Windows side adds the graphics card's own words (fcgpu=1 fcdrv=... fclxss=1 fclib=1) to this line.
    "cmdline": "initrd=\\initrd.img root=PARTUUID=" + part + " ro console=ttyS0,115200 panic=-1 pty.legacy_count=0 systemd.ssh_auto=no fchv=1",
    "rootPartuuid": part,
    "dxgkrnl": dxg,
    "mesa": "Ubuntu " + mesa + " (OpenGL: d3d12); " + own + " in /opt/fc-mesa (OpenGL for Intel cards); " + vulkan + " in /opt/wsl-mesa (Vulkan: dzn)",
    "vermagic": magic.strip(),
    "packages": dict(p.split("=", 1) for p in sys.argv[9:]),
}
with open(out + ".new", "w", encoding="utf-8") as f:
    json.dump(result, f, indent=2)
    f.write("\n")
os.replace(out + ".new", out)
EOF
	cat "$OUT/result.json"
	chmod 0644 "$OUT"/*
	rm -rf "$W"
	sync
	step 100 "done"
}

# The same clean-up as the desktop image's own setup (guest-ubuntu-desktop/provision-desktop.sh, step 85).
clean() {
	cd /
	loginctl terminate-user fc 2>/dev/null || true
	rm -rf /home/fc /root/.cache
	case "$SRC" in */fc-gpu-build) rm -rf "$SRC" ;; esac
	install -d -o fc -g fc -m 0750 /home/fc
	cp -a /etc/skel/. /home/fc/
	install -d -m 0700 /home/fc/data
	chown -R fc:fc /home/fc
	# Every mini-PC makes its own SSH host key and machine id at its first start, and gets its logins from its host.
	rm -f /etc/ssh/ssh_host_* /etc/ssh/authorized_keys/fc /etc/ssh/authorized_keys/fcnet
	echo 'fc:*' | chpasswd -e
	echo minipc >/etc/hostname
	: >/etc/machine-id
	install -d -m 0755 /var/lib/dbus
	ln -sfn /etc/machine-id /var/lib/dbus/machine-id
	apt-get clean
	rm -rf /var/lib/apt/lists/* /var/lib/cloud/* /var/log/installer /var/crash/* /root/.bash_history /tmp/* /var/tmp/* \
		/var/lib/fwupd/pki /var/lib/NetworkManager/*.lease
	find /var/log -path /var/log/journal -prune -o -type f -exec truncate -s 0 {} \;
	# (journald keeps the rest of this start in memory only; its old files can go then)
	journalctl --relinquish-var >/dev/null 2>&1 || true
	rm -rf /var/log/journal/*
	sync
	fstrim -a >/dev/null 2>&1 || true
	echo "FCB:100:clean, switch it off now"
}

ended() {
	rc=$?
	[ "$rc" = 0 ] || echo "FCB:failed:${WHY:-something went wrong, see the lines above}"
}

main() {
	trap ended EXIT
	case "${1:-}" in
	'') setup ;;
	clean) clean ;;
	*) die "usage: provision.sh [clean]" ;;
	esac
}

main "$@"
exit 0
