#!/bin/sh
# FastCompute Ubuntu desktop image (fc-ubuntu-v2) provisioning.
# Runs once as root inside the builder VM: cloud-init (NoCloud) runs it as user-data. The other files are on the
# same "cidata" disk; fc-unlock, fc-lock, fc-seed-apply, sshd_config, proxy.sh and sudoers-fc are shared with the
# Alpine image (engine/vm/guest). Progress goes to the serial console as "FCB:<percent>:<text>"; the host watches
# for "FCB:100:done" (or "FCB-ERROR:") and waits for the power-off.
#
# The login prompt on the serial console (serial-getty) "hangs up" the console when it starts. If that happened
# after this script opened the console, every later write failed and the script died without a word (the build
# then hung at "stopping automatic updates", 8 Dec 2026). So: no login prompt on the console (a mini-PC never needs
# one), switched off before the console is opened.
systemctl mask --now serial-getty@ttyS0.service >/dev/null 2>&1 || true
exec </dev/null >/dev/ttyS0 2>&1
set -eu
export DEBIAN_FRONTEND=noninteractive
APT="apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o Acquire::Retries=3"

ok=0
NETMON=
finish() {
	rc=$?
	# Never stop half way here: the host waits for this power-off.
	set +e
	[ -n "$NETMON" ] && kill "$NETMON" 2>/dev/null
	if [ "$ok" = 1 ]; then echo "FCB:100:done"; else echo "FCB-ERROR:provisioning failed (exit $rc), see the log above"; fi
	sync
	(sleep 5; poweroff) </dev/null >/dev/null 2>&1 &
}
trap finish EXIT
step() { echo "FCB:$1:$2"; }

# The host's progress bar moves every second while this computer downloads (apt prints nothing while one big file
# comes in): the bytes received so far ("FCNET:<bytes>"), once a second, on the SECOND serial port (ttyS1, only the
# host reads it; the screen the renter sees, ttyS0, stays clean). If there is no ttyS1, nothing happens.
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

SRC=/mnt/fc-build
step 12 "mounting build files"
mkdir -p "$SRC"
mount -t vfat -o ro LABEL=cidata "$SRC" 2>/dev/null || mount -t vfat -o ro LABEL=CIDATA "$SRC"

step 14 "stopping automatic updates"
# Ubuntu's own updater may be running right after the first boot. Stopping it can take up to 30 minutes (its
# services wait for it), so: mask it, give it 20 seconds, then kill it, wait at most 2 minutes for the package
# locks, kill whatever still holds them, and let dpkg repair a half-finished install.
systemctl mask apt-daily.service apt-daily-upgrade.service apt-daily.timer apt-daily-upgrade.timer \
	unattended-upgrades.service motd-news.timer >/dev/null 2>&1 || true
timeout 20 systemctl stop apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service apt-daily.service \
	apt-daily-upgrade.service >/dev/null 2>&1 || true
systemctl kill --signal=SIGKILL apt-daily.service apt-daily-upgrade.service unattended-upgrades.service >/dev/null 2>&1 || true
pkill -9 -f unattended-upgrade >/dev/null 2>&1 || true
pkill -9 -f apt.systemd.daily >/dev/null 2>&1 || true
LOCKS="/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock"
waited=0
while fuser $LOCKS >/dev/null 2>&1 && [ "$waited" -lt 120 ]; do
	[ $((waited % 20)) -eq 0 ] && step 14 "waiting for Ubuntu's own updates to stop ($waited s)"
	sleep 2
	waited=$((waited + 2))
done
if fuser $LOCKS >/dev/null 2>&1; then
	step 14 "stopping Ubuntu's own updates"
	fuser -k -KILL $LOCKS >/dev/null 2>&1 || true
	sleep 2
fi
dpkg --configure -a

step 15 "updating the package index"
apt-get -o Acquire::Retries=3 update -q

