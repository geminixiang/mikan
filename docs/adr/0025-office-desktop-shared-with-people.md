---
status: accepted; browser control superseded by [ADR 0030](0030-browse-with-the-agent-browser-cli.md)
---

# People share the office's desktop with the agent

A Conversation office's Sandbox runtime is the agent's computer. mikan lets the members of the conversation see and operate it from a browser: a Wayland desktop in the office container, shown through noVNC behind mikan's web server. Browser automation now uses the [agent-browser CLI](0030-browse-with-the-agent-browser-cli.md).

## Context

A headless browser gave people no way to watch or operate the computer. We compared three prototypes:

|                              | Wayland (Sway + wayvnc)                                                   | X11 (Xvfb + x11vnc) | Page-only CDP screencast |
| ---------------------------- | ------------------------------------------------------------------------- | ------------------- | ------------------------ |
| Shows                        | the whole desktop: browser UI, tabs, DevTools, a terminal, other programs | the whole desktop   | the active page only     |
| Image growth                 | +3 MB                                                                     | +77 MB              | 0                        |
| Memory with the browser open | +93 MB over headless                                                      | +132 MB             | 0                        |
| First frame                  | 290 ms                                                                    | 2,685 ms            | 288 ms                   |
| Key to screen, median        | 58 ms                                                                     | 77 ms               | 55 ms                    |
| Frame updates                | 60 fps                                                                    | about 40 fps        | on change                |

Hosted and open-source agent browsers split the same way: page views for handing a step to a person (Browserbase, Steel, Browserless, Hyperbrowser) and full desktops for sharing (Kernel, Anthropic's computer-use demo, E2B Desktop, Neko).

## Decision

- **Desktop.** The sandbox image ships `sway`, `wayvnc`, and `foot`. The desktop is not running by default; it starts in the office container when a member first asks for a link, and it stops when the container stops for idleness. Sway runs headless with the pixman renderer and needs no GPU; the image's `mikan-desktop` script starts it and is the only in-container contract. wayvnc serves WebSocket itself, at most 60 fps, and leaves the pointer to the client.
- **Access.** Like `/session`, a member of the conversation asks for a link and receives it privately; a shared conversation on a platform without private replies is told to ask in a direct message. As with `/session` and `/admin` links, the token is a bearer token: it is issued to the person who asked, names one office, and expires after 24 hours. Whoever holds it can operate that office's desktop.
- **Transport.** mikan's web server serves the noVNC client and forwards one WebSocket per viewer to wayvnc inside the container through `<engine> exec -i`, the same path as the pi-env connection. No container port is published. An open viewer counts as use of the container, so the container is not stopped while someone is watching.
- **Mobile** is out of scope for now: a phone can view the desktop and tap, but the soft keyboard does not open.

## Consequences

- The web server serves noVNC from `@novnc/novnc` (MPL-2.0, 0.6 MB, no dependencies).
- Every image is 3 MB larger; an office pays the desktop's memory only while its desktop runs.
- A member with a link can operate the whole sandbox, including accounts signed in there. The host does not mount linked credentials.
- VNC sends changed pixels, so video-heavy pages cost more bandwidth than a video stream would. KasmVNC and Selkies stream video but replace wayvnc.
