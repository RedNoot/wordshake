/*
 * The live connection to the WordShake server: a WebSocket at /socket, with the small part of the Socket.IO client
 * the app uses (on, off, emit with a reply, timeout().emitWithAck, io.on("reconnect")). The server side is
 * worker/socket-server.js. If the connection drops it reconnects by itself, and fires "reconnect" when it's back.
 * Messages sent while it's reconnecting wait and go once it's open (a call still times out as before).
 */
const PING_MS = 20000;        // keeps school proxies from closing a quiet connection
const PONG_WAIT_MS = 10000;   // no answer to a ping in this long: treat the connection as dead

export class LiveSocket {
  constructor(url, { WebSocketImpl = globalThis.WebSocket } = {}) {
    this.url = url;
    this.WS = WebSocketImpl;
    this.handlers = new Map();
    this.managerHandlers = new Map();
    this.acks = new Map();
    this.nextAck = 1;
    this.queue = [];
    this.everOpen = false;
    this.tries = 0;
    this.io = {
      on: (event, fn) => { if (!this.managerHandlers.has(event)) this.managerHandlers.set(event, new Set()); this.managerHandlers.get(event).add(fn); return this.io; },
      off: (event, fn) => { this.managerHandlers.get(event)?.delete(fn); return this.io; },
    };
    this.open();
  }

  get connected() { return !!this.ws && this.ws.readyState === 1; }

  open() {
    if (this.closedForGood) return;
    const ws = new this.WS(this.url);
    this.ws = ws;
    ws.onopen = () => {
      const again = this.everOpen;
      this.everOpen = true;
      this.tries = 0;
      for (const msg of this.queue.splice(0)) ws.send(msg);
      this.startPing();
      this.fire("connect");
      if (again) this.fireManager("reconnect");
    };
    ws.onmessage = ev => {
      if (ev.data === "pong") { this.lastPong = Date.now(); return; }
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (typeof msg.k === "number") {
        const done = this.acks.get(msg.k);
        if (done) { this.acks.delete(msg.k); done(msg.a || []); }
        return;
      }
      if (typeof msg.e === "string") this.fire(msg.e, ...(msg.a || []));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.stopPing();
      this.fire("disconnect");
      if (this.closedForGood) return;
      // Back off a little each time, up to 10 seconds, with some jitter so a whole class doesn't retry at once.
      const wait = Math.min(10000, 500 * 2 ** this.tries++) * (0.75 + Math.random() / 2);
      setTimeout(() => this.open(), wait);
    };
    ws.onerror = () => { try { ws.close(); } catch { /* closing anyway */ } };
  }

  close() { this.closedForGood = true; this.stopPing(); try { this.ws.close(); } catch { /* already closed */ } }

  startPing() {
    this.stopPing();
    this.lastPong = Date.now();
    this.pinger = setInterval(() => {
      if (!this.connected) return;
      if (Date.now() - this.lastPong > PING_MS + PONG_WAIT_MS) { try { this.ws.close(); } catch { /* reconnects */ } return; }
      this.ws.send("ping");
    }, PING_MS);
  }
  stopPing() { clearInterval(this.pinger); }

  fire(event, ...args) { for (const fn of [...(this.handlers.get(event) || [])]) { try { fn(...args); } catch (e) { console.error(e); } } }
  fireManager(event) { for (const fn of [...(this.managerHandlers.get(event) || [])]) { try { fn(); } catch (e) { console.error(e); } } }

  on(event, fn) { if (!this.handlers.has(event)) this.handlers.set(event, new Set()); this.handlers.get(event).add(fn); return this; }
  off(event, fn) { this.handlers.get(event)?.delete(fn); return this; }

  send(msg) {
    const text = JSON.stringify(msg);
    if (this.connected) this.ws.send(text); else this.queue.push(text);
  }

  // emit(event, ...args[, reply]): a function as the last argument gets the server's reply.
  emit(event, ...args) {
    const reply = typeof args[args.length - 1] === "function" ? args.pop() : null;
    if (!reply) { this.send({ e: event, a: args }); return this; }
    const k = this.nextAck++;
    this.acks.set(k, a => reply(...a));
    this.send({ e: event, a: args, k });
    return this;
  }

  // timeout(ms).emitWithAck(event, ...args): resolves with the reply, rejects if none comes in time.
  timeout(ms) {
    return {
      emitWithAck: (event, ...args) => new Promise((resolve, reject) => {
        const k = this.nextAck++;
        const timer = setTimeout(() => { this.acks.delete(k); reject(new Error("timeout")); }, ms);
        this.acks.set(k, a => { clearTimeout(timer); resolve(a[0]); });
        this.send({ e: event, a: args, k });
      }),
    };
  }
}

let socket;
// One live connection per page, opened only when a room is involved (workbook mode never needs it).
export function getSocket() {
  socket ??= new LiveSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/socket`);
  return socket;
}

// Emit and wait for the server's reply; a dropped connection reads as an error, not a hang.
export function call(event, data, timeoutMs = 10000) {
  return getSocket().timeout(timeoutMs).emitWithAck(event, data).catch(() => ({ error: "offline" }));
}
