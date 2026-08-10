/* ============================================================
   BANDBOX — four machines, one band
   All sound is synthesized live with the Web Audio API.
   No samples, no libraries, no server.
   ============================================================ */
"use strict";

/* ---------- musical constants ---------- */
const STEPS = 32;                 // 2 bars of 16th notes
const SLOTS = 8;                  // chord slots (half a bar each)
const KEYS = ["C","C#","D","Eb","E","F","F#","G","Ab","A","Bb","B"];
const SCALES = {
  pentatonic: { label: "PENT",  steps: [0,2,4,7,9],        mode: "major" },
  major:      { label: "MAJOR", steps: [0,2,4,5,7,9,11],   mode: "major" },
  minor:      { label: "MINOR", steps: [0,2,3,5,7,8,10],   mode: "minor" },
};
// chord palettes: [label, scale degree of root (in parent 7-note scale)]
const CHORD_SETS = {
  major: [["I",0],["ii",1],["iii",2],["IV",3],["V",4],["vi",5]],
  minor: [["i",0],["III",2],["iv",3],["v",4],["VI",5],["VII",6]],
};
const PARENT = {
  major: [0,2,4,5,7,9,11],
  minor: [0,2,3,5,7,8,10],
};
const DEGREE_HUES = [16, 36, 52, 128, 168, 210, 262];  // one hue per scale degree
const DRUM_VOICES = [
  { id: "perc",  label: "perc"  },
  { id: "hatO",  label: "hat o" },
  { id: "hatC",  label: "hat c" },
  { id: "clap",  label: "clap"  },
  { id: "snare", label: "snare" },
  { id: "kick",  label: "kick"  },
];

/* ---------- state ---------- */
const state = {
  tempo: 112,
  swing: 0,               // 0..100
  key: 0,                 // index into KEYS
  scale: "pentatonic",
  chordStyle: "pad",      // pad | pluck | arp
  melody: new Set(),      // "step:rowFromBottom"
  bass: new Set(),        // "step:row" rows: 0 root, 1 fifth, 2 octave
  drums: new Set(),       // "step:voiceIndex" (index into DRUM_VOICES, top-down)
  chords: new Array(SLOTS).fill(-1),   // -1 = rest, else index into chord set
  vols: { melody: .8, chords: .62, bass: .78, drums: .85 },
  mutes: { melody: false, chords: false, bass: false, drums: false },
};

function scaleOffsets() {
  const s = SCALES[state.scale].steps;
  const rows = [...s, ...s.map(v => v + 12), 24];
  return rows;                       // bottom row = index 0 = key root
}
function rowCount() { return scaleOffsets().length; }
function melodyRootMidi() { return 60 + state.key; }   // around middle C
function chordSet() { return CHORD_SETS[SCALES[state.scale].mode]; }

/* chord root midi + triad midis (voiced compactly below the melody) */
function chordMidis(slotVal) {
  if (slotVal < 0) return null;
  const mode = SCALES[state.scale].mode;
  const parent = PARENT[mode];
  const deg = chordSet()[slotVal][1];
  const root = 48 + state.key + parent[deg];
  const third = 48 + state.key + parent[(deg + 2) % 7] + (deg + 2 > 6 ? 12 : 0);
  const fifth = 48 + state.key + parent[(deg + 4) % 7] + (deg + 4 > 6 ? 12 : 0);
  // keep the voicing in a tight band
  const wrap = m => { while (m > 62) m -= 12; while (m < 46) m += 12; return m; };
  return { root, tones: [root, wrap(third), wrap(fifth)].sort((a,b)=>a-b) };
}
function chordAtStep(step) { return state.chords[Math.floor(step / 4)]; }

const mtof = m => 440 * Math.pow(2, (m - 69) / 12);

/* ============================================================
   AUDIO ENGINE — built per-context so the same code drives
   live playback and offline WAV rendering
   ============================================================ */
