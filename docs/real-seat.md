# Driving the real screen

Agent desktops keep agents away from your own session. Some tasks need that session anyway: a site you are already signed in to, a password manager's autofill, or a check that blocks automated browsers. Real-screen control lets an agent drive one window of your own Hyprland session, but only after you allow it on that screen. It is off unless the service starts with `AGENT_DESKTOP_REAL_SEAT=on`.

## What you see

1. The agent calls `real_claim` with a short description of itself and the app it needs, such as `brave-browser`. A popup on your screen names the agent, the window and the time asked for. Only **Allow** starts it. **Deny**, Escape, closing the popup or two minutes without an answer refuse it.
2. While the agent drives, a red frame surrounds every monitor. A banner at the top shows its name, the time left, and the stop key.
3. You can stop the agent at any time with `agent-desktop real-seat stop`. Bind it to a key and the popup and banner name that key. The agent also stops when you move the mouse, focus another window, switch that window off screen or open a scratchpad over it, close it, or when the allowed time runs out. The service checks for this every second, not only when the agent acts. Allow responds only after the popup has been up for a second, so a click already under way cannot grant it. Every stop is final for that claim. The agent must ask you again.

One agent at a time can ask or drive.

## What the agent can do

| Tool | Does |
|---|---|
| `real_claim` | Asks you through the popup. Blocks up to 45 seconds; a pending answer returns a handle to keep waiting on |
| `real_observe` | Screenshots only the claimed window, returning a `frame_id` |
| `real_click`, `real_scroll` | Clicks or scrolls at a point of the latest frame, in window pixels |
| `real_type`, `real_key` | Types one line, or presses keys, in the claimed window while it has focus. Long text goes in 24-character pieces with a focus check before each, so at most one piece can reach a window you switch to |
| `real_release` | Gives the screen back |
| `real_status` | Reports whether an agent is driving, and until when |

The agent's input stays inside the claimed window and any window of the same app that opens within 15 seconds of the agent's own input, such as a sign-in popup. The app's other windows, including ones you open yourself, stay off limits: focusing one ends the claim. A point covered by another floating window is refused. Keys need the claimed window focused. Super combinations, hardware (XF86) keys and any key combination your compositor binds are refused, so the `real_*` tools cannot open a terminal or switch workspaces. These limits bind the `real_*` tools only: an agent that also has a shell on your computer, including the desktop tools' `run`, can reach your session around them. Text goes to the input helper on standard input, never on its command line.

Private classes cannot protect a password manager built into the claimed app, such as a browser extension: its popup is part of the browser window. Set `AGENT_DESKTOP_REAL_SEAT_PRIVATE_CLASSES` to a comma-separated list of window classes, for example a password manager's. Such a window cannot be claimed. While one has focus or overlaps the claimed window, the agent can neither look nor act.

## What is recorded

Screenshots go only to the agent that asked, and the command helper refuses `real_observe`, so nothing is written to disk. Every request, answer, look, click, key and refusal is appended to `real-seat.log` in the service's state directory. Typing is recorded only as a count of characters.

## How it is enforced

The popup and the red frame run as layer-shell surfaces on your session. On **Allow** the service writes a random ticket to `$XDG_RUNTIME_DIR/agent-desktop/real-seat/ticket`. The real-screen keyboard and pointer helpers refuse to connect unless that ticket and display match what they were given. Deleting the ticket refuses every new connection, and the service also stops any helper still typing or clicking; the keyboard helper releases every key it pressed before it exits. The red frame closes itself when the ticket is gone, even if the service has crashed. The service checks for the ticket twice a second, then removes the frame and its `state.json`. A status bar can read `state.json` to show the session.

Real-screen control does not isolate files or commands. An agent with a shell on your computer can already reach your session; this feature gives MCP agents a consented and visible path instead of an unseen one.
