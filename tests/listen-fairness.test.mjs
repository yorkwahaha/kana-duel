import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { setImmediate as nextTick } from "node:timers/promises";
import {
  createRoomState, joinRoom, setConnected, setReady, applySubmit, applySkill,
} from "../worker/src/room-core.mjs";

const client = fs.readFileSync(new URL("../game-online.js", import.meta.url), "utf8");

function playingListenRoom() {
  const room = createRoomState({
    roomCode: "AB2C3D", hostName: "Host", hostToken: "host-token",
    config: { mode: "listen", category: "animals", distractors: false },
    deck: [{ id: "neko" }, { id: "inu" }, { id: "tori" }, { id: "sakana" }],
    now: 1000,
  });
  assert.equal(joinRoom(room, { name: "Guest", token: "guest-token", now: 1010 }).ok, true);
  setConnected(room, 0, true, 1020);
  setConnected(room, 1, true, 1030);
  setReady(room, 0, { ready: true, characterId: "ao" }, 1040);
  setReady(room, 1, { ready: true, characterId: "rin" }, 1050);
  return room;
}

test("server listen COMBO boosts charge once, not charge and attack damage again", () => {
  const room = playingListenRoom();
  const before = room.battle.fighters[1].hp;
  assert.ok(room.battle.listenCue.answerAt > room.battle.listenCue.playAt + 900);
  assert.equal(applySubmit(room, 0, { questionId: "neko", answer: ["ね", "こ"] },
    room.battle.listenCue.playAt + 30).error, "ROUND_NOT_STARTED");
  assert.equal(applySubmit(room, 0, { questionId: "neko", answer: ["ね", "こ"] },
    room.battle.listenCue.answerAt + 30).correct, true);
  assert.equal(room.lastEvent.damage, 70);
  assert.equal(room.battle.fighters[1].hp, before - 70);
  assert.equal(applySubmit(room, 0, { questionId: "inu", answer: ["い", "ぬ"] },
    room.battle.listenCue.answerAt + 30).correct, true);
  assert.equal(room.battle.fighters[0].combo, 2);
  assert.equal(room.lastEvent.hits, 2);
  // 70 * 1.08 = 76; the old code added a second +5% for two hits (=80).
  assert.equal(room.lastEvent.damage, 76);
  assert.equal(room.battle.fighters[1].hp, before - 70 - 76);
});

test("alternating listening winners can spend combo to steal one special gauge pip", () => {
  const room = playingListenRoom();
  const [opponent, rin] = room.battle.fighters;
  for (const seat of [1, 0, 1]) {
    const q = room.deck[room.battle.sharedQi];
    assert.equal(applySubmit(room, seat, { questionId: q.id, answer: q.answer }, room.battle.listenCue.answerAt).correct, true);
  }
  const opens = room.battle.listenCue.answerAt;
  assert.equal(applySkill(room, 1, "unique", opens - 1).error, "ROUND_NOT_STARTED");
  assert.equal(rin.combo, 2);
  assert.equal(applySkill(room, 1, "unique", opens).ok, true);
  assert.deepEqual([rin.combo, rin.gauge, opponent.gauge, rin.charge], [0, 3, 0, 0]);
  rin.combo = 2;
  assert.equal(applySkill(room, 1, "unique", opens + 1).ok, false);
  opponent.gauge = 2;
  rin.gauge = 8;
  assert.equal(applySkill(room, 1, "unique", opens + 2).ok, false);
  assert.deepEqual([rin.combo, rin.gauge, opponent.gauge], [2, 8, 2]);
});

test("alternating short listening answers outdamage repeated healing", () => {
  const room = playingListenRoom();
  let heals = 0;
  for (let turn = 0; turn < 300 && room.phase === "playing"; turn++) {
    const seat = turn % 2;
    const opens = room.battle.listenCue.answerAt;
    const heal = applySkill(room, seat, "heal", opens);
    if (heal.ok) {
      assert.ok(heal.event.amount > 0 && heal.event.amount <= 120);
      heals++;
    }
    const q = room.deck[turn % room.deck.length];
    assert.equal(applySubmit(room, seat, { questionId: q.id, answer: q.answer }, opens + 450).correct, true);
  }
  assert.ok(heals > 0);
  assert.equal(room.phase, "complete");
});

