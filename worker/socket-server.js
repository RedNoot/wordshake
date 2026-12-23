/*
 * The part of Socket.IO's server that server/lib/rooms.js uses, over plain WebSockets, for the Durable Object:
 *   io.on("connection", fn), io.to(room)[.to(room)].emit(event, ...args), io.socketsLeave(room),
 *   io.sockets.sockets (Map id -> socket), io.sockets.adapter.rooms (Map room -> Set of ids),
 *   socket.id / data / handshake.headers / handshake.address, socket.on(event, fn) with acknowledgements,
 *   socket.emit, socket.join, socket.leave, socket.disconnect, and the "disconnect" event.
 * The browser side is src/net.js. Each message is JSON:
 *   to the server   { e: event, a: [args], k: ackId? }   or "ping"
 *   to the browser  { e: event, a: [args] }  or  { k: ackId, a: [args] }  (an acknowledgement)  or "pong"
 */
let nextId = 1;
const newSocketId = () => `s${Date.now().toString(36)}${(nextId++).toString(36)}`;

class Broadcast {
  constructor(io, rooms) { this.io = io; this.rooms = rooms; }
  to(room) { return new Broadcast(this.io, [...this.rooms, room]); }
  in(room) { return this.to(room); }
  emit(event, ...args) {
    const ids = new Set();
    for (const r of this.rooms) for (const id of this.io.sockets.adapter.rooms.get(r) || []) ids.add(id);
    for (const id of ids) { const s = this.io.sockets.sockets.get(id); if (s) s.emit(event, ...args); }
    return true;
  }
}

export class Socket {
  constructor(io, ws, { headers = {}, address = "" } = {}) {
    this.io = io; this.ws = ws; this.id = newSocketId(); this.data = {};
    this.handshake = { headers, address };
    this.rooms = new Set([this.id]);
    this.handlers = new Map();
    this.connected = true;
  }
  on(event, fn) { if (!this.handlers.has(event)) this.handlers.set(event, []); this.handlers.get(event).push(fn); return this; }
  send(msg) {
    if (!this.connected) return;
    try { this.ws.send(JSON.stringify(msg)); } catch { this.closed(); }
  }
  emit(event, ...args) { this.send({ e: event, a: args }); return true; }
  join(room) {
    this.rooms.add(room);
    const rooms = this.io.sockets.adapter.rooms;
    if (!rooms.has(room)) rooms.set(room, new Set());
    rooms.get(room).add(this.id);
  }
  leave(room) {
    this.rooms.delete(room);
    const set = this.io.sockets.adapter.rooms.get(room);
    if (set) { set.delete(this.id); if (!set.size) this.io.sockets.adapter.rooms.delete(room); }
  }
  disconnect() { try { this.ws.close(1000, "bye"); } catch {} this.closed(); }

  // A message from the browser.
  received(text) {
    if (text === "ping") { try { this.ws.send("pong"); } catch {} return; }
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg.e !== "string" || !Array.isArray(msg.a ?? [])) return;
    const args = [...(msg.a || [])];
    if (typeof msg.k === "number") {
      let answered = false;
      args.push((...reply) => { if (answered) return; answered = true; this.send({ k: msg.k, a: reply }); });
    }
    for (const fn of this.handlers.get(msg.e) || []) {
      try { const out = fn(...args); if (out && typeof out.catch === "function") out.catch(err => this.io.onError(err, msg.e)); }
      catch (err) { this.io.onError(err, msg.e); }
    }
  }
  closed() {
    if (!this.connected) return;
    this.connected = false;
    for (const r of [...this.rooms]) this.leave(r);
    this.io.sockets.sockets.delete(this.id);
    for (const fn of this.handlers.get("disconnect") || []) { try { fn("transport close"); } catch (err) { this.io.onError(err, "disconnect"); } }
  }
}

export class SocketServer {
  constructor({ onError = err => console.error(err) } = {}) {
    this.sockets = { sockets: new Map(), adapter: { rooms: new Map() } };
    this.connectionHandlers = [];
    this.onError = onError;
  }
  on(event, fn) { if (event === "connection") this.connectionHandlers.push(fn); return this; }
  to(room) { return new Broadcast(this, [room]); }
  in(room) { return this.to(room); }
  emit(event, ...args) { for (const s of this.sockets.sockets.values()) s.emit(event, ...args); return true; }
  socketsLeave(room) {
    for (const id of [...(this.sockets.adapter.rooms.get(room) || [])]) { const s = this.sockets.sockets.get(id); if (s) s.leave(room); }
  }
  // A WebSocket that has been accepted: returns the Socket, whose received() and closed() the host calls.
  attach(ws, handshake) {
    const socket = new Socket(this, ws, handshake);
    this.sockets.sockets.set(socket.id, socket);
    for (const fn of this.connectionHandlers) { try { fn(socket); } catch (err) { this.onError(err, "connection"); } }
    return socket;
  }
}
