# Mac peon base

`peon-mac-base` is a stopped Tart image for building and testing our own software. It is not hosted compute for third parties. This directory rebuilds the image from the pinned Cirrus Labs Tahoe vanilla OCI digest; it does not depend on a previous local VM or image export.

## Rebuild

Use an Apple silicon host with macOS 26 or newer, Tart 2.41.1, a trusted SSH alias, and at least 60 GiB free on the Tart volume. Coordinate an empty Tart slot window first. The script refuses to start when another local Tart VM is running or the one-minute load is 8 or above. It never prunes the OCI cache. If the digest is not cached, the initial clone pulls it.

From a controller with Python 3.9+ and OpenSSH:

```sh
python3 mac/base/rebuild.py "$TART_HOST_ALIAS" --tart "$TART_EXECUTABLE"
```

`--tart` defaults to `tart` on the remote PATH. If Apple no longer offers the exact CLT release through Software Update, download **Command Line Tools for Xcode 26.6** from [Apple Developer Downloads](https://developer.apple.com/download/all/), extract the signed installer package from the disk image and add `--clt-pkg "$CLT_PACKAGE"`. The script stages the package read-only and verifies the Apple installer signature and the installed receipt. Do not use an unpinned `softwareupdate --all`.

A successful build prints elapsed seconds, logical disk size, Tart's allocation estimate (which includes shared blocks), and the change in available volume space from `df` (which also includes unrelated writes during the build). The builder writes `peon-base-provenance.json` inside the Tart VM directory after cloning, then marks it verified only after the tool and key checks pass. The record follows the VM on rename and binds the OCI digest and tool pins to that disk's inode. A rerun accepts an existing `peon-mac-base` only with a matching verified record and does not boot it. A missing or mismatched record stops the rebuild; it never adopts an unrecorded VM or overwrites an existing base. The record is a local build receipt, not a signature or a check for later edits to the guest.

On failure the script stops its own builder and leaves `peon-mac-base-build` for diagnosis. After clearing the failure, use `--resume` **only** for your own staging VM with matching provenance; add `--resume-unsealed` only if it still accepts the vanilla bootstrap login. The script never deletes either VM. An interrupted controller may leave a rebuild lock at `/tmp/peon-mac-base-rebuild.lock`; remove that empty lock directory only after you verify no rebuild is active.

No host sudo or configuration changes are required. The first boot uses Tart's host-only networking to confine vanilla's public bootstrap login. With the default login rotated and the guest restricted to key-only SSH, a temporary NAT boot fetches dependencies. If host-only networking fails, stop rather than retrying the public bootstrap login over NAT. `guest.sh` uses sudo **inside the guest only**. The image inherits other vanilla settings and is not a hardened boundary for untrusted workloads. No signing identities, provider credentials, or job keys are installed. Pi is checked with `--version`; no agent session starts on the host or guest.

| Component | Pin |
| --- | --- |
| macOS | Tahoe vanilla OCI digest in `rebuild.py` |
| Apple CLT and Git | Receipt `26.6.0.0.1781586589`; Git comes from those CLT |
| mise | `2026.11.12` arm64 binary and SHA-256 |
| Node | `24.16.0` through mise |
| pnpm | `10.18.0` |
| Pi | `@earendil-works/pi-coding-agent@1.5.2` |

The pnpm and Pi package versions are exact, but the global npm install has no committed lockfile. npm may resolve different transitive versions on later rebuilds. The provenance record does not imply identical dependency trees or byte-for-byte images.

Full Xcode would add `xcodebuild` for Xcode projects, Apple platform SDKs, and separate simulator runtimes for device tests. It would also increase rebuild time and disk use, and may need a larger virtual disk. The base does not install or measure any of that.

## Per-job SSH key slot

The guest reads one Ed25519 **public** key from `/Volumes/My Shared Files/peon-job/authorized_keys`. Put only the job's public key in a dedicated host directory, then start the clone with `--dir="peon-job:${JOB_KEY_DIR}:ro"`. Keep the private key on the controller. The guest doesn't copy the public key into its disk; without a key share it has no authorized login. Swap key shares only while the guest is stopped. The rebuild verifies that a second key works and the first is rejected after a cold boot.

The vanilla bootstrap uses trust on first use over a host-only connection; subsequent build boots verify the same host key. Before stopping the finished base the script removes its SSH host keys so macOS can generate fresh ones for each clone. The runtime still needs to establish each clone's host identity independently (for example, via a hypervisor-mediated channel). The guest key slot is client authentication, not host authentication or network isolation.
