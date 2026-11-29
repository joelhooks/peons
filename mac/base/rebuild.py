#!/usr/bin/env python3
"""Drive a Tart host remotely. No host sudo, agents, or SSH configuration changes."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import subprocess as sp
import tempfile
import time
from contextlib import contextmanager

IMAGE = ('ghcr.io/cirruslabs/macos-tahoe-vanilla@sha256:'
         'eeec54bfe1f076e27786c5d92b89187a05b1d109b5071eb2dcdf02d596e34640')
TART_VERSION = '2.41.1'
BASE = 'peon-mac-base'
STAGE = BASE + '-build'
LOCK = '/tmp/peon-mac-base-rebuild.lock'
GUEST = Path(__file__).with_name('guest.sh')
PIN_FIELDS = ('clt_release', 'clt_receipt', 'mise_version', 'mise_sha',
              'node_version', 'pnpm_version', 'pi_version')
VM_DIR = 'dir="${TART_HOME:-$HOME/.tart}/vms/$1"; '
DISK_ID = 'test -f "$dir/disk.img" && test ! -L "$dir/disk.img" && stat -f %i "$dir/disk.img"'
PROVENANCE = 'peon-base-provenance.json'


def build_pins():
    guest = GUEST.read_text()
    pins = {'image': IMAGE, 'tart': TART_VERSION}
    for field in PIN_FIELDS:
        matches = re.findall(rf'^{field}=([0-9a-f.]+)$', guest, re.MULTILINE)
        if len(matches) != 1:
            raise RuntimeError(f'Expected exactly one literal guest pin for {field}')
        pins[field] = matches[0]
    return pins


class Host:
    def __init__(self, name, tart):
        self.ssh = ['ssh', '-T', '-a', '-oBatchMode=yes', '-oConnectTimeout=8',
                    '-oControlPath=none', '-oStrictHostKeyChecking=yes', name]
        self.tart = tart

    def run(self, *args, **kwargs):
        return sp.run([*self.ssh, shlex.join(map(str, args))], check=True,
                      timeout=kwargs.pop('timeout', 90), stdin=kwargs.pop('stdin', sp.DEVNULL), **kwargs)

    def command(self, *args, **kwargs):
        return self.run('env', 'TART_NO_AUTO_PRUNE=1', self.tart, *args, **kwargs)

    def output(self, *args):
        return self.run(*args, stdout=sp.PIPE, text=True).stdout.strip()

    def inventory(self, local=True):
        source = ['--source', 'local'] if local else []
        return {v['Name']: v for v in json.loads(self.output(self.tart, 'list', *source, '--format', 'json'))}

    def gate(self):
        load = self.output('sysctl', '-n', 'vm.loadavg')
        if float(load.split()[1]) >= 8:
            raise RuntimeError(f'Host load {load}; wait for the one-minute load to fall below 8')
        if any(vm['Running'] for vm in self.inventory().values()):
            raise RuntimeError('Other local Tart VM running; coordinate the slot before rebuilding')
        print(f'Host load {load}', flush=True)

    def free_kib(self):
        return int(self.output('/bin/sh', '-c', 'df -k "${TART_HOME:-$HOME/.tart}"').splitlines()[-1].split()[3])

    @contextmanager
    def guest(self, name, work, *, isolated):
        self.gate()
        opts = ['--no-graphics', '--no-audio', '--no-clipboard', '--no-usb-accessories']
        if isolated:
            opts.append('--net-host')
        opts.append(f'--dir=peon-job:{work}:ro')
        # Keep the long-lived SSH session open, separate from short commands.
        cmd = ['exec', 'env', 'TART_NO_AUTO_PRUNE=1', self.tart, 'run', *opts, name]
        with tempfile.TemporaryFile() as log:
            proc = sp.Popen([*self.ssh, shlex.join(cmd)], stdin=sp.DEVNULL, stdout=log, stderr=log)
            try:
                yield proc
            finally:
                try:
                    if self.inventory()[name]['Running']:
                        self.command('stop', name, timeout=50)
                finally:
                    try:
                        proc.wait(10)
                    except sp.TimeoutExpired:
                        proc.terminate()
                        proc.wait(5)
                    if proc.returncode:
                        log.seek(0)
                        print(log.read().decode(errors='replace').strip(), flush=True)

    def guest_ssh(self, name, ip, work, key=None, *, bootstrap=False):
        proxy = shlex.join([*self.ssh[:-1], '-W', f'{ip}:22', self.ssh[-1]])
        options = ['ssh', '-F', '/dev/null', '-T', '-a', '-oIdentityAgent=none', '-oIdentitiesOnly=yes', '-oConnectTimeout=4',
                   '-oLogLevel=ERROR', f'-oProxyCommand={proxy}', f'-oHostKeyAlias={name}',
                   '-oCheckHostIP=no', f'-oUserKnownHostsFile={work / "known_hosts"}',
                   '-oGlobalKnownHostsFile=/dev/null',
                   '-oStrictHostKeyChecking=' + ('accept-new' if bootstrap else 'yes')]
        if bootstrap:
            options += ['-oPreferredAuthentications=password,keyboard-interactive', '-oNumberOfPasswordPrompts=1']
        else:
            options += ['-oBatchMode=yes', '-i', str(key)]
        return [*options, 'admin@' + str(ip)]

    def ready(self, name, proc, work, key=None, *, bootstrap=False):
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline and proc.poll() is None:
            for resolver in ('dhcp', 'arp'):
                try:
                    ip = ipaddress.IPv4Address(self.output(self.tart, 'ip', name, '--resolver', resolver))
                except (ValueError, sp.CalledProcessError):
                    continue
                ssh = self.guest_ssh(name, ip, work, key, bootstrap=bootstrap)
                if guest_run(ssh, work, 'true', bootstrap=bootstrap, quiet=True).returncode == 0:
                    return ssh
            time.sleep(1)
        raise RuntimeError(f'{name}: no authenticated SSH before timeout or Tart exited')


def guest_run(ssh, work, command, *, stage=None, bootstrap=False, quiet=False):
    env = dict(os.environ, SSH_ASKPASS_REQUIRE='force', SSH_ASKPASS=str(work / 'askpass')) if bootstrap else None
    return sp.run([*ssh, command], env=env, input=GUEST.read_bytes() if stage else b'',
                  stdout=sp.DEVNULL if quiet else None, stderr=sp.DEVNULL if quiet else None,
                  timeout=2400 if stage == 'install' else 20, check=not quiet)


def put_public_key(host, work, key):
    with key.with_suffix('.pub').open('rb') as public:
        host.run('/bin/sh', '-c', 'umask 022; /bin/cat > "$1/key.new" && mv "$1/key.new" "$1/authorized_keys"',
                 'write-key', work, stdin=public)


def provenance(host, name, pins, *phases, write=False):
    # Bind the receipt to this disk: a sidecar left behind by a replacement VM
    # must not authorize the replacement. Tart moves the entire VM on rename.
    inode = host.output('/bin/sh', '-ec', VM_DIR + DISK_ID, 'peon-disk-id', name)
    if not re.fullmatch(r'[0-9]+', inode):
        raise RuntimeError(f'{name}: invalid disk identity')

    def record(phase):
        return json.dumps({'schema': 1, 'disk_inode': inode, 'phase': phase, 'pins': pins}, sort_keys=True)

    if write:
        (phase,) = phases
        with tempfile.TemporaryFile() as payload:
            payload.write((record(phase) + '\n').encode())
            payload.seek(0)
            host.run('/bin/sh', '-ec', VM_DIR + '''
                umask 077
                tmp=$(mktemp "$dir/.peon-provenance.XXXXXXXX")
                trap 'rm -f "$tmp"' EXIT
                /bin/cat > "$tmp"
                mv -f "$tmp" "$dir/$2"
            ''', 'peon-write-provenance', name, PROVENANCE, stdin=payload)
    else:
        try:
            actual = host.output('/bin/sh', '-ec', VM_DIR + 'test ! -L "$dir/$2"; /bin/cat "$dir/$2"',
                                 'peon-read-provenance', name, PROVENANCE)
        except sp.CalledProcessError as exc:
            raise RuntimeError(f'{name}: missing or unreadable provenance; left unchanged') from exc
        if actual not in {record(phase) for phase in phases}:
            raise RuntimeError(f'{name}: provenance does not match disk, pins or build phase; left unchanged')


def build(args):
    pins = build_pins()
    host = Host(args.host, args.tart)
    if host.output('uname', '-s', '-m') != 'Darwin arm64':
        raise RuntimeError('Tart build host must be Apple silicon macOS')
    if host.output(host.tart, '--version') != TART_VERSION:
        raise RuntimeError(f'Expected Tart {TART_VERSION}')
    host.run('mkdir', '-m', '700', LOCK)
    try:
        inventory = host.inventory()
        if BASE in inventory:
            provenance(host, BASE, pins, 'verified')
            print(f'{BASE} already exists with matching verified provenance; left unchanged')
            return
        if (STAGE in inventory) != args.resume:
            raise RuntimeError('Use --resume to retry only your own staging VM; no VM is overwritten or deleted')
        if args.resume:
            provenance(host, STAGE, pins, 'cloned', 'verified')
        host.gate()
        if host.free_kib() < 60 * 1024**2:
            raise RuntimeError('Need 60 GiB free on the Tart volume; automatic pruning is disabled')
        start = time.monotonic()
        before = host.free_kib()
        if not args.resume:
            host.command('clone', IMAGE, STAGE, timeout=7200)
            provenance(host, STAGE, pins, 'cloned', write=True)
            provenance(host, STAGE, pins, 'cloned')
        remote_work = host.output('mktemp', '-d', '/tmp/peon-base.XXXXXXXX')
        if not re.fullmatch(r'/tmp/peon-base\.[A-Za-z0-9]{8}', remote_work):
            raise RuntimeError('Unexpected staging directory')
        try:
            host.run('chmod', '755', remote_work)
            if args.clt_pkg:
                with args.clt_pkg.open('rb') as pkg:
                    host.run('/bin/sh', '-c', 'umask 022; /bin/cat > "$1/CLTools.pkg"',
                             'copy-pkg', remote_work, stdin=pkg, timeout=1800)
            with tempfile.TemporaryDirectory(prefix='peon-base-') as tmp:
                work = Path(tmp)
                # The upstream bootstrap password equals the disposable username.
                # It is public; do not expose it via process arguments or image state.
                askpass = work / 'askpass'
                askpass.write_text('#!/bin/sh\nprintf "%s\\n" admin\n')
                askpass.chmod(0o700)
                keys = [work / name for name in ('build-key', 'check-key')]
                for key in keys:
                    sp.run(['ssh-keygen', '-qt', 'ed25519', '-N', '', '-C', '', '-f', str(key)], check=True)
                put_public_key(host, remote_work, keys[0])
                with host.guest(STAGE, remote_work, isolated=True) as proc:
                    # TOFU is confined to one freshly booted, host-only vanilla guest.
                    # Permit TOFU for a caller-owned staging VM after a retry too.
                    bootstrap = not args.resume or args.resume_unsealed
                    if not bootstrap:
                        pin_host_key(host, STAGE, proc, work)
                    ssh = host.ready(STAGE, proc, work, keys[0], bootstrap=bootstrap)
                    stage = 'seal' if bootstrap else 'sealed'
                    guest_run(ssh, work, 'bash -s -- ' + stage, stage=stage, bootstrap=bootstrap)
                with host.guest(STAGE, remote_work, isolated=False) as proc:
                    ssh = host.ready(STAGE, proc, work, keys[0])
                    guest_run(ssh, work, 'bash -s -- install', stage='install')
                # Swap the public key while stopped; do not depend on virtiofs cache invalidation.
                put_public_key(host, remote_work, keys[1])
                with host.guest(STAGE, remote_work, isolated=True) as proc:
                    ssh = host.ready(STAGE, proc, work, keys[1])
                    guest_run(ssh, work, 'bash -s -- verify', stage='verify')
                    old_ssh = [part if part != str(keys[1]) else str(keys[0]) for part in ssh]
                    rejected = sp.run([*old_ssh, 'true'], stdin=sp.DEVNULL, capture_output=True, timeout=20)
                    if rejected.returncode != 255 or b'Permission denied (publickey)' not in rejected.stderr:
                        raise RuntimeError('Did not observe the old public key being rejected by sshd')
                    guest_run(ssh, work, 'bash -s -- generalize', stage='generalize')
                if host.inventory()[STAGE]['State'] != 'stopped':
                    raise RuntimeError('The staging VM is not stopped; not publishing it')
            provenance(host, STAGE, pins, 'cloned', 'verified')
            provenance(host, STAGE, pins, 'verified', write=True)
            provenance(host, STAGE, pins, 'verified')
            if BASE in host.inventory():
                raise RuntimeError(f'{BASE} appeared during the build; not overwriting it')
            host.command('rename', STAGE, BASE)
            provenance(host, BASE, pins, 'verified')
        finally:
            host.run('rm', '-f', *(f'{remote_work}/{name}' for name in ('key.new', 'authorized_keys', 'CLTools.pkg')))
            host.run('rmdir', remote_work)
        vm = host.inventory()[BASE]
        print(f'{BASE}: {time.monotonic() - start:.1f}s; Tart logical {vm["Disk"]} GB, '
              f'allocated {vm["Size"]} GB (includes shared blocks); df used delta {before - host.free_kib()} KiB')
    finally:
        host.run('rmdir', LOCK)


def pin_host_key(host, name, proc, work):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline and proc.poll() is None:
        for resolver in ('dhcp', 'arp'):
            try:
                ip = ipaddress.IPv4Address(host.output(host.tart, 'ip', name, '--resolver', resolver))
                lines = host.output('ssh-keyscan', '-T', '3', '-t', 'ed25519', str(ip)).splitlines()
                fields = next(line.split() for line in lines if line.startswith(f'{ip} ssh-ed25519 '))
            except (ValueError, sp.CalledProcessError, StopIteration):
                continue
            (work / 'known_hosts').write_text(f'{name} {fields[1]} {fields[2]}\n')
            return
        time.sleep(1)
    raise RuntimeError('Could not read isolated staging guest SSH host key')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('host', help='trusted SSH alias for the Tart host')
    parser.add_argument('--tart', default='tart', help='Tart command on the remote host')
    parser.add_argument('--clt-pkg', type=Path, help='Apple-signed CLT 26.6 installer package')
    parser.add_argument('--resume', action='store_true', help='adopt only a staging VM from your own failed build')
    parser.add_argument('--resume-unsealed', action='store_true', help='retry vanilla password on an owned, still-unsealed stage')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.-]*', args.host):
        parser.error('host must be an SSH alias')
    if args.resume_unsealed and not args.resume:
        parser.error('--resume-unsealed requires --resume')
    build(args)


if __name__ == '__main__':
    main()
