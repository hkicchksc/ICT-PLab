# Multi-machine media cue system

A LAN web app where several controller computers share one cue list and press GO, and several output computers show or play the targeted image, video, audio, or web page together within about 100 ms.

One show server on the local network owns the cue list, the standby pointer, and the clock. Controller browsers and output browsers are both clients of that server. A GO from any controller fires the current standby cue once; every targeted output plays at the same server time.

## Roles

- **Show server.** One Node process. Stores the show, serves media files, and is the only writer of live state. Controllers never talk to outputs directly, so two operators cannot double-fire or disagree about which cue is next.
- **Controller.** Any number of browsers. Shared cue list, edit the selected cue, press GO. Each operator can set a display name so the others can see who is connected.
- **Output.** Any number of browsers, usually fullscreen on the show machines. Each machine opens a URL for a logical output (`Stage Left`, `Main Audio`). Every machine opened on that same URL plays the same thing, so a spare laptop can mirror a screen.

```mermaid
flowchart LR
  subgraph controllers [Controllers]
    C1[ControllerA]
    C2[ControllerB]
  end
  Server[ShowServer]
  subgraph outputs [Outputs]
    O1[StageLeft]
    O2[StageRight]
    O3[MainAudio]
  end
  C1 <-->|edit_and_go| Server
  C2 <-->|edit_and_go| Server
  Server -->|arm_then_fire| O1
  Server -->|arm_then_fire| O2
  Server -->|arm_then_fire| O3
```

## What a cue is

A show is an ordered list. One cue is the **standby** cue: the cue GO will fire. After it fires, the next cue becomes standby.

A cue has a name and one or more **actions**. Each action names an output and a payload:

- image file
- video file, with loop and volume
- audio file, with loop and volume
- web page URL
- blackout (clear that output)

One GO applies every action in the cue at the same instant. An output that the cue does not mention keeps whatever it is already showing. That is what makes a multi-screen show possible: cue 4 can change the left projector only, cue 5 can change both projectors and start a sound.

V1 is manual GO only. The cue record can carry a `continue` field fixed to `manual` so a timeline can be added later without reshaping the data.

## How a GO stays inside ~100 ms

Download time is kept out of the cue. When standby changes, the server tells each involved output to **arm**: fetch and decode the file, or load the page in a hidden frame. The controller shows armed vs still loading. GO is still allowed if an output is late; that machine starts as soon as it can.

The fire message carries a server timestamp slightly ahead of now (about 150 ms), not "play immediately":

```mermaid
sequenceDiagram
  participant Controller
  participant Server
  participant OutputA
  participant OutputB
  Controller->>Server: go standbyCueId
  Server->>Server: fire only if that cue is still standby
  Server->>OutputA: fire at goAt
  Server->>OutputB: fire at goAt
  Note over OutputA,OutputB: each waits until goAt on the server clock
  Server->>Controller: standby advances and outputs report what is live
```

Each output keeps a smoothed offset from the server clock with a short ping/pong (send time, receive time, assume the midpoint). It schedules the play against that offset. If the fire message arrives after `goAt`, it plays immediately. A small on-screen debug readout of "played N ms from goAt" is part of v1 so the 100 ms goal can be checked on the LAN.

Two controllers pressing GO together send the same standby cue id. The server accepts the first and ignores the second. The next press fires the following cue.

## Reconnect and panic

The server remembers what each output should be playing. A machine that refreshes or rejoins receives that snapshot and catches up, rather than waiting for the next GO. **Panic** clears every output and stops sound. The standby pointer stays where it is.

## Browser limits to design around

Each output page needs one local click or keypress before video, audio, or fullscreen will run. The output page shows that gate until it is unlocked, then stays black until the first cue. Web pages are shown in a frame at `goAt`; they arm less reliably than files because the remote site controls loading. Synced start is the goal; the same video frame on two computers is out of scope.

## Stack and layout

TypeScript end to end:

- [server/](server/) — HTTP plus WebSocket, the only show writer, media upload and file serving
- [shared/protocol.ts](shared/protocol.ts) — message and cue types used by server and both UIs
- [web/](web/) — Vite + React: controller route and output route
- [data/show.json](data/show.json) — the show document
- [data/media/](data/media/) — uploaded image, video, and audio files

No accounts in v1. The app is for a trusted LAN. A shared room code can gate join if we want a light lock on the first build.

Controller UI: cue list with standby highlighted, a large GO, panic, a cue inspector (actions: output, type, file or URL, loop, volume), an output list with online/offline and what each is playing, and who else is connected. Output UI: fullscreen stage plus the one-time audio/fullscreen unlock.

## Build order

The sync path comes before the polished list, so the risky part is proven with a single hardcoded cue first. Then the real cue list, media types, clock, and recovery land on top.

1. Scaffold the Node server, shared protocol types, and the React controller and output apps.
2. Prove multi-controller GO and multi-output scheduled fire with one hardcoded cue and a skew readout.
3. Add `show.json`, output registry, cue list editing, and standby/GO rules.
4. Upload and arm image, video, audio, and web page actions, including the output unlock gesture.
5. Add server-clock offset, panic, and reconnect catch-up so a restarted output resumes the live cue.