function buildEngine(ctx) {
  const E = { ctx };

  const master = ctx.createGain(); master.gain.value = 0.85;
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -18; comp.knee.value = 20; comp.ratio.value = 6;
  comp.attack.value = 0.004; comp.release.value = 0.18;
  // soft-clip safety limiter so nothing ever hits the rails
  const clip = ctx.createWaveShaper();
  {
    const n = 2048, curve = new Float32Array(n);
    for (let i = 0; i < n; i++) curve[i] = Math.tanh((i / (n - 1)) * 4 - 2) / Math.tanh(2);
    clip.curve = curve; clip.oversample = "2x";
  }
  const trim = ctx.createGain(); trim.gain.value = 0.92;
  master.connect(comp); comp.connect(clip); clip.connect(trim); trim.connect(ctx.destination);

  // generated-impulse reverb
  const verb = ctx.createConvolver();
  {
    const len = Math.floor(ctx.sampleRate * 1.7);
    const ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      for (let i = 0; i < len; i++)
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
    }
    verb.buffer = ir;
  }
  const verbGain = ctx.createGain(); verbGain.gain.value = 0.16;
  verb.connect(verbGain); verbGain.connect(master);

  // tempo-synced echo
  const delay = ctx.createDelay(1.2);
  delay.delayTime.value = (60 / state.tempo) * 0.75;
  const dFb = ctx.createGain(); dFb.gain.value = 0.3;
  const dFilt = ctx.createBiquadFilter(); dFilt.type = "lowpass"; dFilt.frequency.value = 2600;
  const dGain = ctx.createGain(); dGain.gain.value = 0.22;
  delay.connect(dFilt); dFilt.connect(dFb); dFb.connect(delay);
  dFilt.connect(dGain); dGain.connect(master);
  E.delay = delay;

  // per-machine buses
  E.bus = {};
  for (const name of ["melody","chords","bass","drums"]) {
    const g = ctx.createGain();
    g.gain.value = state.mutes[name] ? 0 : state.vols[name];
    g.connect(master);
    E.bus[name] = g;
  }
  E.bus.melody.connect(verb); E.bus.melody.connect(delay);
  E.bus.chords.connect(verb);
  E.bus.drums.connect(verb);   // just a whisper of room via the master verb mix

  // shared noise buffer
  const nb = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
  { const d = nb.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; }
  E.noise = () => { const s = ctx.createBufferSource(); s.buffer = nb; return s; };

  const env = (t0, a, peak, decay, node) => {
    node.gain.setValueAtTime(0.0001, t0);
    node.gain.linearRampToValueAtTime(peak, t0 + a);
    node.gain.exponentialRampToValueAtTime(0.0001, t0 + a + decay);
  };

  /* --- melody: FM marimba-ish pluck --- */
  E.pluck = (freq, t, vel = 1) => {
    const g = ctx.createGain(); g.connect(E.bus.melody);
    env(t, 0.004, 0.5 * vel, 0.55, g);
    const o = ctx.createOscillator(); o.type = "sine"; o.frequency.value = freq;
    const mod = ctx.createOscillator(); mod.frequency.value = freq * 3.98;
    const mg = ctx.createGain(); mg.gain.setValueAtTime(freq * 1.4, t);
    mg.gain.exponentialRampToValueAtTime(1, t + 0.12);
    mod.connect(mg); mg.connect(o.frequency);
    o.connect(g);
    const p = ctx.createOscillator(); p.type = "sine"; p.frequency.value = freq * 4;
    const pg = ctx.createGain(); env(t, 0.002, 0.12 * vel, 0.07, pg);
    p.connect(pg); pg.connect(E.bus.melody);
    o.start(t); o.stop(t + 0.8); mod.start(t); mod.stop(t + 0.8);
    p.start(t); p.stop(t + 0.15);
  };

  /* --- chords: detuned saws through a lowpass --- */
  E.chordVoice = (freqs, t, dur, tone) => {
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass";
    lp.frequency.value = tone === "pad" ? 1050 : 1600; lp.Q.value = 0.6;
    const g = ctx.createGain(); lp.connect(g); g.connect(E.bus.chords);
    const a = tone === "pad" ? 0.10 : 0.006;
    const rel = tone === "pad" ? 0.5 : 0.16;
    const peak = (tone === "pad" ? 0.16 : 0.2) / Math.sqrt(freqs.length);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + a);
    g.gain.setValueAtTime(peak, Math.max(t + a, t + dur - 0.02));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur + rel);
    for (const f of freqs) for (const det of [-7, 7]) {
      const o = ctx.createOscillator(); o.type = "sawtooth";
      o.frequency.value = f; o.detune.value = det;
      o.connect(lp); o.start(t); o.stop(t + dur + rel + 0.05);
    }
  };
  E.arpNote = (freq, t) => {
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 2200;
    const g = ctx.createGain(); lp.connect(g); g.connect(E.bus.chords);
    env(t, 0.004, 0.17, 0.24, g);
    const o = ctx.createOscillator(); o.type = "sawtooth"; o.frequency.value = freq;
    o.connect(lp); o.start(t); o.stop(t + 0.35);
  };

  /* --- bass: saw + sub sine, plucky filter --- */
  E.bass = (freq, t) => {
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 2;
    lp.frequency.setValueAtTime(950, t);
    lp.frequency.exponentialRampToValueAtTime(240, t + 0.22);
    const g = ctx.createGain(); lp.connect(g); g.connect(E.bus.bass);
    env(t, 0.005, 0.5, 0.34, g);
    const o = ctx.createOscillator(); o.type = "sawtooth"; o.frequency.value = freq;
    o.connect(lp);
    const sub = ctx.createOscillator(); sub.type = "sine"; sub.frequency.value = freq;
    const sg = ctx.createGain(); env(t, 0.005, 0.4, 0.3, sg);
    sub.connect(sg); sg.connect(E.bus.bass);
    o.start(t); o.stop(t + 0.5); sub.start(t); sub.stop(t + 0.5);
  };

  /* --- drums --- */
  E.kick = t => {
    const o = ctx.createOscillator(); o.type = "sine";
    o.frequency.setValueAtTime(150, t);
    o.frequency.exponentialRampToValueAtTime(46, t + 0.11);
    const g = ctx.createGain(); env(t, 0.002, 1.0, 0.26, g);
    o.connect(g); g.connect(E.bus.drums); o.start(t); o.stop(t + 0.32);
    const n = E.noise(); const nf = ctx.createBiquadFilter();
    nf.type = "highpass"; nf.frequency.value = 900;
    const ng = ctx.createGain(); env(t, 0.001, 0.25, 0.015, ng);
    n.connect(nf); nf.connect(ng); ng.connect(E.bus.drums); n.start(t); n.stop(t + 0.04);
  };
  E.snare = t => {
    const n = E.noise(); const bp = ctx.createBiquadFilter();
    bp.type = "bandpass"; bp.frequency.value = 1900; bp.Q.value = 0.7;
    const g = ctx.createGain(); env(t, 0.002, 0.55, 0.17, g);
    n.connect(bp); bp.connect(g); g.connect(E.bus.drums); n.start(t); n.stop(t + 0.25);
    const o = ctx.createOscillator(); o.type = "triangle"; o.frequency.value = 196;
    const og = ctx.createGain(); env(t, 0.002, 0.35, 0.07, og);
    o.connect(og); og.connect(E.bus.drums); o.start(t); o.stop(t + 0.12);
  };
  E.clap = t => {
    for (const [dt, amp] of [[0, .4], [0.014, .34], [0.028, .5]]) {
      const n = E.noise(); const bp = ctx.createBiquadFilter();
      bp.type = "bandpass"; bp.frequency.value = 1300; bp.Q.value = 1.4;
      const g = ctx.createGain(); env(t + dt, 0.001, amp, dt === 0.028 ? 0.16 : 0.02, g);
      n.connect(bp); bp.connect(g); g.connect(E.bus.drums);
      n.start(t + dt); n.stop(t + dt + 0.2);
    }
  };
  E.hatC = t => {
    const n = E.noise(); const hp = ctx.createBiquadFilter();
    hp.type = "highpass"; hp.frequency.value = 7800;
    const g = ctx.createGain(); env(t, 0.001, 0.3, 0.045, g);
    n.connect(hp); hp.connect(g); g.connect(E.bus.drums); n.start(t); n.stop(t + 0.08);
  };
  E.hatO = t => {
    const n = E.noise(); const hp = ctx.createBiquadFilter();
    hp.type = "highpass"; hp.frequency.value = 6800;
    const g = ctx.createGain(); env(t, 0.001, 0.22, 0.3, g);
    n.connect(hp); hp.connect(g); g.connect(E.bus.drums); n.start(t); n.stop(t + 0.4);
  };
  E.perc = t => {
    const o = ctx.createOscillator(); o.type = "triangle";
    o.frequency.setValueAtTime(1180, t);
    o.frequency.exponentialRampToValueAtTime(760, t + 0.05);
    const g = ctx.createGain(); env(t, 0.001, 0.32, 0.07, g);
    o.connect(g); g.connect(E.bus.drums); o.start(t); o.stop(t + 0.12);
  };
  E.drum = (id, t) => E[id](t);

  return E;
}