test("actual online cue functions keep board hidden through the entire audio and server start", async () => {
  const start = client.indexOf("  function clearListenCueGate()");
  const end = client.indexOf("  function updateOpponentStatus()", start);
  assert.ok(start > 0 && end > start);
  const timers = new Map();
  let nextTimer = 1;
  const classes = new Set();
  const classList = {
    add: value => classes.add(value),
    remove: value => classes.delete(value),
    contains: value => classes.has(value),
  };
  const board = {
    locked: false,
    loadCalls: [],
    feedback: [],
    setFeedback(message) { this.feedback.push(message); },
    load(sequence, options) { this.loadCalls.push({ sequence, options }); },
  };
  const view = { classList: { add() {}, remove() {}, toggle() {} } };
  let audioScheduled = [];
  const releases = [];
  const context = {
    room: {
      config: { mode: "listen", distractors: false },
      battle: { listenCue: { seq: 1, questionId: "neko", playAt: 3000, answerAt: 5000 } },
      currentQuestionId: "neko", serverNow: 1000,
    },
    active: true,
    roomReceivedAt: 0,
    battleEpoch: 1,
    performance: { now: () => 0 },
    updateSkillUi: () => {},
    lastListenCueSeq: 0,
    listenCueGateTimer: 0,
    localQuestionId: "",
    battleDeck: [],
    boards: { 1: board },
    document: { body: { classList } },
    $: () => view,
    questionById: () => ({ id: "neko", kanaSequence: ["ね", "こ"] }),
    setSubmitPending: () => {},
    noteQuestionOpen: () => {},
    prepareQuestionAudio: () => Promise.resolve(true),
    scheduleQuestionAudio: (_q, opt) => {
      audioScheduled.push(opt.delayMs);
      return new Promise(resolve => releases.push(resolve));
    },
    setTimeout: (callback, delay) => { const id = nextTimer++; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    Date,
  };
  const loadStart = client.indexOf("  function loadOnlineQuestion(");
  assert.ok(loadStart > 0);
  vm.createContext(context);
  vm.runInContext(client.slice(loadStart, end) + "\nloadOnlineQuestion(true); syncListenCue();", context);
  assert.equal(board.loadCalls.length, 1);
  assert.equal(board.loadCalls[0].options.noDistractors, false,
    "listening always has competing candidate kana even when no-distractors is selected");
  assert.equal(board.locked, true);
  assert.equal(classes.has("listen-cue-pending"), true);
  assert.equal([...timers.values()][0].delay, 37000);
  await nextTick();
  assert.deepEqual(audioScheduled, [2000]);
  assert.equal(board.locked, true, "scheduled start time is not audio completion");
  releases.shift()(true);
  await nextTick();
  assert.equal(board.locked, true, "a fast playback rate cannot reveal the pool before the common start");
  assert.equal([...timers.values()].at(-1).delay, 4000);
  [...timers.values()].at(-1).callback();
  assert.equal(board.locked, false);
  assert.equal(classes.has("listen-cue-pending"), false);

  // On the next prompt, the new timer must replace any previous gate.
  context.room.battle.listenCue = { seq: 2, questionId: "inu", playAt: 5000 };
  context.room.serverNow = 4000;
  vm.runInContext("syncListenCue()", context);
  assert.equal(board.locked, true);
  assert.equal([...timers.values()].at(-1).delay, 36000);
  await Promise.resolve();
  assert.equal(board.locked, true);
  [...timers.values()].at(-1).callback();
  assert.equal(board.locked, false, "audio watchdog should release a stuck device");
  assert.ok(board.feedback.some(message => message.includes("再聽")));
});