step 20 "installing the base packages"
$APT install --no-install-recommends openssh-server sudo cryptsetup cryptsetup-bin e2fsprogs util-linux psmisc \
	bash curl ca-certificates gnupg python3 python3-pip python3-venv git nano htop zip unzip iproute2 dbus-x11

step 35 "installing the desktop"
$APT install --no-install-recommends xfce4-session xfwm4 xfce4-panel xfdesktop4 xfdesktop4-data xfce4-settings xfconf \
	thunar xfce4-terminal xfce4-notifyd xfce4-appfinder mousepad ristretto exo-utils \
	tigervnc-standalone-server elementary-xfce-icon-theme adwaita-icon-theme \
	fonts-dejavu-core fonts-liberation2 xfonts-base at-spi2-core
# Start straight into the normal panel (XFCE would otherwise ask "default or empty panel?" and the desktop waits),
# and open web links in Firefox and terminals in xfce4-terminal without asking.
install -d -m 0755 /etc/xdg/xfce4/xfconf/xfce-perchannel-xml
cp /etc/xdg/xfce4/panel/default.xml /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml
printf 'WebBrowser=firefox\nTerminalEmulator=xfce4-terminal\nFileManager=thunar\n' > /etc/xdg/xfce4/helpers.rc

step 50 "installing Firefox (from Mozilla, not a snap)"
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://packages.mozilla.org/apt/repo-signing-key.gpg -o /etc/apt/keyrings/packages.mozilla.org.asc
fpr=$(gpg -n -q --import --import-options import-show /etc/apt/keyrings/packages.mozilla.org.asc | awk '/pub/ { getline; gsub(/^ +| +$/, ""); print; exit }')
[ "$fpr" = 35BAA0B33E9EB396F59CA838C0BA5CE6DC6315A3 ] || { echo "Mozilla key fingerprint mismatch: $fpr"; exit 1; }
echo "deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main" > /etc/apt/sources.list.d/mozilla.list
printf 'Package: *\nPin: origin packages.mozilla.org\nPin-Priority: 1000\n' > /etc/apt/preferences.d/mozilla
apt-get update -q
$APT install --no-install-recommends firefox
install -d -m 0755 /etc/firefox/policies
cat > /etc/firefox/policies/policies.json <<'EOF'
{
  "policies": {
    "Proxy": { "Mode": "manual", "HTTPProxy": "127.0.0.1:3128", "UseHTTPProxyForAllProtocols": true, "Passthrough": "localhost, 127.0.0.1" },
    "DisableAppUpdate": true,
    "DisableTelemetry": true,
    "DontCheckDefaultBrowser": true,
    "OverrideFirstRunPage": "",
    "NoDefaultBookmarks": true
  }
}
EOF

step 58 "removing what a mini-PC does not need"
$APT purge snapd lxd-installer unattended-upgrades 2>/dev/null || true
$APT autoremove --purge

step 60 "creating users"
userdel -r ubuntu 2>/dev/null || true
groupdel ubuntu 2>/dev/null || true
groupadd -g 1000 fc
useradd -m -u 1000 -g fc -s /bin/bash -c "FastCompute renter" fc
useradd -r -M -d /nonexistent -g nogroup -s /usr/sbin/nologin fcnet
# "*" = no password but not locked (OpenSSH refuses locked "!" accounts without PAM).
echo 'fc:*' | chpasswd -e
echo 'fcnet:*' | chpasswd -e
install -d -o fc -g fc -m 0700 /home/fc/data

