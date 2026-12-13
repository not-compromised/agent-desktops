#!/usr/bin/env python3
"""Real-seat consent popup and driving frame.

  real-seat-ui.py consent --owner TEXT --window TEXT --minutes N --stop-hint TEXT [--timeout SECONDS]
      prints allow, deny or timeout
  real-seat-ui.py overlay --owner TEXT --expires-at EPOCH_MS --stop-hint TEXT --ticket PATH
      frames every monitor until stopped or the ticket file is gone
"""
import argparse
import os
import signal
import sys
import time

import gi

gi.require_version('Gtk', '4.0')
gi.require_version('Gdk', '4.0')
gi.require_version('Gtk4LayerShell', '1.0')
from gi.repository import GLib, Gdk, Gtk  # noqa: E402
from gi.repository import Gtk4LayerShell as LayerShell  # noqa: E402

CSS = b"""
window.real-seat-frame { background: transparent; }
.real-seat-border { border: 6px solid #e5322d; }
.real-seat-badge { background: #e5322d; color: #ffffff; font-weight: 700; padding: 4px 14px; border-radius: 0 0 8px 8px; }
window.real-seat-consent { background: #1d1f21; color: #f2f2f2; border: 3px solid #e5322d; border-radius: 12px; }
.real-seat-title { font-size: 20px; font-weight: 700; }
.real-seat-detail { font-size: 14px; }
.real-seat-note { font-size: 12px; color: #c8c8c8; }
.real-seat-allow { background: #e5322d; color: #ffffff; font-weight: 700; }
"""


def style():
    provider = Gtk.CssProvider()
    provider.load_from_data(CSS)
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)


def label(text, css, wrap=False):
    widget = Gtk.Label(label=text, xalign=0)
    widget.add_css_class(css)
    if wrap:
        widget.set_wrap(True)
        widget.set_max_width_chars(60)
    return widget


def consent(args):
    app = Gtk.Application(application_id=None)
    answer = {'value': 'timeout'}

    def finish(value):
        answer['value'] = value
        app.quit()

    def activate(_app):
        style()
        window = Gtk.Window(application=app, title='Agent wants to drive your screen')
        window.add_css_class('real-seat-consent')
        LayerShell.init_for_window(window)
        LayerShell.set_layer(window, LayerShell.Layer.OVERLAY)
        LayerShell.set_keyboard_mode(window, LayerShell.KeyboardMode.ON_DEMAND)
        LayerShell.set_namespace(window, 'agent-real-seat-consent')
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
        for side in ('top', 'bottom', 'start', 'end'):
            getattr(box, f'set_margin_{side}')(22)
        box.append(label('An agent wants to drive your screen', 'real-seat-title'))
        box.append(label(args.owner, 'real-seat-detail', wrap=True))
        box.append(label(f'Window: {args.window}', 'real-seat-detail', wrap=True))
        box.append(label(f'For {args.minutes} minutes. It sees only that window. Every click and key is logged. '
                         f'Stop it at any time: {args.stop_hint}, or move your mouse.', 'real-seat-note', wrap=True))
        countdown = label('', 'real-seat-note')
        box.append(countdown)
        buttons = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=10, halign=Gtk.Align.END)
        deny = Gtk.Button(label='Deny')
        deny.connect('clicked', lambda *_: finish('deny'))
        allow = Gtk.Button(label=f'Allow for {args.minutes} min')
        allow.add_css_class('real-seat-allow')
        allow.connect('clicked', lambda *_: finish('allow'))
        allow.set_sensitive(False)
        GLib.timeout_add(1000, lambda: allow.set_sensitive(True) or False)
        buttons.append(deny)
        buttons.append(allow)
        box.append(buttons)
        window.set_child(box)
        keys = Gtk.EventControllerKey()
        keys.connect('key-pressed', lambda _c, keyval, *_: finish('deny') if keyval == Gdk.KEY_Escape else False)
        window.add_controller(keys)
        deadline = time.monotonic() + args.timeout

        def tick():
            left = int(deadline - time.monotonic())
            if left <= 0:
                finish('timeout')
                return False
            countdown.set_text(f'Denied automatically in {left} s')
            return True

        tick()
        GLib.timeout_add(500, tick)
        window.present()

    app.connect('activate', activate)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda: finish('deny') or False)
    app.run([])
    print(answer['value'], flush=True)


def overlay(args):
    app = Gtk.Application(application_id=None)
    badges = []

    def activate(_app):
        style()
        app.hold()
        for monitor in Gdk.Display.get_default().get_monitors():
            window = Gtk.Window(application=app, title='Agent driving')
            window.add_css_class('real-seat-frame')
            LayerShell.init_for_window(window)
            LayerShell.set_layer(window, LayerShell.Layer.OVERLAY)
            LayerShell.set_monitor(window, monitor)
            LayerShell.set_namespace(window, 'agent-real-seat-frame')
            LayerShell.set_exclusive_zone(window, -1)
            LayerShell.set_keyboard_mode(window, LayerShell.KeyboardMode.NONE)
            for edge in (LayerShell.Edge.TOP, LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
                LayerShell.set_anchor(window, edge, True)
            frame = Gtk.Overlay()
            border = Gtk.Box(hexpand=True, vexpand=True)
            border.add_css_class('real-seat-border')
            frame.set_child(border)
            badge = Gtk.Label(halign=Gtk.Align.CENTER, valign=Gtk.Align.START)
            badge.add_css_class('real-seat-badge')
            frame.add_overlay(badge)
            badges.append(badge)
            window.set_child(frame)
            window.set_can_target(False)
            window.connect('realize', lambda w: w.get_surface().set_input_region(cairo_region()))
            window.present()
        tick()
        GLib.timeout_add(1000, tick)

    def tick():
        if not os.path.exists(args.ticket):
            app.quit()
            return False
        left = max(0, int(args.expires_at / 1000 - time.time()))
        text = f'AGENT DRIVING · {args.owner} · {left // 60}:{left % 60:02d} left · stop: {args.stop_hint}'
        for badge in badges:
            badge.set_text(text)
        return True

    app.connect('activate', activate)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda: app.quit() or False)
    app.run([])


def cairo_region():
    import cairo
    return cairo.Region()


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='mode', required=True)
    ask = sub.add_parser('consent')
    ask.add_argument('--owner', required=True)
    ask.add_argument('--window', required=True)
    ask.add_argument('--minutes', type=int, required=True)
    ask.add_argument('--timeout', type=int, default=120)
    ask.add_argument('--stop-hint', required=True)
    frame = sub.add_parser('overlay')
    frame.add_argument('--owner', required=True)
    frame.add_argument('--expires-at', type=int, required=True)
    frame.add_argument('--stop-hint', required=True)
    frame.add_argument('--ticket', required=True)
    args = parser.parse_args()
    if not LayerShell.is_supported():
        print('deny' if args.mode == 'consent' else '', flush=True)
        sys.exit(1)
    (consent if args.mode == 'consent' else overlay)(args)


if __name__ == '__main__':
    main()