/* ============================================================
   SHARED STEP SCHEDULER (live + offline)
   ============================================================ */
function stepDur() { return 60 / state.tempo / 4; }
function swungTime(step, base, sd) {
  return base + (step % 2 === 1 ? (state.swing / 100) * 0.55 * sd : 0);
}

function scheduleStepSounds(E, step, when) {
  const sd = stepDur();
  const offs = scaleOffsets();
  const rootM = melodyRootMidi();

  // melody
  for (let r = 0; r < offs.length; r++)
    if (state.melody.has(step + ":" + r)) E.pluck(mtof(rootM + offs[r]), when);

  // chords
  const slotVal = chordAtStep(step);
  const ch = chordMidis(slotVal);
  if (ch) {
    const local = step % 4;
    if (state.chordStyle === "pad" && local === 0)
      E.chordVoice(ch.tones.map(mtof), when, sd * 4 - 0.02, "pad");
    if (state.chordStyle === "pluck" && (local === 0 || local === 2))
      E.chordVoice(ch.tones.map(mtof), when, sd * 1.4, "pluck");
    if (state.chordStyle === "arp")
      E.arpNote(mtof(ch.tones[[0, 1, 2, 1][local]] + (local === 3 ? 12 : 0)), when);
  }

  // bass (rows voice the current chord; falls back to the key root)
  const bRoot = ch ? ch.root - 24 : 36 + state.key;
  const bassMap = [0, 7, 12];
  for (let r = 0; r < 3; r++)
    if (state.bass.has(step + ":" + r)) E.bass(mtof(bRoot + bassMap[r]), when);

  // drums
  for (let v = 0; v < DRUM_VOICES.length; v++)
    if (state.drums.has(step + ":" + v)) E.drum(DRUM_VOICES[v].id, when);
}

/* ============================================================
   LIVE PLAYBACK
   ============================================================ */
