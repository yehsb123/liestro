// Liestro WebRTC loopback test for 주인님 PC Docker
// Run: docker run --rm -v "$PWD:/app" -w /app node:22-bookworm-slim sh -c "npm i werift@0.29.4 && node scripts/webrtc-loopback-test.mjs"
import { RTCPeerConnection } from "werift";
const a = new RTCPeerConnection();
const b = new RTCPeerConnection();
const ch = a.createDataChannel("test");
ch.onopen = () => { console.log("PASS datachannel open"); ch.send("hello"); };
b.ondatachannel = (e) => { e.channel.onmessage = (m) => { console.log("PASS received", m.data); process.exit(0); }; };
a.onicecandidate = (e) => { if (e.candidate) b.addIceCandidate(e.candidate); };
b.onicecandidate = (e) => { if (e.candidate) a.addIceCandidate(e.candidate); };
const offer = await a.createOffer();
await a.setLocalDescription(offer);
await b.setRemoteDescription(offer);
const answer = await b.createAnswer();
await b.setLocalDescription(answer);
await a.setRemoteDescription(answer);
setTimeout(() => { console.log("FAIL timeout ICE", a.iceConnectionState, b.iceConnectionState); process.exit(1); }, 15000);
