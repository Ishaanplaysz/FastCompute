#!/bin/sh
# FastCompute Ubuntu Desktop 26.04 and 26.10 images, step 2 of 2: the first start of the Ubuntu Desktop
# that Ubuntu's own installer has just put on the disk (step 1: autoinstall.yaml). Runs once as root (fc-build.service,
# from the "fcbuild" disk) and adds what every FastCompute mini-PC has: the users fc and fcnet, the renter's encrypted
# data disk (fc-unlock, fc-lock), encrypted swap (fc-swap), fc-setpass, fc-seed-apply, fc-init, the SSH rules, sudo
# with the rental's password, and internet only through the renter's own connection (shared with the other images:
# engine/vm/guest and engine/vm/guest-ubuntu), plus the private screen for GNOME (fc-desktop, fc-gnome-session).
# Ubuntu itself stays as the ISO installs it (GNOME with Ubuntu's look, its apps and snaps); only what makes no sense
# in a rented PC is turned off: the first-run wizard, crash reports, update pop-ups, screen lock and sleep, kdump.
# Progress goes to the serial console as "FCB:<percent>:<text>"; the host (engine/vm/base-image.js runBuilder) waits
# for "FCB:100:done" (or "FCB-ERROR:") and the power-off.
#
# No login prompt on the serial console: it would hang up the console this script writes to (8 Dec 2026, see
# engine/vm/guest-ubuntu/provision.sh). Step 1 masked it already; this is in case.
systemctl mask --now serial-getty@ttyS0.service >/dev/null 2>&1 || true
exec </dev/null >/dev/ttyS0 2>&1
# No systemd status lines on this console while it sets up: a "Job ... running" spinner (geoclue on 26.10) put its
# escape codes in front of "FCB:100:done" and the host never saw it (16 Dec 2026). 55 = SIGRTMIN+21 (status off).
kill -55 1 2>/dev/null || true
set -eu
export DEBIAN_FRONTEND=noninteractive
APT="apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o Acquire::Retries=3"
SRC=/run/fcbuild

ok=0
NETMON=
WHY=
STEP_PCT=0
STEP_TEXT=
finish() {
	rc=$?
	# Never stop half way here: the host waits for this power-off.
	set +e
	[ -n "$NETMON" ] && kill "$NETMON" 2>/dev/null
	# (on a line of its own, whatever was printed last)
	echo
	if [ "$ok" = 1 ]; then echo "FCB:100:done"; else echo "FCB-ERROR:${WHY:-setting up Ubuntu Desktop failed (exit $rc), see the log above}"; fi
	sync
	(sleep 5; poweroff) </dev/null >/dev/null 2>&1 &
}
trap finish EXIT
step() { STEP_PCT=$1; STEP_TEXT=$2; echo "FCB:$1:$2"; }