let ctx = null, live = null;
let playing = false, curStep = 0, nextTime = 0, timerId = null;
const drawQueue = [];

function ensureCtx() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    live = buildEngine(ctx);
  }
  if (ctx.state === "suspended") ctx.resume();
}

function schedulerTick() {
  const ahead = 0.18;
  while (nextTime < ctx.currentTime + ahead) {
    const sd = stepDur();
    const t = swungTime(curStep, nextTime, sd);
    scheduleStepSounds(live, curStep, t);
    drawQueue.push({ step: curStep, when: t, dur: sd });
    if (drawQueue.length > STEPS * 2) drawQueue.splice(0, drawQueue.length - STEPS);
    nextTime += sd;
    curStep = (curStep + 1) % STEPS;
  }
}

function play() {
  ensureCtx();
  live.delay.delayTime.value = (60 / state.tempo) * 0.75;
  playing = true; curStep = 0;
  nextTime = ctx.currentTime + 0.06;
  timerId = setInterval(schedulerTick, 25);
  document.body.classList.add("playing");
  requestAnimationFrame(drawLoop);
  screenState();
}
function stop() {
  playing = false;
  clearInterval(timerId);
  drawQueue.length = 0;
  document.body.classList.remove("playing");
  document.querySelectorAll(".led.lit").forEach(l => l.classList.remove("lit"));
  screenState();
}

/* ---------- playhead + hit animation ---------- */
let lastDrawn = null;
function drawLoop() {
  if (!playing) return;
  const now = ctx.currentTime;
  while (drawQueue.length && drawQueue[0].when <= now) lastDrawn = drawQueue.shift();
  if (lastDrawn) {
    const frac = ((lastDrawn.step + Math.min(1, (now - lastDrawn.when) / lastDrawn.dur)) % STEPS) / STEPS;
    positionPlayheads(frac);
    if (lastDrawn.flashed !== true) { flashStep(lastDrawn.step); lastDrawn.flashed = true; }
  }
  requestAnimationFrame(drawLoop);
}
function positionPlayheads(frac) {
  for (const ph of document.querySelectorAll(".playhead")) {
    const grid = ph.parentElement.querySelector(".grid, .chord-slots");
    const x = grid.offsetLeft + frac * grid.offsetWidth;
    ph.style.transform = "translateX(" + x + "px)";
  }
}
function flashStep(step) {
  const hit = (machine, on) => {
    const led = document.getElementById("led-" + machine);
    if (on && !state.mutes[machine]) { led.classList.add("lit"); setTimeout(() => led.classList.remove("lit"), 90); }
  };
  let mHit = false, bHit = false, dHit = false;
  document.querySelectorAll('[data-step="' + step + '"].on').forEach(c => {
    c.classList.remove("hit"); void c.offsetWidth; c.classList.add("hit");
    if (c.closest(".melody-grid")) mHit = true;
    if (c.closest(".bass-grid")) bHit = true;
    if (c.closest(".drum-grid")) dHit = true;
  });
  hit("melody", mHit); hit("bass", bHit); hit("drums", dHit);
  if (step % 4 === 0) {
    const slot = step / 4;
    document.querySelectorAll(".chord-slot").forEach((s, i) => s.classList.toggle("hit", i === slot));
    hit("chords", state.chords[slot] >= 0);
  }
}

/* ============================================================
   UI BUILDING
   ============================================================ */
const $ = s => document.querySelector(s);

function degreeColor(rowFromBottom) {
  const perOct = SCALES[state.scale].steps.length;
  const degIdx = rowFromBottom % perOct;
  // map this scale's degrees onto the 7-degree hue wheel
  const parentDeg = PARENT[SCALES[state.scale].mode].indexOf(SCALES[state.scale].steps[degIdx] % 12);
  const hue = DEGREE_HUES[parentDeg >= 0 ? parentDeg : degIdx];
  return "hsl(" + hue + " 88% 60%)";
}

function buildMelodyGrid() {
  const g = $("#melodyGrid");
  g.innerHTML = "";
  const rows = rowCount();
  for (let rTop = 0; rTop < rows; rTop++) {
    const r = rows - 1 - rTop;   // rowFromBottom
    for (let s = 0; s < STEPS; s++) {
      const c = document.createElement("div");
      c.className = "cell";
      if (s % 8 === 0 && s) c.classList.add("bar-start");
      else if (s % 4 === 0 && s) c.classList.add("beat-start");
      c.dataset.step = s; c.dataset.row = r; c.dataset.grid = "melody";
      c.style.setProperty("--cell-c", degreeColor(r));
      if (state.melody.has(s + ":" + r)) c.classList.add("on");
      g.appendChild(c);
    }
  }
}

