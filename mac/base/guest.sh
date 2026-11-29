#!/bin/bash
# Run only inside the disposable vanilla guest.
set -euo pipefail

mise_version=2026.11.12
mise_sha=87b2bd5a1b88a612ee8856df23499404b115870b5a8a8e008763c7cd51c8d412
node_version=24.16.0
pnpm_version=10.18.0
pi_version=1.5.2
clt_release=26.6
clt_receipt=26.6.0.0.1781586589
root=/Library/PeonBase
share='/Volumes/My Shared Files/peon-job'
export PATH="$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export MISE_YES=1 MISE_NODE_COMPILE=0 MISE_NODE_VERIFY=1 MISE_NODE_GPG_VERIFY=1
export npm_config_prefix="$HOME/.local" npm_config_registry=https://registry.npmjs.org/

die() { printf '%s\n' "$*" >&2; exit 1; }
[[ $(uname -s)/$(uname -m)/$(id -un) == Darwin/arm64/admin ]] || die 'Not the arm64 vanilla guest account'

clt_version() {
  { pkgutil --pkg-info com.apple.pkg.CLTools_Executables || :; } | awk '/^version: / { print $2 }'
}

verify() {
  [[ $(clt_version) == "$clt_receipt" ]] || die "Expected CLT receipt $clt_receipt"
  [[ $(xcode-select -p) == /Library/Developer/CommandLineTools ]]
  [[ $(xcrun --find git) == /Library/Developer/CommandLineTools/usr/bin/git ]]
  git --version
  mise --version | grep -F "$mise_version "
  mise exec "node@$node_version" -- bash -c '
    set -e
    [[ $(node -v) == "v$1" && $(pnpm -v) == "$2" && $(pi --version) == "$3" ]]
    printf "Node %s, pnpm %s, Pi %s\n" "$1" "$2" "$3"
  ' -- "$node_version" "$pnpm_version" "$pi_version"
  printf 'CLT %s\n' "$(clt_version)"
  sudo -n /usr/sbin/sshd -T | grep -E '^(authenticationmethods publickey|passwordauthentication no|kbdinteractiveauthentication no|authorizedkeysfile none|authorizedkeyscommand /Library/PeonBase/authorized-key)$' | awk 'END { exit NR != 5 }'
  sudo -n /bin/sh -c 'test ! -e /etc/kcpassword'
  ! sudo -n defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser >/dev/null 2>&1 || die 'Autologin still configured'
}

case ${1:-} in
  seal)
    # The first boot is host-only. Discard the replacement admin password.
    sudo -n install -d -m 755 -o root -g wheel "$root"
    sudo -n tee "$root/authorized-key" >/dev/null <<'KEY'
#!/bin/sh
key='/Volumes/My Shared Files/peon-job/authorized_keys'
[ -r "$key" ] || exit 0
/usr/bin/awk 'NR == 1 && $1 == "ssh-ed25519" && $2 ~ /^[A-Za-z0-9+\/]+=?=?$/ { print $1, $2 }' "$key"
KEY
    sudo -n chown root:wheel "$root/authorized-key"
    sudo -n chmod 755 "$root/authorized-key"
    sudo -n tee "$root/sshd.conf" >/dev/null <<'SSHD'
PermitRootLogin no
AllowUsers admin
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthorizedKeysFile none
AuthorizedKeysCommand /Library/PeonBase/authorized-key
AuthorizedKeysCommandUser admin
SSHD
    sudo -n /bin/bash -euo pipefail -c '
      config=$1
      entry=$2
      if grep -Fxq "$entry" "$config"; then
        /usr/sbin/sshd -t -f "$config"
        exit
      fi
      tmp=$(mktemp "${config}.peon.XXXXXXXX")
      trap '\''rm -f "$tmp"'\'' EXIT
      { printf "%s\n" "$entry"; /bin/cat "$config"; } > "$tmp"
      /usr/sbin/sshd -t -f "$tmp"
      chown root:wheel "$tmp"
      chmod 644 "$tmp"
      mv -f "$tmp" "$config"
    ' peon-sshd /etc/ssh/sshd_config "Include $root/sshd.conf"
    if sudo -n defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser >/dev/null 2>&1; then
      sudo -n defaults delete /Library/Preferences/com.apple.loginwindow autoLoginUser
    fi
    sudo -n rm -f /etc/kcpassword
    sudo -n launchctl disable system/com.apple.screensharing
    sudo -n dscl . -passwd /Users/admin "$(/usr/bin/openssl rand -hex 32)"
    # Written last. A partially sealed guest must never be booted with NAT.
    sudo -n touch "$root/sealed"
    ;;
  sealed) test -f "$root/sealed" ;;
  install)
    test -f "$root/sealed"
    case $(clt_version) in
      "$clt_receipt") ;;
      '')
        if [[ -r $share/CLTools.pkg ]]; then
          pkgutil --check-signature "$share/CLTools.pkg" | grep -F 'Status: signed by a certificate trusted by macOS' >/dev/null
          pkgutil --check-signature "$share/CLTools.pkg" | grep -E '1\. Software Update( |$)' >/dev/null
          sudo -n /usr/sbin/installer -pkg "$share/CLTools.pkg" -target /
        else
          marker=/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
          sudo -n touch "$marker"
          trap 'sudo -n rm -f "$marker"' EXIT
          sudo -n /usr/sbin/softwareupdate --install "Command Line Tools for Xcode ${clt_release}-${clt_release}"
          sudo -n rm -f "$marker"
          trap - EXIT
        fi
        ;;
      *) die 'Unexpected existing CLT version; not replacing it' ;;
    esac
    [[ $(clt_version) == "$clt_receipt" ]] || die "Expected CLT receipt $clt_receipt; supply the signed package"
    sudo -n xcode-select --switch /Library/Developer/CommandLineTools
    mkdir -p "$HOME/.local/bin" "$HOME/.config/mise"
    tmp=$(mktemp -d)
    trap 'rm -r "$tmp"' EXIT
    curl -fsSL --retry 2 "https://github.com/jdx/mise/releases/download/v$mise_version/mise-v$mise_version-macos-arm64" -o "$tmp/mise"
    printf '%s  %s\n' "$mise_sha" "$tmp/mise" | shasum -a 256 -c
    install -m 755 "$tmp/mise" "$HOME/.local/bin/mise"
    mise use --global "node@$node_version"
    mise exec "node@$node_version" -- npm install --global --no-audit --no-fund "pnpm@$pnpm_version" "@earendil-works/pi-coding-agent@$pi_version"
    line='export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"'
    for file in "$HOME/.zprofile" "$HOME/.zshenv"; do
      grep -Fxq "$line" "$file" 2>/dev/null || printf '\n%s\n' "$line" >> "$file"
    done
    verify
    ;;
  verify) verify ;;
  generalize)
    # macOS's launchd sshd-keygen-wrapper creates missing host keys on demand.
    # Use the existing SSH connection; a new one would recreate these files.
    sudo -n /bin/bash -c '
      shopt -s nullglob
      keys=(/etc/ssh/ssh_host_*_key*)
      if ((${#keys[@]})); then rm -- "${keys[@]}"; fi
      keys=(/etc/ssh/ssh_host_*_key*)
      ((${#keys[@]} == 0))
    '
    printf 'Guest SSH host keys cleared for first login on each clone\n'
    ;;
  *) die 'Guest stage must be seal, sealed, install, verify, or generalize' ;;
esac
