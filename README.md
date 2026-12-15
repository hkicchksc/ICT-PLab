# PLab

A LAN show-control app. Several computers share one cue list and press GO. The machines opened as outputs play the targeted image, video, audio, web page, or Screen Mapping scene together, scheduled against one server clock (about 100 ms on a local network).

One show server owns the cue list, the standby cue, and the clock. Controllers and outputs are browsers that talk only to that server, so two operators cannot double-fire the same cue.

## Roles

- **Show server.** One Node process. Stores the show, serves uploaded media, and is the only writer of live state.
- **Controller.** Any number of browsers on `/`. Shared cue list, cue editor, GO, and panic. Each operator sets a display name so the others can see who is connected.
- **Output.** Any number of browsers on `/out/<output-id>`, usually fullscreen on the show machines. Every machine opened on the same URL plays the same thing, so a spare laptop can mirror a screen. A Screen Mapping output is one projector: open its address the same way as a screen.
- **Screen Mapping editor.** A browser on `/map` (PLab favicon). It edits the projector layout for the open project and uses the same Library as the controller. Soft-edge blend gamma, greyscale stage masks, and **Audition** (preview on the projectors without GO or moving standby) live there. The show server keeps that layout in `map.json`, next to the cue list, and keeps the cue list, the clock, and the other outputs.

## What a cue does

A show is an ordered list. One cue is **standby**: the cue GO will fire. After it fires, the next cue becomes standby. Double-click a cue, or use **Standby** in the inspector, to move the pointer.

Each cue has a name and one or more actions. An action targets one output, or for Screen Mapping it names a surface and a scene, and is one of:

- image
- video (loop, volume)
- audio (loop, volume)
- web page URL
- blackout (clear that output)
- DMX levels on an E1.31 or Art-Net universe
- Screen Mapping (a surface plus a scene, or Library media on that surface; no single output). A surface is one projector or one virtual projector. GO sends that scene or media to the projector, or, for a virtual projector, one cropped slice to each member. House warp, soft-edge blend (including blend gamma), and optional greyscale stage masks stay on the surface.

A cue can also play or stop another cue. Play starts that cue at the same moment. Stop cuts it before this cue's own actions. Standby stays put, and the other cue's After this cue does not run.

One GO applies every action in the cue at the same instant. An output the cue does not mention keeps what it is already showing.

When standby changes, each involved output **arms**: it fetches and decodes the file, or loads the page, before GO. The controller shows which outputs are still loading or offline. GO is still allowed if a machine is late; that machine starts as soon as it can.

The fire message carries a server time slightly ahead of now. Each output keeps a smoothed offset from the server clock and waits until that time. If the message arrives late, it plays immediately. The on-screen sync readout stays hidden until you press **D**.

**Panic** clears every output and stops sound. The standby pointer stays where it is. A machine that refreshes or rejoins receives the current look and catches up instead of waiting for the next GO.

Browsers require one click or keypress on the output page before video, audio, or fullscreen will run. The output page stays on that gate until it is unlocked, then stays black until the first cue.

There are no accounts. The app is meant for a trusted LAN.

## Requirements

