# LocalShare

Send files directly between devices on the same Wi-Fi. No upload, no cloud, no server of your own.
It is a static website (a PWA): host it on GitHub Pages, open it once with internet, and after that it loads and works with no internet at all.

## How it works

1. **Pair** (once per session): device A taps *Start a connection* and shows a QR code. Device B taps *Join a connection*, scans it, and shows a reply QR code. A scans the reply. (On a computer without a camera, use *Copy code* and paste instead.)
2. **Send**: pick files, choose the sliding-window size (20-30 chunks), press *Send*. The other device sees a request and must accept.
3. **Transfer**: files are cut into 512 KiB chunks and sent over a WebRTC data channel (encrypted, DTLS) straight to the other device.

The transfer engine (`js/engine.js`):

- **Sliding window** of 20-30 chunks in flight, adjustable while sending.
- **ACKs** are sent only after a chunk has been written to storage (batched).
- **Adaptive timeout** (from measured round-trip time) and **automatic retransmission** of unacknowledged chunks, retry limit, duplicate handling.
- Chunks may arrive **out of order**; each is validated (length + CRC32) and written at its byte offset.
- **Back-pressure** via `bufferedAmount` so the browser never queues unbounded data.
- Whole-file **SHA-256** (incremental, so multi-GB files never sit in RAM) is checked on the receiving side after reconstruction.
- Pause, resume, cancel, several files per transfer, sending in both directions, local history.

## Files

| Path | Purpose |
| --- | --- |
| `index.html`, `css/style.css` | UI |
| `js/app.js` | UI logic |
| `js/engine.js` | Sliding window, ACK, retransmission, SHA-256, framing (no browser dependencies) |
| `js/pairing.js` | WebRTC handshake via QR/code, data-channel link |
| `js/storage.js` | Saving received files, local history |
| `sw.js`, `manifest.webmanifest`, `icons/` | Offline + installable app |
| `js/vendor/` | `qrcode-generator` and `jsQR` (MIT / Apache-2.0), bundled so nothing loads from a CDN |
| `test/engine.test.mjs` | Engine tests (`npm test`, needs Node 18+) |

## Host it on GitHub Pages

You need a GitHub account and Git installed.

1. On github.com click **New repository**. Name it `localshare`, keep it **Public** (free Pages needs public unless you have a paid plan), do **not** add a README. Create it.
2. In a terminal, inside this folder:

   ```bash
   git init
   git add .
   git commit -m "LocalShare"
   git branch -M main
   git remote add origin https://github.com/YOUR-USERNAME/localshare.git
   git push -u origin main
   ```

   (Git asks you to sign in. If it asks for a password, use a Personal Access Token or sign in through the browser prompt.)
3. On GitHub open the repository, then **Settings > Pages**. Under **Build and deployment**, set **Source: Deploy from a branch**, **Branch: main**, folder **/ (root)**, and **Save**.
4. Wait 1-2 minutes. The page shows your address: `https://YOUR-USERNAME.github.io/localshare/`.
5. Open that address on each device **while online** once. Wait for "Ready to work offline." on the home screen. After this the app loads without internet. On Chrome/Edge/Android you can also tap **Install** to add it like an app.

To update later: change files, then `git add . && git commit -m "update" && git push`. Devices pick up the new version on the next visit that has internet (reload twice). If you change any file, also bump `VERSION` in `sw.js` (for example `localshare-v2`) so old caches are replaced.

## Using it

- Both devices must be on the same Wi-Fi (or one device's hotspot).
- The first pairing needs no internet. Make sure the page was opened online once beforehand on both devices.
- Received files: on Chrome/Edge on a computer you choose where to save and files stream to disk. Elsewhere they go to the browser's Downloads.

## Honest limits

- **No automatic discovery.** A website cannot scan the network or receive UDP broadcasts, so devices pair with a QR/code instead. Automatic discovery would need the separate helper program from the blueprint (Node.js: UDP/mDNS + local signalling); the engine is independent of pairing, so that can be added later without changing it.
- **Wi-Fi client isolation** (common on guest and some public networks) blocks device-to-device traffic. Use a normal network or a phone hotspot.
- If a connection never opens, the browsers may be hiding local addresses behind `.local` names that your network cannot resolve. Allow the camera when scanning (this makes Chrome use real addresses), or try another browser or network.
- **Resume after a dropped connection is not implemented.** Pause/resume works within a live connection; if the link drops, the transfer fails and must be restarted.
- Very large files (multi-GB) need Chrome/Edge on a computer as the receiver. iPhone/Safari and Firefox fall back to temporary browser storage and are limited by available space.
- Keep the screen on and the tab open while transferring (the app asks the browser to keep the screen awake).
- Throughput depends on your Wi-Fi. A bigger window is not always faster; the 20-30 setting is an upper limit on chunks in flight.

## Developing

```bash
npm test          # engine tests
npm run serve     # open http://localhost:8080 (localhost counts as a secure context)
```