# apt with retries (Ubuntu's download servers sometimes lack files their lists name, 9 Dec 2026: see
# engine/vm/guest-ubuntu/provision.sh, where this comes from). Output still goes to the console as it comes (the
# host counts the parts it sets up).
APT_TRIES=4
apt_run() {
	{ "$@" 2>&1 && echo 0 >/tmp/fc-apt.rc || echo $? >/tmp/fc-apt.rc; } | tee /tmp/fc-apt.log
	return "$(cat /tmp/fc-apt.rc)"
}
apt_try() {
	try=1
	while :; do
		if apt_run "$@"; then return 0; else rc=$?; fi
		if grep -Eq 'held broken packages|Conflicts: |Breaks: ' /tmp/fc-apt.log; then
			WHY="two of the packages it installs do not fit together: $(grep -m1 -E 'Conflicts: |Breaks: ' /tmp/fc-apt.log | sed 's/^ *//' | tr -s ' ' | cut -c1-140)"
			return "$rc"
		fi
		if [ "$try" -ge "$APT_TRIES" ]; then
			if grep -Eq 'Unable to locate package|has no installation candidate' /tmp/fc-apt.log; then
				WHY="Ubuntu's package lists do not have a package it needs: $(grep -m1 -E 'Unable to locate package|has no installation candidate' /tmp/fc-apt.log | cut -c1-140)"
			else
				WHY="Ubuntu's download servers did not send every file it needs (tried $APT_TRIES times)"
			fi
			return "$rc"
		fi
		try=$((try + 1))
		echo "apt stopped (exit $rc), trying again ($try of $APT_TRIES)"
		echo "FCB:$STEP_PCT:$STEP_TEXT, try $try of $APT_TRIES"
		case " $* " in
			*" update "*) sleep $((try * 10)) ;;
			*)
				pick_servers "$@" || true
				sleep $((try * 10))
				dpkg --configure -a || true
				apt-get -o Acquire::Retries=3 update -q || true
				;;
		esac
	done
}
# For each server name, a machine that has every file the apt command "$@" still needs (an /etc/hosts line).
pick_servers() {
	command -v curl >/dev/null 2>&1 || return 0
	"$@" --print-uris -qq 2>/dev/null | sed -n "s/^'\([a-z]*:\/\/[^']*\)'.*/\1/p" | while read -r url; do
		[ -e "/var/cache/apt/archives/${url##*/}" ] || echo "$url"
	done > /tmp/fc-missing || true
	n=$(grep -c . /tmp/fc-missing || true)
	[ "$n" -gt 0 ] && [ "$n" -le 20 ] || return 0
	for host in $(sed 's#^[a-z]*://\([^/:]*\).*#\1#' /tmp/fc-missing | sort -u); do
		urls=$(grep "://$host/" /tmp/fc-missing || true)
		[ -n "$urls" ] || continue
		sed -i "/ $host # fc-build\$/d" /etc/hosts
		for ip in $(getent ahostsv4 "$host" | awk '{ print $1 }' | sort -u); do
			all=1
			for url in $urls; do
				curl -fsI -m 15 --resolve "$host:80:$ip" --resolve "$host:443:$ip" "$url" >/dev/null 2>&1 || { all=0; break; }
			done
			if [ "$all" = 1 ]; then
				echo "$ip $host # fc-build" >> /etc/hosts
				echo "$host: using $ip, it has the missing files"
				break
			fi
		done
	done
}

# The bytes this computer has received, once a second, on the second serial port (the host's bar moves during
# downloads too; see engine/vm/build-meter.js).
netmon() {
	while :; do
		awk 'NR > 2 { sub(/^ */, ""); split($0, a, ":"); if (a[1] != "lo") { split(a[2], b, " "); s += b[1] } }
			END { printf "FCNET:%.0f\n", s }' /proc/net/dev
		sleep 1
	done
}
if [ -c /dev/ttyS1 ]; then
	netmon >/dev/ttyS1 2>/dev/null &
	NETMON=$!
fi

echo "setting up: $(. /etc/os-release; echo "$PRETTY_NAME") ($(uname -r))"
[ -f "$SRC/provision-desktop.sh" ] || { WHY="the build files are missing"; exit 1; }

step 12 "waiting for Ubuntu's first start to finish"
# cloud-init up to its config stage (it makes the user fc). Its last stage (cloud-final) comes after multi-user.target,
# which waits for this setup: "cloud-init status --wait" would wait 10 minutes for nothing (15 Dec 2026).
timeout 600 systemctl start cloud-config.service >/dev/null 2>&1 || true
timeout 600 snap wait system seed.loaded || { WHY="Ubuntu's apps (snaps) did not get ready"; exit 1; }
snap list

step 14 "stopping automatic updates"
# Ubuntu's own updater may run right after the first start: mask it, stop it, wait at most 2 minutes for the package
# locks, then kill what still holds them and let dpkg finish a half-done install.
systemctl mask apt-daily.service apt-daily-upgrade.service apt-daily.timer apt-daily-upgrade.timer \
	unattended-upgrades.service motd-news.timer >/dev/null 2>&1 || true
timeout 20 systemctl stop apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service apt-daily.service \
	apt-daily-upgrade.service packagekit.service >/dev/null 2>&1 || true