function buildBassGrid() {
  const g = $("#bassGrid");
  g.innerHTML = "";
  const shades = ["hsl(226 100% 74%)", "hsl(226 92% 64%)", "hsl(226 84% 56%)"]; // octave, fifth, root (top-down)
  for (let rTop = 0; rTop < 3; rTop++) {
    const r = 2 - rTop;
    for (let s = 0; s < STEPS; s++) {
      const c = document.createElement("div");
      c.className = "cell";
      if (s % 8 === 0 && s) c.classList.add("bar-start");
      else if (s % 4 === 0 && s) c.classList.add("beat-start");
      c.dataset.step = s; c.dataset.row = r; c.dataset.grid = "bass";
      c.style.setProperty("--cell-c", shades[rTop]);
      if (state.bass.has(s + ":" + r)) c.classList.add("on");
      g.appendChild(c);
    }
  }
}

function buildDrumGrid() {
  const labels = $("#drumLabels"); labels.innerHTML = "";
  const g = $("#drumGrid"); g.innerHTML = "";
  DRUM_VOICES.forEach((v, vi) => {
    const l = document.createElement("span"); l.textContent = v.label; labels.appendChild(l);
    for (let s = 0; s < STEPS; s++) {
      const c = document.createElement("div");
      c.className = "cell";
      if (s % 8 === 0 && s) c.classList.add("bar-start");
      else if (s % 4 === 0 && s) c.classList.add("beat-start");
      c.dataset.step = s; c.dataset.row = vi; c.dataset.grid = "drums";
      c.style.setProperty("--cell-c", "hsl(" + (42 - vi * 3) + " 100% " + (62 - vi * 2) + "%)");
      if (state.drums.has(s + ":" + vi)) c.classList.add("on");
      g.appendChild(c);
    }
  });
}

function buildChordSlots() {
  const wrap = $("#chordSlots"); wrap.innerHTML = "";
  const set = chordSet();
  for (let i = 0; i < SLOTS; i++) {
    const slot = document.createElement("div");
    slot.className = "chord-slot";
    const num = document.createElement("div");
    num.className = "slot-num"; num.textContent = (i % 4) + 1 + (i < 4 ? "" : "'");
    slot.appendChild(num);
    set.forEach(([label], ci) => {
      const b = document.createElement("button");
      b.className = "chord-btn"; b.textContent = label;
      b.dataset.slot = i; b.dataset.chord = ci;
      if (state.chords[i] === ci) b.classList.add("on");
      slot.appendChild(b);
    });
    const rest = document.createElement("button");
    rest.className = "chord-btn rest"; rest.textContent = "·";
    rest.dataset.slot = i; rest.dataset.chord = -1;
    if (state.chords[i] === -1) rest.classList.add("on");
    slot.appendChild(rest);
    wrap.appendChild(slot);
  }
}

function buildKeyPicker() {
  const kp = $("#keyPicker"); kp.innerHTML = "";
  KEYS.forEach((k, i) => {
    const b = document.createElement("button");
    b.textContent = k; b.dataset.key = i;
    if (i === state.key) b.classList.add("on");
    kp.appendChild(b);
  });
}

function rebuildAll() {
  buildMelodyGrid(); buildBassGrid(); buildDrumGrid(); buildChordSlots(); buildKeyPicker();
  $("#tempo").value = state.tempo; $("#tempoVal").textContent = state.tempo;
  $("#swing").value = state.swing; $("#swingVal").textContent = state.swing + "%";
  document.querySelectorAll("#scalePicker button").forEach(b =>
    b.classList.toggle("on", b.dataset.scale === state.scale));
  document.querySelectorAll("#chordStyle button").forEach(b =>
    b.classList.toggle("on", b.dataset.style === state.chordStyle));
  for (const m of ["melody","chords","bass","drums"]) {
    document.querySelector('[data-vol="' + m + '"]').value = state.vols[m] * 100;
    document.querySelector('[data-mute="' + m + '"]').classList.toggle("on", state.mutes[m]);
  }
  screenState();
}

/* ---------- screen ---------- */
function noteName(midi) {
  return ["C","C#","D","Eb","E","F","F#","G","Ab","A","Bb","B"][midi % 12] + (Math.floor(midi / 12) - 1);
}
let screenTimeout = null;
function screenState() {
  $("#screenTop").textContent =
    KEYS[state.key] + " " + SCALES[state.scale].label + " · " + state.tempo + " BPM" +
    (state.swing > 0 ? " · SW " + state.swing : "");
  $("#screenBottom").textContent = playing
    ? "PLAYING · 2 BARS · " + [...state.melody].length + " NOTES"
    : "tap the grids · space bar plays";
}
function screenFlash(top, bottom) {
  clearTimeout(screenTimeout);
  $("#screenTop").textContent = top;
  if (bottom !== undefined) $("#screenBottom").textContent = bottom;
  screenTimeout = setTimeout(screenState, 1600);
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2600);
}

/* ============================================================
   INTERACTION
   ============================================================ */
const GRID_STATE = { melody: () => state.melody, bass: () => state.bass, drums: () => state.drums };

