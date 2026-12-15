var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// .wrangler/tmp/bundle-iWGUxD/checked-fetch.js
var urls = /* @__PURE__ */ new Set();
function checkURL(request, init) {
  const url = request instanceof URL ? request : new URL(
    (typeof request === "string" ? new Request(request, init) : request).url
  );
  if (url.port && url.port !== "443" && url.protocol === "https:") {
    if (!urls.has(url.toString())) {
      urls.add(url.toString());
      console.warn(
        `WARNING: known issue with \`fetch()\` requests to custom HTTPS ports in published Workers:
 - ${url.toString()} - the custom port will be ignored when the Worker is published using the \`wrangler deploy\` command.
`
      );
    }
  }
}
__name(checkURL, "checkURL");
globalThis.fetch = new Proxy(globalThis.fetch, {
  apply(target, thisArg, argArray) {
    const [request, init] = argArray;
    checkURL(request, init);
    return Reflect.apply(target, thisArg, argArray);
  }
});

// worker.mjs
var PALETTE = ["bg-red-500", "bg-orange-500", "bg-amber-500", "bg-green-600", "bg-teal-600", "bg-sky-600", "bg-violet-600", "bg-pink-600", "bg-rose-500", "bg-indigo-600"];
function colorFor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = h * 31 + name.charCodeAt(i) >>> 0;
  return PALETTE[h % PALETTE.length];
}
__name(colorFor, "colorFor");
function sanitizeName(name) {
  const n = String(name || "Guest").trim().slice(0, 32);
  return n || "Guest";
}
__name(sanitizeName, "sanitizeName");
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*"
    }
  });
}
__name(jsonResponse, "jsonResponse");
var SharewareRoom = class {
  static {
    __name(this, "SharewareRoom");
  }
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.members = /* @__PURE__ */ new Map();
    this.hostId = null;
    this.controlMode = "host";
    this.lastControl = null;
    this.chat = [];
    this.loaded = false;
  }
  // Persist only durable room state (control mode, last sync position, chat).
  // Live members/host are connection-scoped, matching the Node server.
  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const saved = await this.ctx.storage.get("state");
      if (saved) {
        if (saved.controlMode === "anyone" || saved.controlMode === "host") this.controlMode = saved.controlMode;
        if (saved.lastControl) this.lastControl = saved.lastControl;
        if (Array.isArray(saved.chat)) this.chat = saved.chat.slice(-50);
      }
    } catch {
    }
  }
  async persist() {
    try {
      await this.ctx.storage.put("state", { controlMode: this.controlMode, lastControl: this.lastControl, chat: this.chat.slice(-50) });
    } catch {
    }
  }
  memberList() {
    return [...this.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, isHost: m.id === this.hostId }));
  }
  send(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
    }
  }
  broadcast(obj, exceptId) {
    for (const m of this.members.values()) if (m.id !== exceptId) this.send(m.ws, obj);
  }
  broadcastPresence() {
    this.broadcast({ type: "presence", members: this.memberList(), hostId: this.hostId, controlMode: this.controlMode });
  }
  async systemChat(text) {
    const message = { id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: "Room", text, ts: Date.now(), system: true };
    this.chat.push(message);
    if (this.chat.length > 50) this.chat.shift();
    this.broadcast({ type: "chat", message });
    await this.persist();
  }
  cleanup(member) {
    if (!this.members.has(member.id)) return;
    this.members.delete(member.id);
    if (this.hostId === member.id) {
      const next = this.members.values().next().value;
      this.hostId = next ? next.id : null;
      if (next) this.broadcast({ type: "host", hostId: next.id });
    }
    this.broadcastPresence();
    void this.systemChat(`${member.name} left the room`);
  }
  async fetch(request) {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const roomCode = (this.ctx.id && this.ctx.id.name || url.searchParams.get("room") || "LOBBY").toUpperCase().slice(0, 16);
    const name = sanitizeName(url.searchParams.get("name"));
    const upgrade = request.headers.get("Upgrade") || "";
    if (upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const id = `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
    const member = { id, name, color: colorFor(name), ws: server, joinedAt: Date.now() };
    this.members.set(id, member);
    if (!this.hostId) this.hostId = id;
    const isHost = this.hostId === id;
    this.send(server, { type: "welcome", id, room: roomCode, isHost, hostId: this.hostId, members: this.memberList(), controlMode: this.controlMode });
    if (this.lastControl) this.send(server, { type: "state", event: this.lastControl });
    for (const message of this.chat.slice(-20)) this.send(server, { type: "chat", message });
    this.broadcastPresence();
    void this.systemChat(`${name} joined the room`);
    server.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      switch (msg.type) {
        case "ping":
          this.send(server, { type: "pong", t: msg.t, serverTime: Date.now() });
          break;
        case "sync-control": {
          const ev = msg.event || {};
          const allowed = this.controlMode === "anyone" || this.hostId === id || this.members.size <= 1;
          if (!allowed) return;
          const stamped = {
            type: ev.type || "sync",
            time: Number(ev.time) || 0,
            playing: Boolean(ev.playing),
            rate: Number(ev.rate) || 1,
            at: Date.now(),
            from: id,
            fromName: name
          };
          this.lastControl = stamped;
          this.broadcast({ type: "sync", event: stamped }, id);
          void this.persist();
          break;
        }
        case "chat": {
          const text = String(msg.text || "").trim().slice(0, 500);
          if (!text) return;
          const message = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, text, ts: Date.now() };
          this.chat.push(message);
          if (this.chat.length > 50) this.chat.shift();
          this.broadcast({ type: "chat", message }, id);
          void this.persist();
          break;
        }
        case "reaction": {
          const emoji = String(msg.emoji || "").slice(0, 8);
          if (!emoji) return;
          this.broadcast({ type: "reaction", reaction: { emoji, name, id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` } }, id);
          break;
        }
        case "set-control": {
          if (this.hostId !== id) return;
          if (msg.mode !== "host" && msg.mode !== "anyone") return;
          this.controlMode = msg.mode;
          this.broadcastPresence();
          void this.systemChat(msg.mode === "anyone" ? "Anyone can now control playback" : "Only the host controls playback");
          break;
        }
      }
    });
    server.addEventListener("close", () => this.cleanup(member));
    server.addEventListener("error", () => this.cleanup(member));
    return new Response(null, { status: 101, webSocket: client });
  }
};
var worker_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/health") {
      return jsonResponse({ ok: true, sync: "cloudflare-worker", driveApiKey: false, downloads: false });
    }
    if (path === "/ws") {
      const roomCode = (url.searchParams.get("room") || "LOBBY").toUpperCase().slice(0, 16);
      const id = env.ROOMS.idFromName(roomCode);
      const stub = env.ROOMS.get(id);
      return stub.fetch(request);
    }
    if (path === "/") {
      return jsonResponse({ ok: true, service: "shareware-sync-worker", hint: "WebSocket sync at /ws?room=CODE&name=NAME \u2014 set PUBLIC_SYNC_WS_URL to this origin in the web app build." });
    }
    return jsonResponse({ error: "Not found" }, 404);
  }
};

// ../../../../../.npm/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../../../../.npm/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-iWGUxD/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = worker_default;

// ../../../../../.npm/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-iWGUxD/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  SharewareRoom,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=worker.js.map