pkill -9 -f unattended-upgrade >/dev/null 2>&1 || true
pkill -9 -f apt.systemd.daily >/dev/null 2>&1 || true
LOCKS="/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock"
waited=0
while fuser $LOCKS >/dev/null 2>&1 && [ "$waited" -lt 120 ]; do
	sleep 2
	waited=$((waited + 2))
done
fuser -k -KILL $LOCKS >/dev/null 2>&1 || true
dpkg --configure -a

step 15 "updating the package index"
apt_try apt-get -o Acquire::Retries=3 update -q

step 20 "installing the private screen and the usual tools"
# Xvnc (the screen the app shows) and the RDP viewer for GNOME Remote Desktop (fc-desktop), and the tools every
# FastCompute PC has (python3, git, nano, curl, htop, zip).
apt_try $APT install --no-install-recommends tigervnc-standalone-server freerdp-x11 libx11-protocol-perl gdebi openssh-server openssl \
	pipewire-pulse wireplumber pulseaudio-utils libopus0 \
	cryptsetup cryptsetup-bin e2fsprogs psmisc curl ca-certificates git nano htop zip unzip python3 python3-pip python3-venv
# Ubuntu 25.10 and newer use sudo-rs; the classic sudo (sudo.ws) is there too. The mini-PC's sudo rules (sudoers-fc)
# are made and checked for the classic one, so use it (as engine/vm/guest-ubuntu/provision.sh does).
if [ -x /usr/bin/sudo.ws ]; then
	for alt in sudo visudo sudoedit sudoreplay; do
		p=$(update-alternatives --list "$alt" 2>/dev/null | grep '\.ws$' | head -n 1)
		[ -n "$p" ] && update-alternatives --set "$alt" "$p" >/dev/null 2>&1 || true
	done
fi
echo "sudo: $(sudo -V 2>/dev/null | head -n 1)"

step 35 "turning off pop-ups a rented PC does not need"
# Crash reports (apport, whoopsie) and their dialogs, and the crash reports of the first start.
sed -i 's/^enabled=.*/enabled=0/' /etc/default/apport 2>/dev/null || true
systemctl mask apport.service apport-autoreport.path apport-autoreport.service whoopsie.service whoopsie.path \
	>/dev/null 2>&1 || true