let paint = null;   // { grid, adding }
function cellToggle(cell, forceAdd) {
  const grid = cell.dataset.grid;
  const set = GRID_STATE[grid]();
  const k = cell.dataset.step + ":" + cell.dataset.row;
  const adding = forceAdd !== undefined ? forceAdd : !set.has(k);
  if (adding) {
    set.add(k); cell.classList.add("on");
    auditionCell(grid, cell);
  } else {
    set.delete(k); cell.classList.remove("on");
  }
  persistSoon();
  return adding;
}
function auditionCell(grid, cell) {
  ensureCtx();
  const t = ctx.currentTime + 0.01;
  if (grid === "melody") {
    const midi = melodyRootMidi() + scaleOffsets()[cell.dataset.row];
    live.pluck(mtof(midi), t);
    screenFlash("MELODY + " + noteName(midi));
  } else if (grid === "bass") {
    const ch = chordMidis(chordAtStep(+cell.dataset.step));
    const bRoot = ch ? ch.root - 24 : 36 + state.key;
    live.bass(mtof(bRoot + [0,7,12][cell.dataset.row]), t);
  } else if (grid === "drums") {
    live.drum(DRUM_VOICES[cell.dataset.row].id, t);
  }
}

document.addEventListener("pointerdown", e => {
  const cell = e.target.closest(".cell");
  if (cell) {
    e.preventDefault();
    const adding = cellToggle(cell);
    paint = { grid: cell.dataset.grid, adding };
  }
});
document.addEventListener("pointermove", e => {
  if (!paint) return;
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const cell = el && el.closest && el.closest(".cell");
  if (cell && cell.dataset.grid === paint.grid) {
    const set = GRID_STATE[paint.grid]();
    const k = cell.dataset.step + ":" + cell.dataset.row;
    if (set.has(k) !== paint.adding) cellToggle(cell, paint.adding);
  }
});
document.addEventListener("pointerup", () => paint = null);

/* chord buttons */
$("#chordSlots").addEventListener("click", e => {
  const b = e.target.closest(".chord-btn");
  if (!b) return;
  const slot = +b.dataset.slot, val = +b.dataset.chord;
  state.chords[slot] = val;
  buildChordSlots();
  if (val >= 0) {
    ensureCtx();
    const ch = chordMidis(val);
    live.chordVoice(ch.tones.map(mtof), ctx.currentTime + 0.01, 0.7, "pluck");
    screenFlash("CHORD " + chordSet()[val][0] + " · SLOT " + (slot + 1));
  }
  persistSoon();
});

/* transport + master controls */
$("#playBtn").addEventListener("click", () => playing ? stop() : play());
document.addEventListener("keydown", e => {
  if (e.code === "Space" && !e.target.matches("input, textarea")) {
    e.preventDefault(); playing ? stop() : play();
  }
});

$("#tempo").addEventListener("input", e => {
  state.tempo = +e.target.value;
  $("#tempoVal").textContent = state.tempo;
  if (live) live.delay.delayTime.value = (60 / state.tempo) * 0.75;
  screenState(); persistSoon();
});
$("#swing").addEventListener("input", e => {
  state.swing = +e.target.value;
  $("#swingVal").textContent = state.swing + "%";
  screenState(); persistSoon();
});
$("#keyPicker").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  state.key = +b.dataset.key;
  buildKeyPicker(); buildMelodyGrid(); screenState(); persistSoon();
});
$("#scalePicker").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  const prevMode = SCALES[state.scale].mode;
  state.scale = b.dataset.scale;
  // drop melody notes that fall off the new grid
  const rows = rowCount();
  state.melody = new Set([...state.melody].filter(k => +k.split(":")[1] < rows));
  if (SCALES[state.scale].mode !== prevMode) state.chords = state.chords.map(c => c); // labels change, indexes stay
  buildMelodyGrid(); buildChordSlots();
  document.querySelectorAll("#scalePicker button").forEach(x => x.classList.toggle("on", x === b));
  screenState(); persistSoon();
});
$("#chordStyle").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  state.chordStyle = b.dataset.style;
  document.querySelectorAll("#chordStyle button").forEach(x => x.classList.toggle("on", x === b));
  persistSoon();
});

/* mutes + volumes */
document.querySelectorAll(".mute-btn").forEach(b => b.addEventListener("click", () => {
  const m = b.dataset.mute;
  state.mutes[m] = !state.mutes[m];
  b.classList.toggle("on", state.mutes[m]);
  if (live) live.bus[m].gain.value = state.mutes[m] ? 0 : state.vols[m];
  persistSoon();
}));
document.querySelectorAll(".vol").forEach(sl => sl.addEventListener("input", () => {
  const m = sl.dataset.vol;
  state.vols[m] = sl.value / 100;
  if (live && !state.mutes[m]) live.bus[m].gain.value = state.vols[m];
  persistSoon();
}));

/* clear */
$("#clearBtn").addEventListener("click", () => {
  state.melody.clear(); state.bass.clear(); state.drums.clear();
  state.chords.fill(-1);
  rebuildAll(); persistSoon();
  toast("Cleared. Tap the dice for a fresh song.");
});

/* ============================================================
   SURPRISE — writes a random song that always fits
   ============================================================ */
const rnd = a => a[Math.floor(Math.random() * a.length)];
const chance = p => Math.random() < p;

