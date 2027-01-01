/* ------------------------------------------------------------------
   main.js -- endless auto-drive simulation, camera, day/night, HUD
   ------------------------------------------------------------------ */
(function () {
  'use strict';
  const M = window.DD.M, Road = window.DD.Road, Biome = window.DD.Biome, TS = window.DD.TerrainSys;
  const Forks = window.DD.Forks, Cities = window.DD.Cities;
  const SEAT_BACK = window.DD.MeshLib.SEAT_BACK;   // cabin seat slide shared with mesh.js
  const TAU = Math.PI * 2;
  const $ = function (id) { return document.getElementById(id); };
  const canvas = $('canvas');
  const clamp = M.clamp, smoothstep = M.smoothstep;

  let renderer;
  try {
    renderer = new window.DD.Renderer(canvas);
  } catch (err) {
    console.error(err);
    $('loader').innerHTML = '<div style="color:#f0b0a0;max-width:70%;text-align:center;line-height:1.9">' +
      'WebGL2 を初期化できませんでした<br>' + String(err.message || err) + '</div>';
    return;
  }

  // ---------------- procedural sound ----------------------------------
  const audio = window.DD.AudioEngine ? new window.DD.AudioEngine() : null;
  const sndEl = $('snd'), sndTx = $('snd-text');
  let sndHideTimer = 0, sndState = '';
  function updateSoundUI(state) {
    if (!sndEl || state === sndState) return;
    sndState = state;
    clearTimeout(sndHideTimer);
    sndEl.classList.remove('locked', 'on', 'muted', 'off', 'gone');
    if (state === 'locked') {
      sndEl.classList.add('locked');
      sndTx.textContent = 'CLICK OR PRESS ANY KEY — SOUND ON';
    } else if (state === 'muted') {
      sndEl.classList.add('muted');
      sndTx.textContent = 'SOUND OFF — PRESS M';
    } else if (state === 'on') {
      sndEl.classList.add('on');
      sndTx.textContent = 'SOUND ON';
      sndHideTimer = setTimeout(function () { sndEl.classList.add('gone'); }, 2600);
    } else {
      sndEl.classList.add('off', 'gone');
      sndTx.textContent = 'AUDIO UNAVAILABLE';
    }
  }
  if (audio) audio.onState = updateSoundUI;
  updateSoundUI(audio ? audio.uiState() : 'off');

  // ---------------- canvas sizing ------------------------------------
  let forcedDpr = 0;
  function resize() {
    const cap = forcedDpr || Math.min(window.devicePixelRatio || 1, 1.75);
    const w = Math.max(1, Math.round(canvas.clientWidth * cap));
    const h = Math.max(1, Math.round(canvas.clientHeight * cap));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w; canvas.height = h;
    }
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', resize);
  resize();

  // ---------------- simulation state ---------------------------------
  const DAY_CYCLE = 150;          // seconds for a full day

  // The layout is seeded anew each load, so the 4700 m mark may land inside a
  // tunnel, fork split or city. Slide forward to the first open stretch so the
  // run always starts on plain road (the seed keeps this choice reproducible).
  function pickStartS() {
    let s = 4700;
    for (let i = 0; i < 60; i++, s += 40) {
      const st = DD.Structs.at(s, 0);
      if (st && st.type === 'tunnel') continue;
      if (Forks && Forks.at(s)) continue;
      if (Cities && Cities.at(s)) continue;
      return s;
    }
    return 4700;
  }
  const START_S = pickStartS();

  const SIM = {
    s: START_S,
    s0: START_S,
    speed: 0, targetSpeed: 0, accel: 0,
    laneT: -3.5, steer: 0,
    spin: 0, yaw: 0,
    dayT: 0.385,                   // 0 = midnight, 0.25 = sunrise, 0.5 = noon
    time: 0, paused: false, camMode: 0, bloom: true,
    boost: 0, journey: 0
  };
  // v3 second pass: departure / arrival choreography.
  // startup: cranking -> idle -> Hatsune's departure line -> pull away -> auto drive.
  // G while driving: coast -> brake -> stop -> engine off -> arrival line.
  // G while stopped: crank -> idle -> departure line -> pull away again.
  const SEQ = {
    starterEnd: 0.82,      // starter motor cranking length (s)
    catchAt: 0.74,         // ignition catches just before the starter cuts out
    lineAt: 1.45,          // scripted Hatsune line (start / arrival) after phase entry
    launchAt: 2.45,        // release the brake and pull away
    launchRamp: 0.90,      // throttle build-up time
    launchAccel: 4.0,      // initial acceleration (m/s^2)
    driveAt: 6.4,          // hand over to the normal auto-drive profile
    arrivalCoast: 0.30,    // brief lift-off before braking
    arrivalRate: 0.40,     // brake rises with speed (1/s)
    arrivalHold: 2.6,      // gentle final braking near a standstill (m/s^2)
    arrivalDecel: 4.5,     // brake cap (m/s^2)
    stopLineDelay: 0.55    // wait after engine-off before the arrival line
  };
  const TRIP = {
    phase: 'starting',     // 'starting' | 'driving' | 'arriving' | 'stopped'
    t: 0, engineOn: false, intro: true,
    starterPlayed: false, cue: 'start', cueAt: SEQ.lineAt
  };
  const CHUNK = TS.CHUNK_LEN;
  const CHUNKS_AHEAD = 11;

  // lane baseline within a single ribbon (negative = player's lane)
  function baseLane(s) {
    return -3.5 + 0.55 * Math.sin(s * 0.011) + 0.28 * Math.sin(s * 0.029 + 1.3);
  }
  // player world lane: baseline plus the chosen fork branch shift
  function laneOffset(s) {
    return baseLane(s) + (Forks ? Forks.laneShift(s) : 0);
  }
  // oncoming world lane: mirrored baseline on the same chosen branch
  function trafficLane(tc, s) {
    return -baseLane(s) + (Forks ? Forks.laneShift(s) : 0);
  }
  // t is the local lateral offset inside the ribbon the car is driving on
  function roadSurface(s, t) {
    const at = Math.abs(t);
    if (at <= 7.2) return Road.y(s) + 0.075 - 0.045 * (at / 7.2) * (at / 7.2);
    return Road.y(s) + 0.030 - 0.165 * (at - 7.2);
  }

  // ---------------- oncoming traffic --------------------------------
  const traffic = [];
  const TRAFFIC_PAINTS = [
    [0.70, 0.71, 0.74], [0.86, 0.86, 0.84], [0.10, 0.22, 0.46],
    [0.78, 0.60, 0.12], [0.28, 0.30, 0.33], [0.46, 0.08, 0.08]
  ];
  let trafficRnd = M.rng(DD.mixSeed(DD.seed, 0x51a7c0de));
  let nextTrafficS = SIM.s + 45 + trafficRnd() * 110;

  function spawnTraffic(sAt, speed) {
    const tc = {
      s: sAt, t: 3.5,
      speed: speed || (24 + trafficRnd() * 8),
      paint: TRAFFIC_PAINTS[(trafficRnd() * TRAFFIC_PAINTS.length) | 0],
      travel: 0
    };
    tc.t = trafficLane(tc, tc.s);
    traffic.push(tc);
    return tc;
  }

  // ---------------- chunks -------------------------------------------
  const chunks = new Map();
  function ensureChunks(buildAll) {
    const minK = Math.floor((SIM.s - 90) / CHUNK);
    const maxK = Math.floor((SIM.s + CHUNK * CHUNKS_AHEAD) / CHUNK);
    chunks.forEach(function (c, k) {
      if (k < minK || k > maxK) {
        renderer.freeChunk(c.gl);
        chunks.delete(k);
      }
    });
    // at most one chunk per frame so generation never causes a hitch
    let budget = buildAll ? 999 : 1;
    for (let k = minK; k <= maxK && budget > 0; k++) {
      if (!chunks.has(k)) {
        const ch = TS.makeChunk(k);
        const glc = renderer.createChunk(ch);
        chunks.set(k, { gl: glc, key: k });
        budget--;
      }
    }
  }

  // ---------------- camera -------------------------------------------
  // rigid cameras are mounted on the car; pos / look are car-local metres
  // (forward = -z, right = +x, up = +y) and follow yaw / pitch / roll exactly
  const CAMS = [
    { name: 'chase far', dist: 10.6, h: 3.55, look: 14, lookH: 1.95, lag: 4.2, lagLook: 7.5, fov: 58, hood: false },
    { name: 'chase near', dist: 6.8, h: 1.85, look: 13, lookH: 1.35, lag: 6.0, lagLook: 9.0, fov: 60, hood: false },
    { name: 'hood', dist: -1.5, h: 1.5, look: 26, lookH: 1.62, lag: 30, lagLook: 30, fov: 66, hood: true },
    { name: 'driver seat', rigid: true, pos: [0.36, 1.28, -0.14 + SEAT_BACK], look: [0.30, 0.96, -22], fov: 64, shakeK: 0.45 },
    { name: 'wheel', rigid: true, pos: [-1.42, 0.50, 2.05], look: [-0.35, 0.75, -4.0], fov: 58, shakeK: 0.9 },
    { name: 'cockpit', rigid: true, pos: [0, 1.64, 0.98], look: [0, 1.00, -3.4], fov: 60, shakeK: 0.45 },
    { name: 'nose reverse', rigid: true, pos: [0.60, 1.32, -5.6], look: [-0.05, 0.82, 0.4], fov: 48, shakeK: 0.35 },
    { name: 'passenger', rigid: true, pos: [0.36, 1.13, -0.26 + SEAT_BACK], look: [-2.20, 1.13, -0.90 + SEAT_BACK], fov: 74, shakeK: 0.5 },
    { name: 'roadside relay', relay: true, fov: 40 }
  ];
  const cam = {
    pos: M.v3(0, 0, 0), look: M.v3(0, 0, 0), yaw: 0, fov: 60, init: false
  };
  function localPt(mat, x, y, z) {
    return M.v3(mat[0] * x + mat[4] * y + mat[8] * z + mat[12],
                mat[1] * x + mat[5] * y + mat[9] * z + mat[13],
                mat[2] * x + mat[6] * y + mat[10] * z + mat[14]);
  }

  function angLerp(a, b, t) {
    let d = (b - a) % TAU;
    if (d > Math.PI) d -= TAU;
    if (d < -Math.PI) d += TAU;
    return a + d * t;
  }

  // scratch matrices
  const matView = M.mat4(), matProj = M.mat4(), matVP = M.mat4();
  const carMat = M.mat4();
  const wheelMats = [M.mat4(), M.mat4(), M.mat4(), M.mat4()];
  const ROAD_STEP_HALF = 0.5;

  let roadData = null;
  let lastEnv = null;
  let hudTimer = 0, fpsFrames = 0, fpsTime = 0, fps = 0;
  let frameCount = 0;
  // v3 presentation: a soft screen "breath" and HUD label pulses when the
  // weather or biome changes (driven from updateHud / update below)
  const FX = { transition: 0, prevWx: '', prevBiome: '' };

  // ---------------- simulation step ----------------------------------
  function step(dt) {
    SIM.time += dt;
    SIM.dayT = (SIM.dayT + dt / DAY_CYCLE) % 1;

    // departure / arrival choreography owns speed while it is active
    updateTrip(dt);

    if (TRIP.phase === 'driving') {
      // speed profile: cruising with occasional boost stretches
      const boostWave = smoothstep(0.55, 0.92, Math.sin(SIM.s * 0.00105 - 0.6));
      SIM.boost = boostWave;
      const cruise = 31.5 + 5.0 * Math.sin(SIM.s * 0.0017 + 0.5) + 11.0 * boostWave;
      SIM.targetSpeed = cruise;
      const rate = SIM.speed < SIM.targetSpeed ? 4.2 : 6.5;
      SIM.accel = clamp((SIM.targetSpeed - SIM.speed) * 1.4, -rate, rate);
      SIM.speed = Math.max(6, SIM.speed + SIM.accel * dt);
    }
    const prevPlayerS = SIM.s;
    SIM.s += SIM.speed * dt;
    SIM.spin = -SIM.s / 0.385;

    // lock in the random left/right branch well before reaching a fork
    if (Forks) {
      const nf = Forks.next(SIM.s + 0.5);
      if (nf && nf.s0 - SIM.s < 110) Forks.sideAt(nf);
    }

    // lateral lane position (smooth, analytic; includes chosen fork branch)
    SIM.laneT = laneOffset(SIM.s);
    const dl = (laneOffset(SIM.s + ROAD_STEP_HALF) - laneOffset(SIM.s - ROAD_STEP_HALF)) / (ROAD_STEP_HALF * 2);

    const fr = Road.frame(SIM.s, {});
    // actual heading including lane drift
    const fx = fr.f.x + fr.r.x * dl, fz = fr.f.z + fr.r.z * dl;
    const yaw = Math.atan2(-fx, -fz);
    SIM.yaw = yaw;

    // steering angle from path curvature (for the front wheels)
    const s2 = SIM.s + 3.0;
    const fr2 = Road.frame(s2, {});
    const dl2 = (laneOffset(s2 + ROAD_STEP_HALF) - laneOffset(s2 - ROAD_STEP_HALF)) / (ROAD_STEP_HALF * 2);
    const yaw2 = Math.atan2(-(fr2.f.x + fr2.r.x * dl2), -(fr2.f.z + fr2.r.z * dl2));
    let dyaw = (yaw2 - yaw) % TAU;
    if (dyaw > Math.PI) dyaw -= TAU; if (dyaw < -Math.PI) dyaw += TAU;
    const curv = dyaw / 3.0;
    SIM.steer = clamp(Math.atan(2.70 * curv) + Math.atan(dl) * 0.5, -0.5, 0.5);

    // oncoming traffic: advance, despawn behind, spawn occasionally ahead
    for (let i = traffic.length - 1; i >= 0; i--) {
      const tc = traffic[i];
      const prevS = tc.s;
      tc.s -= tc.speed * dt;
      tc.t = trafficLane(tc, tc.s);
      tc.travel += tc.speed * dt;
      // just passed an oncoming car: about one time in three Hatsune remarks on it
      // (only while actually driving; keep the dice untouched outside driving)
      if (TRIP.phase === 'driving' && prevS > prevPlayerS && tc.s <= SIM.s && PASS.startDone && prand() < 1 / 3) {
        trySay('traffic');
      }
      if (tc.s < SIM.s - 70) traffic.splice(i, 1);
    }
    if (SIM.s > nextTrafficS && traffic.length < 2) {
      spawnTraffic(SIM.s + 390 + trafficRnd() * 70);
      nextTrafficS = SIM.s + 250 + trafficRnd() * 430;
    }

    // weather: zone progression, smooth blends and lightning
    updateWeather(dt);
  }

  // build a drivable car state (body + wheels) for an oncoming vehicle
  function buildTrafficState(tc) {
    const fr = Road.frame(tc.s, {});
    const lane = tc.t;
    const dl = (trafficLane(tc, tc.s + ROAD_STEP_HALF) - trafficLane(tc, tc.s - ROAD_STEP_HALF)) / (ROAD_STEP_HALF * 2);
    // travels toward decreasing s: forward vector = -(f + r * dl)
    let fx = -(fr.f.x + fr.r.x * dl), fz = -(fr.f.z + fr.r.z * dl);
    const fl = Math.sqrt(fx * fx + fz * fz) || 1;
    fx /= fl; fz /= fl;
    const yaw = Math.atan2(-fx, -fz);
    const pos = M.v3(fr.p.x + fr.r.x * lane, roadSurface(tc.s, -baseLane(tc.s)), fr.p.z + fr.r.z * lane);
    const pitch = clamp(Math.atan(-Road.dy(tc.s)), -0.2, 0.2);
    const mat = M.mat4();
    M.fromRotationTranslationScale(mat, yaw, pitch, 0, pos, 1, 1, 1);
    const wheels = [];
    const offs = [[-0.95, 0.42, -1.35, 1], [0.95, 0.42, -1.35, 1],
                  [-0.95, 0.42, 1.35, 0], [0.95, 0.42, 1.35, 0]];
    const spin = -tc.travel / 0.44;
    for (let i = 0; i < 4; i++) {
      const o = offs[i];
      const wx = mat[0] * o[0] + mat[4] * o[1] + mat[8] * o[2] + mat[12];
      const wy = mat[1] * o[0] + mat[5] * o[1] + mat[9] * o[2] + mat[13];
      const wz = mat[2] * o[0] + mat[6] * o[1] + mat[10] * o[2] + mat[14];
      const wm = M.mat4();
      M.fromRotationTranslationScale(wm, yaw, spin, 0, M.v3(wx, wy, wz), 1, 1, 1);
      wheels.push(wm);
    }
    return { bodyMat: mat, wheels: wheels, paint: tc.paint, brake: 0,
             tunnel: DD.Structs.tunnelAt(tc.s),
             pos: pos, fwd: M.v3(fx, 0, fz) };
  }

  // ---------------- environment / lighting ---------------------------
  function mixc(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function scalec(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }

  // ---------------- weather system -----------------------------------
  // Six seeded weather types blend smoothly (cloud deck, fog, soaked
  // roads, settled snow, rain/snow overlay, lightning). Along the route a
  // seeded zone plan picks a new type every ~1.2-2.4 km weighted by the
  // biome it crosses. ?weather=rain pins one type; W cycles manually.
  const WX_TYPES = ['clear', 'cloudy', 'rain', 'storm', 'fog', 'snow'];
  const WX_DEFS = {
    clear:  { label: 'CLEAR',  jp: '晴れ', icon: '☀', cloud: 0.32, gray: 0.00, fogMul: 1.00, dim: 1.00, amb: 1.00, wet: 0.00, snowCover: 0.00, rain: 0.00, snow: 0.00, storm: 0.00, wind: 0.12, mist: 0.00, fogW: [0.34, 0.50, 0.64], zenW: [0.045, 0.175, 0.60], ambW: [0.145, 0.225, 0.42] },
    cloudy: { label: 'CLOUDY', jp: '曇り', icon: '☁', cloud: 0.82, gray: 0.72, fogMul: 1.55, dim: 0.64, amb: 1.02, wet: 0.22, snowCover: 0.00, rain: 0.00, snow: 0.00, storm: 0.00, wind: 0.38, mist: 0.12, fogW: [0.46, 0.50, 0.55], zenW: [0.16, 0.20, 0.26], ambW: [0.215, 0.230, 0.255] },
    rain:   { label: 'RAIN',   jp: '雨',   icon: '☂', cloud: 0.95, gray: 0.94, fogMul: 3.10, dim: 0.36, amb: 0.95, wet: 1.00, snowCover: 0.00, rain: 0.78, snow: 0.00, storm: 0.00, wind: 0.55, mist: 0.32, fogW: [0.30, 0.345, 0.39], zenW: [0.11, 0.135, 0.17], ambW: [0.145, 0.165, 0.195] },
    storm:  { label: 'STORM',  jp: '雷雨', icon: '⚡', cloud: 1.00, gray: 1.00, fogMul: 3.80, dim: 0.20, amb: 0.72, wet: 1.00, snowCover: 0.00, rain: 1.00, snow: 0.00, storm: 1.00, wind: 1.00, mist: 0.45, fogW: [0.17, 0.20, 0.24], zenW: [0.055, 0.07, 0.10], ambW: [0.088, 0.100, 0.125] },
    fog:    { label: 'FOG',    jp: '霧',   icon: '≋', cloud: 0.55, gray: 0.85, fogMul: 5.40, dim: 0.46, amb: 1.18, wet: 0.18, snowCover: 0.00, rain: 0.00, snow: 0.00, storm: 0.00, wind: 0.06, mist: 0.85, fogW: [0.58, 0.62, 0.65], zenW: [0.30, 0.34, 0.38], ambW: [0.255, 0.270, 0.285] },
    snow:   { label: 'SNOW',   jp: '雪',   icon: '❄', cloud: 0.88, gray: 0.80, fogMul: 2.70, dim: 0.50, amb: 1.12, wet: 0.05, snowCover: 1.00, rain: 0.00, snow: 0.90, storm: 0.00, wind: 0.36, mist: 0.38, fogW: [0.50, 0.55, 0.62], zenW: [0.22, 0.26, 0.34], ambW: [0.230, 0.245, 0.270] }
  };
  const WX_KEYS = ['cloud', 'gray', 'fogMul', 'dim', 'amb', 'wet', 'snowCover', 'rain', 'snow', 'storm', 'wind', 'mist'];
  const WX_SPAN = { cloud: 0.7, gray: 1, fogMul: 4.4, dim: 0.8, amb: 0.45, wet: 1, snowCover: 1, rain: 1, snow: 1, storm: 1, wind: 0.95, mist: 0.85 };
  let WX_QS = null;
  try { WX_QS = new URLSearchParams(window.location.search); } catch (err) { WX_QS = null; }
  const WX_FORCED = (function () {
    const q = WX_QS && WX_QS.get('weather');
    return (q && WX_DEFS[q.toLowerCase()]) ? q.toLowerCase() : null;
  })();
  const WX = {
    target: WX_FORCED || 'clear', locked: !!WX_FORCED,
    cur: {}, fogW: [0.34, 0.50, 0.64], zenW: [0.045, 0.175, 0.60], ambW: [0.145, 0.225, 0.42],
    blend: 1, lastChangeAt: -99, flash: 0, flashT: 99, flashDur: 0.7, flashPeak: 0,
    strikes: 0, nextLightning: 0, pendingThunderSay: false,
    rnd: M.rng(DD.mixSeed(DD.seed, 0x77ea7e12)),
    flashRnd: M.rng(DD.mixSeed(DD.seed, 0xf1a5b001)),
    zones: [], planStart: 0, lastZoneType: ''
  };
  function wxSnap(type) {
    const d = WX_DEFS[type];
    for (let i = 0; i < WX_KEYS.length; i++) WX.cur[WX_KEYS[i]] = d[WX_KEYS[i]];
    WX.fogW = d.fogW.slice(); WX.zenW = d.zenW.slice(); WX.ambW = d.ambW.slice();
  }
  function wxSetTarget(type, instant) {
    if (!WX_DEFS[type]) return false;
    if (type !== WX.target) {
      WX.target = type;
      WX.lastChangeAt = SIM.time;
      WX.nextLightning = 0;
    }
    if (instant) {
      wxSnap(type);
      WX.blend = 1; WX.flash = 0; WX.flashT = 99; WX.nextLightning = 0;
    }
    return true;
  }
  function wxWeighted(w) {
    let tot = 0;
    for (let i = 0; i < WX_TYPES.length; i++) tot += w[WX_TYPES[i]];
    let r = WX.rnd() * tot;
    for (let i = 0; i < WX_TYPES.length; i++) {
      r -= w[WX_TYPES[i]];
      if (r <= 0) return WX_TYPES[i];
    }
    return WX_TYPES[WX_TYPES.length - 1];
  }
  function wxPickType(sampleS) {
    const fr = Road.frame(sampleS, {});
    const b = Biome.at(fr.p.x, fr.p.z);
    const w = {
      clear: Math.max(4, 34 + 18 * b.meadow + 10 * b.desert - 20 * b.snow - 8 * b.coast - 4 * b.forest),
      cloudy: Math.max(4, 23 + 8 * b.coast + 5 * b.volc - 8 * b.desert - 4 * b.meadow),
      rain: Math.max(2, 12 + 5 * b.forest + 5 * b.coast + 3 * b.volc - 5 * b.desert - 4 * b.snow),
      storm: Math.max(1, 5 + 3 * b.forest + 2 * b.volc - 2 * b.desert - 2 * b.snow),
      fog: Math.max(1, 8 + 8 * b.coast + 6 * b.forest + 5 * b.snow - 5 * b.desert),
      snow: Math.max(0.4, 180 * b.snow + 2 * b.volc + 2 * b.forest + 1 * b.coast)
    };
    let type = wxWeighted(w);
    if (type === WX.lastZoneType && WX.rnd() < 0.72) type = wxWeighted(w);
    WX.lastZoneType = type;
    return type;
  }
  function wxAddZone() {
    const prev = WX.zones.length ? WX.zones[WX.zones.length - 1].s1 : WX.planStart;
    const len = 1150 + WX.rnd() * 1250;
    const type = wxPickType(prev + len * 0.5);
    WX.zones.push({ s0: prev, s1: prev + len, type: type });
  }
  function wxEnsure(untilS) {
    let guard = 0;
    while ((!WX.zones.length || WX.zones[WX.zones.length - 1].s1 < untilS) && guard++ < 64) wxAddZone();
  }
  function wxZoneIndex(s) {
    for (let i = 0; i < WX.zones.length; i++) if (s < WX.zones[i].s1) return i;
    return WX.zones.length - 1;
  }
  function wxAutoTarget(s) {
    wxEnsure(s + 3600);
    while (WX.zones.length > 2 && WX.zones[0].s1 < s - 900) WX.zones.shift();
    const i = wxZoneIndex(s);
    const z = WX.zones[i];
    if (!z) return WX.target;
    // start blending a little before the boundary so the new weather arrives with the new view
    if (i + 1 < WX.zones.length && s > z.s1 - 200) return WX.zones[i + 1].type;
    return z.type;
  }
  function wxResetPlan(s) {
    WX.planStart = s - 500;
    WX.zones = []; WX.lastZoneType = '';
    wxEnsure(s + 6000);
    const type = WX_FORCED || WX.zones[wxZoneIndex(s)].type;
    WX.locked = !!WX_FORCED;
    WX.target = type;
    WX.lastChangeAt = SIM.time;
    WX.nextLightning = 0; WX.flash = 0; WX.flashT = 99;
    wxSnap(type); WX.blend = 1;
  }
  function wxSyncToS(s) {
    if (WX.locked) return;
    const lastS = WX.zones.length ? WX.zones[WX.zones.length - 1].s1 : -1e9;
    if (s < WX.planStart + 50 || s > lastS - 350) { wxResetPlan(s); return; }
    wxSetTarget(wxAutoTarget(s), true);
  }
  function setWeather(type, instant) {
    type = String(type || '').toLowerCase();
    if (!WX_DEFS[type]) return false;
    wxEnsure(SIM.s + 3600);
    // pin the zones just ahead so automatic planning does not undo a manual pick
    for (let i = 0; i < WX.zones.length; i++) {
      if (WX.zones[i].s1 > SIM.s - 100 && WX.zones[i].s0 < SIM.s + 550) WX.zones[i].type = type;
    }
    wxSetTarget(type, !!instant);
    return true;
  }
  function cycleWeather(instant) {
    const i = WX_TYPES.indexOf(WX.target);
    return setWeather(WX_TYPES[(i + 1) % WX_TYPES.length], !!instant);
  }
  function strikeLightning(strength, silent) {
    const rnd = WX.flashRnd;
    const s = strength === undefined ? 0.62 + rnd() * 0.48 : clamp(strength, 0.2, 1.3);
    WX.flashT = 0; WX.flashDur = 0.55 + rnd() * 0.32; WX.flashPeak = s;
    WX.flash = Math.min(1.35, s); WX.strikes++;
    WX.pendingThunderSay = true;
    if (audio && !silent) {
      audio.playThunder(0.22 + (1.15 - Math.min(1, s)) * 1.3 + rnd() * 0.35,
                        clamp(0.35 + s * 0.65, 0.2, 1.1));
    }
  }
  function updateWeather(dt) {
    if (!WX.locked) {
      const auto = wxAutoTarget(SIM.s);
      if (auto !== WX.target) wxSetTarget(auto, false);
    }
    const def = WX_DEFS[WX.target] || WX_DEFS.clear;
    const k = 1 - Math.exp(-dt * 0.30);
    for (let i = 0; i < WX_KEYS.length; i++) {
      const key = WX_KEYS[i];
      WX.cur[key] += (def[key] - WX.cur[key]) * k;
    }
    for (let j = 0; j < 3; j++) {
      WX.fogW[j] += (def.fogW[j] - WX.fogW[j]) * k;
      WX.zenW[j] += (def.zenW[j] - WX.zenW[j]) * k;
      WX.ambW[j] += (def.ambW[j] - WX.ambW[j]) * k;
    }
    let dmax = 0;
    for (let i = 0; i < WX_KEYS.length; i++) {
      const key = WX_KEYS[i];
      dmax = Math.max(dmax, Math.abs(WX.cur[key] - def[key]) / (WX_SPAN[key] || 1));
    }
    WX.blend = clamp(1 - dmax, 0, 1);
    // lightning flicker envelope (double pulse)
    if (WX.flashT < WX.flashDur) {
      WX.flashT += dt;
      const t = WX.flashT, p = WX.flashPeak;
      let e = Math.exp(-t * 13.0);
      e += 0.58 * Math.exp(-Math.pow((t - 0.15) * 14.0, 2.0));
      e += 0.34 * Math.exp(-Math.pow((t - 0.33) * 10.0, 2.0));
      WX.flash = clamp(e * p, 0, 1.35);
    } else {
      WX.flash = 0;
    }
    // seeded lightning schedule while a storm is actually overhead
    if (WX.cur.storm > 0.55) {
      if (WX.nextLightning <= 0) WX.nextLightning = 1.6 + WX.flashRnd() * 4.8;
      WX.nextLightning -= dt;
      if (WX.nextLightning <= 0) {
        strikeLightning();
        WX.nextLightning = 4.2 + WX.flashRnd() * 8.6;
      }
    } else {
      WX.nextLightning = 0;
    }
  }
  function weatherInfo() {
    const def = WX_DEFS[WX.target];
    let nextDist = null, nextType = null, curZone = null;
    if (!WX.locked) {
      wxEnsure(SIM.s + 3600);
      const i = wxZoneIndex(SIM.s);
      const z = WX.zones[i], nz = WX.zones[i + 1];
      if (z) {
        curZone = { s0: Math.round(z.s0), s1: Math.round(z.s1), type: z.type };
        if (nz) { nextDist = Math.max(0, Math.round(z.s1 - SIM.s)); nextType = nz.type; }
      }
    }
    return {
      type: WX.target, label: def.label, jp: def.jp, icon: def.icon, locked: WX.locked,
      blend: +WX.blend.toFixed(3),
      cloud: +WX.cur.cloud.toFixed(3), gray: +WX.cur.gray.toFixed(3),
      fogMul: +WX.cur.fogMul.toFixed(2), fogDensity: +(0.0022 * 1.35 * WX.cur.fogMul).toFixed(5),
      wet: +WX.cur.wet.toFixed(3), snowCover: +WX.cur.snowCover.toFixed(3),
      rain: +WX.cur.rain.toFixed(3), snow: +WX.cur.snow.toFixed(3), storm: +WX.cur.storm.toFixed(3),
      wind: +WX.cur.wind.toFixed(3), mist: +WX.cur.mist.toFixed(3),
      flash: +WX.flash.toFixed(3), strikes: WX.strikes,
      nextChangeIn: nextDist, nextType: nextType, zone: curZone
    };
  }
  wxResetPlan(START_S);

  function computeEnv(carX, carZ) {
    const sunAngle = (SIM.dayT - 0.25) * TAU;
    const sy = Math.sin(sunAngle) * 0.92;
    const hy = Math.sqrt(Math.max(0, 1 - sy * sy));
    const az = -2.2 + sunAngle * 0.42;
    const sunDir = M.v3(Math.cos(az) * hy, sy, Math.sin(az) * hy);
    const moonDir = M.v3(-sunDir.x, -sunDir.y, -sunDir.z);

    const dayK = smoothstep(-0.08, 0.24, sy);
    const night = 1 - smoothstep(-0.08, 0.10, sy);
    // golden hour reaches further up the sky so late afternoon reads warm
    const warm = 1 - smoothstep(0.08, 0.50, Math.abs(sy));
    const sunUp = sy > -0.02;
    const lightDir = (sy > -0.02) ? sunDir : moonDir;

    let sunColorBase;
    if (sunUp) {
      const k = smoothstep(0.04, 0.50, sy);
      sunColorBase = scalec(mixc([2.80, 1.05, 0.42], [1.42, 1.22, 0.98], k),
                            smoothstep(-0.02, 0.10, sy));
    } else {
      sunColorBase = scalec([0.085, 0.115, 0.20], smoothstep(0.0, 0.25, -sy));
    }

    // amber-neutral golden hour (instead of a lavender dusk): the sky stays
    // blue overhead while ambient light, fog and clouds go warm gold
    let ambSky = mixc([0.026, 0.038, 0.085],
                      mixc([0.140, 0.220, 0.42], [0.27, 0.18, 0.11], warm * 0.80), dayK);
    let ambGround = mixc([0.010, 0.013, 0.024],
                         mixc([0.070, 0.066, 0.052], [0.10, 0.072, 0.045], warm * 0.80), dayK);

    const haze = Biome.haze(carX, carZ);
    const fogNight = [0.012, 0.020, 0.048];
    const warmFog = [1.58, 0.92, 0.44];
    let fogDay = [haze[0] * 0.94, haze[1] * 0.95, haze[2] * 0.97];
    const hb = haze[0] * 0.95;
    fogDay = mixc(fogDay, [warmFog[0] * hb, warmFog[1] * hb, warmFog[2] * hb], warm * 0.92);
    let fog = mixc(fogNight, fogDay, smoothstep(-0.14, 0.02, sy));

    // at dusk the zenith stays a deep dusk blue (not lavender) while the
    // horizon carries the warm band
    const zenNight = [0.005, 0.010, 0.032];
    const zenDay = [0.045, 0.175, 0.60];
    const zenWarm = [0.105, 0.170, 0.30];
    let zenith = mixc(zenNight, mixc(zenDay, zenWarm, warm * 0.72), smoothstep(-0.12, 0.15, sy));

    // ---- weather modulation ------------------------------------------
    const w = WX.cur;
    const gray = clamp(w.gray, 0, 1);
    const gk = clamp(gray * 1.25, 0, 1);
    const dayVis = smoothstep(-0.14, 0.20, sy);
    const baseCloud = 0.40 + 0.14 * Math.sin(SIM.s * 0.0008 + 0.7) + 0.05 * Math.sin(SIM.time * 0.03);
    const cloud = clamp(baseCloud + (w.cloud - baseCloud) * 0.88, 0, 1);
    const wf = WX.fogW, wz = WX.zenW, wa = WX.ambW;
    // overcast palette: neutral grey by day, dark blue-grey at night
    const nightFogW = [wf[0] * 0.035 + 0.006, wf[1] * 0.040 + 0.008, wf[2] * 0.050 + 0.015];
    const wFog = mixc(nightFogW, wf, dayVis);
    const wZen = mixc(zenNight, wz, dayK);
    const desat3 = function (c, k) {
      const l = c[0] * 0.30 + c[1] * 0.59 + c[2] * 0.11;
      return [c[0] + (l - c[0]) * k, c[1] + (l - c[1]) * k, c[2] + (l - c[2]) * k];
    };
    // grey weather swallows the golden-hour warmth instead of tinting it pink
    fog = mixc(desat3(fog, gray * 0.6), wFog, gk);
    zenith = mixc(desat3(zenith, gray * 0.6), wZen, gk);

    // light: dim + desaturate under cloud, keep night readable, add lightning
    const fl = WX.flash;
    const dimEff = w.dim + (1 - w.dim) * 0.45 * (1 - dayK);
    let sunColorW = scalec(sunColorBase, dimEff);
    const lum = sunColorW[0] * 0.30 + sunColorW[1] * 0.59 + sunColorW[2] * 0.11;
    sunColorW = mixc(sunColorW, [lum * 0.94, lum * 0.98, lum * 1.06], gray * 0.55);
    const wAmbDay = [wa[0], wa[1], wa[2]];
    const wAmbSky = scalec(wAmbDay, 0.12 + 0.88 * dayVis);
    const wAmbGround = scalec(wAmbDay, 0.055 + 0.30 * dayVis);
    const ambSkyW = mixc(desat3(scalec(ambSky, 1 - 0.35 * gk), gray * 0.6), wAmbSky, gk);
    const ambGroundW = mixc(desat3(scalec(ambGround, 1 - 0.35 * gk), gray * 0.6), wAmbGround, gk);
    // lightning turns the whole scene electric blue for a moment
    const flashCol = [0.40, 0.50, 0.74];
    const sunColor = [sunColorW[0] + flashCol[0] * fl, sunColorW[1] + flashCol[1] * fl, sunColorW[2] + flashCol[2] * fl];
    ambSky = [ambSkyW[0] + 0.16 * fl, ambSkyW[1] + 0.21 * fl, ambSkyW[2] + 0.32 * fl];
    ambGround = [ambGroundW[0] + 0.075 * fl, ambGroundW[1] + 0.10 * fl, ambGroundW[2] + 0.15 * fl];

    // height fog (COMMON applyFog) needs a little more density to keep the
    // same visible reach as the old flat exponential-squared haze
    const fogDensity = 0.0022 * 1.35 * w.fogMul;
    const lights = clamp(night + dayK * clamp(w.rain * 0.70 + w.snow * 0.55 + w.mist * 0.80 + w.wet * 0.20, 0, 1), 0, 1);

    return {
      sunDir: sunDir, moonDir: moonDir, lightDir: lightDir, sunColor: sunColor,
      ambSky: ambSky, ambGround: ambGround, fog: fog, zenith: zenith,
      night: night, sunGlow: smoothstep(-0.10, 0.01, sy) * (1 - 0.82 * gray) * (1 - 0.6 * w.storm),
      cloud: cloud, fogDensity: fogDensity, warm: warm * (1 - 0.95 * gray), dayK: dayK,
      weather: WX.target, weatherLabel: WX_DEFS[WX.target].label,
      overcast: gray, wet: w.wet, snowCover: w.snowCover, rain: w.rain, snow: w.snow,
      storm: w.storm, wind: w.wind, mist: w.mist, flash: fl, lights: lights
    };
  }

  // ---------------- passenger: Hatsune ---------------------------------
  // Rendered with the existing car shader (no new shader / renderer code):
  // each part is its own small static mesh under the car's body matrix.
  const HAT = window.DD.MeshLib.HATSUNE;
  const hatsuneGL = {};
  (function () {
    const built = window.DD.MeshLib.makeHatsune();
    for (const k in built) hatsuneGL[k] = renderer.makeStaticMesh(built[k]);
  })();
  const HAT_PARTS = ['seat', 'body', 'head', 'eyes', 'tailL', 'tailR'];

  // ---------------- driver (blonde, open-top roadster) -----------------
  // Same approach as Hatsune: procedural primitives, vertex colours and the
  // existing car shader, each animatable part under the car's body matrix.
  const DRV = window.DD.MeshLib.DRIVER;
  const driverGL = {};
  (function () {
    const built = window.DD.MeshLib.makeDriver();
    for (const k in built) driverGL[k] = renderer.makeStaticMesh(built[k]);
  })();
  const DRV_PARTS = ['lap', 'torso', 'head', 'eyes', 'tuft'];
  const DRIVE = {
    bob: 0, headYaw: 0, headNod: 0, headTilt: 0, eyeScale: 1,
    blink: false, blinkT: 0, blinkTimer: 3.1,
    torsoYaw: 0, torsoRoll: 0, tuftPitch: 0, tuftRoll: 0
  };
  const drvRnd = M.rng(DD.mixSeed(DD.seed, 0x5d21f7e1));
  const drvMats = { lap: M.mat4(), torso: M.mat4(), head: M.mat4(), eyes: M.mat4(), tuft: M.mat4() };
  const drvA = M.mat4(), drvB = M.mat4(), drvC = M.mat4(), drvD = M.mat4(), drvE = M.mat4();

  const PASS = {
    enabled: true, ready: false, resync: true,
    bob: 0, glanceAmt: 0, glancing: false, glanceT: 0, glanceDur: 0, glanceCool: 17,
    restYaw: 1.00, glanceYaw: 0.20,
    headYaw: 0, headNod: 0, headTilt: 0, eyeScale: 1,
    blink: false, blinkT: 0, blinkTimer: 2.4,
    tailL: { x: 0, z: 0 }, tailR: { x: 0, z: 0 },
    prevBiome: '', prevMile: 0, phase: '', phaseCand: '', phaseHold: 0,
    weather: '', weatherCand: '', weatherHold: 0,
    boostArmed: true, tunnelIn: false, tunnelMode: 'enter',
    inCity: false, forkSeenJ: -1, forkSide: 0,
    bridgeIn: false, bridgeT: 0, bridgeSaid: false,
    startDone: false, idleGap: 90,
    // v3: casual driving-line timers and curve / acceleration detectors
    sceneryNext: 0, sweetNext: 0, curveArmed: true, curveHold: 0, accelArmed: true,
    arrivalCount: 0, cityCount: 0, lastArriveS: 0,
    sayEnabled: true, lastSay: -999, bubbleT: 0, bubbleDur: 0, bubbleOn: false,
    bubbleCat: '', bubbleText: '', typed: 0, typing: false
  };
  const passRnd = M.rng(DD.mixSeed(DD.seed, 0xba7c0de1));
  function prand() { return passRnd(); }

  // ---------------- departure / arrival sequence ----------------------
  function enterStarting(intro) {
    TRIP.phase = 'starting'; TRIP.t = 0; TRIP.engineOn = false;
    TRIP.intro = !!intro; TRIP.starterPlayed = false;
    TRIP.cue = 'start'; TRIP.cueAt = SEQ.lineAt;
    SIM.speed = 0; SIM.accel = 0; SIM.boost = 0; SIM.targetSpeed = 0;
  }
  function enterArriving() {
    TRIP.phase = 'arriving'; TRIP.t = 0; TRIP.intro = false; TRIP.cue = '';
  }
  function enterStopped() {
    TRIP.phase = 'stopped'; TRIP.t = 0;
    SIM.speed = 0; SIM.accel = 0; SIM.boost = 0; SIM.targetSpeed = 0;
    TRIP.engineOn = false;
    TRIP.cue = 'arrival'; TRIP.cueAt = SEQ.stopLineDelay;
    if (audio) audio.playEngineStop();
  }
  function skipIntro() {
    if (!TRIP.intro || TRIP.phase !== 'starting') return false;
    if (audio) audio.stopStarter();
    TRIP.phase = 'driving'; TRIP.t = 0; TRIP.intro = false; TRIP.engineOn = true;
    PASS.accelArmed = false;
    TRIP.starterPlayed = true;
    SIM.speed = Math.max(SIM.speed, 13);
    SIM.accel = 0; SIM.boost = 0;
    if (TRIP.cue === 'start') {
      TRIP.cue = '';
      PASS.startDone = true;
      trySay('start', undefined, undefined, 0);
    }
    return true;
  }
  function toggleArrivalKey() {
    if (TRIP.phase === 'driving') { enterArriving(); return 'arriving'; }
    if (TRIP.phase === 'stopped') { enterStarting(false); return 'starting'; }
    return TRIP.phase;
  }
  function tripStateText() {
    if (TRIP.phase === 'starting') return TRIP.intro ? 'エンジン始動中' : '再始動中';
    if (TRIP.phase === 'arriving') return '減速中';
    if (TRIP.phase === 'stopped') return '停車中 · Gで再出発';
    return '走行中';
  }
  function updateTrip(dt) {
    if (TRIP.phase === 'starting') {
      TRIP.t += dt;
      if (!TRIP.starterPlayed) {
        TRIP.starterPlayed = true;
        if (audio) audio.playStarter(SEQ.starterEnd);
      }
      if (!TRIP.engineOn && TRIP.t >= SEQ.catchAt) {
        TRIP.engineOn = true;
        if (audio) audio.stopStarter();
      }
      if (TRIP.t >= SEQ.driveAt) {
        TRIP.phase = 'driving'; TRIP.t = 0; TRIP.intro = false; TRIP.engineOn = true;
        PASS.accelArmed = false;
        return;
      }
      if (TRIP.t < SEQ.launchAt) {
        SIM.speed = 0; SIM.accel = 0; SIM.boost = 0; SIM.targetSpeed = 0;
      } else {
        const lt = TRIP.t - SEQ.launchAt;
        const a = SEQ.launchAccel * smoothstep(0, SEQ.launchRamp, lt);
        SIM.accel = a;
        SIM.speed = Math.max(0, SIM.speed + a * dt);
        SIM.boost = 0;
        SIM.targetSpeed = 33;
      }
    } else if (TRIP.phase === 'arriving') {
      TRIP.t += dt;
      SIM.boost = 0; SIM.targetSpeed = 0;
      let dec = 0;
      if (TRIP.t > SEQ.arrivalCoast) {
        dec = Math.min(SEQ.arrivalDecel, SEQ.arrivalHold + SEQ.arrivalRate * SIM.speed);
        if (SIM.speed <= 0.15) {
          SIM.speed = 0; SIM.accel = 0;
          enterStopped();
          return;
        }
      }
      SIM.accel = -dec;
      SIM.speed = Math.max(0, SIM.speed - dec * dt);
      if (TRIP.t > SEQ.arrivalCoast && SIM.speed <= 0.15) {
        SIM.speed = 0; SIM.accel = 0;
        enterStopped();
      }
    } else if (TRIP.phase === 'stopped') {
      TRIP.t += dt;
      SIM.speed = 0; SIM.accel = 0; SIM.boost = 0; SIM.targetSpeed = 0;
    } else {
      TRIP.t = 0;
    }
  }

  // Shuffle bags: draw each line once before reshuffling, so repeats are rare
  // and every variant gets a chance over a run (deck is reshuffled per run).
  const lineBags = new Map();
  function pickLine(cat, key, list) {
    const id = cat + ':' + (key === undefined ? '' : key);
    let bag = lineBags.get(id);
    if (!bag || bag.list !== list) {
      bag = { list: list, order: [], pos: 0, last: -1 };
      lineBags.set(id, bag);
    }
    if (bag.pos >= bag.order.length) {
      const order = [];
      for (let i = 0; i < list.length; i++) order.push(i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = (prand() * (i + 1)) | 0;
        const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
      }
      if (order.length > 1 && order[0] === bag.last) {
        const tmp = order[0]; order[0] = order[order.length - 1]; order[order.length - 1] = tmp;
      }
      bag.order = order; bag.pos = 0;
    }
    const idx = bag.order[bag.pos++];
    bag.last = idx;
    return list[idx];
  }
  const bubbleEl = $('hatsune'), bubbleTx = $('hatsune-text');

  // matrix helpers (M.multiply does not allow aliasing, always use scratch outputs)
  function matTrans(out, x, y, z) { M.identity(out); out[12] = x; out[13] = y; out[14] = z; return out; }
  const ZERO3 = M.v3(0, 0, 0);
  function matRot(out, yaw, pitch, roll) { return M.fromRotationTranslationScale(out, yaw, pitch, roll, ZERO3, 1, 1, 1); }
  function matScaleY(out, sy) { M.identity(out); out[5] = sy; return out; }
  function matUniform(out, s) { M.identity(out); out[0] = s; out[5] = s; out[10] = s; return out; }
  function matCopy(out, a) { for (let i = 0; i < 16; i++) out[i] = a[i]; return out; }

  const hatMats = { seat: M.mat4(), body: M.mat4(), head: M.mat4(), eyes: M.mat4(), tailL: M.mat4(), tailR: M.mat4() };
  const hatA = M.mat4(), hatB = M.mat4(), hatC = M.mat4(), hatD = M.mat4(), hatE = M.mat4();

  // Hatsune's short lines (4-12 variants per scene, picked at random)
  const HAT_LINES = {
    biome: {
      'FOREST': [
        'ご主人様、森の匂いがしてきましたね',
        '木漏れ日がきれいですよ、ご主人様',
        'この森、どこまでも続きそうですね',
        '緑がたくさんで、深呼吸したくなりますね',
        '鳥の声が聞こえそうですね',
        '木のトンネルみたいです',
        '緑の香りって、落ち着きますね',
        'リスさん、出てこないかな',
        '森の中は少しひんやりしますね',
        '葉っぱの揺れる音が好きです',
        '深い森ですね。迷子にならないでくださいね',
        '木漏れ日が車内にも踊っています'
      ],
      'MEADOW': [
        '草原に出ましたね、ご主人様',
        '風が気持ちよさそうですね',
        'のどかな景色です。いいドライブ日和ですね',
        '遠くまで草が広がっていますね',
        'お花畑みたいなところもありますね',
        '牛さんがいたら止まっちゃいそうです',
        '風で草が波みたいに揺れています',
        'ピクニックしたくなりますね',
        '空が広くて、気持ちがいいです',
        'ちょうちょが飛んでいましたよ',
        'ここでお弁当を広げたいですね',
        '草原の向こうに山が見えますね'
      ],
      'SNOWFIELDS': [
        '雪原ですよ、ご主人様。一面の銀世界ですね',
        '雪のきらめき、きれいですね',
        'タイヤが滑らないか、少し心配ですね',
        '冷えそうです……暖房、強めましょうか',
        '息が白くなりそうですね',
        '雪景色、静かで好きです',
        '路面が光っています。お気をつけて',
        '雪だるまを作りたくなりますね',
        '手袋を持ってくればよかったですね',
        '白い世界って、音が吸い込まれる感じがします',
        '温かいお茶が飲みたいですね',
        '雪の上を走る音、しゃりしゃりですね'
      ],
      'DESERT': [
        '砂漠に来ましたね。陽射しが強いです',
        '砂の海ですね、ご主人様',
        '蜃気楼が見えそうですね',
        'オアシスはあるんでしょうか',
        '水筒のお水、まだありますよ',
        'サボテンが手を振っているみたいです',
        '地平線まで砂ですね',
        '日よけの帽子が欲しくなります',
        'ラクダさんには会えるでしょうか',
        '砂の色が夕方になると変わるんですよ',
        '乾いた風ですね。のど、お大事に',
        '星がすごくきれいに見えそうな場所です'
      ],
      'COAST': [
        'ご主人様、海ですよ！ 潮の香りがしますね',
        '波の音が聞こえますね。このまま夕日まで走りましょう',
        'あの岬を回ったら、また景色が変わりそうですね',
        'ヤシの木と砂浜、夏みたいですね。海沿いのドライブ、最高です',
        '潮風で髪が揺れますね',
        'カモメが飛んでいますよ',
        '砂浜で少し休憩したくなりますね',
        '海の色が場所で変わりますね',
        '波打ち際がキラキラしています',
        '泳いでいる人はいないみたいですね',
        '海沿いの道って、それだけで特別です',
        '貝殻、拾いに行きたいですね'
      ],
      'VOLCANIC WASTE': [
        '火山地帯みたいです……少し緊張しますね',
        '大地が赤く見えますね、ご主人様',
        'ここは足元に気をつけて……車ですけど',
        '溶岩の匂いがする気がします',
        '地面から湯気が出ているところがありますね',
        '温泉があったら寄りたいですね',
        '岩の形がどれも個性的です',
        'ここは静かで、少し神秘的ですね',
        '火山の力ってすごいんですね',
        '足湯だけでもあったらいいのに',
        '赤い大地と青空の対比がきれいです',
        '噴煙が見えますよ。活きている山ですね'
      ]
    },
    phase: {
      dawn: [
        '朝焼けですよ、ご主人様',
        '夜明けの空、きれいですね',
        '新しい一日の始まりですね',
        'おはようございます、ご主人様',
        '鳥たちが起きる時間ですね',
        '朝の光は柔らかいですね',
        '今日も一緒に走れて嬉しいです',
        '朝焼けに染まる山、きれいです',
        '眠気覚ましに窓を開けましょうか',
        '一日の始まりは静かでいいですね'
      ],
      dusk: [
        'ご主人様、夕焼けがきれいですよ',
        '空がオレンジ色に染まっていますね',
        '夕暮れのドライブ、いいですね',
        'もうすぐ夜ですね、ご主人様',
        '一日が終わる感じがしますね',
        '夕日が大きく見えますよ',
        'この時間の空が一番好きです',
        'おうちに帰る鳥たちですね',
        '夕焼けと海が出会うと最高ですね',
        '今日もお疲れさまでした、ご主人様',
        '夕焼けがきれいです。ご主人様と一緒に見る夕日は、わたしの宝物です',
        '夕方の空は黄金色に染まりますね。今日も一日、ご主人様とドライブできて嬉しいです'
      ],
      night: [
        '夜になりましたね。星空がきれいです',
        'ヘッドライトの灯りが心強いですね',
        '夜のドライブも素敵ですね、ご主人様',
        '月がきれいですよ',
        '流れ星が見えたらお願い事しましょうね',
        '星が瞬いていますね',
        '夜風が気持ちいいですね',
        '対向車の灯りが遠くに見えます',
        '静かな夜道ですね',
        '月明かりで十分明るいですね'
      ],
      twilight: [
        '薄暗くなってきましたね',
        '夕闇が近づいていますね',
        '空の色が変わりはじめましたね',
        'そろそろ夜ですね、ご主人様',
        '灯りが点きはじめる時間ですね',
        '空のグラデーションがきれいです',
        '昼と夜の間って不思議な感じですね',
        'ヘッドライト、点けましょうか',
        '影が長くなりましたね',
        'もう少しで星が見えそうです'
      ],
      day: [
        'お昼になりましたね。お腹すいてきませんか？',
        'いいお天気ですね、ご主人様',
        '日差しがぽかぽかです',
        '青空が広がっていますね',
        '雲が動物の形に見えませんか',
        'お昼寝したくなる陽気ですね',
        '洗濯物がよく乾きそうなお天気です',
        '日差しで車内がぽかぽかです',
        '青空と白い雲、絵みたいですね',
        'こんな日は遠出したくなりますね'
      ]
    },
    boost: [
      'ふふ、ブーストですね。つかまっていてくださいね',
      '加速しますよ、ご主人様！',
      'きゃっ……！ スピードが出ますね',
      'つかまってくださいね、ご主人様',
      'わあ、風が強いです！',
      '心臓がどきどきしますね',
      'ご主人様、頼もしい運転です',
      '景色が流れていきますね',
      'ふふ、ご主人様も楽しそうですね',
      'スピードの向こう側って感じですね'
    ],
    tunnelIn: [
      'トンネルですね。灯りがきれいです',
      'トンネルに入りますよ、ご主人様',
      '音が響きますね',
      '暗いので、前をよく見てくださいね',
      'わくわくします、トンネル探検ですね',
      '声が少し響くのが面白いですね',
      '出口の光が見えてきましたよ',
      '天井の灯りが流れて見えます',
      '少しだけ目を凝らしてくださいね',
      'トンネルの中は涼しいですね'
    ],
    tunnelOut: [
      'トンネルを抜けましたね',
      '外の空気が気持ちいいですね',
      'トンネルを抜けたら、海が見えるかもしれませんね',
      'やっと明るくなりましたね、ご主人様',
      'ぱっと明るくなりましたね',
      '景色が一変しましたね',
      '外の風、気持ちいいです',
      '抜けた先もいい景色ですよ',
      '光に目が慣れるまでゆっくりで大丈夫です',
      'トンネルの向こうは別の世界みたいです'
    ],
    milestone: [
      '{km}km 走破ですね、ご主人様。いい調子ですよ',
      '距離計が {km}km を指しました。お疲れさまです',
      '{km}km 達成です！ この調子で参りましょうね',
      'あっ、{km}km いきましたよ、ご主人様',
      '{km}km です。ご主人様の運転、安定していますね',
      'もう {km}km。まだまだ参りましょう',
      '{km}km の景色も素敵ですね',
      '記念の {km}km ですよ。覚えておきますね',
      '{km}km 走りました。お茶の時間にしませんか',
      'この調子だと、今日はどこまで行けるでしょうね'
    ],
    start: [
      'ご主人様、おはようございます。今日はどこまで参りましょうか',
      '助手席の準備、できていますよ',
      'シートベルト、締めました。いつでもどうぞ',
      '今日のドライブも、ご一緒させてくださいね',
      '出発しましょうか、ご主人様。わたしは今日も、ご主人様のお手伝いをさせていただきますね',
      '車の準備はできました。ご主人様の傍で、楽しいドライブをさせてください',
      'さあ、出発です！ わたしは助手席でお待ちしておりますので、どうぞお気をつけて'
    ],
    idle: [
      'ご主人様は、どの景色が一番好きですか',
      'ドライブのお供に、温かいお茶はいかがですか',
      '窓の外、ずっと見ていても飽きませんね',
      'ご主人様と走っていると、時間があっという間です',
      '次の景色はどんなでしょう。楽しみですね',
      'ふふ、ご主人様の横顔、素敵ですよ',
      'お腹がすいたら、途中で休憩しましょうね',
      '今日のご主人様、なんだか楽しそうですね'
    ],
    traffic: [
      '対向車です。手を振りたくなりますね',
      'あの車も、どこかへ旅の途中でしょうか',
      'すれ違いざまのご挨拶ですね',
      'いろんな車が走っていますね'
    ],
    bridge: [
      '橋を渡りますよ。景色が開けますね',
      '下に川が流れていますよ',
      '高いところ、少しどきどきします',
      '橋の向こうに何が見えるでしょう'
    ],
    fork: {
      left: [
        '分かれ道ですね、ご主人様。今日は左の道を行きましょう',
        '左へ分かれますよ、ご主人様。つかまっていてくださいね',
        'さあ、左のルートです！ どんな景色が見えるでしょうか',
        '左の道を選びますね。ご主人様、楽しみですね'
      ],
      right: [
        '分かれ道ですね、ご主人様。今日は右の道を行きましょう',
        '右へ分かれますよ、ご主人様。つかまっていてくださいね',
        'さあ、右のルートです！ どんな景色が見えるでしょうか',
        '右の道を選びますね。ご主人様、楽しみですね'
      ]
    },
    city: [
      '街が見えてきましたね、ご主人様',
      '建物がたくさん並んでいますね。にぎやかです',
      'ここは街の中ですか？ このまま通り抜けましょう',
      'ビルの窓がきらきらしていますね、ご主人様'
    ],
    // v3: while cruising — scenic remarks (dedicated pool, spoken on quiet stretches)
    scenery: [
      'ご主人様、景色がとてもきれいですね。わたしはこんな素敵な場所を、ご主人様と一緒に見られたのが嬉しいです',
      '山の向こうに、夕日がきれいに見えますね。わたしはこの瞬間を、ずっと覚えておきます',
      '海が見えてきましたね。潮の香りがします。ご主人様と波の音を聞く時間は、わたしにとって宝物です',
      '街の明かりがきれいですね。わたしはご主人様の隣で見る景色が、一番好きです',
      '木々の緑がまぶしいですね。今日は良いお天気で、ドライブ日和だと思います'
    ],
    // v3: curves (spoken when a bend is held) and acceleration blips
    curve: [
      'カーブですよ、ご主人様。わたしはしっかりと見守りますので、どうぞ安心してお進みください',
      '坂道のカーブは、わたしが注意しておきます。ご主人様は景色をお楽しみくださいね'
    ],
    accel: [
      '加速しましたね。風が気持ちいいです。わたしも少しだけ、ドキドキしています'
    ],
    // v3: sweet / lovey-dovey pool — a dedicated pool that surfaces now and then while driving
    sweet: [
      'ご主人様、わたしはご主人様が大好きです。今日も隣に座っていられて、とても幸せです',
      'ご主人様の手元を見ていると、わたしは少し照れてしまいます。でも、ご主人様のそばにいられるのは嬉しいです',
      'ご主人様と一緒にいると、わたしの心がほっこり温かくなります。ずっとこのまま、ご主人様のそばにいたいです',
      'ご主人様は優しいから、わたしは安心してご主人様の言葉を信じられます。ありがとうございます',
      'もしよろしければ、わたしの手を取ってください。……ご主人様の温もりに、わたしは少し恥ずかしくなります',
      'ご主人様の声を聞くと、わたしは嬉しくなってしまいます。今日も、わたしの声はご主人様のためです',
      'ご主人様を想う気持ちは、わたしの心の真ん中にあります。いつまでも、ご主人様のメイドでいたいです',
      'ご主人様が笑顔になると、わたしも嬉しくなりますね。……えっと、わたしは少し照れています'
    ],
    // v3: arriving in a town district — a short "we made it" line
    arrival: [
      '到着しましたね。今日は楽しいドライブでしたね。わたしはもう少し、ご主人様の傍にいたいです',
      'ご主人様、今日はありがとうございました。わたしはこれからも、ご主人様をずっとお手伝いしますね'
    ],
    weather: {
      clear: [
        'いいお天気ですね、ご主人様。青空がまぶしいです',
        '気持ちのいい空ですね。ドライブ日和です',
        '日差しがぽかぽかで、眠くなっちゃいそうです',
        '空の青さが濃くなってきましたね',
        '遠くの山まではっきり見えますよ',
        '風がさらっとしていて気持ちいいですね',
        '洗濯物がよく乾きそうなお天気です',
        'こんな日は屋根を開けて走りたくなりますね',
        '晴れ渡った空ですね。ご主人様と青空の下を走るのは、わたしはとても嬉しいです',
        '日差しがまぶしいです。わたしは帽子を目深に被って、ご主人様のそばでお待ちしますね'
      ],
      cloudy: [
        '雲が多くなってきましたね',
        '薄曇りですね。日差しがやわらかいです',
        '空が白くなってきました。雨は降らないといいですね',
        '雲の切れ間から光が差していますね',
        '少し涼しくなってきましたね、ご主人様',
        '曇りの日のドライブも、静かで落ち着きますね',
        '遠くの山が霞んで見えますね',
        '日焼けを気にしなくていいのは嬉しいですね'
      ],
      rain: [
        'あ、雨が降ってきましたね、ご主人様',
        'ワイパー、動かしましょうか',
        '雨の匂いがしてきましたね',
        '路面が濡れています。ゆっくり行きましょうね',
        '雨音って、なんだか落ち着きますね',
        '窓の雨粒がきれいですね',
        '傘、持ってきてよかったですか？',
        '濡れたアスファルト、光っていてきれいですね',
        '雨ですね。雨音を聞きながら、ご主人様と静かな時間を過ごせますね',
        '濡れた道はきれいに光りますね。わたしは傘の準備もしておきますので、ご主人様は安心してください'
      ],
      storm: [
        '雷雨みたいです……少し怖いですね、ご主人様',
        '空が真っ暗に……前がよく見えませんね',
        '稲光が見えました！ ご主人様、大丈夫ですか',
        '雨が強くなってきましたね。スピードは落としましょう',
        '雷の音がすごいですね……ぎゅってしていいですか',
        'ワイパーを一番速くしましょうか',
        'こんな日は早めに休憩したほうがいいかもしれませんね',
        '車の中は安心ですね、ご主人様'
      ],
      fog: [
        '霧が出てきましたね。前が見えにくいです',
        '白い世界に包まれましたね……幻想的です',
        'ヘッドライトを点けましょうか、ご主人様',
        'ゆっくり走りましょうね。急いでも仕方ないですから',
        '霧の中のドライブ、なんだか秘密の場所みたいですね',
        '音が遠くまで届きにくい気がします',
        '向こうに何か見えますか？ 私は何も見えません',
        '霧が晴れたら、どんな景色が広がっているんでしょうね'
      ],
      snow: [
        '雪が降ってきましたよ、ご主人様！',
        'わあ、一面の銀世界になりましたね',
        'タイヤ、滑りやすくなっていますよ。慎重にいきましょうね',
        '雪の粒が窓に当たって、きらきらしています',
        '雪だるま、作れそうですね',
        '足元が冷えますね……暖房を強めましょうか',
        '雪の道は静かで、音が吸い込まれるみたいです',
        'ここで止まって、少し雪を眺めていたいくらいですね'
      ]
    },
    thunder: [
      'きゃっ……！ 今の雷、近かったですね',
      '雷が光りましたよ、ご主人様',
      'わっ、びっくりしました……',
      '遠くで雷が鳴っていますね',
      '稲妻、きれいだけど……ちょっと怖いですね',
      'ご主人様、お顔は平気そうですね。頼もしいです',
      '雷の音、お腹に響くみたいです',
      '次に光ったら、心の準備をしておきますね'
    ]
  };

  function hideBubble() {
    PASS.bubbleOn = false;
    PASS.typing = false;
    if (bubbleEl) {
      bubbleEl.classList.remove('on', 'typing');
      bubbleEl.style.minWidth = '';
    }
  }
  // minGap defaults to the normal 20 s spacing; fork / city announcements may
  // cut in after 0.8 s so an imminent event is not pre-empted by a biome line
  function trySay(cat, key, km, minGap) {
    if (!PASS.enabled || !PASS.sayEnabled) return false;
    const gap = minGap === undefined ? 20 : minGap;
    if (SIM.time - PASS.lastSay < gap) return false;
    const bank = HAT_LINES[cat];
    const list = (bank && key !== undefined && bank[key]) ? bank[key] : bank;
    if (!list || !list.length) return false;
    let text = pickLine(cat, key, list);
    if (km !== undefined) text = text.replace('{km}', String(km));
    PASS.lastSay = SIM.time;
    PASS.idleGap = 60 + prand() * 60;   // quiet time before the next idle chat
    PASS.bubbleCat = cat + (key !== undefined ? ':' + key : '');
    PASS.bubbleText = text;
    PASS.bubbleT = 0;
    PASS.bubbleDur = 3.6 + Math.min(2.2, text.length * 0.055);
    PASS.bubbleOn = true;
    PASS.typed = 0;
    PASS.typing = true;
    if (bubbleTx) bubbleTx.textContent = '';
    if (bubbleEl) {
      // reserve the final bubble width (long lines wrap instead of jumping) and
      // restart the typewriter caret animation on every new line
      bubbleEl.classList.remove('on', 'typing');
      bubbleEl.style.minWidth = '';
      if (bubbleTx) bubbleTx.textContent = text;
      const fullW = bubbleEl.offsetWidth;
      if (bubbleTx) bubbleTx.textContent = '';
      bubbleEl.style.minWidth = fullW + 'px';
      bubbleEl.classList.add('on', 'typing');
    } else if (bubbleTx) bubbleTx.textContent = text;
    return true;
  }
  function phaseLabel(env) {
    if (env.warm > 0.45) return SIM.dayT < 0.5 ? 'dawn' : 'dusk';
    if (env.night > 0.6) return 'night';
    if (env.night > 0.2) return 'twilight';
    return 'day';
  }
  // smooth 0..1 bridge coverage at s (same idea as DD.Structs.tunnelAt)
  function bridgeCoverage(s) {
    const list = DD.Structs.near(s, 16);
    let k = 0;
    for (let i = 0; i < list.length; i++) {
      const st = list[i];
      if (st.type !== 'bridge') continue;
      const a = smoothstep(st.s0 - 6.0, st.s0 + 10.0, s) *
                (1.0 - smoothstep(st.s1 - 10.0, st.s1 + 6.0, s));
      if (a > k) k = a;
    }
    return k;
  }

  function updatePassenger(dt, carPos, env, tunnelK, bridgeK) {
    const animDt = SIM.paused ? 0 : dt;
    const t = SIM.time;
    // speech bubble timer + typewriter reveal (CSS caret pulses while typing)
    if (animDt > 0 && PASS.bubbleOn) {
      PASS.bubbleT += animDt;
      if (PASS.typing) {
        const n = PASS.bubbleText.length;
        const shown = Math.min(n, Math.floor(PASS.bubbleT * 30) + 1);
        if (shown > PASS.typed) {
          PASS.typed = shown;
          if (bubbleTx) bubbleTx.textContent = PASS.bubbleText.slice(0, shown);
          if (shown >= n) {
            PASS.typing = false;
            if (bubbleEl) bubbleEl.classList.remove('typing');
          }
        }
      }
      if (PASS.bubbleT >= PASS.bubbleDur) hideBubble();
    }
    // body bob: small vertical motion from speed and road ripple
    const spK = clamp(SIM.speed / 36, 0, 1.2);
    PASS.bob = (Math.sin(t * 7.3) * 0.0040 + Math.sin(t * 12.9 + 0.8) * 0.0022 +
                Math.sin(SIM.s * 0.37) * 0.0024) * (0.45 + 0.55 * spK);
    // glance: every 15-35 s turn the head toward the driver (+x) for 2-3 s
    if (PASS.glancing) {
      PASS.glanceT += animDt;
      const g = PASS.glanceT, D = PASS.glanceDur;
      const raw = smoothstep(0, 0.9, g) * (1 - smoothstep(D - 0.95, D, g));
      PASS.glanceAmt += (raw - PASS.glanceAmt) * (1 - Math.exp(-animDt * 3.5));
      if (g >= D) { PASS.glancing = false; PASS.glanceCool = 15 + prand() * 20; PASS.glanceAmt = 0; }
    } else {
      PASS.glanceCool -= animDt;
      if (PASS.glanceCool <= 0) { PASS.glancing = true; PASS.glanceT = 0; PASS.glanceDur = 2.0 + prand() * 1.0; }
      PASS.glanceAmt += (0 - PASS.glanceAmt) * (1 - Math.exp(-animDt * 3.0));
    }
    // resting pose: the head is already angled toward the driver right beside her,
    // and the periodic glance turns it the rest of the way toward the driver seat
    PASS.headYaw = -(PASS.restYaw + PASS.glanceAmt * PASS.glanceYaw) +
                   Math.sin(t * 0.83) * 0.016 + Math.sin(t * 2.1 + 0.4) * 0.006;
    PASS.headNod = Math.sin(t * 1.17 + 0.6) * 0.014 - PASS.glanceAmt * 0.035;
    PASS.headTilt = -PASS.glanceAmt * 0.06 + Math.sin(t * 0.61 + 1.9) * 0.012;
    // blink: every few seconds squash the eyes briefly
    if (!PASS.blink) {
      PASS.blinkTimer -= animDt;
      if (PASS.blinkTimer <= 0) { PASS.blink = true; PASS.blinkT = 0; PASS.blinkTimer = 2.6 + prand() * 2.8; }
    }
    if (PASS.blink) {
      PASS.blinkT += animDt;
      const b = PASS.blinkT, CLOSED = 0.13;
      if (b < 0.05) PASS.eyeScale = 1 - (1 - CLOSED) * (b / 0.05);
      else if (b < 0.09) PASS.eyeScale = CLOSED;
      else if (b < 0.16) PASS.eyeScale = CLOSED + (1 - CLOSED) * ((b - 0.09) / 0.07);
      else { PASS.eyeScale = 1; PASS.blink = false; }
    }
    // twin tails: lagged first-order response to steering and acceleration
    const latT = clamp(SIM.steer * 1.45 + Math.sin(t * 1.9) * 0.035, -0.55, 0.55);
    const fwdT = clamp(-SIM.accel * 0.075 + Math.sin(t * 5.1 + 0.3) * 0.022, -0.4, 0.4);
    PASS.tailL.x += (fwdT - PASS.tailL.x) * (1 - Math.exp(-animDt * 2.8));
    PASS.tailL.z += (latT - PASS.tailL.z) * (1 - Math.exp(-animDt * 2.6));
    PASS.tailR.x += (fwdT - PASS.tailR.x) * (1 - Math.exp(-animDt * 3.2));
    PASS.tailR.z += (latT - PASS.tailR.z) * (1 - Math.exp(-animDt * 3.0));

    if (animDt <= 0) return;
    // ---- speech triggers: events >= 20 s apart, idle chatter 60-120 s quiet ----
    const biome = Biome.name(carPos.x, carPos.z);
    const mile = Math.floor(SIM.s / 5000);
    const phase = phaseLabel(env);
    if (!PASS.ready || PASS.resync) {
      PASS.ready = true; PASS.resync = false;
      PASS.prevBiome = biome; PASS.prevMile = mile;
      PASS.phase = phase; PASS.phaseCand = phase; PASS.phaseHold = 0;
      PASS.weather = WX.target; PASS.weatherCand = WX.target; PASS.weatherHold = 0;
      PASS.tunnelIn = tunnelK > 0.5;
      PASS.boostArmed = SIM.boost < 0.3;
      PASS.inCity = false; PASS.forkSeenJ = -1; PASS.forkSide = 0;
      PASS.bridgeIn = bridgeK > 0.5; PASS.bridgeT = 0; PASS.bridgeSaid = PASS.bridgeIn;
      PASS.sceneryNext = SIM.time + 26 + prand() * 22;
      PASS.sweetNext = SIM.time + 40 + prand() * 26;
      PASS.curveArmed = true; PASS.curveHold = 0; PASS.accelArmed = TRIP.phase === 'driving';
      PASS.arrivalCount = 0; PASS.cityCount = 0; PASS.lastArriveS = SIM.s;
      return;
    }
    // scripted cue for the departure / arrival sequence: the greeting after
    // the engine catches, and the closing line once the engine is switched off
    if (TRIP.cue && TRIP.t >= TRIP.cueAt) {
      const cueCat = TRIP.cue;
      TRIP.cue = '';
      if (cueCat === 'start') PASS.startDone = true;
      trySay(cueCat, undefined, undefined, 0);
    }
    // While cranking, slowing down or stopped, Hatsune only speaks the cue
    // lines above. Keep the event trackers and casual timers up to date so
    // the normal chatter resumes cleanly after pulling away again.
    if (TRIP.phase !== 'driving') {
      PASS.prevBiome = biome; PASS.prevMile = mile;
      PASS.phase = phase; PASS.phaseCand = phase; PASS.phaseHold = 0;
      PASS.weather = WX.target; PASS.weatherCand = WX.target; PASS.weatherHold = 0;
      PASS.tunnelIn = tunnelK > 0.5;
      PASS.bridgeIn = bridgeK > 0.5; PASS.bridgeT = 0; PASS.bridgeSaid = PASS.bridgeIn;
      PASS.boostArmed = SIM.boost < 0.3;
      PASS.curveArmed = true; PASS.curveHold = 0; PASS.accelArmed = false;
      PASS.inCity = !!(Cities && Cities.at(SIM.s));
      WX.pendingThunderSay = false;
      if (PASS.sceneryNext < SIM.time + 14) PASS.sceneryNext = SIM.time + 14;
      if (PASS.sweetNext < SIM.time + 22) PASS.sweetNext = SIM.time + 22;
      return;
    }
    // Fork and city events get first pick among the speech slots (and may cut
    // in after 0.8 s) so they are not pre-empted by a nearby biome change.
    // city district entry
    const cityNow = !!(Cities && Cities.at(SIM.s));
    if (cityNow) {
      if (!PASS.inCity) {
        // arriving in a town: alternate between the arrival pool (once the last
        // arrival is at least 2.2 km behind) and the regular city lines
        const canArrive = SIM.s - PASS.lastArriveS > 2200 && PASS.arrivalCount <= PASS.cityCount;
        if (canArrive && trySay('arrival', undefined, undefined, 0.8)) {
          PASS.inCity = true; PASS.arrivalCount++; PASS.lastArriveS = SIM.s;
        } else if (trySay('city', undefined, undefined, 0.8)) {
          PASS.inCity = true; PASS.cityCount++;
        }
      }
    } else PASS.inCity = false;
    // fork ahead: the branch was already locked in step(); announce which way
    if (Forks) {
      const curFork = Forks.at(SIM.s);
      const nf = Forks.next((curFork ? curFork.s1 : SIM.s) + 0.5);
      if (nf && nf.j !== PASS.forkSeenJ && nf.s0 - SIM.s < 95) {
        const side = Forks.sideAt(nf);
        if (trySay('fork', side < 0 ? 'left' : 'right', undefined, 0.8)) {
          PASS.forkSeenJ = nf.j;
          PASS.forkSide = side;
        }
      }
    }
    if (biome !== PASS.prevBiome) { PASS.prevBiome = biome; trySay('biome', biome); }
    if (phase !== PASS.phase) {
      if (phase !== PASS.phaseCand) { PASS.phaseCand = phase; PASS.phaseHold = 0; }
      PASS.phaseHold += animDt;
      if (PASS.phaseHold > 0.8) { PASS.phase = phase; trySay('phase', phase); }
    } else { PASS.phaseCand = phase; PASS.phaseHold = 0; }
    // weather shift: wait ~1 s into the blend (and outside tunnels) before announcing it
    const wxNow = WX.target;
    if (wxNow !== PASS.weather) {
      if (wxNow !== PASS.weatherCand) { PASS.weatherCand = wxNow; PASS.weatherHold = 0; }
      PASS.weatherHold += animDt;
      if (PASS.weatherHold > 1.0 && tunnelK < 0.5 && trySay('weather', wxNow, undefined, 0.8)) {
        PASS.weather = wxNow;
      }
    } else {
      PASS.weatherCand = wxNow; PASS.weatherHold = 0;
    }
    // thunder reaction: keep trying until a speech slot opens
    if (WX.pendingThunderSay && tunnelK < 0.5) {
      if (trySay('thunder', undefined, undefined, 0.8)) WX.pendingThunderSay = false;
    }
    if (PASS.boostArmed && SIM.boost > 0.55) { PASS.boostArmed = false; trySay('boost'); }
    else if (!PASS.boostArmed && SIM.boost < 0.28) PASS.boostArmed = true;
    if (!PASS.tunnelIn && tunnelK > 0.5) {
      PASS.tunnelIn = true;
      PASS.tunnelMode = prand() < 0.5 ? 'enter' : 'exit';
      if (PASS.tunnelMode === 'enter') trySay('tunnelIn');
    } else if (PASS.tunnelIn && tunnelK < 0.15) {
      PASS.tunnelIn = false;
      if (PASS.tunnelMode === 'exit') trySay('tunnelOut');
    }
    // bridge: once per crossing, a moment after getting onto the deck
    if (PASS.bridgeIn && bridgeK < 0.15) {
      PASS.bridgeIn = false; PASS.bridgeT = 0; PASS.bridgeSaid = false;
    } else if (!PASS.bridgeIn && bridgeK > 0.5) {
      PASS.bridgeIn = true; PASS.bridgeT = 0; PASS.bridgeSaid = false;
    }
    if (PASS.bridgeIn && !PASS.bridgeSaid) {
      PASS.bridgeT += animDt;
      if (PASS.bridgeT >= 1.0 && trySay('bridge')) PASS.bridgeSaid = true;
    }
    if (mile !== PASS.prevMile) {
      PASS.prevMile = mile;
      if (mile > 0) trySay('milestone', undefined, mile * 5);
    }
    // curves: arm on straights, speak once a bend is held for a moment.
    // (SIM.steer stays within roughly +-0.021 on this road.)
    const steerAbs = Math.abs(SIM.steer);
    if (steerAbs > 0.0115) {
      PASS.curveHold += animDt;
      if (PASS.startDone && PASS.curveArmed && PASS.curveHold > 0.35) {
        if (trySay('curve')) PASS.curveArmed = false;
      }
    } else {
      PASS.curveHold = 0;
      if (steerAbs < 0.0045) PASS.curveArmed = true;
    }
    // acceleration blips outside the scripted boost stretches
    if (SIM.accel < 0.6) PASS.accelArmed = true;
    if (PASS.startDone && PASS.accelArmed && SIM.accel > 1.0 && SIM.boost < 0.4) {
      // a quick reaction: allow it a little sooner than the usual 20 s gap,
      // otherwise it would always lose its short acceleration window
      if (trySay('accel', undefined, undefined, 8)) PASS.accelArmed = false;
    }
    // v3 casual pools: scenic remarks and the sweet / lovey-dovey pool surface
    // now and then while driving outside tunnels; both are lower priority than
    // the event triggers above and sit just above the idle chatter.
    if (PASS.startDone && !PASS.tunnelIn) {
      if (SIM.time >= PASS.sceneryNext) {
        if (trySay('scenery')) PASS.sceneryNext = SIM.time + 52 + prand() * 42;
      }
      if (SIM.time >= PASS.sweetNext) {
        if (trySay('sweet')) PASS.sweetNext = SIM.time + 38 + prand() * 34;
      }
    }
    // idle chatter has the lowest priority: every other trigger has had its
    // chance first, and the last line must be gone for 60-120 s
    if (PASS.startDone && PASS.lastSay > 0 &&
        SIM.time - (PASS.lastSay + PASS.bubbleDur) >= PASS.idleGap) {
      trySay('idle');
    }
  }

  function computeHatsuneMats() {
    // cabin mat + seat: car-local geometry, rigid on the car floor
    matCopy(hatMats.seat, carMat);
    // character root: model space (hip at HAT.x, hipY, HAT.z) -> car-local seat
    //   carFromModel = T(x, seatY, z) * S(scale) * T(-x, -hipY, -z)
    matTrans(hatA, -HAT.x, -HAT.hipY, -HAT.z);
    matUniform(hatB, HAT.scale);
    matTrans(hatC, HAT.x, HAT.seatY, HAT.z);
    M.multiply(hatD, hatC, hatB);
    M.multiply(hatE, hatD, hatA);
    // body: car matrix + small car-local vertical bob, then into model space
    matTrans(hatA, 0, PASS.bob, 0);
    M.multiply(hatD, carMat, hatA);
    M.multiply(hatMats.body, hatD, hatE);
    // head: turn about the neck pivot, then offset to the head centre
    const P = HAT.pivot, H = HAT.head;
    matTrans(hatA, P[0], P[1], P[2]);
    matRot(hatB, PASS.headYaw, PASS.headNod, PASS.headTilt);
    matTrans(hatC, H[0] - P[0], H[1] - P[1], H[2] - P[2]);
    M.multiply(hatD, hatA, hatB);
    M.multiply(hatE, hatD, hatC);
    M.multiply(hatMats.head, hatMats.body, hatE);
    // eyes: scale y about the eye line to blink
    matTrans(hatA, 0, HAT.eyeY, 0);
    matScaleY(hatB, PASS.eyeScale);
    matTrans(hatC, 0, -HAT.eyeY, 0);
    M.multiply(hatD, hatA, hatB);
    M.multiply(hatE, hatD, hatC);
    M.multiply(hatMats.eyes, hatMats.head, hatE);
    // twin tails: root-pivoted lagged rotation on top of the head matrix
    for (let i = 0; i < 2; i++) {
      const tail = i === 0 ? PASS.tailL : PASS.tailR;
      const root = i === 0 ? HAT.tailL : HAT.tailR;
      const restZ = (i === 0 ? -1 : 1) * 0.20, restX = -0.06;
      matTrans(hatA, root[0], root[1], root[2]);
      matRot(hatB, 0, restX + tail.x, restZ + tail.z);
      M.multiply(hatD, hatA, hatB);
      M.multiply(hatMats[i === 0 ? 'tailL' : 'tailR'], hatMats.head, hatD);
    }
  }

  function drawPassenger(carState, st) {
    if (!PASS.enabled) return;
    computeHatsuneMats();
    const gl = renderer.gl, p = renderer.prog.car;
    gl.useProgram(p.p);
    renderer.setCommon(p, st);
    gl.uniform3f(p.u.uPaint, carState.paint[0], carState.paint[1], carState.paint[2]);
    gl.uniform1f(p.u.uBrake, 0);
    if (p.u.uTunnel) gl.uniform1f(p.u.uTunnel, carState.tunnel || 0);
    for (let i = 0; i < HAT_PARTS.length; i++) {
      const name = HAT_PARTS[i], m = hatsuneGL[name];
      gl.uniformMatrix4fv(p.u.uModel, false, hatMats[name]);
      gl.bindVertexArray(m.vao);
      gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
  }

  // ---------------- driver animation / draw --------------------------
  function updateDriver(dt) {
    const animDt = SIM.paused ? 0 : dt;
    const t = SIM.time;
    const spK = clamp(SIM.speed / 36, 0, 1.2);
    // small vertical bob from speed and road ripple
    DRIVE.bob = (Math.sin(t * 7.6 + 0.9) * 0.0032 + Math.sin(t * 13.4 + 0.2) * 0.0016 +
                 Math.sin(SIM.s * 0.41 + 1.3) * 0.0018) * (0.45 + 0.55 * spK);
    // look into the corner: steer leads the head with a soft lag
    const yawT = clamp(SIM.steer * 0.62, -0.36, 0.36) + Math.sin(t * 0.61) * 0.012;
    DRIVE.headYaw += (yawT - DRIVE.headYaw) * (1 - Math.exp(-animDt * 4.2));
    const tiltT = DRIVE.headYaw * 0.22 + Math.sin(t * 0.47 + 1.1) * 0.008;
    DRIVE.headTilt += (tiltT - DRIVE.headTilt) * (1 - Math.exp(-animDt * 3.4));
    DRIVE.headNod = Math.sin(t * 1.07 + 0.5) * 0.010 + SIM.accel * 0.0045;
    // upper body leans a little with cornering / blip of throttle
    DRIVE.torsoRoll += ((-SIM.steer * 0.040 + Math.sin(t * 0.53) * 0.004) - DRIVE.torsoRoll) *
                       (1 - Math.exp(-animDt * 3.0));
    DRIVE.torsoYaw += ((SIM.steer * 0.055) - DRIVE.torsoYaw) * (1 - Math.exp(-animDt * 2.8));
    // swept-back quiff streams in the wind and lags behind steering and braking
    const windT = clamp(0.10 + spK * 0.26 + SIM.accel * 0.016 + Math.sin(t * 6.3) * 0.03, -0.15, 0.55);
    DRIVE.tuftPitch += (windT - DRIVE.tuftPitch) * (1 - Math.exp(-animDt * 3.0));
    const flopT = -SIM.steer * 0.34 + Math.sin(t * 4.7 + 0.4) * 0.025;
    DRIVE.tuftRoll += (flopT - DRIVE.tuftRoll) * (1 - Math.exp(-animDt * 2.4));
    // blink: every few seconds squash the eyes briefly
    if (!DRIVE.blink) {
      DRIVE.blinkTimer -= animDt;
      if (DRIVE.blinkTimer <= 0) {
        DRIVE.blink = true; DRIVE.blinkT = 0;
        DRIVE.blinkTimer = 2.4 + drvRnd() * 2.8;
      }
    }
    if (DRIVE.blink) {
      DRIVE.blinkT += animDt;
      const b = DRIVE.blinkT, CLOSED = 0.12;
      if (b < 0.045) DRIVE.eyeScale = 1 - (1 - CLOSED) * (b / 0.045);
      else if (b < 0.085) DRIVE.eyeScale = CLOSED;
      else if (b < 0.15) DRIVE.eyeScale = CLOSED + (1 - CLOSED) * ((b - 0.085) / 0.065);
      else { DRIVE.eyeScale = 1; DRIVE.blink = false; }
    }
  }

  function computeDriverMats() {
    const H = DRV.head, P = DRV.pivot, T = DRV.tuftRoot;
    // lap: rigid on the seat cushion, half of the body bob
    matTrans(drvA, 0, DRIVE.bob * 0.5, 0);
    M.multiply(drvMats.lap, carMat, drvA);
    // torso: bob + lean about the hip point (car-local)
    matTrans(drvA, DRV.x, 1.005, -0.205 + SEAT_BACK);
    matRot(drvB, DRIVE.torsoYaw, 0, DRIVE.torsoRoll);
    matTrans(drvC, -DRV.x, -1.005 + DRIVE.bob, 0.205 - SEAT_BACK);
    M.multiply(drvD, drvA, drvB);
    M.multiply(drvE, drvD, drvC);
    M.multiply(drvMats.torso, carMat, drvE);
    // head: turn about the neck pivot, then offset to the head centre
    matTrans(drvA, P[0], P[1] + DRIVE.bob, P[2]);
    matRot(drvB, DRIVE.headYaw, DRIVE.headNod, DRIVE.headTilt);
    matTrans(drvC, H[0] - P[0], H[1] - P[1], H[2] - P[2]);
    M.multiply(drvD, drvA, drvB);
    M.multiply(drvE, drvD, drvC);
    M.multiply(drvMats.head, carMat, drvE);
    // eyes: scale y about the eye line to blink
    matTrans(drvA, 0, DRV.eyeY, 0);
    matScaleY(drvB, DRIVE.eyeScale);
    matTrans(drvC, 0, -DRV.eyeY, 0);
    M.multiply(drvD, drvA, drvB);
    M.multiply(drvE, drvD, drvC);
    M.multiply(drvMats.eyes, drvMats.head, drvE);
    // quiff: root-pivoted flop on top of the head matrix
    matTrans(drvA, T[0], T[1], T[2]);
    matRot(drvB, 0, DRIVE.tuftPitch, DRIVE.tuftRoll);
    M.multiply(drvD, drvA, drvB);
    M.multiply(drvMats.tuft, drvMats.head, drvD);
  }

  function drawDriver(carState, st) {
    computeDriverMats();
    const gl = renderer.gl, p = renderer.prog.car;
    gl.useProgram(p.p);
    renderer.setCommon(p, st);
    gl.uniform3f(p.u.uPaint, carState.paint[0], carState.paint[1], carState.paint[2]);
    gl.uniform1f(p.u.uBrake, 0);
    if (p.u.uTunnel) gl.uniform1f(p.u.uTunnel, carState.tunnel || 0);
    for (let i = 0; i < DRV_PARTS.length; i++) {
      const name = DRV_PARTS[i], m = driverGL[name];
      gl.uniformMatrix4fv(p.u.uModel, false, drvMats[name]);
      gl.bindVertexArray(m.vao);
      gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
  }

  // ---------------- roadside relay camera ----------------------------
  // The 9th camera works like a TV broadcast relay: it stands on the gravel
  // shoulder ahead of the car, pans to keep the car centred, zooms out for the
  // close pass and zooms back in while the car drives away. Once the car is
  // RELAY_HOLD metres down the road it cuts to a fresh spot further ahead.
  // Four height presets (ground level up to a high crane view) and the side
  // of the road are picked at random for every setup; the same preset is
  // never used twice in a row.
  const RELAY_AHEAD_MIN = 84, RELAY_AHEAD_SPAN = 32, RELAY_HOLD = 74;
  const RELAY_T = 9.05;        // gravel shoulder just inside the marker-post / guardrail line:
                               // it is still road ribbon (the terrain past 9.5 m is a ~1 m
                               // drainage ditch) and the posts sit outside the sight line to the car
  const RELAY_AIM_H = 0.68;    // aim at the middle of the car
  const RELAY_CLEAR = 1.0;     // metres of clearance from tree canopies / boulders
  const RELAY_FOV_NEAR = 52, RELAY_FOV_FAR = 30;
  const RELAY_TIERS = [
    { name: 'ground',   lo: 0.42, hi: 0.95 },   // almost on the ground
    { name: 'tripod',   lo: 1.65, hi: 2.35 },   // human eye / tripod height
    { name: 'elevated', lo: 4.40, hi: 6.80 },   // on a bank or short mast
    { name: 'high',     lo: 9.50, hi: 13.0 }    // tall mast / crane
  ];
  const relayRnd = M.rng(DD.mixSeed(DD.seed, 0x7e1a7ca0));
  const relayTmp = {};
  const RELAY = {
    on: false, s: 0, t: 0, side: 0, tier: -1, tierName: '', height: 0, groundY: 0,
    pos: M.v3(0, 0, 0), cuts: 0
  };
  function relayFovFor(d) {
    return RELAY_FOV_NEAR - (RELAY_FOV_NEAR - RELAY_FOV_FAR) * smoothstep(12, 86, d);
  }
  // Lateral offset for a candidate site, or null when the spot is unusable.
  // Outside fork splits that is simply the chosen side of the road (away from
  // tunnels, bridges, fork fans, city fringes and the sea; inside a city
  // district the shoulder in front of the sidewalk is accepted as well).
  // Inside a fork split it follows the outer side of the player's branch,
  // where the other branch is never in the way. Finally the camera volume at
  // its actual height must clear every tree canopy / boulder around the spot.
  function relaySpotT(s, sideWanted, height) {
    // bridges: stay clear of the whole gorge fade (30 m + margin); tunnels:
    // only the bore itself and the portal apron (the shoulder beside the
    // tunnel hill is flat ground, so 12 m from the portal is already fine)
    const st = DD.Structs.at(s, 34);
    if (st && (st.type !== 'tunnel' || DD.Structs.at(s, 12))) return null;
    let t;
    const fk = Forks ? Forks.near(s, 0) : null;      // forks whose split contains s
    if (fk && fk.length) {
      const f = fk[0];
      const oc = Forks.chosenAt(f, s), oo = Forks.otherAt(f, s);
      const away = oc > oo ? 1 : (oc < oo ? -1 : sideWanted);
      t = oc + away * RELAY_T;
    } else {
      if (Forks && Forks.near(s, 16).length) return null;
      t = sideWanted * RELAY_T;
      if (Cities && Cities.near(s, 24).length) {
        // built-up stretch: only on the shoulder right in front of the
        // sidewalk (inside the lamp-post line); the fringes are skipped
        if (!Cities.near(s, 10).length) return null;
      } else if (DD.Structs.blocked(s, t)) return null;
    }
    // the camera stands on the gravel shoulder itself (the terrain just
    // outside it is a ~1 m drainage ditch), at the same height in forks too
    const gy = roadSurface(s, RELAY_T);
    const fr = Road.frame(s, relayTmp);
    const cx = fr.p.x + fr.r.x * t, cz = fr.p.z + fr.r.z * t;
    return TS.canopyClear(s, cx, gy + height, cz, RELAY_CLEAR) ? t : null;
  }
  function relayPick(sCar) {
    // height preset: random, but never an immediate repeat of the last one
    let tier = (relayRnd() * RELAY_TIERS.length) | 0;
    if (tier === RELAY.tier) tier = (tier + 1 + ((relayRnd() * (RELAY_TIERS.length - 1)) | 0)) % RELAY_TIERS.length;
    const tr = RELAY_TIERS[tier];
    const height = tr.lo + relayRnd() * (tr.hi - tr.lo);
    const firstSide = relayRnd() < 0.5 ? -1 : 1;

    // sweep forward from the preferred distance in 5 m steps (so a gap
    // between two tree canopies is not stepped over): the first spot that is
    // outside every tunnel, bridge, fork fan, city fringe and canopy wins.
    // 260 steps = 1.3 km, enough to get past any tunnel + city stretch.
    const s0 = sCar + RELAY_AHEAD_MIN + relayRnd() * RELAY_AHEAD_SPAN;
    let s = s0, t = firstSide * RELAY_T, ok = false;
    for (let i = 0; i < 260 && !ok; i++) {
      const ss = s0 + i * 5;
      for (let k = 0; k < 2; k++) {
        const tt = relaySpotT(ss, k === 0 ? firstSide : -firstSide, height);
        if (tt !== null) { s = ss; t = tt; ok = true; break; }
      }
    }
    if (!ok) {
      // practically unreachable: fall back to the first spot that is simply
      // clear of every structure and fork fan, ignoring foliage
      for (let i = 0; i < 600; i++) {
        const ss = s0 + i * 5;
        if (!DD.Structs.at(ss, 34) && !(Forks && Forks.near(ss, 16).length)) {
          s = ss; t = firstSide * RELAY_T; break;
        }
      }
    }
    const fr = Road.frame(s, relayTmp);
    const gy = roadSurface(s, RELAY_T);                    // gravel shoulder top
    RELAY.on = true;
    RELAY.s = s; RELAY.t = t; RELAY.side = t >= 0 ? 1 : -1;
    RELAY.tier = tier; RELAY.tierName = tr.name; RELAY.height = height;
    RELAY.groundY = gy;
    RELAY.pos.x = fr.p.x + fr.r.x * t;
    RELAY.pos.y = gy + height;
    RELAY.pos.z = fr.p.z + fr.r.z * t;
    RELAY.cuts++;
  }
  function updateRelayCamera(dt, carPos) {
    const tx = carPos.x, ty = carPos.y + RELAY_AIM_H, tz = carPos.z;
    const behind = SIM.s - RELAY.s;
    if (!RELAY.on || behind > RELAY_HOLD) {
      // first frame in this view, or the car has driven RELAY_HOLD metres past
      // the tripod (a debug teleport clears RELAY.on): cut to a fresh spot ahead
      relayPick(SIM.s);
      cam.pos.x = RELAY.pos.x; cam.pos.y = RELAY.pos.y; cam.pos.z = RELAY.pos.z;
      cam.look.x = tx; cam.look.y = ty; cam.look.z = tz;
      const dx = tx - RELAY.pos.x, dy = ty - RELAY.pos.y, dz = tz - RELAY.pos.z;
      cam.fov = relayFovFor(Math.sqrt(dx * dx + dy * dy + dz * dz));
      cam.init = true;
      return;
    }
    // the tripod does not move; the pan follows the car with a slight lag so
    // it stays centred while keeping a natural operator feel
    cam.pos.x = RELAY.pos.x; cam.pos.y = RELAY.pos.y; cam.pos.z = RELAY.pos.z;
    const k = 1 - Math.exp(-dt * 11);
    cam.look.x += (tx - cam.look.x) * k;
    cam.look.y += (ty - cam.look.y) * k;
    cam.look.z += (tz - cam.look.z) * k;
    // zoom: telephoto while the car is far, wider for the close pass, then
    // narrowing again to follow it down the road
    const dx = tx - RELAY.pos.x, dy = ty - RELAY.pos.y, dz = tz - RELAY.pos.z;
    const fovT = relayFovFor(Math.sqrt(dx * dx + dy * dy + dz * dz));
    cam.fov += (fovT - cam.fov) * (1 - Math.exp(-dt * 2.2));
    cam.init = true;
  }

  // ---------------- per-frame update --------------------------------
  function update(dt) {
    checkLongPress(performance.now());
    if (!SIM.paused) {
      step(dt);
      if (AUTO.on) {
        AUTO.t += dt;
        if (AUTO.t >= AUTO.period) {
          AUTO.t = 0;
          cycleCamera(true, true);
        }
      }
    }
    ensureChunks(false);

    // ----- car transform
    const fr = Road.frame(SIM.s, {});
    const lane = SIM.laneT;   // world lane (already includes the fork branch shift)
    const carPos = M.v3(fr.p.x + fr.r.x * lane, roadSurface(SIM.s, baseLane(SIM.s)), fr.p.z + fr.r.z * lane);

    const pitch = clamp(Math.atan(Road.dy(SIM.s)) + SIM.accel * 0.0032, -0.2, 0.2);
    const roll = clamp(-SIM.steer * 0.13 * (SIM.speed / 34), -0.12, 0.12);
    M.fromRotationTranslationScale(carMat, SIM.yaw, pitch, roll, carPos, 1, 1, 1);

    // wheels
    const wheelOff = [[-0.840, 0.385, -1.38, 1], [0.840, 0.385, -1.38, 1],
                      [-0.875, 0.385, 1.36, 0], [0.875, 0.385, 1.36, 0]];
    for (let i = 0; i < 4; i++) {
      const o = wheelOff[i];
      const wx = carMat[0] * o[0] + carMat[4] * o[1] + carMat[8] * o[2] + carMat[12];
      const wy = carMat[1] * o[0] + carMat[5] * o[1] + carMat[9] * o[2] + carMat[13];
      const wz = carMat[2] * o[0] + carMat[6] * o[1] + carMat[10] * o[2] + carMat[14];
      M.fromRotationTranslationScale(wheelMats[i], SIM.yaw + (o[3] ? SIM.steer : 0),
        SIM.spin, 0, M.v3(wx, wy, wz), 1, 1, 1);
    }

    const tunnelK = DD.Structs.tunnelAt(SIM.s);
    const bridgeK = bridgeCoverage(SIM.s);
    const carState = {
      bodyMat: carMat, wheels: wheelMats,
      paint: [0.62, 0.105, 0.075], brake: SIM.accel < -1.2 ? 1 : 0,
      tunnel: tunnelK
    };

    // ----- camera
    const cm = CAMS[SIM.camMode];
    if (!cm.relay && RELAY.on) RELAY.on = false;   // leaving the relay view: next visit starts fresh
    const camYawTarget = SIM.yaw;
    if (!cam.init) cam.yaw = camYawTarget;
    cam.yaw = angLerp(cam.yaw, camYawTarget, 1 - Math.exp(-dt * (cm.hood || cm.rigid ? 22 : 3.4)));
    const cf = M.v3(-Math.sin(cam.yaw), 0, -Math.cos(cam.yaw));
    const cr = M.v3(Math.cos(cam.yaw), 0, -Math.sin(cam.yaw));

    const speedK = clamp((SIM.speed - 24) / 20, 0, 1.2);
    // v3: throttle stretches the FOV a little and lifting off settles it back
    const accelNow = SIM.paused ? 0 : SIM.accel;
    const accelFeel = clamp(accelNow / 4.2, -1, 1);
    const accelUp = Math.max(0, accelFeel), accelDown = Math.max(0, -accelFeel);
    if (!cm.relay) {
      const fovTarget = cm.fov + speedK * 5.5 + SIM.boost * 3.0 + accelUp * 2.6 - accelDown * 0.9;
      if (!cam.init) cam.fov = fovTarget;
      cam.fov += (fovTarget - cam.fov) * (1 - Math.exp(-dt * (3.0 + accelUp * 1.8)));
    }

    // position is derived directly from the smoothed heading (no trailing spring),
    // the heading lag alone gives a pleasant swing through corners
    let desPos, desLook;
    const camUp = cm.rigid ? M.norm(M.v3(carMat[4], carMat[5], carMat[6])) : M.v3(0, 1, 0);
    if (cm.relay) {
      // fixed roadside tripod: own position / pan / zoom logic
      updateRelayCamera(dt, carPos);
    } else if (cm.rigid) {
      // car-mounted: transform the local mount point through the full car matrix
      desPos = localPt(carMat, cm.pos[0], cm.pos[1], cm.pos[2]);
      desLook = localPt(carMat, cm.look[0], cm.look[1], cm.look[2]);
      cam.pos.x = desPos.x; cam.pos.y = desPos.y; cam.pos.z = desPos.z;
      cam.look.x = desLook.x; cam.look.y = desLook.y; cam.look.z = desLook.z;
      cam.init = true;
    } else if (cm.hood) {
      desPos = M.v3(carPos.x + cf.x * (-cm.dist),
                    carPos.y + cm.h + Math.sin(pitch) * 0.9,
                    carPos.z + cf.z * (-cm.dist));
      desLook = M.v3(carPos.x + cf.x * cm.look, carPos.y + cm.lookH + Math.sin(pitch) * 6.0, carPos.z + cf.z * cm.look);
    } else {
      // chase cameras ease back a touch with speed, boost and throttle
      const back = cm.dist * (1 + 0.045 * speedK + 0.03 * SIM.boost + 0.035 * accelUp);
      const groundY = Road.y(SIM.s - back * 0.8) + 1.25;
      desPos = M.v3(carPos.x - cf.x * back + cr.x * 0.35,
                    Math.max(carPos.y + cm.h, groundY),
                    carPos.z - cf.z * back + cr.z * 0.35);
      desLook = M.v3(carPos.x + cf.x * cm.look, carPos.y + cm.lookH, carPos.z + cf.z * cm.look);
    }
    if (!cm.rigid && !cm.relay) {
      if (!cam.init) { cam.pos = desPos; cam.look = desLook; cam.init = true; }
      // soften only vertical motion (hills / bumps)
      cam.pos.x = desPos.x; cam.pos.z = desPos.z;
      cam.pos.y += (desPos.y - cam.pos.y) * (1 - Math.exp(-dt * 6));
      cam.look.x = desLook.x; cam.look.z = desLook.z;
      cam.look.y += (desLook.y - cam.look.y) * (1 - Math.exp(-dt * 9));
    }

    // tiny high-speed shake (none on the relay tripod)
    const shake = cm.relay ? 0
      : (SIM.boost * 0.018 + speedK * 0.006) * (cm.rigid ? cm.shakeK : (cm.hood ? 0.4 : 1));
    const camPos = M.v3(cam.pos.x + Math.sin(SIM.time * 31.0) * shake * 0.3,
                        cam.pos.y + Math.sin(SIM.time * 43.0 + 1.1) * shake,
                        cam.pos.z);
    const lookPos = M.v3(cam.look.x + Math.sin(SIM.time * 27.0) * shake * 1.6,
                          cam.look.y + Math.sin(SIM.time * 35.0 + 0.7) * shake,
                          cam.look.z);

    // ----- view matrices
    const aspect = canvas.width / canvas.height;
    const tanHalf = Math.tan(cam.fov * Math.PI / 360);
    M.perspective(matProj, cam.fov * Math.PI / 180, aspect, 0.18, 3000);
    M.lookAt(matView, camPos, lookPos, camUp);
    M.multiply(matVP, matProj, matView);
    const fwd = M.norm(M.sub(lookPos, camPos));
    const right = M.norm(M.cross(fwd, M.v3(0, 1, 0)));
    const up = M.cross(right, fwd);

    // ----- environment
    const env = computeEnv(carPos.x, carPos.z);
    lastEnv = env;
    updatePassenger(dt, carPos, env, tunnelK, bridgeK);
    updateDriver(dt);

    // ----- oncoming cars + structure uniforms
    const trafficStates = [];
    let nearestOther = null, nearestD = 1e9;
    for (let i = 0; i < traffic.length; i++) {
      const ts = buildTrafficState(traffic[i]);
      trafficStates.push(ts);
      const d = Math.abs(traffic[i].s - SIM.s);
      if (d < nearestD) { nearestD = d; nearestOther = ts; }
    }
    const tunnelList = DD.Structs.tunnelsAround(SIM.s, 70, 580).map(function (t) {
      return [t.s0, t.s1];
    });

    const st = {
      viewProj: matVP, camPos: camPos, cam: cam,
      right: right, up: up, fwd: fwd, tanHalf: tanHalf, aspect: aspect,
      lightDir: env.lightDir, sunDir: env.sunDir, moonDir: env.moonDir,
      sunColor: env.sunColor, ambSky: env.ambSky, ambGround: env.ambGround,
      fog: env.fog, zenith: env.zenith, night: env.night, sunGlow: env.sunGlow,
      cloud: env.cloud, fogDensity: env.fogDensity, warm: env.warm,
      wet: env.wet, snowCover: env.snowCover, rain: env.rain, lights: env.lights,
      overcast: env.overcast, storm: env.storm, flash: env.flash, mist: env.mist,
      carPos: carPos, carFwd: M.v3(-Math.sin(SIM.yaw), 0, -Math.cos(SIM.yaw)),
      tunnels: tunnelList, car2: nearestOther,
      time: SIM.time, clearColor: env.fog
    };

    // ----- sound
    if (audio) {
      audio.update(dt, {
        s: SIM.s, wx: carPos.x, wz: carPos.z,
        speed: SIM.paused ? 0 : SIM.speed,
        accel: SIM.paused ? 0 : SIM.accel,
        boost: SIM.paused ? 0 : SIM.boost,
        paused: SIM.paused, tunnelK: tunnelK,
        engineOn: TRIP.engineOn,
        grade: SIM.paused ? 0 : Road.dy(SIM.s),   // rise per metre (+ = uphill)
        night: env.night, dayK: env.dayK, warm: env.warm,
        traffic: traffic,
        weather: { rain: env.rain, snow: env.snow, storm: env.storm, cloud: env.overcast,
                   wind: env.wind, fog: env.mist }
      });
    }

    // ----- draw
    renderer.setSize(canvas.width, canvas.height);
    const list = Array.from(chunks.values());
    // sun shadow depth pass (skipped automatically at night / heavy overcast)
    st.shadowStrength = clamp(env.dayK, 0, 1) * (1 - 0.92 * clamp(env.overcast, 0, 1))
                      * smoothstep(0.05, 0.20, env.lightDir.y) * (1 - clamp(tunnelK, 0, 1));
    renderer.renderShadow(st, list, carState, trafficStates);
    renderer.beginFrame(st);
    renderer.drawSky();
    for (let i = 0; i < list.length; i++) renderer.drawTerrain(list[i].gl);
    for (let i = 0; i < list.length; i++) renderer.drawChunkProps(list[i].gl);
    roadData = TS.buildRoad(SIM.s);
    renderer.drawRoad(roadData);
    renderer.drawCar(carState, st);
    drawPassenger(carState, st);
    drawDriver(carState, st);
    renderer.drawTraffic(trafficStates, st);
    renderer.drawWater(camPos.x, camPos.z);
    // weather overlay tints live in display space; mist matches the horizon fog
    const rainTint = mixc([0.34, 0.42, 0.60], [0.78, 0.85, 0.94], env.dayK);
    const snowTint = mixc([0.48, 0.56, 0.74], [0.96, 0.98, 1.0], env.dayK);
    const mistColor = [
      Math.pow(clamp(env.fog[0] * 1.05, 0, 1), 1 / 2.2),
      Math.pow(clamp(env.fog[1] * 1.05, 0, 1), 1 / 2.2),
      Math.pow(clamp(env.fog[2] * 1.05, 0, 1), 1 / 2.2)
    ];
    renderer.endFrame({
      threshold: 0.82,
      bloom: (SIM.bloom ? 0.32 : 0.0) * (1.0 + env.night * 0.4 + env.snowCover * 0.25 + env.flash * 1.1),
      exposure: 1.0 + env.night * 0.12 - 0.04 * env.overcast * env.dayK + env.flash * 0.22,
      time: SIM.time,
      speedBlur: SIM.boost * clamp(SIM.speed / 42, 0, 1)
                 + 0.16 * clamp((SIM.speed - 26) / 20, 0, 1)
                 + 0.20 * accelUp * clamp(SIM.speed / 38, 0, 1),
      vignette: 0.42 + 0.10 * env.overcast + 0.08 * env.mist
                + 0.05 * clamp((SIM.speed - 30) / 18, 0, 1) + 0.04 * SIM.boost,
      transition: FX.transition,
      rain: env.rain, snow: env.snow, mist: env.mist, flash: env.flash,
      shelter: clamp(tunnelK, 0, 1),
      rainTint: rainTint, snowTint: snowTint, mistColor: mistColor
    });

    // transition pulse decays smoothly every frame
    FX.transition += (0 - FX.transition) * (1 - Math.exp(-dt * 2.2));

    // ----- HUD
    hudTimer += dt; fpsFrames++; fpsTime += dt;
    if (hudTimer > 0.15) {
      fps = fpsFrames / Math.max(fpsTime, 1e-3);
      fpsFrames = 0; fpsTime = 0; hudTimer = 0;
      updateHud(carPos);
    }

    if (frameCount === 1) {
      $('loader').classList.add('hide');
      if (audio) audio.start();
    }
    frameCount++;
  }

  function bumpLabel(el) {
    if (!el) return;
    el.classList.remove('bump');
    void el.offsetWidth;   // restart the CSS animation
    el.classList.add('bump');
  }

  function updateHud(carPos) {
    $('spd').textContent = String(Math.round(SIM.speed * 3.6)).padStart(3, '0');
    $('dist').textContent = (Math.max(0, SIM.s - SIM.s0) / 1000).toFixed(2);
    const hours = (SIM.dayT * 24 + 24) % 24;
    const hh = Math.floor(hours), mm = Math.floor((hours - hh) * 60);
    $('clock').textContent = String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
    const night = lastEnv ? lastEnv.night : 0;
    let phase = 'DAY';
    if (lastEnv && lastEnv.warm > 0.45) phase = (SIM.dayT < 0.5 ? 'DAWN' : 'DUSK');
    else if (night > 0.6) phase = 'NIGHT';
    else if (night > 0.2) phase = 'TWILIGHT';
    $('phase').textContent = phase;
    const wDef = WX_DEFS[WX.target] || WX_DEFS.clear;
    const wEl = $('weather');
    if (wEl) {
      wEl.textContent = wDef.icon + ' ' + wDef.label + ' · ' + wDef.jp;
      wEl.classList.toggle('rough', WX.target !== 'clear' && WX.target !== 'cloudy');
      wEl.title = '天候: ' + wDef.jp + (WX.locked ? '（固定）' : '');
    }
    // v3: a quiet HUD pulse and soft screen breath accompany weather / biome shifts
    if (FX.prevWx && FX.prevWx !== WX.target) {
      if (wEl) bumpLabel(wEl);
      FX.transition = Math.max(FX.transition, 0.65);
    }
    FX.prevWx = WX.target;
    const biomeName = Biome.name(carPos.x, carPos.z);
    const bEl = $('biome');
    bEl.textContent = biomeName;
    if (FX.prevBiome && FX.prevBiome !== biomeName) {
      bumpLabel(bEl);
      FX.transition = Math.max(FX.transition, 0.85);
    }
    FX.prevBiome = biomeName;
    $('fps').textContent = fps.toFixed(0) + ' FPS';
    const boostEl = $('boost');
    if (SIM.boost > 0.55) boostEl.classList.add('on'); else boostEl.classList.remove('on');
    // v3 second pass: quiet journey state (start-up / driving / arriving / stopped)
    const dsEl = $('drivestate');
    if (dsEl) {
      const dsTx = tripStateText();
      if (dsEl.textContent !== dsTx) dsEl.textContent = dsTx;
      dsEl.classList.toggle('active', TRIP.phase !== 'driving');
      dsEl.classList.toggle('stopped', TRIP.phase === 'stopped');
    }
    // tappable arrival / restart button for touch devices (mirrors the G key)
    const tripBtn = $('tripbtn');
    if (tripBtn) {
      const canTrip = TRIP.phase === 'driving' || TRIP.phase === 'stopped';
      const btLabel = TRIP.phase === 'driving' ? '到着'
        : TRIP.phase === 'stopped' ? '再出発'
        : TRIP.phase === 'starting' ? (TRIP.intro ? '始動中' : '再始動中')
        : '減速中';
      if (tripBtn.textContent !== btLabel) tripBtn.textContent = btLabel;
      if (tripBtn.disabled !== !canTrip) tripBtn.disabled = !canTrip;
    }
  }

  // ---------------- input --------------------------------------------
  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      const el = document.documentElement;
      if (el.requestFullscreen) el.requestFullscreen().catch(function () {});
    } else if (document.exitFullscreen) {
      document.exitFullscreen().catch(function () {});
    }
  }

  function audioGesture() { if (audio) audio.unlock(); }
  window.addEventListener('pointerdown', audioGesture, true);
  window.addEventListener('touchstart', audioGesture, true);
  document.addEventListener('visibilitychange', function () {
    if (audio) audio.setHidden(document.hidden);
  });

  // camera cycling (C key + tap on touch screens); showTag flashes a small
  // "CAM 3 / 9 · DRIVER SEAT" caption for tap switches on phones / tablets.
  // A toggles auto mode: while on, the view advances to the next camera every
  // AUTO.period seconds of running time (pauses and manual switches restart
  // the interval).
  const AUTO = { on: false, t: 0, period: 20 };
  const camTag = $('camtag'), camTagN = $('camtag-n'), camTagTx = $('camtag-text');
  let camTagTimer = 0;
  function flashCamTag(head, text) {
    if (!camTag || !camTagN || !camTagTx) return;
    camTagN.textContent = head;
    camTagTx.textContent = text;
    camTag.classList.add('on');
    if (sndEl) sndEl.classList.add('gone');   // the sound hint shares the top-centre slot
    clearTimeout(camTagTimer);
    camTagTimer = setTimeout(function () { camTag.classList.remove('on'); }, 1500);
  }
  function showCamTag() {
    flashCamTag('CAM ' + (SIM.camMode + 1) + ' / ' + CAMS.length,
      CAMS[SIM.camMode].name.toUpperCase() + (AUTO.on ? '  ·  AUTO' : ''));
  }
  function setCameraAuto(on) {
    AUTO.on = !!on;
    AUTO.t = 0;
    flashCamTag('AUTO CAM', AUTO.on ? 'ON  ·  EVERY ' + AUTO.period + 'S' : 'OFF');
  }
  function cycleCamera(showTag, fromAuto) {
    SIM.camMode = (SIM.camMode + 1) % CAMS.length;
    cam.init = (SIM.camMode === 2);
    if (!fromAuto) AUTO.t = 0;   // manual change restarts the auto interval
    if (showTag) showCamTag();
    return SIM.camMode;
  }

  // touch screens: a single-finger tap on the view switches to the next camera.
  // A tap is one finger that touches and lifts within TAP_PX / TAP_MS with no
  // second finger; drags, swipes, pinches, long presses and canceled touches
  // are ignored, and mouse input is left untouched. Holding the finger still on
  // the canvas for LONG_MS instead toggles the HUD (same as the H key); that
  // gesture suppresses the camera-tap on release, and moving more than TAP_PX
  // cancels the long press before it fires.
  const TAP_PX = 16, TAP_MS = 650, LONG_MS = 600;
  let touchPtrs = 0, tapId = -1, tapX = 0, tapY = 0, tapT = 0, tapOk = false, tapLong = false;
  function tapDown(id, x, y, primary) {
    touchPtrs++;
    if (touchPtrs === 1 && primary) {
      tapId = id; tapX = x; tapY = y; tapT = performance.now(); tapOk = true; tapLong = false;
    } else {
      tapOk = false;   // second finger: pinch / multi-touch gesture, not a tap
      tapLong = false;
    }
  }
  function tapMove(id, x, y) {
    if (id !== tapId || !tapOk) return;
    if (Math.abs(x - tapX) > TAP_PX || Math.abs(y - tapY) > TAP_PX) tapOk = false;
  }
  function checkLongPress(now) {
    if (tapId === -1 || !tapOk || tapLong || touchPtrs !== 1) return;
    if (now - tapT < LONG_MS) return;
    tapLong = true;
    $('hud').classList.toggle('hide');
  }
  function tapUp(id, cancelled) {
    if (touchPtrs > 0) touchPtrs--;
    if (id === tapId) {
      const isTap = tapOk && !cancelled && !tapLong && touchPtrs === 0 &&
                    (performance.now() - tapT) <= TAP_MS;
      tapId = -1;
      tapLong = false;
      if (isTap && frameCount > 0) cycleCamera(true);
    }
    if (touchPtrs === 0) tapOk = false;
  }
  if (window.PointerEvent) {
    canvas.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse') return;
      tapDown(e.pointerId, e.clientX, e.clientY, e.isPrimary);
    });
    window.addEventListener('pointermove', function (e) {
      if (e.pointerType === 'mouse') return;
      tapMove(e.pointerId, e.clientX, e.clientY);
    });
    window.addEventListener('pointerup', function (e) {
      if (e.pointerType === 'mouse') return;
      tapUp(e.pointerId, false);
    });
    window.addEventListener('pointercancel', function (e) {
      if (e.pointerType === 'mouse') return;
      tapUp(e.pointerId, true);
    });
  } else {
    canvas.addEventListener('touchstart', function (e) {
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        tapDown(t.identifier, t.clientX, t.clientY, i === 0);
      }
    }, { passive: true });
    canvas.addEventListener('touchmove', function (e) {
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        tapMove(t.identifier, t.clientX, t.clientY);
      }
    }, { passive: true });
    function touchEnd(e, cancelled) {
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        tapUp(t.identifier, cancelled);
      }
    }
    canvas.addEventListener('touchend', function (e) { touchEnd(e, false); }, { passive: true });
    canvas.addEventListener('touchcancel', function (e) { touchEnd(e, true); }, { passive: true });
  }

  // touch screens: the small HUD button mirrors G (arrive while driving /
  // restart while stopped). Keep its touch/pointer events from reaching the
  // camera-tap handlers on the canvas behind it.
  const tripBtnEl = $('tripbtn');
  if (tripBtnEl) {
    tripBtnEl.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (audio) audio.unlock();
      toggleArrivalKey();
    });
    tripBtnEl.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    tripBtnEl.addEventListener('touchstart', function (e) { e.stopPropagation(); }, { passive: true });
  }

  window.addEventListener('keydown', function (e) {
    if (audio) audio.unlock();
    if (e.repeat) return;
    // the opening departure sequence is skipped by the first key press
    if (TRIP.intro && TRIP.phase === 'starting') {
      skipIntro();
      return;
    }
    switch (e.code) {
      case 'KeyF': toggleFullscreen(); break;
      case 'KeyH': $('hud').classList.toggle('hide'); break;
      case 'KeyB': SIM.bloom = !SIM.bloom; break;
      case 'KeyC': cycleCamera(false); break;
      case 'KeyA': setCameraAuto(!AUTO.on); break;
      case 'KeyP': SIM.paused = !SIM.paused; break;
      case 'KeyT': SIM.dayT = (SIM.dayT + 0.10) % 1; break;
      case 'KeyW': cycleWeather(); break;
      case 'KeyV': startRecording(); break;
      case 'KeyM': if (audio) audio.setEnabled(!audio.enabled); break;
      case 'KeyN': PASS.sayEnabled = !PASS.sayEnabled; if (!PASS.sayEnabled) hideBubble(); break;
      case 'KeyG': toggleArrivalKey(); break;
      default: break;
    }
  });

  // ---------------- recording (V) ------------------------------------
  let recording = false;
  function startRecording() {
    if (recording) return;
    if (!(window.MediaRecorder && canvas.captureStream)) {
      console.warn('[rec] MediaRecorder is not available in this browser');
      return;
    }
    const SECONDS = 60;
    const recUI = $('rec'), recLabel = $('rec-label'), hud = $('hud');
    forcedDpr = 1; resize();
    const stream = canvas.captureStream(60);
    // mix the live procedural soundscape into the recording when available
    let recTrack = null;
    if (audio) {
      try { recTrack = audio.getRecordTrack(); } catch (err) { recTrack = null; }
    }
    if (recTrack) {
      try { stream.addTrack(recTrack); } catch (err) { recTrack = null; }
    }
    const types = recTrack
      ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    let mime = '';
    for (let i = 0; i < types.length; i++) {
      if (MediaRecorder.isTypeSupported(types[i])) { mime = types[i]; break; }
    }
    let rec;
    const chunksOut = [];
    try {
      const opts = { mimeType: mime, videoBitsPerSecond: 20000000 };
      if (recTrack) opts.audioBitsPerSecond = 160000;
      rec = new MediaRecorder(stream, opts);
    } catch (err) {
      console.warn('[rec] could not start recorder', err);
      stream.getVideoTracks().forEach(function (t) { t.stop(); });
      forcedDpr = 0; resize(); return;
    }
    recording = true;
    rec.ondataavailable = function (e) { if (e.data && e.data.size) chunksOut.push(e.data); };
    rec.onstop = function () {
      stream.getVideoTracks().forEach(function (t) { t.stop(); });
      const blob = new Blob(chunksOut, { type: 'video/webm' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'procedural-drive-' + canvas.width + 'x' + canvas.height + '.webm';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 8000);
      recUI.classList.remove('on');
      hud.classList.remove('hide');
      forcedDpr = 0; resize();
      recording = false;
    };
    hud.classList.add('hide');
    recUI.classList.add('on');
    const t0 = performance.now();
    recLabel.textContent = 'REC 0%';
    const timer = setInterval(function () {
      const p = Math.min(1, (performance.now() - t0) / (SECONDS * 1000));
      recLabel.textContent = 'REC ' + Math.round(p * 100) + '%  ' + SECONDS + 's  ' +
                             canvas.width + 'x' + canvas.height;
      if (p >= 1) {
        clearInterval(timer);
        if (rec.state !== 'inactive') rec.stop();
      }
    }, 150);
    rec.start(250);
  }

  // ---------------- debug / automation hooks -------------------------
  window.DriveDemo = {
    sim: SIM, cam: cam, CAMS: CAMS,
    setDay: function (v) { SIM.dayT = ((v % 1) + 1) % 1; },
    setCam: function (i) { SIM.camMode = i % CAMS.length; cam.init = (SIM.camMode === 2); AUTO.t = 0; },
    setCameraAuto: function (on) { AUTO.on = !!on; AUTO.t = 0; },
    cameraAutoInfo: function () {
      return {
        on: AUTO.on, period: AUTO.period, elapsed: +AUTO.t.toFixed(2),
        remaining: AUTO.on ? +Math.max(0, AUTO.period - AUTO.t).toFixed(2) : 0
      };
    },
    teleport: function (s) {
      SIM.s = s; cam.init = false; RELAY.on = false; traffic.length = 0; nextTrafficS = s + 70;
      SIM.laneT = laneOffset(s);
      PASS.resync = true; PASS.inCity = false; PASS.forkSeenJ = -1;
      wxSyncToS(s);
      ensureChunks(true);
    },
    setSpeed: function (v) { SIM.speed = v; },
    setPaused: function (b) { SIM.paused = !!b; },
    spawnTraffic: function (dist, speed) { return spawnTraffic(SIM.s + (dist === undefined ? 110 : dist), speed); },
    traffic: traffic,
    audio: audio,
    audioInfo: function () { return audio ? audio.levels() : null; },
    setSound: function (on) { if (audio) audio.setEnabled(!!on); },
    setPassenger: function (on) {
      PASS.enabled = !!on;
      PASS.resync = true;
      if (!PASS.enabled) hideBubble();
    },
    passengerInfo: function () {
      return {
        enabled: PASS.enabled,
        bob: +PASS.bob.toFixed(4),
        headYaw: +PASS.headYaw.toFixed(3), headYawDeg: +(PASS.headYaw * 180 / Math.PI).toFixed(1),
        headNod: +PASS.headNod.toFixed(3), headTilt: +PASS.headTilt.toFixed(3),
        glancing: PASS.glancing, glanceAmount: +PASS.glanceAmt.toFixed(3),
        blink: PASS.blink, eyeScale: +PASS.eyeScale.toFixed(3),
        tailL: { x: +PASS.tailL.x.toFixed(3), z: +PASS.tailL.z.toFixed(3) },
        tailR: { x: +PASS.tailR.x.toFixed(3), z: +PASS.tailR.z.toFixed(3) },
        inTunnel: PASS.tunnelIn, tunnelMode: PASS.tunnelMode,
        inBridge: PASS.bridgeIn, bridgeTime: +PASS.bridgeT.toFixed(2),
        speech: {
          enabled: PASS.sayEnabled, visible: PASS.bubbleOn, text: PASS.bubbleText,
          remaining: PASS.bubbleOn ? +Math.max(0, PASS.bubbleDur - PASS.bubbleT).toFixed(2) : 0,
          category: PASS.bubbleCat,
          typing: PASS.typing, typed: PASS.typed
        }
      };
    },
    driverInfo: function () {
      return {
        bob: +DRIVE.bob.toFixed(4),
        headYaw: +DRIVE.headYaw.toFixed(3), headYawDeg: +(DRIVE.headYaw * 180 / Math.PI).toFixed(1),
        headNod: +DRIVE.headNod.toFixed(3), headTilt: +DRIVE.headTilt.toFixed(3),
        torsoRoll: +DRIVE.torsoRoll.toFixed(3), torsoYaw: +DRIVE.torsoYaw.toFixed(3),
        tuftPitch: +DRIVE.tuftPitch.toFixed(3), tuftRoll: +DRIVE.tuftRoll.toFixed(3),
        blink: DRIVE.blink, eyeScale: +DRIVE.eyeScale.toFixed(3)
      };
    },
    env: function () { return lastEnv; },
    weatherInfo: function () { return weatherInfo(); },
    setWeather: function (type, instant) { return setWeather(type, instant !== false); },
    cycleWeather: function (instant) { return cycleWeather(instant !== false); },
    strikeLightning: function (strength, silent) { strikeLightning(strength, silent === undefined ? false : !!silent); },
    forks: Forks,
    cities: Cities,
    forkInfo: function () {
      if (!Forks) return null;
      const cur = Forks.at(SIM.s);
      const nf = Forks.next((cur ? cur.s1 : SIM.s) + 0.5);
      return {
        s: +SIM.s.toFixed(2), laneT: +SIM.laneT.toFixed(2), offset: +Forks.offset(SIM.s).toFixed(2),
        inFork: !!cur,
        current: cur ? { j: cur.j, s0: cur.s0, s1: cur.s1, len: cur.len,
                         extLen: cur.extLen, sExt: cur.sExt,
                         side: Forks.sideFor(SIM.s), offset: +Forks.offset(SIM.s).toFixed(2),
                         chosen: +Forks.chosenAt(cur, SIM.s).toFixed(2),
                         other: +Forks.otherAt(cur, SIM.s).toFixed(2),
                         otherY: +Forks.otherY(cur, SIM.s).toFixed(2) } : null,
        next: nf ? { j: nf.j, s0: nf.s0, s1: nf.s1, sExt: nf.sExt, dist: +(nf.s0 - SIM.s).toFixed(1),
                     side: Forks.sideFor(nf.s0), A: +nf.A.toFixed(1) } : null
      };
    },
    relayInfo: function () {
      return {
        on: RELAY.on, cuts: RELAY.cuts, s: +RELAY.s.toFixed(2), t: +RELAY.t.toFixed(2),
        ahead: +(RELAY.s - SIM.s).toFixed(2), side: RELAY.side, tier: RELAY.tierName,
        height: +RELAY.height.toFixed(2), groundY: +RELAY.groundY.toFixed(2),
        pos: [+RELAY.pos.x.toFixed(2), +RELAY.pos.y.toFixed(2), +RELAY.pos.z.toFixed(2)],
        holding: RELAY.on && SIM.s > RELAY.s, fov: +cam.fov.toFixed(1)
      };
    },
    cityInfo: function () {
      if (!Cities) return null;
      const cur = Cities.at(SIM.s);
      const nx = Cities.next((cur ? cur.s1 : SIM.s) + 0.5);
      return {
        s: +SIM.s.toFixed(2), inCity: !!cur,
        current: cur ? { k: cur.k, s0: cur.s0, s1: cur.s1, len: cur.len,
                         buildings: Cities.buildings(cur).length } : null,
        next: nx ? { k: nx.k, s0: nx.s0, s1: nx.s1, dist: +(nx.s0 - SIM.s).toFixed(1),
                     buildings: Cities.buildings(nx).length } : null
      };
    },
    info: function () {
      let tris = 0;
      chunks.forEach(function (c) { tris += DD.TerrainSys.GRID_IDX.length / 3; });
      return { chunks: chunks.size, terrainTris: tris, fps: fps, hdr: renderer.hdr, weather: WX.target };
    },
    // v3 second pass: departure / arrival sequence hooks
    driveInfo: function () {
      return {
        phase: TRIP.phase, t: +TRIP.t.toFixed(2), engineOn: TRIP.engineOn,
        intro: TRIP.intro, cue: TRIP.cue, speed: +SIM.speed.toFixed(2),
        accel: +SIM.accel.toFixed(2), boost: +SIM.boost.toFixed(2),
        state: tripStateText(), startDone: PASS.startDone
      };
    },
    arrivalKey: function () { return toggleArrivalKey(); },
    skipIntro: function () { return skipIntro(); },
    trip: TRIP,
    seq: SEQ
  };

  // ---------------- main loop ----------------------------------------
  let lastT = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (!lastT) lastT = now;
    let dt = (now - lastT) / 1000;
    lastT = now;
    if (dt > 0.1) dt = 0.1;   // tab-switch safety
    if (dt <= 0) dt = 1 / 60;
    update(dt);
  }
  ensureChunks(true);
  // create the audio graph before the first update so the starter motor
  // one-shot can be scheduled from frame one (still subject to autoplay)
  if (audio) audio.start();
  requestAnimationFrame(frame);
})();
