/* global $, ALL_QUESTIONS, CHARACTERS, MAX_HP, battleModeIntroLabel, battleModeLabel, boards, categoryLabelOf, selectBattleQuestions, shuffle, escapeResultText */
/* global battleOpts:writable, battleDeck:writable, battleOpen:writable, battleEpoch:writable */
/* global battleStartedAt:writable, charge:writable, combo:writable, gaugeHits:writable, hp:writable, showAnswerGain */
/* global attackBoost:writable, blockReady:writable, dodgeChance:writable, mistakeGuardReady:writable, reflectReady:writable, regenState:writable */
/* global pickP1:writable, pickP2:writable, gameMode:writable, playerQi:writable, sharedQi:writable */
/* global listenRoundClaimed:writable, battleStats:writable, attackQueue:writable, stopBattleClock */
/* global bindTap, cancelAllDrags, clearBattleFx, hideSpecialStage, noteQuestionOpen */
/* global getSessionToken, preloadBattleSfx, prepareQuestionAudio, primeBattleAudio, scheduleQuestionAudio, speakQuestionAudio */
/* global fxThemeOf, playAttackBolt, playBlockActivate, playCastBurst, playHitSfx, playSfx, setFighterPose, setResultScreen */
/* global showCombo, showDmgFloat, showEffectForBoth, showScreen, showWordReveal, spawnHitBurst, startBattleBgm, stopBattleBgm, stopTts */
/* global startCharacterSelectBgm, stopCharacterSelectBgm, syncLockedViewport */
/* global syncFighterPassive, tickBattleClock, updateHpUi, updatePlayerMeters, updateSkillUi, ensureCastLayers, preloadFighterPoses */
/* global MAX_ATTACK_SEGMENTS, playSpecialAftermath, playSpecialUltimate, prefersReducedMotion, shakeBattle, REGEN_TICK_MS */
/* global spawnBlockParry, splitComboDamage, wait, playBattleDefeatOutro */
(() => {
  const client = window.KanaBattleOnlineClient;
  if (!client) return;

  let room = null;
  let roomReceivedAt = 0;
  let active = false;
  let lastEventId = 0;
  // 伺服器已扣、畫面尚未播出的傷害；血條先停在舊值，隨動畫逐擊扣到伺服器值
  let hpDebt = { 1: 0, 2: 0 };
  let serverHp = { 1: MAX_HP, 2: MAX_HP };
  let hasReceivedRoomSnapshot = false;
  let localQuestionId = "";
  let lastListenCueSeq = 0;
  let listenCueGateTimer = 0;
  let connectionStatus = "idle";
  let battleResultShown = false;
  let submitPending = false;
  let submitWatchdog = 0;
  let lastBattleActionAt = 0;
  let pendingCharacterId = "";
  let battleIntroPending = false;
  let battleIntroTimer = 0;
  let lastBoardDisruptSeq = 0;

  function initialSeenEventId(snapshot) {
    const events = snapshot?.battle?.events;
    return Math.max(0, Number(snapshot?.lastEvent?.id) || 0,
      ...(Array.isArray(events) ? events : []).map((event) => Number(event?.id) || 0));
  }

  const CHARACTER_INTROS = {
    ao: "清空對手字盤，並加入額外干擾字。",
    rin: "奪取對手蓄力，轉化為自己的攻擊資源。",
    ya: "準備霜返，反彈下一次實際承受傷害。",
    go: "強化下一次攻擊，與大招相乘可達 ×1.8。",
    ran: "保住下一次答錯時的 COMBO，並減輕自傷。",
    gen: "累積下一次攻擊的閃避率，最高可達 80%。",
    sho: "隨機削減對手 3～5 COMBO。",
    yo: "啟動 30 秒持續回血，穩定拉回血線。",
  };

  function setError(message = "") {
    const el = $("online-error");
    if (el) el.textContent = message;
  }

  function configFromUi() {
    const selectedMode = $("online-mode")?.value;
    return {
      mode: ["listen", "zh-race"].includes(selectedMode) ? selectedMode : "race",
      distractors: !!$("online-distractors")?.checked,
      maxLen: Number($("online-maxlen")?.value) || 0,
      script: $("online-script")?.value || "all",
      category: $("online-category")?.value || "all",
    };
  }

  function deckForConfig(config) {
    return shuffle(selectBattleQuestions(config)).map((q) => ({ id: q.id }));
  }

  function questionById(id) {
    return ALL_QUESTIONS.find((q) => q.id === id) || null;
  }

  function localSeat() { return room?.youSeat ?? 0; }
  function remoteSeat() { return localSeat() === 0 ? 1 : 0; }
  function localPlayer() { return room?.players?.[localSeat()] || null; }
  function remotePlayer() { return room?.players?.[remoteSeat()] || null; }

  function characterById(id, fallbackIndex = 0) {
    return CHARACTERS.find((character) => character.id === id) || CHARACTERS[fallbackIndex] || null;
  }

  function renderCharacterCard(id) {
    const character = characterById(id, 0);
    if (!character) return;
    pendingCharacterId = character.id;
    const image = $("online-character-image");
    if (image) {
      image.src = character.image;
      image.alt = `${character.name}角色立繪`;
    }
    if ($("online-character-title")) $("online-character-title").textContent = character.title;
    if ($("online-character-heading")) $("online-character-heading").textContent = character.name;
    if ($("online-character-intro")) $("online-character-intro").textContent = CHARACTER_INTROS[character.id] || "選擇適合自己的戰鬥風格。";
    if ($("online-character-ultimate")) $("online-character-ultimate").textContent = character.skill || "大招";
    if ($("online-character-ultimate-desc")) $("online-character-ultimate-desc").textContent = "攻擊傷害 ×1.5 · 專屬過場與特效";
    if ($("online-character-active")) $("online-character-active").textContent = character.active?.label || "—";
    if ($("online-character-active-desc")) $("online-character-active-desc").textContent = character.active?.desc || "—";
    if ($("online-character") && $("online-character").value !== character.id) $("online-character").value = character.id;
  }

  function stepCharacter(delta) {
    const currentIndex = Math.max(0, CHARACTERS.findIndex((character) => character.id === pendingCharacterId));
    const next = CHARACTERS[(currentIndex + delta + CHARACTERS.length) % CHARACTERS.length];
    startCharacterSelectBgm().catch(() => {});
    playSfx("sfx_click", 0.3);
    renderCharacterCard(next.id);
  }

  function setInviteMode(enabled, code = "") {
    const inviteMode = !!enabled;
    $("screen-online")?.classList.toggle("invite-mode", inviteMode);
    if ($("online-name-label")) $("online-name-label").textContent = inviteMode ? "輸入你的名稱" : "你的名稱";
    if ($("btn-online-create")) {
      $("btn-online-create").disabled = inviteMode;
      $("btn-online-create").textContent = inviteMode ? "新建房間" : "建立房間";
    }
    if ($("online-code-input")) {
      if (code) $("online-code-input").value = code.toUpperCase();
      $("online-code-input").disabled = inviteMode;
    }
    if (inviteMode) stopCharacterSelectBgm();
  }

  function renderLobby() {
    if (!room || room.phase !== "lobby") return;
    setInviteMode(false);
    $("online-entry")?.classList.add("hidden");
    $("online-lobby")?.classList.remove("hidden");
    if ($("btn-online-copy")) {
      $("btn-online-copy").textContent = "複製邀請連結";
      $("btn-online-copy").setAttribute("aria-label", `複製房間 ${room.roomCode} 的邀請連結`);
    }
    startCharacterSelectBgm().catch(() => {});
    const host = room.youSeat === room.hostSeat;
    const settings = ["online-mode", "online-category", "online-maxlen", "online-script", "online-distractors"];
    settings.forEach((id) => { if ($(id)) $(id).disabled = !host || room.phase !== "lobby"; });
    if ($("online-mode")) $("online-mode").value = room.config.mode;
    if ($("online-category")) $("online-category").value = room.config.category || "all";
    if ($("online-maxlen")) $("online-maxlen").value = String(room.config.maxLen);
    if ($("online-script")) $("online-script").value = room.config.script;
    if ($("online-distractors")) $("online-distractors").checked = room.config.distractors;
    const count = selectBattleQuestions(room.config).length;
    if ($("online-question-count")) $("online-question-count").textContent = count + (count < 2 ? " 題，請房主調整篩選（至少 2 題）" : " 題");
    const distractorOption = $("online-distractors");
    if (distractorOption && room.config.mode === "listen") {
      distractorOption.checked = true;
      distractorOption.disabled = true;
      distractorOption.title = "聽音模式固定啟用干擾字，以免題目未播放就能從唯一字池猜出答案";
    }
    const players = $("online-players");
    if (players) {
      players.innerHTML = room.players.map((player, seat) => {
        if (!player) return `<div class="online-player online-player-empty"><div><strong>等待玩家</strong><span>尚未選角</span><span>等待加入</span></div></div>`;
        const character = characterById(player.characterId, seat);
        const playerLabel = `${player.name}${seat === room.hostSeat ? "（房主）" : ""}`;
        const status = player.connected ? (player.ready ? "✓ 已準備" : "選角中") : "重新連線中";
        return `<div class="online-player${player.ready ? " ready" : ""}"><img src="${escapeResultText(character?.image || "assets/characters/ao.webp")}" alt="" /><div><strong>${escapeResultText(playerLabel)}</strong><span>${escapeResultText(character?.name || "未選角")}</span><span>${status}</span></div></div>`;
      }).join("");
    }
    const mine = localPlayer();
    if (!pendingCharacterId || mine?.ready) pendingCharacterId = mine?.characterId || "ao";
    if (document.activeElement !== $("online-character")) renderCharacterCard(pendingCharacterId);
    const characterLocked = !!mine?.ready || room.phase !== "lobby";
    ["online-character", "btn-online-character-prev", "btn-online-character-next"].forEach((id) => {
      if ($(id)) $(id).disabled = characterLocked;
    });
    const ready = $("btn-online-ready");
    if (ready) {
      ready.disabled = connectionStatus !== "connected" || !remotePlayer() || (!mine?.ready && count < 2);
      ready.textContent = mine?.ready ? "取消準備" : "準備";
    }
    const note = $("online-note");
    if (note) {
      if (!remotePlayer()) note.textContent = "等待第二位玩家加入。";
      else if (!remotePlayer().connected) note.textContent = "對手正在重新連線，房間會保留。";
      else if (mine?.ready && !remotePlayer().ready) note.textContent = "你已準備，等待對手。";
      else note.textContent = host ? "你是房主，可調整規則；雙方準備後自動開戰。" : "規則由房主設定；選好角色後按準備。";
    }
  }

  function setSubmitPending(pending) {
    clearTimeout(submitWatchdog);
    submitWatchdog = 0;
    submitPending = !!pending;
    const button = $("btn-submit-1");
    if (!button) return;
    button.classList.toggle("is-pending", submitPending);
    button.setAttribute("aria-busy", submitPending ? "true" : "false");
    if (submitPending) {
      button.disabled = true;
      button.textContent = "判定中…";
      submitWatchdog = setTimeout(() => {
        submitWatchdog = 0;
        if (!submitPending) return;
        setSubmitPending(false);
        setError("伺服器沒有回應，請再送一次。");
      }, 8000);
    }
    else updateSkillUi(1);
  }
  function takeBattleActionSlot() {
    const now = performance.now();
    if (now - lastBattleActionAt < 400) return false;
    lastBattleActionAt = now;
    return true;
  }

  function loadOnlineQuestion(force = false, extraDistractors = 0) {
    if (!room?.battle) return;
    const localId = room.currentQuestionId;
    const localQ = questionById(localId);
    if (localQ && (force || localQuestionId !== localId)) {
      if (localQuestionId !== localId) setSubmitPending(false);
      localQuestionId = localId;
      battleDeck = [localQ];
      boards[1].load(localQ.kanaSequence, {
        showRomaji: room.config.mode === "race",
        promptText: room.config.mode === "zh-race" ? localQ.zh : "",
        // 聽音題即使關閉干擾字，也不能先把完整答案當作唯一字池。
        noDistractors: room.config.mode !== "listen" && !room.config.distractors,
        distractorDelta: extraDistractors,
        listen: room.config.mode === "listen",
        romajiOverride: localQ.romajiOverride,
      });
      boards[1].locked = document.body.classList.contains("listen-cue-pending");
      $("board1")?.classList.toggle("locked", boards[1].locked);
      noteQuestionOpen(1);
    }
  }

  function clearListenCueGate() {
    clearTimeout(listenCueGateTimer);
    listenCueGateTimer = 0;
    document.body.classList.remove("listen-cue-pending");
  }

  function syncListenCue() {
    const cue = room?.battle?.listenCue;
    if (room?.config?.mode !== "listen" || !cue || cue.seq <= lastListenCueSeq) return;
    const question = questionById(cue.questionId);
    if (!question) return;
    lastListenCueSeq = cue.seq;
    clearListenCueGate();
    const now = performance.now();
    const serverNow = room.serverNow ? room.serverNow + (now - roomReceivedAt) : Date.now();
    const delayMs = Math.max(0, cue.playAt - serverNow);
    const opensAt = now + Math.max(0, (cue.answerAt || 0) - serverNow);
    const gatedSeq = cue.seq;
    const epoch = battleEpoch;
    document.body.classList.add("listen-cue-pending");
    boards[1].locked = true;
    $("board1")?.classList.add("locked");
    updateSkillUi(1);
    const isCurrent = () => active && battleEpoch === epoch && room?.battle?.listenCue?.seq === gatedSeq;
    const unlock = (played) => {
      if (!isCurrent()) return;
      clearListenCueGate();
      boards[1].locked = false;
      $("board1")?.classList.remove("locked");
      updateSkillUi(1);
      if (!played) boards[1]?.setFeedback("語音未能播放，請按「再聽」重試。", "bad");
    };
    let settled = false;
    const finish = (played) => {
      if (settled || !isCurrent()) return;
      settled = true;
      clearTimeout(listenCueGateTimer);
      const remaining = opensAt - performance.now();
      if (remaining > 0) listenCueGateTimer = setTimeout(() => unlock(played), remaining);
      else unlock(played);
    };
    listenCueGateTimer = setTimeout(() => finish(false), delayMs + 35000);
    prepareQuestionAudio(question).catch(() => {});
    Promise.resolve().then(() => scheduleQuestionAudio(question, { delayMs }))
      .then((played) => finish(!!played), () => finish(false));
  }

  function updateOpponentStatus() {
    if (!room?.battle) return;
    let status = $("online-opponent-status");
    if (!status) {
      status = document.createElement("div");
      status.id = "online-opponent-status";
      status.className = "online-opponent-status";
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      $("duel-half-2")?.querySelector(".duel-panel")?.appendChild(status);
    }
    const opponent = room.battle.fighters?.[remoteSeat()];
    if (!opponent) { status.textContent = "等待對手戰況同步…"; return; }
    const connected = remotePlayer()?.connected;
    status.innerHTML = `<strong>${connected ? "對手作答中" : "對手重新連線中"}</strong><span>答對 ${opponent.corrects} 題 · COMBO ${opponent.combo}</span>`;
  }

  function syncBattleState() {
    if (!room?.battle) return;
    const mine = room.battle.fighters?.[localSeat()];
    const foe = room.battle.fighters?.[remoteSeat()];
    if (!mine || !foe) return;
    serverHp = { 1: mine.hp, 2: foe.hp };
    hp = { 1: shownHpOf(1), 2: shownHpOf(2) };
    charge = { 1: mine.charge, 2: foe.charge };
    combo = { 1: mine.combo, 2: foe.combo };
    gaugeHits = { 1: mine.gauge, 2: foe.gauge };
    attackBoost = { 1: mine.attackBoost || 1, 2: foe.attackBoost || 1 };
    blockReady = { 1: !!mine.blockReady, 2: !!foe.blockReady };
    reflectReady = { 1: !!mine.reflectReady, 2: !!foe.reflectReady };
    mistakeGuardReady = { 1: !!mine.mistakeGuardReady, 2: !!foe.mistakeGuardReady };
    dodgeChance = { 1: mine.dodgeChance || 0, 2: foe.dodgeChance || 0 };
    regenState = {
      1: mine.regenTicksLeft > 0 ? { ticksLeft: mine.regenTicksLeft, timer: 0 } : null,
      2: foe.regenTicksLeft > 0 ? { ticksLeft: foe.regenTicksLeft, timer: 0 } : null,
    };
    playerQi = { 1: mine.qi, 2: 0 };
    sharedQi = room.battle.sharedQi;
    listenRoundClaimed = room.battle.listenClaimed;
    updateHpUi();
    updatePlayerMeters(1);
    updatePlayerMeters(2);
    document.querySelectorAll('[data-act][data-p="2"]').forEach((button) => { button.disabled = true; });
    updateOpponentStatus();
    const disruptSeq = Number(mine.boardDisruptSeq || 0);
    const newlyDisrupted = disruptSeq > lastBoardDisruptSeq && mine.boardDisruptQuestionId === room.currentQuestionId;
    if (disruptSeq > lastBoardDisruptSeq) lastBoardDisruptSeq = disruptSeq;
    loadOnlineQuestion(newlyDisrupted, newlyDisrupted ? 3 : 0);
    syncListenCue();
  }

  function beginOnlineBattle() {
    battleIntroPending = false;
    stopCharacterSelectBgm();
    active = true;
    battleResultShown = false;
    lastEventId = 0;
    resetHpDebt();
    localQuestionId = "";
    lastListenCueSeq = 0;
    clearListenCueGate();
    lastBoardDisruptSeq = 0;
    document.body.classList.add("online-battle");
    gameMode = "online";
    battleOpts = { ...room.config };
    battleDeck = [];
    pickP1 = characterById(localPlayer()?.characterId, 0);
    pickP2 = characterById(remotePlayer()?.characterId, 1);
    battleEpoch += 1;
    battleOpen = true;
    battleStats = null;
    attackQueue = Promise.resolve();
    setSubmitPending(false);
    cancelAllDrags();
    clearBattleFx();
    $("fighter1-img").src = pickP1.image;
    $("fighter2-img").src = pickP2.image;
    $("hp1-name").textContent = localPlayer()?.name || "我方";
    $("hp2-name").textContent = remotePlayer()?.name || "對手";
    preloadFighterPoses(pickP1); preloadFighterPoses(pickP2);
    $("fighter1")?.classList.remove("defeated", "hit", "hit-strong", "attacking", "blocking");
    $("fighter2")?.classList.remove("defeated", "hit", "hit-strong", "attacking", "blocking");
    document.querySelector(".duel-stage")?.classList.remove("ko-hold");
    syncFighterPassive(1); syncFighterPassive(2); ensureCastLayers();
    $("board2")?.setAttribute("aria-hidden", "true");
    document.querySelector(".duel-stage")?.classList.toggle("listen-mode", room.config.mode === "listen");
    $("btn-battle-listen")?.classList.toggle("hidden", room.config.mode !== "listen");
    if ($("rule-chip")) $("rule-chip").textContent = `${battleModeLabel(room.config.mode)} · ${categoryLabelOf(room.config.category)}`;
    showScreen("battle");
    syncBattleState();
    battleStartedAt = roomReceivedAt - Math.max(0, Number(room.serverNow) - Number(room.battle.startedAt));
    tickBattleClock();
    startBattleBgm().catch(() => {});
  }

  function clearOnlineBattleIntro() {
    clearTimeout(battleIntroTimer);
    battleIntroTimer = 0;
    battleIntroPending = false;
    const stage = $("vs-stage");
    stage?.classList.remove("show", "online-vs");
    stage?.setAttribute("aria-hidden", "true");
    syncLockedViewport();
  }

  function playOnlineVsIntro() {
    if (!room || battleIntroPending || active) return;
    battleIntroPending = true;
    stopCharacterSelectBgm();
    const minePlayer = localPlayer();
    const foePlayer = remotePlayer();
    const mineCharacter = characterById(minePlayer?.characterId, 0);
    const foeCharacter = characterById(foePlayer?.characterId, 1);
    const snapshot = {
      mine: {
        image: mineCharacter?.image || "",
        label: `${minePlayer?.name || "我方"} · ${mineCharacter?.name || ""}`,
      },
      foe: {
        image: foeCharacter?.image || "",
        label: `${foePlayer?.name || "對手"} · ${foeCharacter?.name || ""}`,
      },
      rule: battleModeIntroLabel(room.config.mode),
    };
    const stage = $("vs-stage");
    const mineImage = $("online-vs-mine-image");
    const foeImage = $("online-vs-foe-image");
    const mineName = $("online-vs-mine-name");
    const foeName = $("online-vs-foe-name");
    const rule = $("online-vs-rule");
    if (!stage || !mineImage || !foeImage || !mineName || !foeName || !rule) {
      battleIntroPending = false;
      beginOnlineBattle();
      return;
    }
    mineImage.src = snapshot.mine.image;
    mineImage.alt = snapshot.mine.label;
    foeImage.src = snapshot.foe.image;
    foeImage.alt = snapshot.foe.label;
    mineName.textContent = snapshot.mine.label;
    foeName.textContent = snapshot.foe.label;
    rule.textContent = snapshot.rule;
    stage?.classList.remove("show");
    stage?.classList.add("online-vs");
    void stage?.offsetWidth;
    stage?.classList.add("show");
    stage?.setAttribute("aria-hidden", "false");
    syncLockedViewport();
    playSfx("fanfare", 0.35);
    battleIntroTimer = setTimeout(() => {
      clearOnlineBattleIntro();
      if (room?.phase === "playing") beginOnlineBattle();
    }, prefersReducedMotion() ? 600 : 3000);
  }

  function shownHpOf(player) {
    return Math.min(MAX_HP, Math.max(0, (serverHp[player] || 0) + (hpDebt[player] || 0)));
  }
  function addHpDebt(player, amount) {
    const value = Math.max(0, Number(amount) || 0);
    if (!value) return;
    hpDebt[player] += value;
    hp[player] = shownHpOf(player);
    updateHpUi();
  }
  // 動畫逐擊扣血；債務清空時對齊伺服器血量
  function payHpDebt(player, amount) {
    const value = Math.min(hpDebt[player] || 0, Math.max(0, Number(amount) || 0));
    hpDebt[player] -= value;
    hp[player] = shownHpOf(player);
    updateHpUi();
    updatePlayerMeters(player);
  }
  function resetHpDebt() {
    hpDebt = { 1: 0, 2: 0 };
  }
  function settleHpDebt() {
    if (!hpDebt[1] && !hpDebt[2]) return;
    resetHpDebt();
    hp = { 1: shownHpOf(1), 2: shownHpOf(2) };
    updateHpUi();
    updatePlayerMeters(1);
    updatePlayerMeters(2);
  }

  function displaySeat(serverSeat) { return serverSeat === localSeat() ? 1 : 2; }

  function pulseDeviceImpact(heavy = false) {
    if (prefersReducedMotion() || typeof navigator.vibrate !== "function") return;
    try { navigator.vibrate(heavy ? [34, 24, 46] : 24); } catch {}
  }

  function queueOnlineAnimation(task) {
    const queuedEpoch = battleEpoch;
    const queued = Promise.resolve(attackQueue).then(() => {
      if (!active || queuedEpoch !== battleEpoch) return false;
      return task(queuedEpoch);
    }).catch((error) => {
      console.error("Online battle animation failed", error);
      return false;
    }).then((result) => {
      // 佇列播完（或中途失敗）時結清剩餘傷害，血條對齊伺服器值
      if (attackQueue === queued && queuedEpoch === battleEpoch) settleHpDebt();
      return result;
    });
    attackQueue = queued;
    return attackQueue;
  }

  async function animateMiss(event, player, actionEpoch) {
    const fighter = $("fighter" + player);
    const wrong = Math.max(1, event.wrong || 1);
    setFighterPose(player, "hit");
    playHitSfx(Math.min(5, wrong));
    showDmgFloat(player, event.damage, wrong);
    payHpDebt(player, event.damage);
    spawnHitBurst(fighter, fxThemeOf(player === 1 ? 2 : 1), wrong + 1);
    shakeBattle(wrong >= 2);
    pulseDeviceImpact(wrong >= 2);
    fighter?.classList.remove("hit", "hit-strong");
    void fighter?.offsetWidth;
    fighter?.classList.add(wrong >= 2 ? "hit-strong" : "hit");
    if (event.protectedMiss) {
      showEffectForBoth(player, "風閃發動 · COMBO 保留", "P" + player + " 失誤保護已觸發");
    }
    await wait(330);
    fighter?.classList.remove("hit", "hit-strong");
    if (active && actionEpoch === battleEpoch && (hp[player] || 0) > 0) setFighterPose(player, "idle");
  }

  async function animateAttack(event, player, foe, actionEpoch) {
    const attacker = $("fighter" + player);
    const defender = $("fighter" + foe);
    const theme = fxThemeOf(player);
    const hits = Math.max(1, Math.min(Number(event.hits) || 1, MAX_ATTACK_SEGMENTS));
    const parts = splitComboDamage(Math.max(1, Number(event.damage) || 1), hits);
    let foeDebtLeft = event.dodged ? 0 : Math.max(0, Number(event.damage) || 0);
    const comboSize = event.hits >= 5 ? "lg" : event.hits >= 3 ? "md" : "sm";
    showCombo(`${event.special ? "大招" : "攻擊"} · ${event.hits} COMBO`, comboSize);
    playSfx("skillpop", 0.48);
    setFighterPose(player, "atk");
    attacker?.classList.add("attacking");

    if (event.special) {
      await playSpecialUltimate(player);
      if (!active || actionEpoch !== battleEpoch) return false;
      await playSpecialAftermath(theme.id);
      if (!active || actionEpoch !== battleEpoch) return false;
      await preloadBattleSfx().catch(() => {});
    } else {
      playCastBurst(attacker, theme);
      await playAttackBolt(player, foe, theme, hits >= 3);
    }

    if (event.dodged) {
      showCombo("閃避!", "md");
      showEffectForBoth(foe, "影閃成功 · 0 傷害", "攻擊被閃避", "bad");
      attacker?.classList.remove("attacking");
      setFighterPose(player, "idle");
      setFighterPose(foe, "idle");
      return true;
    }

    if (event.guarded) {
      showCombo("格擋!", "sm");
      spawnBlockParry(defender, true);
      playSfx("ready", 0.5);
    }
    setFighterPose(foe, "hit");
    for (let index = 0; index < parts.length; index += 1) {
      if (!active || actionEpoch !== battleEpoch) return false;
      const hitNo = index + 1;
      playHitSfx(Math.min(hitNo, 5));
      showDmgFloat(foe, parts[index], hitNo);
      const paid = Math.min(foeDebtLeft, parts[index]);
      foeDebtLeft -= paid;
      payHpDebt(foe, paid);
      if (event.guarded) spawnBlockParry(defender, hitNo === 1 || hitNo === parts.length);
      else spawnHitBurst(defender, theme, hitNo + (event.special ? 2 : 0));
      // 連段只在最後一擊補軌跡（第 1 擊已在開場播放），減少同時存在的動畫節點。
      if (!event.special && hitNo > 1 && hitNo === parts.length) {
        playAttackBolt(player, foe, theme, hitNo >= 3 || hitNo === parts.length);
      }
      // 普攻不震畫面，只有大招才震。
      if (event.special) shakeBattle(true);
      pulseDeviceImpact(event.special || hitNo === parts.length);
      defender?.classList.remove("hit", "hit-strong", "block-absorb");
      void defender?.offsetWidth;
      defender?.classList.add(event.guarded ? "block-absorb" : (event.special || hitNo >= 4 ? "hit-strong" : "hit"));
      await wait(210 + Math.min(hitNo, 5) * 16);
    }
    defender?.classList.remove("hit", "hit-strong", "block-absorb");
    if (event.reflected && event.reflectedDamage > 0) {
      showDmgFloat(player, event.reflectedDamage, 1);
      payHpDebt(player, event.reflectedDamage);
      showEffectForBoth(foe, "霜返 " + event.reflectedDamage + " 傷害", "反彈傷害 −" + event.reflectedDamage, "bad");
      playHitSfx(2);
    }
    attacker?.classList.remove("attacking");
    setFighterPose(player, "idle");
    if ((hp[foe] || 0) > 0) setFighterPose(foe, "idle");
    return true;
  }

  function renderEvent(event) {
    if (!event || event.id <= lastEventId) return;
    lastEventId = event.id;
    const player = displaySeat(event.seat);
    if (player === 1 && ["correct", "miss", "attack"].includes(event.type)) setSubmitPending(false);
    if (event.type === "correct") {
      boards[player]?.setFeedback("");
      showAnswerGain(player, player === 1 ? `答對 · +${event.gain}` : "對手答對");
      showWordReveal(player, questionById(event.questionId));
      playSfx("skillpop", 0.4);
    } else if (event.type === "miss") {
      addHpDebt(player, event.damage);
      boards[player]?.setFeedback(`${player === 1 ? "答錯" : "對手答錯"} · -${event.damage}${event.protectedMiss ? " · COMBO 保留" : ""}`, "bad");
      queueOnlineAnimation((actionEpoch) => animateMiss(event, player, actionEpoch));
    } else if (event.type === "attack") {
      const foe = displaySeat(event.foeSeat);
      if (!event.dodged) addHpDebt(foe, event.damage);
      if (event.reflected) addHpDebt(player, event.reflectedDamage);
      if (event.automatic && event.questionId) {
        const question = questionById(event.questionId);
        showWordReveal(1, question);
        showWordReveal(2, question);
      }
      queueOnlineAnimation((actionEpoch) => animateAttack(event, player, foe, actionEpoch));
    } else if (event.type === "skill") {
      let mineText = "技能發動";
      let foeText = "P" + player + " 發動技能";
      if (event.effect === "block") {
        mineText = "護盾 80% 待機"; foeText = "P" + player + " 護盾 80% 待機"; playBlockActivate(player);
      } else if (event.effect === "heal") {
        mineText = "回墨 +" + event.amount + " HP"; foeText = "P" + player + " 回復 +" + event.amount + " HP";
      } else if (event.active === "disrupt") {
        mineText = "墨鎖成功"; foeText = "已選字清空 · +3 干擾";
      } else if (event.active === "steal") {
        const resource = event.resource === "gauge" ? "大招槽" : "蓄力";
        mineText = "奪焰 · " + resource + " +" + event.amount; foeText = resource + " −" + event.amount;
      } else if (event.active === "reflect") {
        mineText = "霜返 50% 待機"; foeText = "P" + player + " 反彈 50% 待機";
      } else if (event.active === "boost") {
        mineText = "連鳴 ×1.2 待機"; foeText = "P" + player + " 下次攻擊 ×1.2";
      } else if (event.active === "mistake_guard") {
        mineText = "風閃待機"; foeText = "P" + player + " 下次失誤保留 COMBO";
      } else if (event.active === "dodge") {
        mineText = "影閃 " + event.value + "%"; foeText = "P" + player + " 閃避率 " + event.value + "%";
      } else if (event.active === "combo_drain") {
        mineText = "符削 −" + event.amount + " COMBO"; foeText = "COMBO −" + event.amount;
      } else if (event.active === "regen") {
        mineText = "光癒開始 · " + event.ticks + " 次"; foeText = "P" + player + " 持續回血 " + (event.ticks * REGEN_TICK_MS / 1000) + " 秒";
      }
      showCombo(event.skill === "block" ? "格擋" : event.skill === "heal" ? "回墨" : "專屬技能", "sm");
      showEffectForBoth(player, mineText, foeText, event.active === "disrupt" || event.active === "combo_drain" ? "bad" : "");
      playSfx("ready", 0.45);
    } else if (event.type === "regen") {
      (event.heals || []).forEach((heal) => {
        if (heal.amount <= 0) return;
        const healedPlayer = displaySeat(heal.seat);
        showEffectForBoth(healedPlayer, "光癒 +" + heal.amount + " HP", "P" + healedPlayer + " 回復 +" + heal.amount + " HP", "good");
      });
    } else if (event.type === "left") {
      setError("對手已離開房間。你可以等待新玩家加入。 ");
    }
  }

  function pauseOverlay(show, message) {
    let overlay = $("online-pause");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "online-pause";
      overlay.className = "online-pause hidden";
      document.body.appendChild(overlay);
    }
    overlay.textContent = message || "對手重新連線中 · 對戰暫停";
    overlay.classList.toggle("hidden", !show);
  }

  async function finishOnlineBattle(playOutro) {
    if (battleResultShown || room?.phase !== "complete" || !room.battle) return;
    battleResultShown = true;
    const epoch = ++battleEpoch;
    const draw = room.battle.winnerSeat == null;
    const won = !draw && room.battle.winnerSeat === localSeat();
    const mine = room.battle.fighters[localSeat()];
    const foe = room.battle.fighters[remoteSeat()];
    const seconds = Math.max(0, (Number(room.battle.completedAt) - Number(room.battle.startedAt)) / 1000);
    const answerSeconds = (fighter, average = false) => {
      const ms = average
        ? (fighter.corrects > 0 ? fighter.totalAnswerMs / fighter.corrects : null)
        : fighter.bestAnswerMs;
      return Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} 秒` : "—";
    };
    const statRow = (label, mineValue, foeValue) => `<tr><th scope="row" class="stat-label">${label}</th><td class="stat-mine">${escapeResultText(String(mineValue))}</td><td class="stat-foe">${escapeResultText(String(foeValue))}</td></tr>`;
    const resultRows = [
      '<colgroup><col class="result-col-label"><col class="result-col-p1"><col class="result-col-p2"></colgroup><thead><tr><th scope="col"><span class="sr-only">項目</span></th><th scope="col" class="stat-mine">你</th><th scope="col" class="stat-foe">對手</th></tr></thead><tbody>',
      statRow("最大連段", mine.maxCombo, foe.maxCombo),
      statRow("最快答題", answerSeconds(mine), answerSeconds(foe)),
      statRow("平均答題", answerSeconds(mine, true), answerSeconds(foe, true)),
      statRow("錯誤次數", mine.mistakes || 0, foe.mistakes || 0),
      "</tbody>",
    ].join("");
    if (playOutro && !draw) {
      try {
        await playBattleDefeatOutro(won ? 2 : 1, won ? 1 : 2);
      } catch (error) {
        console.error("Online defeat outro failed", error);
      }
    } else if (playOutro) {
      battleOpen = false;
      stopBattleBgm();
      showCombo("DOUBLE KO", "lg");
      await wait(prefersReducedMotion() ? 300 : 800);
    }
    if (epoch !== battleEpoch || room?.phase !== "complete") return;
    document.querySelectorAll(".btn-again").forEach((button) => { button.textContent = "準備再戰"; });
    setResultScreen(
      draw ? "平手！" : (room.lastEvent?.type === "forfeit"
        ? (won ? "對手棄權 · 你獲勝！" : "你已棄權")
        : (won ? "你獲勝！" : "你落敗")),
      `對戰時間 ${seconds.toFixed(1)} 秒`,
      false,
      resultRows
    );
    playSfx("fanfare", 0.55);
  }

  function renderPendingEvents() {
    const events = room?.battle?.events;
    if (Array.isArray(events) && events.length) {
      for (const event of events) renderEvent(event);
    } else {
      renderEvent(room?.lastEvent);
    }
  }

  function onState(nextRoom) {
    // 重新整理／從斷線重入房間時，首次 snapshot 的事件都是歷史。
    // 先定位到已知最新 ID，避免將最多 48 段舊動畫／音效當作即時事件播放。
    // 從 lobby 自然開新一場則不略過新事件。
    const firstSnapshot = !hasReceivedRoomSnapshot;
    hasReceivedRoomSnapshot = true;
    const priorPhase = room?.phase;
    room = nextRoom;
    roomReceivedAt = performance.now();
    setError("");
    if (room.phase === "playing") {
      if (!active && !battleIntroPending) {
        if (priorPhase === "lobby") playOnlineVsIntro();
        else beginOnlineBattle();
      } else if (active) syncBattleState();
      if (active) {
        if (firstSnapshot) lastEventId = Math.max(lastEventId, initialSeenEventId(room));
        renderPendingEvents();
        pauseOverlay(!room.players.every((player) => player?.connected));
      }
    } else if (room.phase === "complete") {
      if (!active) {
        if (battleIntroPending) clearOnlineBattleIntro();
        active = true;
        gameMode = "online";
        pendingCharacterId = localPlayer()?.characterId || "ao";
        document.body.classList.add("online-battle");
        lastEventId = initialSeenEventId(room);
        pauseOverlay(false);
        void finishOnlineBattle(false);
        return;
      }
      if (battleResultShown) return;
      syncBattleState();
      renderPendingEvents();
      pauseOverlay(false);
      const epoch = battleEpoch;
      Promise.resolve(attackQueue).then(() => {
        if (epoch === battleEpoch) return finishOnlineBattle(true);
      }).catch((error) => {
        console.error("Online battle completion failed", error);
      });
    } else {
      if (active && priorPhase !== "lobby") {
        setSubmitPending(false);
        active = false;
        battleOpen = false;
        battleResultShown = false;
        battleEpoch += 1;
        stopBattleClock();
        stopBattleBgm();
        pauseOverlay(false);
        clearListenCueGate();
        document.body.classList.remove("online-battle");
        $("board2")?.removeAttribute("aria-hidden");
        showScreen("online");
      }
      renderLobby();
    }
  }

  function leaveRoom() {
    setSubmitPending(false);
    clearOnlineBattleIntro();
    client.leave();
    room = null;
    hasReceivedRoomSnapshot = false;
    active = false;
    battleOpen = false;
    battleEpoch += 1;
    stopBattleClock();
    stopBattleBgm(); stopCharacterSelectBgm(); stopTts(); hideSpecialStage(); clearBattleFx(); cancelAllDrags();
    pauseOverlay(false);
    clearListenCueGate();
    document.body.classList.remove("online-battle");
    $("board2")?.removeAttribute("aria-hidden");
    $("online-opponent-status")?.remove();
    document.querySelectorAll(".btn-again").forEach((button) => { button.textContent = "再玩一次"; });
    $("online-lobby")?.classList.add("hidden");
    $("online-entry")?.classList.remove("hidden");
    setInviteMode(false);
    showScreen("start");
  }

  function enterOnline() {
    showScreen("online");
    setError("");
  }

  client.init({
    onState,
    onConnection(info) {
      connectionStatus = info.status;
      const el = $("online-connection");
      if (el) {
        const labels = { idle: "尚未連線", creating: "建立房間中…", joining: "加入房間中…", connecting: "連線中…", connected: "連線正常", reconnecting: "重新連線中…", disconnected: "連線中斷", closed: "連線已關閉" };
        el.textContent = labels[info.status] || info.status;
        el.classList.toggle("connected", info.status === "connected");
      }
      if (room?.phase === "lobby") renderLobby();
    },
    onError(error) {
      setSubmitPending(false);
      if (error.code === "SESSION_REPLACED") {
        leaveRoom();
        enterOnline();
      }
      if (error.code === "CHARACTER_TAKEN") {
        const mine = localPlayer()?.characterId;
        const taken = remotePlayer()?.characterId;
        pendingCharacterId = mine && mine !== taken ? mine : CHARACTERS.find((ch) => ch.id !== taken)?.id || "ao";
        renderCharacterCard(pendingCharacterId);
      }
      setError(error.message);
    },
  });

  const characterSelect = $("online-character");
  if (characterSelect) {
    characterSelect.innerHTML = CHARACTERS.map((character) => `<option value="${character.id}">${escapeResultText(character.name)} · ${escapeResultText(character.active?.label || character.title)}</option>`).join("");
    characterSelect.addEventListener("change", () => {
      startCharacterSelectBgm().catch(() => {});
      playSfx("sfx_click", 0.3);
      renderCharacterCard(characterSelect.value);
    });
    renderCharacterCard(characterSelect.value || "ao");
  }
  bindTap($("btn-online-character-prev"), () => stepCharacter(-1));
  bindTap($("btn-online-character-next"), () => stepCharacter(1));
  bindTap($("btn-mode-online"), () => { setInviteMode(false); enterOnline(); });
  bindTap($("btn-online-create"), async () => {
    setError("");
    const config = configFromUi();
    try { await client.create({ playerName: $("online-name")?.value || "玩家", config, deck: deckForConfig(config) }); } catch {}
  });
  bindTap($("btn-online-join"), async () => {
    setError("");
    try { await client.join({ playerName: $("online-name")?.value || "玩家", code: $("online-code-input")?.value || "" }); } catch {}
  });
  bindTap($("btn-online-copy"), async () => {
    const ok = await client.copyInvite();
    const button = $("btn-online-copy");
    if (button) {
      button.classList.toggle("copied", ok);
      button.textContent = ok ? "已複製" : "複製失敗";
      button.setAttribute("aria-label", ok ? `房間 ${room?.roomCode || ""} 的邀請連結已複製` : "無法複製邀請連結");
      setTimeout(() => {
        button.classList.remove("copied");
        button.textContent = "複製邀請連結";
      }, 1200);
    }
  });
  bindTap($("btn-online-invite-exit"), () => {
    client.leave();
    setInviteMode(false);
    showScreen("start");
  });
  bindTap($("btn-online-leave"), leaveRoom);
  bindTap($("btn-online-ready"), () => {
    const mine = localPlayer();
    primeBattleAudio().catch(() => {});
    getSessionToken().catch(() => {});
    client.ready(pendingCharacterId || $("online-character")?.value || "ao", !mine?.ready);
  });
  ["online-mode", "online-category", "online-maxlen", "online-script", "online-distractors"].forEach((id) => {
    $(id)?.addEventListener("change", () => {
      if (!room || room.youSeat !== room.hostSeat || room.phase !== "lobby") return;
      const config = configFromUi();
      const deck = deckForConfig(config);
      if (deck.length < 2) {
        renderLobby();
        setError("此組合有 " + deck.length + " 題，線上對戰至少需要 2 題。已還原房間設定。");
        return;
      }
      setError("");
      if (!client.configure(config, deck)) renderLobby();
    });
  });
  $("online-code-input")?.addEventListener("input", (event) => {
    event.target.value = event.target.value.toUpperCase().replace(/[^A-Z2-9]/g, "").slice(0, 6);
  });
  window.KanaBattleOnline = {
    isActive() { return active; },
    isSubmitPending() { return active && submitPending; },
    handleAction(player, action) {
      if (!active || player !== 1 || room?.phase !== "playing") return;
      if (room.config.mode === "listen" && document.body.classList.contains("listen-cue-pending")) {
        boards[1]?.setFeedback("語音即將播放，請先聽完再作答。");
        return;
      }
      if (!room.players.every((entry) => entry?.connected)) { setError("對手重新連線中，對戰暫停。 "); return; }
      if (action === "clear") boards[1].clearAll();
      else if (action === "submit") {
        if (submitPending) return;
        if (boards[1].slots.some((value) => !value)) { boards[1].setFeedback("還有空格。", "bad"); return; }
        if (!takeBattleActionSlot()) {
          boards[1].setFeedback("操作太頻繁，請稍候再試。", "bad");
          return;
        }
        setSubmitPending(true);
        boards[1].setFeedback("判定中…");
        if (!client.submit(localQuestionId, boards[1].slots.map((value) => value?.kana || ""))) {
          setSubmitPending(false);
        }
      } else if (action === "skip" || action === "attack" || action === "skill-block" || action === "skill-heal" || action === "skill-unique") {
        if (!takeBattleActionSlot()) {
          boards[1].setFeedback("操作太頻繁，請稍候再試。", "bad");
          return;
        }
        if (action === "skip") client.skip();
        else if (action === "attack") client.attack();
        else if (action === "skill-block") client.skill("block");
        else if (action === "skill-heal") client.skill("heal");
        else client.skill("unique");
      }
    },
    leaveBattle: leaveRoom,
    returnToLobby() {
      setSubmitPending(false);
      if (!room) return leaveRoom();
      client.ready(pendingCharacterId || localPlayer()?.characterId || "ao", false);
    },
    replayQuestion() {
      const q = questionById(room?.currentQuestionId);
      if (active && room?.config.mode === "listen" && q && !document.body.classList.contains("listen-cue-pending")) speakQuestionAudio(q);
    },
  };

  const rawInvite = new URL(location.href).searchParams.get("room");
  const invitedRoom = client.normalizeRoomCode(rawInvite);
  if (rawInvite && !invitedRoom) { enterOnline(); setError("邀請房號無效，請輸入六碼英數字。"); }
  if (invitedRoom) {
    enterOnline();
    if (!client.resume(invitedRoom)) setInviteMode(true, invitedRoom);
  }
})();
