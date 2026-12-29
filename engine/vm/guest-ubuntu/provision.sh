#!/bin/sh
# FastCompute Ubuntu desktop image provisioning: Ubuntu 26.04 (fc-ubuntu2604-v4) and 26.10
# (fc-ubuntu2610-v4). The file "fc-variant" on the build disk says which ("ubuntu2604 newlook"). Every version gets
# Ubuntu's own look (Yaru, the Ubuntu font and wallpaper, a top bar and a dock on the left).
# V0.0.2.1: the same script makes the Ubuntu Servers (fc-ubuntu2604-srv-v1, fc-ubuntu2610-srv-v1;
# fc-variant "ubuntu2604 server"): everything except the desktop, Firefox and the private screen.
# Runs once as root inside the builder VM: cloud-init (NoCloud) runs it as user-data. The other files are on the
# same "cidata" disk; fc-unlock, fc-lock, fc-setpass, fc-seed-apply, sshd_config, proxy.sh and sudoers-fc are shared
# with the Alpine image (engine/vm/guest). Progress goes to the serial console as "FCB:<percent>:<text>"; the host
# watches for "FCB:100:done" (or "FCB-ERROR:") and waits for the power-off.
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
WHY=
STEP_PCT=0
STEP_TEXT=
finish() {
	rc=$?
	# Never stop half way here: the host waits for this power-off.
	set +e
	[ -n "$NETMON" ] && kill "$NETMON" 2>/dev/null
	if [ "$ok" = 1 ]; then echo "FCB:100:done"; else echo "FCB-ERROR:${WHY:-provisioning failed (exit $rc), see the log above}"; fi
	sync
	(sleep 5; poweroff) </dev/null >/dev/null 2>&1 &
}
trap finish EXIT
step() { STEP_PCT=$1; STEP_TEXT=$2; echo "FCB:$1:$2"; }

# Ubuntu's download servers are a group of machines behind one name. On 9 Dec 2026 four of the nine were missing files
# that the package lists already named ("404 Not Found" for libheif1 and libcups2t64, for over an hour), and apt stops
# at the first missing file: two image builds failed. So a failed apt step tries again (4 tries in all): first it
# asks every machine of that name for the files apt still needs and uses one that has them all, then it gets fresh
# package lists and runs the step again. Packages that don't fit together (10 Dec 2026: fonts-ubuntu and
# fonts-ubuntu-classic "Conflicts") are no server problem: trying again can't help, so it stops at once and says so.
APT_TRIES=4
# Runs apt "$@" with its output still going to the console as it comes (the host counts the parts it sets up), and a
# copy in /tmp/fc-apt.log; returns apt's own exit code (sh has no pipefail).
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

# The files the apt command "$@" still has to download: for each server name, use a machine that has all of them
# (an /etc/hosts line, removed again in step 70).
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
VARIANT=$(head -n 1 "$SRC/fc-variant" 2>/dev/null | tr -cd 'a-z0-9 ')
[ -n "$VARIANT" ] || VARIANT=ubuntu
NEWLOOK=0
case " $VARIANT " in *" newlook "*) NEWLOOK=1 ;; esac
# Ubuntu Server (V0.0.2.1, "ubuntu2604 server"): everything below except the desktop, Firefox and the private screen.
SERVER=0
case " $VARIANT " in *" server "*) SERVER=1 ;; esac
echo "building: $VARIANT ($(. /etc/os-release; echo "$PRETTY_NAME"))"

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
apt_try apt-get -o Acquire::Retries=3 update -q

step 20 "installing the base packages"
# (dbus-x11: only the desktop needs it)
X11=dbus-x11
[ "$SERVER" = 0 ] || X11=
apt_try $APT install --no-install-recommends openssh-server sudo cryptsetup cryptsetup-bin e2fsprogs util-linux psmisc \
	bash curl ca-certificates gnupg python3 python3-pip python3-venv git nano htop zip unzip iproute2 $X11
# Ubuntu 25.10 and newer use sudo-rs; the classic sudo (sudo.ws) is still there. The mini-PC's sudo rules
# (sudoers-fc) are made and checked for the classic one, so use it where both exist.
if [ -x /usr/bin/sudo.ws ]; then
	for alt in sudo visudo sudoedit sudoreplay; do
		p=$(update-alternatives --list "$alt" 2>/dev/null | grep '\.ws$' | head -n 1)
		[ -n "$p" ] && update-alternatives --set "$alt" "$p" >/dev/null 2>&1 || true
	done