$("#diceBtn").addEventListener("click", () => {
  state.key = Math.floor(Math.random() * 12);
  state.scale = rnd(["pentatonic","pentatonic","major","minor"]);
  state.tempo = 84 + Math.floor(Math.random() * 49);
  state.swing = chance(0.4) ? 14 + Math.floor(Math.random() * 22) : 0;
  state.chordStyle = rnd(["pad","pad","pluck","arp"]);

  // chords: a proven 4-slot progression, repeated with a varied cadence
  const mode = SCALES[state.scale].mode;
  const progs = mode === "major"
    ? [[0,4,5,3],[5,3,0,4],[0,5,3,4],[0,3,4,4],[3,0,4,5],[0,1,3,4]]
    : [[0,5,4,0],[0,2,5,4],[0,5,1,4],[0,3,5,4],[0,4,5,2]];
  const p = rnd(progs);
  state.chords = [...p, ...p];
  if (chance(0.5)) state.chords[7] = mode === "major" ? 4 : 4;

  // drums from a genre template
  state.drums.clear();
  const D = (v, s) => state.drums.add(s + ":" + v);
  const KICK = 5, SNARE = 4, CLAP = 3, HC = 2, HO = 1, PERC = 0;
  const genre = rnd(["rock","disco","boombap","halftime"]);
  for (let bar = 0; bar < 2; bar++) {
    const o = bar * 16;
    if (genre === "rock") {
      D(KICK, o); D(KICK, o + 8); if (chance(.5)) D(KICK, o + 10);
      D(SNARE, o + 4); D(SNARE, o + 12);
      for (let s = 0; s < 16; s += 2) if (chance(.9)) D(HC, o + s);
    } else if (genre === "disco") {
      for (let s = 0; s < 16; s += 4) D(KICK, o + s);
      D(CLAP, o + 4); D(CLAP, o + 12);
      for (let s = 2; s < 16; s += 4) D(HO, o + s);
      for (let s = 0; s < 16; s += 2) if (chance(.6)) D(HC, o + s);
    } else if (genre === "boombap") {
      D(KICK, o); if (chance(.7)) D(KICK, o + 7); D(KICK, o + 10);
      D(SNARE, o + 4); D(SNARE, o + 12);
      for (let s = 0; s < 16; s += 2) if (chance(.75)) D(HC, o + s);
      if (chance(.4)) D(PERC, o + 14);
    } else {
      D(KICK, o); if (chance(.5)) D(KICK, o + 6);
      D(SNARE, o + 8);
      for (let s = 0; s < 16; s += 2) if (chance(.55)) D(HC, o + s);
      if (chance(.5)) D(PERC, o + 15);
    }
  }

  // bass: root notes locked to the kick, with passing fifths and octaves
  state.bass.clear();
  const bassStyle = rnd(["kicks","eighths","offbeat"]);
  for (let s = 0; s < STEPS; s++) {
    if (bassStyle === "kicks" && state.drums.has(s + ":" + KICK)) state.bass.add(s + ":0");
    if (bassStyle === "eighths" && s % 2 === 0) state.bass.add(s + ":" + (s % 8 === 6 && chance(.5) ? 1 : 0));
    if (bassStyle === "offbeat" && s % 4 === 2) state.bass.add(s + ":" + (chance(.3) ? 2 : 0));
  }
  if (bassStyle === "kicks") { if (chance(.6)) state.bass.add("14:1"); if (chance(.6)) state.bass.add("30:2"); }

  // melody: random walk on the scale, snapped to chord tones on strong beats
  state.melody.clear();
  const offs = scaleOffsets();
  const rows = offs.length;
  let row = Math.floor(rows / 2);
  const rhythms = [[0,2,3],[0,1,2,3],[0,3],[0,2],[1,3],[0,1,3]];
  for (let slot = 0; slot < SLOTS; slot++) {
    if (chance(0.18)) continue;                        // breathe
    const ch = chordMidis(state.chords[slot]);
    const chordPCs = ch ? ch.tones.map(m => m % 12) : null;
    for (const local of rnd(rhythms)) {
      const s = slot * 4 + local;
      row += rnd([-2,-1,-1,0,1,1,2]);
      row = Math.max(0, Math.min(rows - 1, row));
      if (local === 0 && chordPCs) {                   // land on a chord tone
        let best = row, bd = 99;
        for (let r = 0; r < rows; r++) {
          if (!chordPCs.includes((melodyRootMidi() + offs[r]) % 12)) continue;
          const d = Math.abs(r - row); if (d < bd) { bd = d; best = r; }
        }
        row = best;
      }
      state.melody.add(s + ":" + row);
    }
  }

  rebuildAll(); persistSoon();
  screenFlash("NEW SONG · " + KEYS[state.key] + " " + SCALES[state.scale].label, genre.toUpperCase() + " · " + state.tempo + " BPM");
  if (!playing) play();
});

/* ============================================================
   PERSISTENCE + SHARING
   ============================================================ */