- [Node.js](https://nodejs.org/) current LTS
- Machines on the same network as the show server

## Run in development

From the repository root: on macOS or Linux, `chmod +x start.sh` once, then `./start.sh dev`; on Windows, `start.bat dev`. Or by hand:

```bash
cd web-app
npm install
npm run dev
```

- Controller: [http://localhost:5178](http://localhost:5178)
- API, media, and WebSocket: port **8788** (Vite proxies `/api`, `/media`, and `/ws`)

The server prints LAN addresses on startup. Open those on other machines, using the Vite port **5178** while developing. Each output card on the controller shows the URL to open, for example `http://192.168.1.20:5178/out/stage-left`.

Other scripts, from `web-app`:

| Script | What it does |
| --- | --- |
| `npm run server` | Show server only, with reload |
| `npm run web` | Vite only |
| `npm run build` | Build the React app into `web-app/dist` |
| `npm start` | Show server without reload; serves `dist` when it exists |
| `npm run check` | Typecheck |
| `npm run verify` | Sync and cue-folding checks against a temporary server |

## Run with Docker

From the repository root:

```bash
docker compose up --build
```

Open [http://localhost:8788](http://localhost:8788). The show file and uploads are stored in `web-app/data` on the host (`DATA_DIR=/data` inside the container).

## Run a production build without Docker

From the repository root: on macOS or Linux, `./start.sh` (or `./start.sh prod`); on Windows, `start.bat` (or `start.bat prod`). Honors `PORT` if set (default **8788**). Or by hand:

```bash
cd web-app
npm install
npm run build
npm start
```

The controller and the output pages are then both served on port **8788**.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8788` | HTTP and WebSocket port |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `web-app/data` | Directory for `projects.json`, each project's `show.json`, and its `media/` |
| `OSC_LISTEN` | `9040` | UDP port that fires cues. `0` turns the listener off |

## Using a show

1. Open the controller and set your name in the top bar.
2. Add outputs (for example Video, Audio) and open each address on the machine that should play it. Click the output page once to allow audio and fullscreen. **Screen Mapping editor** opens `/map`. Saving there creates a Screen Mapping output for each projector and shows its address like a screen. A Screen Mapping action then picks the surface and a scene, or Library media on that surface without a scene. **Audition** in the editor paints the projectors without GO or moving standby; turning it off restores the house look.
3. Add cues. In the inspector, add an action, pick the output and the kind, then upload a file or paste a web URL. Image, video, and audio uploads are limited to 1 GB. Accepted extensions: png, jpg, jpeg, gif, webp, svg, bmp, mp4, webm, mov, m4v, mp3, wav, ogg, m4a, aac, flac.
4. Select the standby cue. **GO** or **Space** fires it. Arrow keys move the selection, **S** sets standby, **P** plays the selected cue without advancing standby. Open **Settings** to change those shortcuts or to show and hide panels. The first of two simultaneous GO presses wins; the other is ignored. **Undo** and **Redo** (Ctrl+Z and Ctrl+Y) step through cue, output, and library edits. GO, standby, panic, and the lock are left as they are. A file removed from the library can come back until a later edit drops that step.
5. **Panic** blacks out every output and stops audio without moving standby. In **Outputs**, under **OSC Panic & Hard stop**, you can list address patterns that Panic and Hard stop (Esc cut / fade done) send to every OSC output. Leave a list empty to skip OSC for that action. Open **/logs** (or **Logs** in the top bar) for a live view of show-server activity.

## Layout

Drag the handles between the cue list, cue settings, and outputs columns to resize them. **Hide** on a panel collapses it; restore from the top bar or **Settings**. The media library under Outputs can be hidden on its own. Layout and shortcuts are stored in the browser.

## Projects

**Projects** in the top bar lists every show on this server. Use a separate project for each client or venue. **New project** starts another cue list. The show name is the project name.

Several projects can stay **live at once** in one server process: each has its own cue list, standby, looks, `map.json`, Screen Mapping outputs, GO/panic, and WebSocket room. Open a second controller (another browser or machine) and create or open another project there — the first controller and its outputs keep running. Output links for a non-house project include `?project=<id>` so `/out/<outputId>` does not land on the house show. The Screen Mapping editor uses `/map/index.html?project=<id>`.

**Optional project password** — in **Settings → Project password**, set, change, or clear a password for the open project. The server stores a scrypt hash in `auth.json` (never the plaintext). Controllers, output screens, Screen Mapping, media URLs, and project HTTP APIs for that project require an unlock once per browser session (session token + cookie, about 16 hours). Unlocking project A does not unlock project B. Projects without a password stay open as before.

**OSC and passwords** — OSC cue triggers stay trusted on the local network and are **not** password-gated. Lighting desks and show control keep working without typing a password on every packet. Browser and HTTP access to a protected project still need unlock.

If you are the only controller and you open another project, the shared outputs follow you (previous show stops, then they catch up to the new project's look). That single-operator switch is how house/`projects.json` `activeId` moves.

**Export** downloads a `.synclab.zip` of the open project: the cue list, `map.json` when the project has one, and every file in its library. **Import** adds that zip (or a `show.json` on its own) as a new project and opens it. Deleting a project removes its cues and its files. The last project stays.

Each project has a **Library** under the outputs. Add a file there, or upload it from a cue or the Screen Mapping editor sidebar — both UIs share the same list. Click a Library name to rename it; the file id and on-disk path stay put, so cues and map layers keep working. An image, video, or audio action — and a Screen Mapping action’s optional media — can pick that file again, so two cues share one copy. A file that is still on a cue, or still on stage, stays until you take it off.

Uploads for the open project are stored in `web-app/data/projects/<id>/media/`, the cue list in `show.json`, and the projector layout in `map.json` beside it. A project with no `map.json` has an empty map. `web-app/data/projects.json` remembers the house (active) project for short OSC paths and for clients that omit `?project=`. A show that still lives in `web-app/data/show.json` is moved into a project the first time the server starts.

For fully separate machines (or when MIDI/DMX hardware, UDP ports, or operators must not share a process), run another instance with its own `PORT` and `DATA_DIR` instead of stacking shows in one process.

The show server is also the OSC listener, on UDP **9040** unless `OSC_LISTEN` says otherwise. The controller shows that port. One listener serves every project.

**House (active) project** — short paths: `/plab/go` fires the standby cue. `/plab/panic` is panic. `/plab/cue` with a cue number, cue id, or cue name fires that cue, and so does `/plab/cue/1/go`. A child cue is `1.1`. `/go` and `/panic` are accepted as aliases.

**Any project** — prefix with the project id, or with `/plab/project/<id-or-name>/` when the name is a single OSC path segment (no spaces). Examples: `/plab/<projectId>/go`, `/plab/project/VenueA/panic`, `/plab/project/<projectId>/cue/1/go`. Id always works; name match is exact, or unique case-insensitive.

Each cue can store its own address under **OSC trigger**. A press is no argument, `true`, or a number at `0.5` or more. `0` does nothing, and holding the button does not repeat. That address fires the cue and leaves standby where it is. **Change standby** on the cue makes the address select that cue and fire it, so standby moves on the same way GO does. The box starts unchecked. Custom triggers are matched across all projects: if exactly one cue uses the address, that project fires; if several share it, only the house project's cue fires. Addresses under `/plab/...` are reserved for show commands.

## DMX

A DMX output sends one universe from the show server. On the output, choose **E1.31** or **Art-Net**. E1.31 uses UDP **5568**. Leave the host blank to multicast that universe, or set a host to unicast it. Art-Net uses UDP **6454** and needs a node address or a broadcast address such as `255.255.255.255`. The universe is 1–63999 for E1.31, and the 15-bit Art-Net port-address (0–32767) for Art-Net. E1.31 priority defaults to 100.

A cue action lists channel levels from 0 to 255. Channels that cue does not mention stay where they are. A fade of 0 snaps; any longer fade moves those channels from their current levels. The show server keeps sending the universe about once a second so receivers hold it. **Panic** and a finished fade-out take every live DMX universe in this show to zero and hold it there. Opening another project, or removing the output, sends a final zero and, for E1.31, ends the stream.

## Source layout

```
web-app/
  server/     HTTP, WebSocket, show store, media upload, log ring
  shared/     Message and cue types used by the server and both UIs
  web/        Vite + React controller (/), logs (/logs), and output (/out/:id)
  public/map/ Screen Mapping editor (/map)
  data/       projects.json, and one folder per project with show.json, map.json, and media
docker-compose.yml
```

Design notes for the sync model live in [PLAN.md](PLAN.md).

## License

Copyright (C) 2026 Peter NG (peterng-at-creativehk.edu.hk)

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License along with this program. If not, see <https://www.gnu.org/licenses/>.

`SPDX-License-Identifier: AGPL-3.0-or-later`

The full text is in [LICENSE](LICENSE).