fi
echo "sudo: $(sudo -V 2>/dev/null | head -n 1)"

if [ "$SERVER" = 1 ]; then
	step 35 "no desktop: this is Ubuntu Server"
else
step 35 "installing the desktop"
# Ubuntu's own look on every version: the Yaru theme, icons and mouse pointer, the Ubuntu font and wallpaper, a black
# top bar with the clock in the middle and a dock on the left (only what this Ubuntu has; the rest falls back).
# No see-through effects (compositing off) and no blinking cursors: less to redraw, so the screen feels quicker,
# also through private mode.
LOOK=""
for p in yaru-theme-gtk yaru-theme-icon ubuntu-wallpapers arc-theme; do
	if apt-cache show "$p" >/dev/null 2>&1; then LOOK="$LOOK $p"; fi
done
# The Ubuntu font: fonts-ubuntu, or fonts-ubuntu-classic where that is missing (26.04 has both, and they conflict).
if apt-cache show fonts-ubuntu >/dev/null 2>&1; then LOOK="$LOOK fonts-ubuntu"
elif apt-cache show fonts-ubuntu-classic >/dev/null 2>&1; then LOOK="$LOOK fonts-ubuntu-classic"; fi
apt_try $APT install --no-install-recommends xfce4-session xfwm4 xfce4-panel xfdesktop4 xfdesktop4-data xfce4-settings xfconf \
	thunar xfce4-terminal xfce4-notifyd xfce4-appfinder mousepad ristretto exo-utils gdebi \
	pulseaudio pulseaudio-utils libopus0 \
	tigervnc-standalone-server elementary-xfce-icon-theme adwaita-icon-theme \
	fonts-dejavu-core fonts-liberation2 xfonts-base fontconfig at-spi2-core $LOOK
# Open web links in Firefox and terminals in xfce4-terminal without asking.
printf 'WebBrowser=firefox\nTerminalEmulator=xfce4-terminal\nFileManager=thunar\n' > /etc/xdg/xfce4/helpers.rc
XC=/etc/xdg/xfce4/xfconf/xfce-perchannel-xml
install -d -m 0755 "$XC" /etc/xdg/xfce4/terminal /etc/skel/.config/gtk-3.0
has_font() { fc-list : family 2>/dev/null | tr ',' '\n' | grep -qx "$1"; }
theme=Adwaita; [ -d /usr/share/themes/Yaru ] && theme=Yaru
icons=elementary-xfce; [ -d /usr/share/icons/Yaru ] && icons=Yaru
cursor=Adwaita; [ -d /usr/share/icons/Yaru/cursors ] && cursor=Yaru
wm=Default; [ -d /usr/share/themes/Arc/xfwm4 ] && wm=Arc
font="DejaVu Sans 10"; bold="DejaVu Sans Bold 10"; mono="DejaVu Sans Mono 11"
if has_font "Ubuntu Sans"; then font="Ubuntu Sans 11"; bold="Ubuntu Sans Bold 11"
elif has_font "Ubuntu"; then font="Ubuntu 11"; bold="Ubuntu Bold 11"; fi
if has_font "Ubuntu Sans Mono"; then mono="Ubuntu Sans Mono 12"
elif has_font "Ubuntu Mono"; then mono="Ubuntu Mono 13"; fi
wall=""
for w in /usr/share/backgrounds/warty-final-ubuntu.png /usr/share/backgrounds/warty-final-ubuntu.jpg; do
	if [ -f "$w" ]; then wall=$w; break; fi