function serialize() {
  return {
    v: 1, t: state.tempo, w: state.swing, k: state.key, s: state.scale,
    cs: state.chordStyle, c: state.chords,
    m: [...state.melody], b: [...state.bass], d: [...state.drums],
    vo: state.vols, mu: state.mutes,
  };
}
function deserialize(o) {
  if (!o || o.v !== 1) return false;
  state.tempo = o.t; state.swing = o.w; state.key = o.k;
  state.scale = SCALES[o.s] ? o.s : "pentatonic";
  state.chordStyle = o.cs || "pad";
  state.chords = Array.isArray(o.c) && o.c.length === SLOTS ? o.c : new Array(SLOTS).fill(-1);
  state.melody = new Set(o.m || []); state.bass = new Set(o.b || []); state.drums = new Set(o.d || []);
  if (o.vo) state.vols = o.vo;
  if (o.mu) state.mutes = o.mu;
  return true;
}
let persistT = null;
function persistSoon() {
  clearTimeout(persistT);
  persistT = setTimeout(() =>
    localStorage.setItem("bandbox-song", JSON.stringify(serialize())), 400);
}

$("#shareBtn").addEventListener("click", async () => {
  const enc = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(serialize()))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const url = location.origin + location.pathname + "#s=" + enc;
  try {
    await navigator.clipboard.writeText(url);
    toast("Link copied. Anyone who opens it hears your song.");
    screenFlash("SHARE LINK COPIED");
  } catch {
    location.hash = "s=" + enc;
    toast("Your song is now in the address bar. Copy the URL to share it.");
    screenFlash("LINK IN ADDRESS BAR");
  }
});

function loadFromHash() {
  const m = location.hash.match(/#s=([A-Za-z0-9\-_]+)/);
  if (!m) return false;
  try {
    const b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return deserialize(JSON.parse(new TextDecoder().decode(bytes)));
  } catch { return false; }
}

/* ============================================================
   WAV EXPORT — renders 2 loops offline
   ============================================================ */
$("#exportBtn").addEventListener("click", async () => {
  screenFlash("RENDERING WAV…", "hold on");
  const sd = stepDur();
  const loops = 2, tail = 1.6, lead = 0.05;
  const dur = lead + loops * STEPS * sd + tail;
  const oc = new OfflineAudioContext(2, Math.ceil(44100 * dur), 44100);
  const E = buildEngine(oc);
  for (let l = 0; l < loops; l++)
    for (let s = 0; s < STEPS; s++)
      scheduleStepSounds(E, s, swungTime(s, lead + (l * STEPS + s) * sd, sd));
  const buf = await oc.startRendering();
  const blob = wavBlob(buf);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "bandbox-" + KEYS[state.key].replace("#","s") + "-" + state.tempo + "bpm.wav";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast("Saved a WAV of your song (2 loops).");
  screenFlash("WAV SAVED");
});

function wavBlob(buf) {
  const n = buf.length, ch = 2, rate = buf.sampleRate;
  const out = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const wr = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
  wr(0, "RIFF"); out.setUint32(4, 36 + n * ch * 2, true); wr(8, "WAVE");
  wr(12, "fmt "); out.setUint32(16, 16, true); out.setUint16(20, 1, true);
  out.setUint16(22, ch, true); out.setUint32(24, rate, true);
  out.setUint32(28, rate * ch * 2, true); out.setUint16(32, ch * 2, true);
  out.setUint16(34, 16, true); wr(36, "data"); out.setUint32(40, n * ch * 2, true);
  const L = buf.getChannelData(0), R = buf.getChannelData(1);
  let o = 44;
  for (let i = 0; i < n; i++) {
    out.setInt16(o, Math.max(-1, Math.min(1, L[i])) * 0x7fff, true); o += 2;
    out.setInt16(o, Math.max(-1, Math.min(1, R[i])) * 0x7fff, true); o += 2;
  }
  return new Blob([out.buffer], { type: "audio/wav" });
}

/* ============================================================
   BOOT
   ============================================================ */
(function boot() {
  let loaded = loadFromHash();
  if (!loaded) {
    try { loaded = deserialize(JSON.parse(localStorage.getItem("bandbox-song"))); }
    catch { /* fresh start */ }
  }
  if (!loaded) {
    // a friendly starter groove so the first tap of play makes music
    state.chords = [0,0,5,5,3,3,4,4];
    state.drums = new Set(["0:5","8:4","4:5","12:4","16:5","24:4","20:5","22:5","28:4",
      "0:2","2:2","4:2","6:2","8:2","10:2","12:2","14:2",
      "16:2","18:2","20:2","22:2","24:2","26:2","28:2","30:2"]);
    [[0,4],[2,5],[4,7],[8,5],[12,4],[16,4],[18,5],[20,7],[24,9],[28,7]]
      .forEach(([s,r]) => state.melody.add(s + ":" + r));
    [[0,0],[4,0],[8,0],[12,1],[16,0],[20,0],[24,0],[28,2]]
      .forEach(([s,r]) => state.bass.add(s + ":" + r));
  }
  rebuildAll();
  if (location.hash.includes("#s=")) toast("Someone sent you a song. Press play.");
})();
