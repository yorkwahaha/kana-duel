window.KanaBattleOnlineClient = (() => {
  const meta = document.querySelector('meta[name="kana-online-api"]');
  const local = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname);
  const API_BASE = String((local ? "http://127.0.0.1:8787" : meta?.content) || "https://kana-voice-match-online.yorkwahaha.workers.dev").replace(/\/$/, "");
  const SESSION_PREFIX = "kana-voice-match-online:";
  let socket = null;
  let room = null;
  let roomCode = "";
  let token = "";
  let reconnectTimer = 0;
  let reconnectAttempts = 0;
  let intentionalClose = false;
  let stateReceived = false;
  let readySyncTimers = [];
  let handlers = { onState() {}, onConnection() {}, onError() {} };

  const ERROR_MESSAGES = {
    SESSION_REPLACED: "另一個分頁已接手這個房間，請在該分頁繼續對戰。",
    ROOM_NOT_FOUND: "找不到房間，請確認房號。",
    ROOM_FULL: "房間已有兩位玩家。",
    ROOM_ALREADY_STARTED: "這局已開始，無法加入。",
    INVALID_SESSION: "連線憑證已失效，請重新加入。",
    PLAYER_NOT_CONNECTED: "連線尚未完成，請稍候再準備。",
    CHARACTER_TAKEN: "對手已選這名角色，請換一位。",
    OPPONENT_UNAVAILABLE: "對手目前離線，對戰已暫停。",
    STALE_STATE: "戰況剛更新，已重新同步；請再按一次。",
    INVALID_DECK: "題組無效，請重新選擇分類或題目長度。",
    INVALID_JSON: "請求格式無效，請重新操作。",
    INVALID_MESSAGE: "連線訊息格式無效，請重新加入。",
    INVALID_ROOM: "房號格式無效，請輸入六碼英數字。",
    ROOM_CODE_UNAVAILABLE: "暫時無法產生房號，請稍後再試。",
    ROOM_EXISTS: "房號已被使用，請重新建立。",
    UNKNOWN_COMMAND: "無法辨識這個操作，請重新整理。",
    NOT_FOUND: "找不到這個服務，請重新整理。",
    STALE_QUESTION: "題目已更新，請依新題目作答。",
    ROUND_ALREADY_CLAIMED: "本輪已被對手搶先答對。",
    ROUND_NOT_STARTED: "題目語音尚未開始，請先聽完提示。",
    SKIP_NOT_ALLOWED: "聽力搶答不能跳過題目。",
    AUTO_ATTACK_MODE: "聽力搶答會自動攻擊。",
    GAME_NOT_ACTIVE: "目前沒有進行中的對戰。",
    NOT_IN_LOBBY: "目前不在房間大廳。",
    ONLY_HOST_CAN_CONFIGURE: "只有房主可以調整房間設定。",
    INVALID_CONFIG: "房間設定無效。",
    UNKNOWN_SKILL: "無法使用這個技能。",
    UNKNOWN_CHARACTER_SKILL: "無法使用這個角色技能。",
    NOT_ENOUGH_COMBO: "COMBO 不足。",
    NO_CHARGE: "目前沒有可發動的蓄力。",
    HP_FULL: "目前體力已滿。",
    NO_TARGET_CHARGE: "對手目前沒有可奪取的蓄力。",
    CANNOT_STEAL_GAUGE: "對手需有大招槽，且自己的槽未滿。",
    NO_TARGET_COMBO: "對手目前沒有可削減的 COMBO。",
    QUESTION_ALREADY_DISRUPTED: "這題已經干擾過，不能重複使用墨鎖。",
    BOOST_ALREADY_READY: "連鳴已待機。",
    REFLECT_ALREADY_READY: "霜返已待機。",
    MISTAKE_GUARD_ALREADY_READY: "風閃已待機。",
    DODGE_ALREADY_READY: "已有閃避待機，不能同時使用格擋。",
    DODGE_AT_MAX: "閃避已達上限。",
    REGEN_ALREADY_ACTIVE: "光癒正在回復中。",
    BLOCK_ALREADY_READY: "格擋已待機，不能重複疊加。",
    ORIGIN_NOT_ALLOWED: "目前網站來源未獲准使用線上房間。",
    RATE_LIMITED: "操作太頻繁，請一分鐘後再試。",
    SOCKET_RATE_LIMITED: "操作太頻繁，請 10 秒後再試。",
    NETWORK_UNAVAILABLE: "目前無法連上線上房間。",
  };

  function emitConnection(status, detail = "") {
    handlers.onConnection({ status, detail, attempts: reconnectAttempts });
  }

  function emitError(code, fallback) {
    handlers.onError({ code, message: ERROR_MESSAGES[code] || fallback || "線上房間發生錯誤。" });
  }

  function sessionKey(code) {
    return SESSION_PREFIX + String(code || "").toUpperCase();
  }

  function normalizeRoomCode(code) {
    const clean = String(code || "").trim().toUpperCase();
    return /^[A-Z2-9]{6}$/.test(clean) ? clean : "";
  }

  function saveSession(playerName) {
    try {
      window.localStorage.setItem(sessionKey(roomCode), JSON.stringify({ roomCode, token, playerName }));
    } catch {}
  }

  function loadSession(code) {
    try { return JSON.parse(window.localStorage.getItem(sessionKey(code)) || "null"); } catch { return null; }
  }

  function forgetSession(code = roomCode) {
    try { window.localStorage.removeItem(sessionKey(code)); } catch {}
  }

  async function request(path, init) {
    let response;
    try {
      response = await fetch(API_BASE + path, {
        ...init,
        headers: { "content-type": "application/json", ...(init?.headers || {}) },
      });
    } catch (error) {
      throw new Error("NETWORK_UNAVAILABLE", { cause: error });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP_${response.status}`);
    return data;
  }

  function websocketUrl() {
    const base = API_BASE.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
    return `${base}/rooms/${encodeURIComponent(roomCode)}/ws`;
  }

  function clearReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
  }

  function clearReadySync() {
    readySyncTimers.forEach((timer) => clearTimeout(timer));
    readySyncTimers = [];
  }

  function scheduleReadySync() {
    clearReadySync();
    readySyncTimers = [600, 1600, 3200].map((delay) => setTimeout(() => {
      if (room?.phase === "lobby") send("sync");
    }, delay));
  }

  function scheduleReconnect() {
    if (intentionalClose || reconnectTimer || !roomCode || !token) return;
    reconnectAttempts += 1;
    if (reconnectAttempts > 8) {
      intentionalClose = true;
      emitConnection("closed");
      emitError("INVALID_SESSION", "多次重新接線仍失敗，請重新加入房間。");
      return;
    }
    const delay = Math.min(8000, 500 * (2 ** Math.min(4, reconnectAttempts - 1)));
    emitConnection("reconnecting", `第 ${reconnectAttempts} 次重新接線`);
    reconnectTimer = setTimeout(() => { reconnectTimer = 0; connect(); }, delay);
  }

  function connect() {
    clearReconnect();
    clearReadySync();
    const oldSocket = socket;
    socket = null;
    if (oldSocket) { try { oldSocket.close(); } catch {} }
    stateReceived = false;
    intentionalClose = false;
    emitConnection(reconnectAttempts ? "reconnecting" : "connecting");
    let currentSocket;
    try {
      currentSocket = new window.WebSocket(websocketUrl(), ["kana-voice-match-v1", `kana-token.${token}`]);
      socket = currentSocket;
    } catch {
      scheduleReconnect();
      return;
    }
    const onStalled = () => {
      if (socket !== currentSocket || intentionalClose) return;
      socket = null;
      try { currentSocket.close(); } catch {}
      scheduleReconnect();
    };
    let openTimer = setTimeout(onStalled, 6000);
    currentSocket.addEventListener("open", () => {
      if (socket !== currentSocket || intentionalClose) return;
      clearTimeout(openTimer);
      openTimer = setTimeout(onStalled, 6000);
      currentSocket.send(JSON.stringify({ type: "sync" }));
    });
    currentSocket.addEventListener("message", (event) => {
      if (socket !== currentSocket || intentionalClose) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      if (message.room && (!room || message.room.version >= room.version)) {
        clearTimeout(openTimer);
        openTimer = 0;
        room = message.room;
        stateReceived = true;
        // Merely opening is not a successful recovery: require useful state.
        reconnectAttempts = 0;
        emitConnection("connected");
        if (room.phase !== "lobby") clearReadySync();
        handlers.onState(room);
      }
      if (message.type === "error") emitError(message.code);
    });
    currentSocket.addEventListener("close", (event) => {
      if (socket !== currentSocket) return;
      clearTimeout(openTimer);
      openTimer = 0;
      socket = null;
      if (intentionalClose) { emitConnection("closed"); return; }
      if (event.code === 4000 || event.code === 4001) {
        intentionalClose = true;
        const replaced = event.code === 4001 && event.reason === "Reconnected from another tab";
        if (!replaced && loadSession(roomCode)?.token === token) forgetSession();
        token = "";
        emitConnection("closed");
        emitError(replaced ? "SESSION_REPLACED" : event.code === 4000 ? "ROOM_NOT_FOUND" : "INVALID_SESSION", event.reason);
        return;
      }
      scheduleReconnect();
    });
    currentSocket.addEventListener("error", () => {
      if (socket !== currentSocket || intentionalClose) return;
      emitConnection("disconnected");
      setTimeout(() => {
        if (socket !== currentSocket || intentionalClose) return;
        clearTimeout(openTimer);
        openTimer = 0;
        socket = null;
        try { currentSocket.close(); } catch {}
        scheduleReconnect();
      }, 250);
    });
  }

  function acceptSession(data, playerName) {
    room = data.room;
    roomCode = room.roomCode;
    token = data.token;
    saveSession(playerName);
    handlers.onState(room);
    connect();
    const url = new URL(location.href);
    url.searchParams.set("room", roomCode);
    window.history.replaceState({}, "", url);
    return room;
  }

  let entryGeneration = 0;
  function releaseSeat(code, seatToken) {
    return request(`/rooms/${encodeURIComponent(code)}/leave`, {
      method: "POST", body: JSON.stringify({ token: seatToken }), keepalive: true,
    }).catch(() => {});
  }

  async function enterRoom(path, status, payload) {
    const generation = ++entryGeneration;
    emitConnection(status);
    try {
      const data = await request(path, { method: "POST", body: JSON.stringify(payload) });
      if (generation !== entryGeneration) {
        void releaseSeat(data.room.roomCode, data.token);
        return null;
      }
      return acceptSession(data, payload.playerName);
    } catch (error) {
      if (generation !== entryGeneration) return null;
      emitConnection("idle"); emitError(error.message); throw error;
    }
  }

  function create({ playerName, config, deck }) {
    return enterRoom("/rooms", "creating", { playerName, config, deck });
  }

  async function join({ playerName, code }) {
    const clean = normalizeRoomCode(code);
    if (!clean) { emitError("INVALID_ROOM"); throw new Error("INVALID_ROOM"); }
    return enterRoom(`/rooms/${encodeURIComponent(clean)}/join`, "joining", { playerName });
  }

  function resume(code) {
    const clean = normalizeRoomCode(code);
    if (!clean) return false;
    const saved = loadSession(clean);
    if (!saved?.token || saved.roomCode !== clean || typeof saved.token !== "string") return false;
    entryGeneration += 1;
    roomCode = clean;
    token = saved.token;
    room = null;
    connect();
    return true;
  }

  function send(type, payload = {}) {
    if (!socket || socket.readyState !== window.WebSocket.OPEN || !room || !stateReceived) {
      emitError("NETWORK_UNAVAILABLE");
      return false;
    }
    socket.send(JSON.stringify({
      type,
      ...payload,
      version: room.version,
      actionId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`,
    }));
    return true;
  }

  function leave(options = {}) {
    entryGeneration += 1;
    const activeSocket = socket;
    const activeCode = roomCode;
    const activeToken = token;
    intentionalClose = true;
    clearReconnect();
    clearReadySync();
    if (activeSocket?.readyState === window.WebSocket.OPEN && room) send("leave");
    if (activeCode && activeToken) {
      void releaseSeat(activeCode, activeToken);
    }
    if (activeSocket) setTimeout(() => activeSocket.close(1000, "Left room"), 160);
    socket = null;
    if (options.forget !== false && activeToken && loadSession(activeCode)?.token === activeToken) forgetSession(activeCode);
    room = null; roomCode = ""; token = ""; reconnectAttempts = 0;
    const url = new URL(location.href);
    url.searchParams.delete("room");
    window.history.replaceState({}, "", url);
    emitConnection("idle");
  }

  return {
    apiBase: API_BASE,
    normalizeRoomCode,
    init(next) { handlers = { ...handlers, ...(next || {}) }; },
    create, join, resume, leave,
    ready(characterId, ready = true) {
      const sent = send("ready", { characterId, ready });
      if (sent && ready) scheduleReadySync();
      else if (!ready) clearReadySync();
      return sent;
    },
    configure(config, deck) { return send("configure", { config, deck }); },
    submit(questionId, answer) { return send("submit", { questionId, answer }); },
    skip() { return send("skip"); },
    attack() { return send("attack"); },
    skill(skill) { return send("skill", { skill }); },
    async copyInvite() {
      if (!roomCode) return false;
      const url = new URL(location.href); url.searchParams.set("room", roomCode);
      try { await navigator.clipboard.writeText(url.toString()); return true; } catch { return false; }
    },
    getRoom() { return room; },
  };
})();