step 65 "installing FastCompute files"
install -d -m 0755 /usr/local/sbin /usr/local/bin
install -m 0755 "$SRC/fc-unlock" /usr/local/sbin/fc-unlock
install -m 0755 "$SRC/fc-lock" /usr/local/sbin/fc-lock
install -m 0755 "$SRC/fc-seed-apply" /usr/local/sbin/fc-seed-apply
install -m 0755 "$SRC/fc-swap" /usr/local/sbin/fc-swap
install -m 0755 "$SRC/fc-desktop" /usr/local/bin/fc-desktop
install -m 0644 "$SRC/fc-init.service" /etc/systemd/system/fc-init.service
install -m 0644 "$SRC/fc-swap.service" /etc/systemd/system/fc-swap.service
install -m 0644 "$SRC/sshd_config" /etc/ssh/sshd_config
rm -f /etc/ssh/sshd_config.d/*.conf
install -d -m 0755 /etc/ssh/authorized_keys
install -m 0644 "$SRC/proxy.sh" /etc/profile.d/fc-proxy.sh
install -m 0440 "$SRC/sudoers-fc" /etc/sudoers.d/fc
# (Ubuntu keeps poweroff in /usr/sbin)
echo 'fc ALL=(root) NOPASSWD: /usr/sbin/poweroff' > /etc/sudoers.d/fc-ubuntu
chmod 0440 /etc/sudoers.d/fc-ubuntu
cat > /etc/environment <<'EOF'
PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
http_proxy=http://127.0.0.1:3128
https_proxy=http://127.0.0.1:3128
HTTP_PROXY=http://127.0.0.1:3128
HTTPS_PROXY=http://127.0.0.1:3128
no_proxy=localhost,127.0.0.1
NO_PROXY=localhost,127.0.0.1
EOF
cat > /etc/apt/apt.conf.d/90fc-proxy <<'EOF'
Acquire::http::Proxy "http://127.0.0.1:3128";
Acquire::https::Proxy "http://127.0.0.1:3128";
EOF
cat > /etc/motd <<'EOF'
Welcome to your FastCompute PC (Ubuntu).
Your private files belong in ~/data (encrypted). Unlock it with: sudo fc-unlock
The internet comes from YOUR computer (the FastCompute app), not the host's.

EOF
chmod -x /etc/update-motd.d/* 2>/dev/null || true

step 70 "configuring services"
systemctl disable ssh.socket 2>/dev/null || true
rm -f /etc/systemd/system/ssh.service.d/00-socket.conf /etc/systemd/system/ssh.socket.d/addresses.conf
systemctl enable ssh.service fc-init.service fc-swap.service
systemctl mask unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer motd-news.timer 2>/dev/null || true
touch /etc/cloud/cloud-init.disabled
# The network: DHCP on the one virtual network card (cloud-init's own file matched the builder's card only).
rm -f /etc/netplan/50-cloud-init.yaml
cat > /etc/netplan/90-fastcompute.yaml <<'EOF'
network:
  version: 2
  ethernets:
    all-wired:
      match:
        name: "en*"
      dhcp4: true
      dhcp6: false
      optional: true
EOF
chmod 600 /etc/netplan/90-fastcompute.yaml
echo dm_crypt > /etc/modules-load.d/fc.conf
echo minipc > /etc/hostname
printf '127.0.0.1\tlocalhost minipc\n::1\t\tlocalhost\n' > /etc/hosts
# A mini-PC never asks which kernel to boot.
printf 'GRUB_TIMEOUT=0\nGRUB_TIMEOUT_STYLE=hidden\nGRUB_RECORDFAIL_TIMEOUT=0\n' > /etc/default/grub.d/99-fastcompute.cfg
update-grub

step 80 "checking the configuration"
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key </dev/null
install -d -m 0755 /run/sshd
sshd -t
visudo -c >/dev/null
modprobe dm_crypt
command -v Xvnc >/dev/null
command -v startxfce4 >/dev/null
command -v firefox >/dev/null
command -v exo-open >/dev/null
[ -s /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml ]

step 85 "cleaning up"
# Every mini-PC generates its own SSH host key on first boot.
rm -f /etc/ssh/ssh_host_*
apt-get clean
rm -rf /var/lib/apt/lists/* /var/lib/cloud/* /root/.bash_history /tmp/* /var/tmp/*
find /var/log -type f -exec truncate -s 0 {} \;
dpkg-query -W -f '${Package}-${Version}\n' | sort | sed 's/^/FCPKG:/'
umount "$SRC" || true
sync
fstrim -a >/dev/null 2>&1 || true
ok=1
