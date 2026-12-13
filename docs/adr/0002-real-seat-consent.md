# Real-screen control is consented on screen and enforced by a ticket

Covers: `mcp/lib/real-seat.js`, `app/real-seat-ui.py`, `native/common/real-seat.h`, `native/common/endpoint.h`

Agents sometimes need the person's own signed-in session. Consent therefore comes from a popup on that session, never from the MCP client: the client could claim anything about the person's answer, and the agent has no input on the real session until the person clicks **Allow**. One request or session exists at a time, reserved before the first await, so two agents can never stack popups. A live test showed that without the reservation two requests opened two popups, and the hidden one could be answered unseen.

Input uses separate `agent-desktop-real-*` helper binaries built from the same keyboard and pointer sources with `AGENT_REAL_SEAT`. The agent-desktop helpers keep their guarantee that they never reach the host display. The real ones connect only while `$XDG_RUNTIME_DIR/agent-desktop/real-seat/ticket` is private, holds the ticket they were given, and names the display they target. Removing that file is the stop path, so a stop works without the service's cooperation and through any shell or keybind.

The service treats any sign of the person taking over as a stop rather than a pause. Signs include the cursor leaving where the agent put it, focus leaving the app, or the window leaving the screen. A pause would need a second consent path, and a fresh request already is one. Keyboard activity by the person cannot be seen from a Wayland client, so the red frame and the stop key carry that case.

Screenshots are limited to the claimed window's rectangle; overlapping windows are included, as with `observe`. Classes listed as private block screenshots and input while focused or overlapping. Pixels cannot be redacted reliably. Secrets therefore belong in the client's secret-entry path, not on screen.

Considered options: Chromium remote debugging into the person's browser exposes every cookie to any local process and is refused on default profiles since Chromium 136. A browser extension covers only one browser and one agent vendor. `wtype` uploads its own keymap, which Hyprland replaces, so its keys are misread; the vendored helpers already solve that.
