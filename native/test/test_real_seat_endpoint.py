import os
from pathlib import Path
import socket
import subprocess
import tempfile
import unittest


BIN = Path(__file__).resolve().parents[1] / 'bin'
TICKET = 'ab' * 32
HELPERS = ('real-keyboard', 'real-pointer')


class RealSeatEndpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='real-seat-native-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.root.chmod(0o700)
        self.socket = socket.socket(socket.AF_UNIX)
        self.addCleanup(self.socket.close)
        self.socket.bind(str(self.root / 'wayland-1'))
        self.dir = self.root / 'agent-desktop/real-seat'
        self.dir.mkdir(parents=True, mode=0o700)
        (self.root / 'agent-desktop').chmod(0o700)
        self.ticket = self.dir / 'ticket'
        self.ticket.write_text(f'{TICKET}\nwayland-1\n')
        self.ticket.chmod(0o600)
        env = {key: value for key, value in os.environ.items() if not key.startswith('AGENT_DESKTOP') and key != 'WAYLAND_SOCKET'}
        self.env = {**env, 'XDG_RUNTIME_DIR': str(self.root), 'WAYLAND_DISPLAY': 'wayland-1', 'AGENT_DESKTOP_REAL_SEAT_TICKET': TICKET}

    def result(self, helper, unset=(), **env):
        merged = {**self.env, **env}
        for key in unset:
            merged.pop(key, None)
        return subprocess.run([str(BIN / f'agent-desktop-{helper}')], env=merged, capture_output=True, text=True, timeout=2)

    def assert_refused(self, unset=(), **env):
        for helper in HELPERS:
            with self.subTest(helper=helper, env=env, unset=unset):
                result = self.result(helper, unset=unset, **env)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('without an active real-seat ticket', result.stderr)

    def test_an_allowed_claim_reaches_argument_validation(self):
        for helper in HELPERS:
            with self.subTest(helper=helper):
                result = self.result(helper)
                self.assertIn('usage:', result.stderr)
                self.assertNotIn('refusing', result.stderr)

    def test_without_the_owners_ticket_nothing_is_sent(self):
        self.assert_refused(unset=('AGENT_DESKTOP_REAL_SEAT_TICKET',))
        self.assert_refused(AGENT_DESKTOP_REAL_SEAT_TICKET='cd' * 32)
        self.ticket.unlink()
        self.assert_refused()

    def test_a_ticket_for_another_display_or_an_agent_desktop_is_refused(self):
        self.assert_refused(WAYLAND_DISPLAY='wayland-2')
        self.assert_refused(WAYLAND_DISPLAY='wayland-agent-1')
        self.assert_refused(AGENT_DESKTOP='1')
        self.assert_refused(WAYLAND_SOCKET='3')

    def test_a_ticket_others_could_read_or_replace_is_refused(self):
        self.ticket.chmod(0o644)
        self.assert_refused()
        self.ticket.chmod(0o600)
        self.dir.chmod(0o755)
        self.assert_refused()

    def test_the_agent_desktop_helpers_still_refuse_the_real_screen(self):
        for helper in ('keyboard', 'pointer'):
            with self.subTest(helper=helper):
                result = self.result(helper)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('refusing non-agent Wayland endpoint', result.stderr)


if __name__ == '__main__':
    unittest.main()
