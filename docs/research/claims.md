# Claims verification

These claims came from the initial project brief. Each was checked by web search on 2026-12-23.

**Rule:** only claims marked **Verified** may appear in the README, the docs or talks, and each must keep its source.

| # | Claim (as given) | Status | Finding | Source |
|---|---|---|---|---|
| 1 | "Aether-Core" is a sync tool with a relay that sees only opaque bytes, HMAC auth and E2E by default | **Dropped** | No public project by this name was found. The closest real project is secsync (see [prior-art.md](prior-art.md)). | — |
| 2 | "Syncplane" offers server-authoritative sync with optimistic rebase and partial sync | **Dropped** | No such product found. These patterns do exist: tldraw sync uses optimistic rebase, and Linear loads data on demand. | [tldraw analysis](https://grida.co/docs/wg/research/crdt/tldraw) |
| 3 | "NCore" is a Go-based sync relay | **Dropped** | Not found. Real Go options: ygo (a Yjs port with a WebSocket server) and any-sync. | [ygo](https://github.com/Deln0r/ygo), [any-sync](https://pkg.go.dev/github.com/anyproto/any-sync@v0.9.4) |
| 4 | Chrome has a hard limit of 500 peer connections | **Verified** | Since Chrome 65, at most 500 `RTCPeerConnection` objects per process. Closing connections does not free the quota. | [BlogGeek.me](https://bloggeek.me/webrtc-rtcpeerconnection-one-per-stream/), [Tor Snowflake issue](https://gitlab.torproject.org/tpo/anti-censorship/pluggable-transports/snowflake-webext/-/issues/71) |
| 5 | STUN works for ~75% of devices | **Corrected** | Dated data (2016–2018) says about **20–22% of sessions needed a TURN relay**. Figures vary by network mix. Use: "about 1 in 5 WebRTC sessions needed a TURN relay in 2016–2018 vendor data." | [webrtcHacks](https://webrtchacks.com/usage-stats/), [Hancke](https://medium.com/@fippo/what-kind-of-turn-server-is-being-used-d67dbfc2ff5d) |
| 6 | League of Legends chat uses Riak CRDTs at 7.5M concurrent users | **Verified, with caveat** | Riot's chat stores objects as CRDTs in Riak. 7.5M was the game's *peak concurrent players* in 2014, not a measured chat load. | [Riot engineering](https://technology.riotgames.com/node/28), [Strange Loop 2014](https://thestrangeloop.com/2014/scaling-league-of-legends-chat-to-70-million-players.html) |
| 7 | Apple Notes syncs offline edits using CRDTs | **Dropped** | Apple does not publicly document how Notes syncs. | — |
| 8 | Zed uses CRDT-based collaboration | **Verified** | Zed's blog describes CRDTs as central to its multiplayer editing. | [zed.dev/blog/crdts](https://zed.dev/blog/crdts) |
| 9 | Kleppmann frames AI edits as pull requests on local-first docs | **Corrected** | Kleppmann says local-first conflict resolution also applies to human-AI collaboration. The "pull request" framing is ours, not his. | [SE Radio 716 (2026)](https://se-radio.net/2026/04/se-radio-716-martin-kleppmann-local-first-software/) |
| 10 | Linear uses a local-first-like sync architecture | **Verified** | Linear keeps an in-memory object graph, persists it to IndexedDB, and syncs in the background. A secondary source says CRDTs are used only for issue descriptions. | [Linear blog](https://linear.app/blog/scaling-the-linear-sync-engine) |

## Consequences for the project

- The "existing solutions" section of the pitch must not cite claims 1–3 or 7.
- Real prior art was found that weakens our novelty claims: secsync and Zed DeltaDB. See [prior-art.md](prior-art.md) for how we differ.
