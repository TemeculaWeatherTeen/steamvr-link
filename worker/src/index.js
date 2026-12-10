// Signaling relay for the phone <-> PC WebRTC handshake.
// It only forwards small JSON messages (SDP offer/answer) between the sockets
// in one "room". Video and head-tracking never pass through here.

const MAX_SOCKETS_PER_ROOM = 4;
const MAX_MESSAGE_BYTES = 64 * 1024;

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
  }

  async fetch(req) {
    if (req.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS_PER_ROOM) {
      return new Response("room full", { status: 429 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > MAX_MESSAGE_BYTES) return;
    for (const other of this.ctx.getWebSockets()) {
      if (other !== ws) {
        try { other.send(msg); } catch (_) { /* peer already gone */ }
      }
    }
  }

  webSocketClose(ws) {
    try { ws.close(1000, "closed"); } catch (_) {}
  }

  webSocketError(ws) {
    try { ws.close(1011, "error"); } catch (_) {}
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const room = url.searchParams.get("room");
    if (!room) return new Response("vr-signal is running", { status: 200 });
    if (room.length < 8 || room.length > 128) {
      return new Response("room code must be 8-128 characters", { status: 400 });
    }
    return env.ROOM.get(env.ROOM.idFromName(room)).fetch(req);
  },
};
