#!/bin/sh
# FastCompute base image (fc-base-v4) provisioning.
# Runs once as root inside the builder VM, delivered as NoCloud user-data by
# tiny-cloud. The other files in this folder are on the same "cidata" disk.
# Progress goes to the serial console as "FCB:<percent>:<text>"; the host
# watches for "FCB:100:done" (or "FCB-ERROR:") and waits for the power-off.
exec </dev/null >/dev/ttyS0 2>&1
set -eu

ok=0
finish() {
	if [ "$ok" = 1 ]; then echo "FCB:100:done"; else echo "FCB-ERROR:provisioning failed, see the log above"; fi
	sync
	# Power off after tiny-cloud and OpenRC have finished this boot.
	(sleep 5; poweroff) </dev/null >/dev/null 2>&1 &
}
trap finish EXIT
step() { echo "FCB:$1:$2"; }

SRC=/mnt/fc-build
step 12 "mounting build files"
mkdir -p "$SRC"
mount -t vfat -o ro LABEL=cidata "$SRC" 2>/dev/null || mount -t vfat -o ro LABEL=CIDATA "$SRC"

step 15 "updating the package index"
apk update

step 25 "installing packages"
apk add --no-progress openssh openssh-server sudo cryptsetup e2fsprogs blkid bash curl \
	ca-certificates python3 py3-pip git nano htop zip unzip ffmpeg
# The renter gets limited sudo only; doas would be a second way to root.
apk del --no-progress doas >/dev/null 2>&1 || rm -f /etc/doas.d/*.conf

step 60 "creating users"
deluser --remove-home alpine 2>/dev/null || true
delgroup alpine 2>/dev/null || true
addgroup -g 1000 fc
adduser -D -u 1000 -G fc -s /bin/bash -h /home/fc -g "FastCompute renter" fc
adduser -D -S -H -h /var/empty -G nogroup -s /sbin/nologin fcnet
# "*" = no password but not locked: OpenSSH (built without PAM) refuses locked ("!") accounts.
echo 'fc:*' | chpasswd -e
echo 'fcnet:*' | chpasswd -e
install -d -o fc -g fc -m 0700 /home/fc/data

step 65 "installing FastCompute files"
install -d -m 0755 /usr/local/sbin
install -m 0755 "$SRC/fc-unlock" /usr/local/sbin/fc-unlock
install -m 0755 "$SRC/fc-lock" /usr/local/sbin/fc-lock
install -m 0755 "$SRC/fc-setpass" /usr/local/sbin/fc-setpass
install -m 0755 "$SRC/fc-seed-apply" /usr/local/sbin/fc-seed-apply
install -m 0755 "$SRC/fc-init.openrc" /etc/init.d/fc-init
install -m 0755 "$SRC/fc-swap.openrc" /etc/init.d/fc-swap
install -m 0644 "$SRC/sshd_config" /etc/ssh/sshd_config
rm -f /etc/ssh/sshd_config.d/*.conf
install -d -m 0755 /etc/ssh/authorized_keys
install -m 0644 "$SRC/proxy.sh" /etc/profile.d/fc-proxy.sh
install -m 0440 "$SRC/sudoers-fc" /etc/sudoers.d/fc
cat > /etc/environment <<'EOF'
http_proxy=http://127.0.0.1:3128
https_proxy=http://127.0.0.1:3128
HTTP_PROXY=http://127.0.0.1:3128
HTTPS_PROXY=http://127.0.0.1:3128
no_proxy=localhost,127.0.0.1
NO_PROXY=localhost,127.0.0.1
EOF
cat > /etc/motd <<'EOF'
Welcome to your FastCompute mini-PC.
Your user is fc. Its password (for sudo) is in the FastCompute app: My stuff.
Your private files belong in ~/data (encrypted). Unlock it with: sudo fc-unlock
The internet comes from YOUR computer (the FastCompute app), not the host's.

EOF

step 70 "configuring services"
for s in tiny-cloud-boot tiny-cloud-early tiny-cloud-main tiny-cloud-final; do
	rc-update del "$s" boot >/dev/null 2>&1 || rc-update del "$s" default >/dev/null 2>&1 || true
done
touch /etc/tiny-cloud.disabled
rc-update del chronyd default >/dev/null 2>&1 || true
rc-update add fc-swap boot
rc-update add fc-init boot
rc-update add sshd default
grep -qx dm_crypt /etc/modules || echo dm_crypt >> /etc/modules
echo minipc > /etc/hostname
printf '127.0.0.1\tlocalhost localhost.localdomain minipc\n::1\t\tlocalhost localhost.localdomain\n' > /etc/hosts
sed -i 's/^#\{0,1\}key_types_to_generate=.*/key_types_to_generate="ed25519"/' /etc/conf.d/sshd

step 75 "configuring the bootloader"
mountpoint -q /boot || mount /boot
sed -i -e 's/^timeout:.*/timeout: 0/' \
	-e 's/ console=ttyAMA0,115200n8//' -e 's/ console=tty0//' /boot/limine/limine.conf
grep -q '^timeout: 0' /boot/limine/limine.conf

step 80 "checking the configuration"
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key </dev/null
sshd -t
visudo -c >/dev/null
# The renter's password (fc-setpass) must work with this sudo: set one, check sudo takes it, then remove it again.
printf 'fc-check-12345\n' | /usr/local/sbin/fc-setpass >/dev/null
printf 'fc-check-12345\n' | su -s /bin/sh fc -c 'sudo -S -k -p "" true' >/dev/null 2>&1 || { echo "sudo did not take the renter's password"; exit 1; }
echo 'fc:*' | chpasswd -e

step 85 "cleaning up"
# Every mini-PC generates its own SSH host key on first boot.
rm -f /etc/ssh/ssh_host_*
rm -rf /var/cache/apk/* /var/lib/cloud/* /var/lib/dhcpcd/* /root/.ash_history /tmp/* /var/tmp/*
find /var/log -type f -exec truncate -s 0 {} \;
apk info -v | sort | sed 's/^/FCPKG:/'
umount "$SRC" || true
sync
fstrim / >/dev/null 2>&1 || true
ok=1
