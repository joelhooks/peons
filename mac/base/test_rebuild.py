"""Local provenance regressions; no Tart host or guest is required."""
import argparse
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import rebuild


class LocalHost:
    def __init__(self, work):
        self.home = work / 'tart'
        self.bin = work / 'bin'
        self.bin.mkdir()
        stat = self.bin / 'stat'
        stat.write_text(f'#!{sys.executable}\nimport os, sys\nprint(os.stat(sys.argv[-1]).st_ino)\n')
        stat.chmod(0o700)

    def run(self, *args, **kwargs):
        return sp.run(args, env={**os.environ, 'TART_HOME': str(self.home),
                                 'PATH': f'{self.bin}{os.pathsep}{os.environ["PATH"]}'},
                      check=True, stderr=sp.PIPE, **kwargs)

    def output(self, *args):
        return self.run(*args, stdout=sp.PIPE, text=True).stdout.strip()


class ProvenanceTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.host = LocalHost(Path(work.name))
        self.stage = self.host.home / 'vms' / rebuild.STAGE
        self.stage.mkdir(parents=True)
        (self.stage / 'disk.img').touch()
        self.pins = rebuild.build_pins()

    def test_phase_readback_and_rename(self):
        record = rebuild.provenance
        record(self.host, rebuild.STAGE, self.pins, 'cloned', write=True)
        self.assertEqual(json.loads((self.stage / rebuild.PROVENANCE).read_text())['pins'], self.pins)
        record(self.host, rebuild.STAGE, self.pins, 'cloned', 'verified')
        with self.assertRaisesRegex(RuntimeError, 'phase'):
            record(self.host, rebuild.STAGE, self.pins, 'verified')
        record(self.host, rebuild.STAGE, self.pins, 'verified', write=True)
        record(self.host, rebuild.STAGE, self.pins, 'verified')
        self.stage.rename(self.stage.with_name(rebuild.BASE))
        record(self.host, rebuild.BASE, self.pins, 'verified')

    def test_missing_bad_pins_and_replaced_disk_fail_closed(self):
        record = rebuild.provenance
        with self.assertRaisesRegex(RuntimeError, 'missing or unreadable'):
            record(self.host, rebuild.STAGE, self.pins, 'cloned')
        record(self.host, rebuild.STAGE, self.pins, 'cloned', write=True)
        for field in ('image', *rebuild.PIN_FIELDS):
            with self.subTest(field=field), self.assertRaisesRegex(RuntimeError, 'pins'):
                record(self.host, rebuild.STAGE, {**self.pins, field: 'different'}, 'cloned')
        (self.stage / 'disk.img').rename(self.stage / 'old-disk.img')
        (self.stage / 'disk.img').touch()
        with self.assertRaisesRegex(RuntimeError, 'disk'):
            record(self.host, rebuild.STAGE, self.pins, 'cloned')

    def test_existing_base_and_resume_refuse_before_boot(self):
        for name in (rebuild.BASE, rebuild.STAGE):
            with self.subTest(name=name):
                host = Mock(tart='tart')
                host.inventory.return_value = {name: {}}
                host.output.side_effect = ['Darwin arm64', rebuild.TART_VERSION, '101', 'bad record']
                args = argparse.Namespace(host='test', tart='tart', resume=(name == rebuild.STAGE))
                with patch.object(rebuild, 'Host', return_value=host), self.assertRaisesRegex(RuntimeError, 'provenance'):
                    rebuild.build(args)
                host.gate.assert_not_called()
                host.command.assert_not_called()
                host.guest.assert_not_called()


if __name__ == '__main__':
    unittest.main()
