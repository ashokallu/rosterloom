#!/usr/bin/python3
"""Real MCP check that get_app_state reads only the app or window it was asked for.

Runs GTK 4 apps on a private Xvfb display with a private session bus, runtime
directory and home. The owner's display and settings are never used. Requires
Xvfb, Openbox or Mutter, wmctrl, dbus-run-session, at-spi2-core and GTK 4
PyGObject.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

from socket_fixture import INDICATOR_SOCKET, private_bus_config, socket_tempdir

START_TIMEOUT = 30
MARKS = ('MARK_A', 'MARK_B', 'MARK_TERM_1', 'MARK_TERM_2', 'MARK_SILENT',
         'MARK_DUP_1', 'MARK_DUP_2', 'MARK_UNTITLED')


def gtk_app(app_id, name, windows):
    import gi

    gi.require_version('Gtk', '4.0')
    from gi.repository import GLib, Gtk

    GLib.set_prgname(name)

    def activate(app):
        for window in windows:
            title, mark = window.split('=')
            shown = Gtk.ApplicationWindow(application=app, title=title)
            shown.set_child(Gtk.Label(label=mark))
            shown.present()

    app = Gtk.Application(application_id=app_id)
    app.connect('activate', activate)
    app.run(None)


class Server:
    def __init__(self, binary):
        self.process = subprocess.Popen(
            [binary, 'mcp'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True,
        )
        self.id = 0
        self.request('initialize', {
            'protocolVersion': '2025-06-18', 'capabilities': {},
            'clientInfo': {'name': 'tree-scope-test', 'version': '0'},
        })
        self.send({'method': 'notifications/initialized', 'params': {}})

    def send(self, message):
        self.process.stdin.write(json.dumps({'jsonrpc': '2.0', **message}) + '\n')
        self.process.stdin.flush()

    def request(self, method, params):
        self.id += 1
        self.send({'id': self.id, 'method': method, 'params': params})
        while line := self.process.stdout.readline():
            response = json.loads(line)
            if response.get('id') == self.id:
                return response['result']
        raise RuntimeError(f'the server exited during {method}')

    def call(self, tool, **arguments):
        result = self.request('tools/call', {'name': tool, 'arguments': arguments})
        return result.get('structuredContent') or json.loads(result['content'][0]['text'])

    def state(self, **target):
        state = self.call('get_app_state', include_screenshot=False, **target)
        tree = json.dumps(state.get('accessibility_tree'))
        return state, [mark for mark in MARKS if mark in tree]


def check(server):
    expected = {'Window A', 'Window B', 'dev: ~/myapp', 'dev: ~/other', 'MyApp',
                'Window A - Something'}
    deadline = time.monotonic() + START_TIMEOUT
    while True:
        listing = server.call('list_windows')
        listed_windows = listing.get('windows', [])
        windows = {w.get('title'): w['window_id'] for w in listed_windows}
        duplicates = [w['window_id'] for w in listing.get('windows', [])
                      if w.get('title') == 'Duplicate title']
        vault_pid = next((w.get('pid') for w in listed_windows if w.get('title') == 'Window A'), None)
        untitled = [w['window_id'] for w in listed_windows
                    if vault_pid and w.get('pid') == vault_pid and not w.get('title')]
        # The label is read last, so every app is on the accessibility bus.
        ready = expected <= windows.keys() and len(duplicates) == 2 and len(untitled) == 1 and all(
            mark in server.state(app_name_or_bundle_identifier=name)[1]
            for name, mark in [('fixture-vault', 'MARK_UNTITLED'), ('fixture-term', 'MARK_TERM_2')]
        )
        if ready:
            break
        if time.monotonic() > deadline:
            raise TimeoutError(f'the fixture windows did not appear: {json.dumps(listing)}')
        time.sleep(.2)

    # Both GTK 4 windows are visible to the app target but isolated by ID.
    for title, mark in [('Window A', 'MARK_A'), ('Window B', 'MARK_B')]:
        state, marks = server.state(window_id=windows[title])
        assert marks == [mark], f'{title} did not return only its own content'
        assert state['tree_scoped'] is True
        assert 'accessibility tree is scoped to the window named' in state['message']

    # A shared title cannot identify either accessibility subtree by ID.
    state, marks = server.state(window_id=duplicates[0])
    assert not marks, 'an ambiguous window title returned window content'
    assert not state.get('accessibility_tree')
    assert 'More than one accessibility window matched' in state.get('accessibility_error', '')

    for extra_target in ({}, {'title': 'Window A'}):
        state, _ = server.state(window_id=untitled[0], **extra_target)
        assert state['tree_scoped'] is True
        assert not state.get('accessibility_tree'), 'an untitled window returned accessibility content'
        assert 'no usable title' in state.get('accessibility_error', '')

    # No app has this name: only the window that shows it, and a note.
    state, marks = server.state(app_name_or_bundle_identifier='myapp')
    assert marks == ['MARK_TERM_1'], 'title lookup did not return only its matching window'
    assert 'mutter-x11-frames' not in json.dumps(state.get('accessibility_tree'))
    assert 'No AT-SPI application is named "myapp"' in state['message'], state['message']
    assert 'fixture-term' in state['message'], state['message']

    # An inaccessible app exposes neither another app's tree nor Mutter's title bar.
    for title in ('MyApp', 'Window A - Something'):
        state, marks = server.state(window_id=windows[title])
        assert marks == [], (title, marks, state['message'])
        assert not state.get('accessibility_tree'), state['accessibility_tree']


def session(binary):
    subprocess.run(['gsettings', 'set', 'org.gnome.desktop.interface',
                    'toolkit-accessibility', 'true'], check=True)
    subprocess.run(['dbus-send', '--session', '--print-reply', '--dest=org.a11y.Bus',
                    '/org/a11y/bus', 'org.freedesktop.DBus.Properties.Set',
                    'string:org.a11y.Status', 'string:IsEnabled', 'variant:boolean:true'],
                   check=True, stdout=subprocess.DEVNULL)
    manager = ['openbox'] if shutil.which('openbox') else ['mutter', '--x11', '--sm-disable']
    running = [subprocess.Popen(manager, stderr=subprocess.DEVNULL)]
    server = None
    try:
        for app_id, name, windows, env in [
            ('dev.fixture.Vault', 'fixture-vault',
             ['Window A=MARK_A', 'Window B=MARK_B', 'Duplicate title=MARK_DUP_1',
              'Duplicate title=MARK_DUP_2', '=MARK_UNTITLED'], {}),
            ('dev.fixture.Term', 'fixture-term',
             ['dev: ~/myapp=MARK_TERM_1', 'dev: ~/other=MARK_TERM_2'], {}),
            ('dev.fixture.Silent', 'fixture-silent',
             ['MyApp=MARK_SILENT', 'Window A - Something=MARK_SILENT'], {'GTK_A11Y': 'none'}),
        ]:
            running.append(subprocess.Popen(
                [sys.executable, __file__, '--app', app_id, name, *windows],
                env={**os.environ, **env},
            ))
        server = Server(binary)
        running.append(server.process)
        check(server)
    finally:
        for process in reversed(running):
            process.terminate()
        for process in running:
            process.wait(timeout=5)


def main():
    if sys.argv[1] == '--app':
        return gtk_app(sys.argv[2], sys.argv[3], sys.argv[4:])
    if sys.argv[1] == '--session':
        return session(sys.argv[2])
    binary = str(Path(sys.argv[1]).resolve())
    with socket_tempdir('cul-tree-', [f'run/{INDICATOR_SOCKET}'], bus_dir='run') as directory:
        root = Path(directory)
        for name in ('run', 'config', 'home'):
            (root / name).mkdir(mode=0o700, exist_ok=True)
        config = private_bus_config(root / 'bus.conf', root / 'run', services=['org.a11y.Bus'])
        env = {
            'PATH': os.environ['PATH'], 'HOME': str(root / 'home'),
            'XDG_RUNTIME_DIR': str(root / 'run'), 'XDG_CONFIG_HOME': str(root / 'config'),
            'XDG_SESSION_TYPE': 'x11', 'GDK_BACKEND': 'x11', 'GSK_RENDERER': 'cairo',
            'GSETTINGS_BACKEND': 'keyfile', 'LANG': 'C.UTF-8',
        }
        subprocess.run(['xvfb-run', '-a', 'dbus-run-session', '--config-file', str(config), '--',
                        sys.executable, str(Path(__file__).resolve()), '--session', binary],
                       env=env, check=True, timeout=90)
    print('tree scope: ok')


if __name__ == '__main__':
    main()