done
[ -n "$wall" ] || wall=$(ls -S /usr/share/backgrounds/*.png /usr/share/backgrounds/*.jpg 2>/dev/null | head -n 1)
style=0; [ -n "$wall" ] && style=5
cat > "$XC/xsettings.xml" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xsettings" version="1.0">
  <property name="Net" type="empty">
    <property name="ThemeName" type="string" value="$theme"/>
    <property name="IconThemeName" type="string" value="$icons"/>
    <property name="CursorBlink" type="bool" value="false"/>
    <property name="EnableEventSounds" type="bool" value="false"/>
  </property>
  <property name="Gtk" type="empty">
    <property name="FontName" type="string" value="$font"/>
    <property name="MonospaceFontName" type="string" value="$mono"/>
    <property name="CursorThemeName" type="string" value="$cursor"/>
    <property name="CursorThemeSize" type="int" value="24"/>
    <property name="EnableAnimations" type="bool" value="false"/>
    <property name="DecorationLayout" type="string" value="menu:minimize,maximize,close"/>
  </property>
  <property name="Xft" type="empty">
    <property name="Antialias" type="int" value="1"/>
    <property name="Hinting" type="int" value="1"/>
    <property name="HintStyle" type="string" value="hintslight"/>
    <property name="RGBA" type="string" value="rgb"/>
  </property>
</channel>
EOF
cat > "$XC/xfwm4.xml" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfwm4" version="1.0">
  <property name="general" type="empty">
    <property name="theme" type="string" value="$wm"/>
    <property name="title_font" type="string" value="$bold"/>
    <property name="title_alignment" type="string" value="center"/>
    <property name="button_layout" type="string" value="|HMC"/>
    <property name="use_compositing" type="bool" value="false"/>
    <property name="workspace_count" type="int" value="1"/>
  </property>
</channel>
EOF
{
	printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' '<channel name="xfce4-desktop" version="1.0">' \
		'  <property name="backdrop" type="empty">' '    <property name="screen0" type="empty">'
	# The private screen's monitor is VNC-0; the other names are what older/other X servers call it.
	for m in monitorVNC-0 monitor0 monitorscreen; do
		cat <<EOF
      <property name="$m" type="empty">
        <property name="workspace0" type="empty">
          <property name="color-style" type="int" value="0"/>
          <property name="rgba1" type="array">
            <value type="double" value="0.172549"/>
            <value type="double" value="0.000000"/>
            <value type="double" value="0.117647"/>
            <value type="double" value="1.000000"/>
          </property>
          <property name="image-style" type="int" value="$style"/>
          <property name="last-image" type="string" value="$wall"/>
        </property>
      </property>
EOF
	done
	cat <<'EOF'
    </property>
  </property>
  <property name="desktop-icons" type="empty">
    <property name="icon-size" type="uint" value="48"/>
    <property name="file-icons" type="empty">
      <property name="show-filesystem" type="bool" value="false"/>
    </property>
  </property>
</channel>
EOF
} > "$XC/xfce4-desktop.xml"
# The dock: Firefox, Files, Terminal, Text Editor and Settings (the ones this Ubuntu has), the open windows, and the
# "Show Apps" button at the bottom, like Ubuntu's. (Firefox is installed in the next step.)
ids=""
plugins=""
n=10
for d in firefox.desktop thunar.desktop xfce4-terminal.desktop org.xfce.mousepad.desktop xfce-settings-manager.desktop; do
	[ "$d" = firefox.desktop ] || [ -f "/usr/share/applications/$d" ] || continue
	n=$((n + 1))
	ids="$ids        <value type=\"int\" value=\"$n\"/>
"
	plugins="$plugins    <property name=\"plugin-$n\" type=\"string\" value=\"launcher\">
      <property name=\"items\" type=\"array\">
        <value type=\"string\" value=\"$d\"/>
      </property>
    </property>
"
done
cat > "$XC/xfce4-panel.xml" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-panel" version="1.0">
  <property name="configver" type="int" value="2"/>
  <property name="panels" type="array">
    <value type="int" value="1"/>
    <value type="int" value="2"/>
    <property name="dark-mode" type="bool" value="true"/>
    <property name="panel-1" type="empty">
      <property name="position" type="string" value="p=6;x=0;y=0"/>
      <property name="length" type="uint" value="100"/>
      <property name="position-locked" type="bool" value="true"/>
      <property name="size" type="uint" value="30"/>
      <property name="icon-size" type="uint" value="16"/>
      <property name="background-style" type="uint" value="1"/>
      <property name="background-rgba" type="array">
        <value type="double" value="0.000000"/>
        <value type="double" value="0.000000"/>
        <value type="double" value="0.000000"/>
        <value type="double" value="1.000000"/>
      </property>
      <property name="plugin-ids" type="array">
        <value type="int" value="1"/>
        <value type="int" value="2"/>
        <value type="int" value="3"/>
        <value type="int" value="4"/>
      </property>
    </property>
    <property name="panel-2" type="empty">
      <property name="mode" type="uint" value="1"/>
      <property name="position" type="string" value="p=6;x=0;y=0"/>
      <property name="length" type="uint" value="100"/>
      <property name="position-locked" type="bool" value="true"/>
      <property name="size" type="uint" value="56"/>
      <property name="icon-size" type="uint" value="40"/>
      <property name="background-style" type="uint" value="1"/>
      <property name="background-rgba" type="array">
        <value type="double" value="0.105882"/>
        <value type="double" value="0.105882"/>
        <value type="double" value="0.105882"/>
        <value type="double" value="1.000000"/>
      </property>
      <property name="plugin-ids" type="array">
${ids}        <value type="int" value="20"/>
        <value type="int" value="21"/>
        <value type="int" value="22"/>
      </property>
    </property>
  </property>
  <property name="plugins" type="empty">
    <property name="plugin-1" type="string" value="separator">
      <property name="expand" type="bool" value="true"/>
      <property name="style" type="uint" value="0"/>
    </property>
    <property name="plugin-2" type="string" value="clock">
      <property name="mode" type="uint" value="2"/>
      <property name="digital-layout" type="uint" value="3"/>
      <property name="digital-time-format" type="string" value="%b %-d  %H:%M"/>
      <property name="digital-time-font" type="string" value="$bold"/>
      <property name="digital-format" type="string" value="%b %-d  %H:%M"/>
      <property name="tooltip-format" type="string" value="%A %-d %B %Y"/>
    </property>
    <property name="plugin-3" type="string" value="separator">
      <property name="expand" type="bool" value="true"/>
      <property name="style" type="uint" value="0"/>
    </property>
    <property name="plugin-4" type="string" value="systray">
      <property name="square-icons" type="bool" value="true"/>
    </property>
${plugins}    <property name="plugin-20" type="string" value="tasklist">
      <property name="show-labels" type="bool" value="false"/>
      <property name="flat-buttons" type="bool" value="true"/>
      <property name="show-handle" type="bool" value="false"/>
      <property name="grouping" type="uint" value="1"/>
    </property>
    <property name="plugin-21" type="string" value="separator">
      <property name="expand" type="bool" value="true"/>
      <property name="style" type="uint" value="0"/>
    </property>
    <property name="plugin-22" type="string" value="applicationsmenu">
      <property name="button-icon" type="string" value="view-app-grid-symbolic"/>
      <property name="show-button-title" type="bool" value="false"/>
    </property>
  </property>
</channel>
EOF
# Terminal: the Ubuntu font on Ubuntu's dark purple (xfconf for xfce4-terminal 1.1+, terminalrc for older ones).
cat > "$XC/xfce4-terminal.xml" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-terminal" version="1.0">
  <property name="font-name" type="string" value="$mono"/>
  <property name="font-use-system" type="bool" value="false"/>
  <property name="color-foreground" type="string" value="#FFFFFF"/>
  <property name="color-background" type="string" value="#300A24"/>
  <property name="color-cursor" type="string" value="#FFFFFF"/>
  <property name="misc-cursor-blinks" type="bool" value="false"/>
  <property name="misc-menubar-default" type="bool" value="false"/>
  <property name="scrolling-bar" type="string" value="TERMINAL_SCROLLBAR_NONE"/>
</channel>
EOF
printf '[Configuration]\nFontName=%s\nColorForeground=#FFFFFF\nColorBackground=#300A24\nColorCursor=#FFFFFF\nMiscCursorBlinks=FALSE\nMiscMenubarDefault=FALSE\nScrollingBar=TERMINAL_SCROLLBAR_NONE\n' \
	"$mono" > /etc/xdg/xfce4/terminal/terminalrc
# White text and icons on the black top bar and the dark dock, even if a theme has no dark variant for panels.
printf '.xfce4-panel { color: #ffffff; }\n.xfce4-panel label { color: #ffffff; }\n' > /etc/skel/.config/gtk-3.0/gtk.css
echo "look: theme $theme, icons $icons, cursor $cursor, windows $wm, font $font, mono $mono, wallpaper ${wall:-none}"

step 50 "installing Firefox (from Mozilla, not a snap)"
install -d -m 0755 /etc/apt/keyrings
curl -fsSL --retry 5 --retry-delay 5 https://packages.mozilla.org/apt/repo-signing-key.gpg -o /etc/apt/keyrings/packages.mozilla.org.asc
# (A throw-away GnuPG folder: Ubuntu 26.04's gpg stops when ~/.gnupg does not exist, 24.04's made it.)
gpgtmp=$(mktemp -d)
fpr=$(gpg --homedir "$gpgtmp" --batch --with-colons --import-options show-only --import /etc/apt/keyrings/packages.mozilla.org.asc 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }')
gpgconf --homedir "$gpgtmp" --kill all >/dev/null 2>&1 || true
rm -rf "$gpgtmp"
[ "$fpr" = 35BAA0B33E9EB396F59CA838C0BA5CE6DC6315A3 ] || { echo "Mozilla key fingerprint mismatch: $fpr"; exit 1; }
echo "deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main" > /etc/apt/sources.list.d/mozilla.list
printf 'Package: *\nPin: origin packages.mozilla.org\nPin-Priority: 1000\n' > /etc/apt/preferences.d/mozilla
apt_try apt-get -o Acquire::Retries=3 update -q
apt_try $APT install --no-install-recommends firefox
install -d -m 0755 /etc/firefox/policies
cat > /etc/firefox/policies/policies.json <<'EOF'
{
  "policies": {
    "Proxy": { "Mode": "manual", "HTTPProxy": "127.0.0.1:3128", "UseHTTPProxyForAllProtocols": true, "Passthrough": "localhost, 127.0.0.1" },
    "DisableAppUpdate": true,
    "DisableTelemetry": true,
    "DontCheckDefaultBrowser": true,
    "OverrideFirstRunPage": "",
    "NoDefaultBookmarks": true,
    "Preferences": {
      "general.smoothScroll": { "Value": false, "Status": "default" },
      "ui.prefersReducedMotion": { "Value": 1, "Status": "default" }
    }
  }
}
EOF
fi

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
install -m 0755 "$SRC/fc-setpass" /usr/local/sbin/fc-setpass
install -m 0755 "$SRC/fc-seed-apply" /usr/local/sbin/fc-seed-apply
install -m 0755 "$SRC/fc-swap" /usr/local/sbin/fc-swap
[ "$SERVER" = 1 ] || install -m 0755 "$SRC/fc-desktop" /usr/local/bin/fc-desktop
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
Your user is fc. Its password (for sudo) is in the FastCompute app: My stuff.
Your private files belong in ~/data (encrypted). Unlock it with: sudo fc-unlock
The internet comes from YOUR computer (the FastCompute app), not the host's.

EOF
chmod -x /etc/update-motd.d/* 2>/dev/null || true
if [ "$SERVER" = 1 ]; then
	sed -i 's/(Ubuntu)\./(Ubuntu Server: no desktop, just this terminal)./' /etc/motd
fi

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
# The renter's password (fc-setpass) must work with this sudo: set one, check sudo takes it, then remove it again.
printf 'fc-check-12345\n' | /usr/local/sbin/fc-setpass >/dev/null
printf 'fc-check-12345\n' | su -s /bin/sh fc -c 'sudo -S -k -p "" true' >/dev/null 2>&1 || { echo "sudo did not take the renter's password"; exit 1; }
echo 'fc:*' | chpasswd -e
modprobe dm_crypt
if [ "$SERVER" = 1 ]; then
	# A Server has no desktop at all.
	for c in Xvnc startxfce4 firefox fc-desktop gdebi-gtk; do
		if command -v "$c" >/dev/null; then echo "Ubuntu Server must have no desktop, but $c is there"; exit 1; fi
	done
else
command -v Xvnc >/dev/null
command -v startxfce4 >/dev/null
command -v firefox >/dev/null
command -v exo-open >/dev/null
command -v gdebi-gtk >/dev/null || { WHY="GDebi Package Installer is missing"; exit 1; }
command -v pactl >/dev/null && command -v parec >/dev/null && pulseaudio --dump-modules | grep -q module-pipe-source \
	|| { WHY="PulseAudio desktop tools are missing"; exit 1; }
python3 -I -c 'import ctypes; ctypes.CDLL("libopus.so.0")' || { WHY="Opus is missing"; exit 1; }
[ -s /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml ]
fi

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