rm -f /var/crash/* 2>/dev/null || true
# No crash-dump memory (kdump; the kernel command line is FastCompute's since step 1), no automatic upgrades, no
# update or Ubuntu Pro news, no firmware update checks (a virtual PC has no firmware to update).
systemctl mask kdump-tools.service kdump-tools-dump.service ua-timer.timer esm-cache.service fwupd-refresh.timer \
	>/dev/null 2>&1 || true
printf 'APT::Periodic::Update-Package-Lists "0";\nAPT::Periodic::Unattended-Upgrade "0";\n' > /etc/apt/apt.conf.d/20auto-upgrades
# In the renter's session: no "Software Updater", Ubuntu Pro, upgrade-report or usage-report windows. (The first-run
# wizard, "Welcome to Ubuntu", is marked as done for fc below.)
for u in update-notifier-crash.path update-notifier-release.path update-notifier-livepatch.path ubuntu-report.path \
	ubuntu-insights-collect.timer ubuntu-insights-upload.timer; do
	systemctl --global mask "$u" >/dev/null 2>&1 || true
done
install -d -m 0755 /etc/skel/.config/autostart
for d in update-notifier ubuntu-advantage-notification ubuntu-report-on-upgrade; do
	if [ -f "/etc/xdg/autostart/$d.desktop" ]; then
		printf '[Desktop Entry]\nType=Application\nName=%s\nHidden=true\n' "$d" > "/etc/skel/.config/autostart/$d.desktop"
	fi
done
echo yes > /etc/skel/.config/gnome-initial-setup-done
# Ubuntu's "What's new in Ubuntu <version>" (gnome-initial-setup --upgrade-user) has its own stamp; mask both first-login
# units as well (16 Dec 2026: it still opened on 26.04 with only the file above).
install -d -m 0755 /etc/skel/.config/gnome-initial-setup
touch "/etc/skel/.config/gnome-initial-setup/upgrade-$(. /etc/os-release; echo "$VERSION_ID")-done"
systemctl --global mask gnome-initial-setup-first-login.service gnome-initial-setup-upgrade-login.service >/dev/null 2>&1 || true
# GNOME's defaults: no screen lock, blank screen or sleep, no animations, no reports, the renter's internet.
install -m 0644 "$SRC/90_fastcompute.gschema.override" /usr/share/glib-2.0/schemas/90_fastcompute.gschema.override
glib-compile-schemas /usr/share/glib-2.0/schemas
# No "limited connectivity" checks against Ubuntu's server (the mini-PC has no direct internet).
install -d -m 0755 /etc/NetworkManager/conf.d
printf '[connectivity]\nenabled=false\n' > /etc/NetworkManager/conf.d/99-fastcompute.conf
# Apps (snaps) do not update themselves in the background (they would ask to close the app); the renter can still
# update them by hand: snap refresh.
snap refresh --hold || true

step 60 "creating users"
# fc is Ubuntu's first user (made by the installer, an administrator like on any Ubuntu PC). Its password comes from
# the FastCompute app for each rental (fc-setpass); until then it has none ("*", not locked: OpenSSH needs that).
id fc >/dev/null 2>&1 || { WHY="the installer did not make the user fc"; exit 1; }
[ "$(id -u fc)" = 1000 ] || { WHY="the user fc is not uid 1000"; exit 1; }
echo 'fc:*' | chpasswd -e
id fcnet >/dev/null 2>&1 || useradd -r -M -d /nonexistent -g nogroup -s /usr/sbin/nologin fcnet
echo 'fcnet:*' | chpasswd -e

step 65 "installing FastCompute files"
install -d -m 0755 /usr/local/sbin /usr/local/bin
install -m 0755 "$SRC/fc-unlock" /usr/local/sbin/fc-unlock
install -m 0755 "$SRC/fc-lock" /usr/local/sbin/fc-lock
install -m 0755 "$SRC/fc-setpass" /usr/local/sbin/fc-setpass
install -m 0755 "$SRC/fc-seed-apply" /usr/local/sbin/fc-seed-apply
install -m 0755 "$SRC/fc-swap" /usr/local/sbin/fc-swap
install -m 0755 "$SRC/fc-gnome-session" /usr/local/sbin/fc-gnome-session
install -m 0755 "$SRC/fc-desktop" /usr/local/bin/fc-desktop
install -m 0644 "$SRC/fc-init.service" /etc/systemd/system/fc-init.service
install -m 0644 "$SRC/fc-swap.service" /etc/systemd/system/fc-swap.service
install -m 0644 "$SRC/fc-gnome-session.service" /etc/systemd/system/fc-gnome-session.service
install -m 0644 "$SRC/sshd_config" /etc/ssh/sshd_config
rm -f /etc/ssh/sshd_config.d/*.conf
install -d -m 0755 /etc/ssh/authorized_keys
install -m 0644 "$SRC/proxy.sh" /etc/profile.d/fc-proxy.sh
install -m 0440 "$SRC/sudoers-fc" /etc/sudoers.d/fc
install -m 0440 "$SRC/sudoers-fc-desktop" /etc/sudoers.d/fc-desktop
# (Ubuntu keeps poweroff in /usr/sbin)
echo 'fc ALL=(root) NOPASSWD: /usr/sbin/poweroff' > /etc/sudoers.d/fc-ubuntu
chmod 0440 /etc/sudoers.d/fc-ubuntu
cat > /etc/environment <<'EOF'
PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin"
http_proxy=http://127.0.0.1:3128
https_proxy=http://127.0.0.1:3128
HTTP_PROXY=http://127.0.0.1:3128
HTTPS_PROXY=http://127.0.0.1:3128
no_proxy=localhost,127.0.0.1
NO_PROXY=localhost,127.0.0.1
EOF
# Firefox (Ubuntu's snap) goes through the renter's connection too, and skips its first-run pages.
install -d -m 0755 /etc/firefox/policies
cat > /etc/firefox/policies/policies.json <<'EOF'
{
  "policies": {
    "Proxy": { "Mode": "manual", "HTTPProxy": "127.0.0.1:3128", "UseHTTPProxyForAllProtocols": true, "Passthrough": "localhost, 127.0.0.1" },
    "DisableAppUpdate": true,
    "DisableTelemetry": true,
    "DontCheckDefaultBrowser": true,
    "OverrideFirstRunPage": ""
  }
}
EOF
cat > /etc/motd <<'EOF'
Welcome to your FastCompute PC (Ubuntu Desktop).
Your user is fc. Its password (for sudo) is in the FastCompute app: My stuff.
Your private files belong in ~/data (encrypted). Unlock it with: sudo fc-unlock
The internet comes from YOUR computer (the FastCompute app), not the host's.

EOF
chmod -x /etc/update-motd.d/* 2>/dev/null || true

step 70 "configuring services"
systemctl disable ssh.socket 2>/dev/null || true
rm -f /etc/systemd/system/ssh.service.d/00-socket.conf /etc/systemd/system/ssh.socket.d/addresses.conf
systemctl enable ssh.service fc-init.service fc-swap.service
# The installer's cloud-init settings (its user list) are not needed any more; cloud-init stays off.
rm -f /etc/cloud/cloud.cfg.d/99-installer.cfg
touch /etc/cloud/cloud-init.disabled
echo dm_crypt > /etc/modules-load.d/fc.conf
echo minipc > /etc/hostname
printf '127.0.0.1\tlocalhost minipc\n::1\t\tlocalhost ip6-localhost ip6-loopback\n' > /etc/hosts
systemctl set-default multi-user.target
# kdump-tools.cfg adds crashkernel= (320-512 MB kept back) to the kernel command line; kdump is off (step 35).
rm -f /etc/default/grub.d/kdump-tools.cfg
update-grub

step 80 "checking the configuration"
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key </dev/null
install -d -m 0755 /run/sshd
sshd -t
visudo -c >/dev/null
# The renter's password (fc-setpass) must work with this sudo: set one, check sudo takes it, then remove it again.
printf 'fc-check-12345\n' | /usr/local/sbin/fc-setpass >/dev/null
printf 'fc-check-12345\n' | su -s /bin/sh fc -c 'sudo -S -k -p "" true' >/dev/null 2>&1 || { WHY="sudo did not take the renter's password"; exit 1; }
su -s /bin/sh fc -c 'sudo -n /usr/local/sbin/fc-gnome-session status' >/dev/null 2>&1 || { WHY="fc may not start its desktop"; exit 1; }
echo 'fc:*' | chpasswd -e
modprobe dm_crypt
for c in Xvnc xfreerdp grdctl gnome-shell gdebi-gtk openssl ss perl flock /usr/libexec/gdm-new-session pipewire-pulse pactl parec; do
	command -v "$c" >/dev/null || { WHY="$c is missing"; exit 1; }
done
perl -MX11::Protocol -e 1 || { WHY="the X11 viewer resize module is missing"; exit 1; }
python3 -I -c 'import ctypes; ctypes.CDLL("libopus.so.0")' || { WHY="Opus is missing"; exit 1; }
# The desktop itself: start fc's GNOME session the way fc-desktop does, and wait for GNOME Shell.
systemctl start fc-gnome-session.service
up=0
for _ in $(seq 1 120); do
	if pgrep -u fc -x gnome-shell >/dev/null; then up=1; break; fi
	sleep 1
done
loginctl list-sessions --no-legend || true
systemctl stop fc-gnome-session.service || true
[ "$up" = 1 ] || { WHY="the GNOME desktop did not start"; journalctl -b -u fc-gnome-session -u gdm --no-pager -n 40 || true; exit 1; }
echo "GNOME Shell started for fc"
loginctl terminate-user fc 2>/dev/null || true
for _ in $(seq 1 30); do pgrep -u fc >/dev/null || break; sleep 1; done
pkill -KILL -u fc 2>/dev/null || true
sleep 1
# The renter's screen, the way the app opens it: fc-desktop as fc from a process without a login session (the renter's
# SSH login has none: sshd runs without PAM here), then the RDP viewer must stay connected to GNOME Remote Desktop.
for _ in $(seq 1 30); do [ -S /run/user/1000/bus ] || break; sleep 1; done
cp -a /etc/skel/. /home/fc/ && chown -R fc:fc /home/fc
asfc() {
	setpriv --reuid=fc --regid=fc --init-groups env -i HOME=/home/fc USER=fc LOGNAME=fc SHELL=/bin/bash \
		PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin "$@"
}
out=$(asfc /usr/local/bin/fc-desktop start 1280x800 2>&1) || true
echo "fc-desktop: $out"
seen=0
case "$out" in
*"ready 5901"*)
	for _ in $(seq 1 60); do
		# (only the RDP viewer connects to 3399; a refused viewer drops its connection within a second and retries)
		if ss -Htn state established '( dport = :3399 )' | grep -q .; then
			seen=$((seen + 1))
			[ "$seen" -ge 10 ] && break
		else
			seen=0
		fi
		sleep 1
	done
	;;
esac
grep -v dconf-CRITICAL /home/fc/.cache/fc-desktop.log 2>/dev/null | grep -E 'Graphics Pipeline|ERROR|lost GNOME|could not|did not' | tail -n 12 || true
journalctl -b --no-pager _UID=1000 2>/dev/null | grep -E 'remote-desktop.*(RDP|ERROR)' | tail -n 8 || true
asfc /usr/local/bin/fc-desktop stop || true
[ "$seen" -ge 10 ] || { WHY="the renter's screen did not show GNOME (fc-desktop: $(echo "$out" | tail -n 1 | cut -c1-100))"; exit 1; }
echo "the renter's screen works: VNC 5901 -> RDP 3399 -> GNOME, connected for 10 s"
loginctl terminate-user fc 2>/dev/null || true
for _ in $(seq 1 30); do pgrep -u fc >/dev/null || break; sleep 1; done
pkill -KILL -u fc 2>/dev/null || true
sleep 1

step 85 "cleaning up"
# fc's home as on a new Ubuntu PC (the check above started a session in it), with the FastCompute parts.
rm -rf /home/fc
install -d -o fc -g fc -m 0750 /home/fc
cp -a /etc/skel/. /home/fc/
install -d -m 0700 /home/fc/data
chown -R fc:fc /home/fc
# Every mini-PC makes its own SSH host key and machine id at its first start.
rm -f /etc/ssh/ssh_host_*
: > /etc/machine-id
# (Ubuntu 26.10 has no /var/lib/dbus any more: without it the link failed and the whole setup with it, 16 Dec 2026)
install -d -m 0755 /var/lib/dbus
rm -f /var/lib/dbus/machine-id
ln -s /etc/machine-id /var/lib/dbus/machine-id
# This setup: never again.
systemctl disable fc-build.service >/dev/null 2>&1 || true
rm -f /etc/systemd/system/fc-build.service
sed -i '/ # fc-build$/d' /etc/hosts
apt-get clean
rm -rf /var/lib/apt/lists/* /var/lib/cloud/* /var/log/installer /var/crash/* /root/.bash_history /tmp/* /var/tmp/*
# (the journal is cut by journald itself: truncating its open file would damage it)
find /var/log -path /var/log/journal -prune -o -type f -exec truncate -s 0 {} \;
journalctl --rotate >/dev/null 2>&1 || true
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
dpkg-query -W -f '${Package}-${Version}\n' | sort | sed 's/^/FCPKG:/'
snap list | awk 'NR > 1 { print "FCPKG:snap:" $1 "-" $2 }'
# The proxy for apt and snaps comes last (nothing here downloads after it).
cat > /etc/apt/apt.conf.d/90fc-proxy <<'EOF'
Acquire::http::Proxy "http://127.0.0.1:3128";
Acquire::https::Proxy "http://127.0.0.1:3128";
EOF
snap set system proxy.http=http://127.0.0.1:3128 proxy.https=http://127.0.0.1:3128 || true
umount "$SRC" 2>/dev/null || true
sync
fstrim -a >/dev/null 2>&1 || true
ok=1
