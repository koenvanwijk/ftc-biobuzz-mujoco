import { publicUrl } from './publicUrl.js';
import { RobotAudio } from './audio/RobotAudio.js';
import { RobotImpacts } from './audio/RobotImpacts.js';
import { initScorePanel } from './ui/scorePanel.js';
import { loadBiobuzzSim, BiobuzzViewer, InputHandler } from './worlds/biobuzz/index.js';
import { BiobuzzHardwareAdapter } from './mujoco/BiobuzzHardwareAdapter.js';
import { OpModeRunner } from './execution/OpModeRunner.js';
import { BlocksBridge } from './editor/blocksBridge.js';
import { seedBlkProject } from './editor/seedProject.js';
import { installEditorHelpers, focusEditor } from './editor/editorFocus.js';
import {
  DEFAULT_DEBOUNCE_MS,
  createAutoRefreshController,
  installAutoRefresh,
  isBlocklyBusy,
  isCodePanelShowing,
  setGeneratedCodeText,
} from './editor/autoRefreshCode.js';
import { createRuntime } from './ftc-runtime/createRuntime.js';
import { initSplitLayout } from './ui/splitLayout.js';
import { initHelpPanel } from './help/helpPanel.js';
import { FIELD_SIZE_M, RoutePlot } from './ui/routePlot.js';
import { initStackSplitters } from './ui/stackSplitters.js';
import { initMobileControls } from './ui/mobileControls.js';
import { parseFieldElements } from './ui/fieldElements.js';
import { snapAxisAligned, waypointSegments, routeToBlocksXml, REQUIRED_HELPERS } from './ui/routeWaypoints.js';
import { resolveCameraConfig, cameraFov, normalizeResolution, applyCameraMount } from './mujoco/robotCamera.js';
import {
  initCameraFovSelect,
  loadStoredDfov,
  describeFov,
  loadStoredActiveCamera,
  initActiveCameraToggle,
} from './ui/cameraFovSelect.js';

const $ = (id) => document.getElementById(id);
const log = (msg) => {
  const el = $('logOut');
  const ts = new Date().toLocaleTimeString('nl-NL');
  el.textContent = `[${ts}] ${msg}\n` + el.textContent.slice(0, 4000);
};

let simConfig;
let mujocoBundle;
let adapter;
let robotAudio;
let robotImpacts;
let viewer;
let runtime;
let runner;
let bridge;
let autoRefresh;
let latestCommands = {};
let anim = 0;
let physicsAccumulator = 0;
let teleopInput = null;
let mobileControls = null;
let opModeKeys = Object.create(null);
let scorePanel = null; // BIOBUZZ-score (TU03 §10.5), zie ui/scorePanel.js
let lastScore = null;
let lastScoreT = 0;
let opModeOwns = false; // true from INIT through RUN until DONE/ERROR/Idle after STOP

// ——— Robotcamera (Logitech Brio 4K) ———
let cameraCfg = resolveCameraConfig(null);
let cameraDfov = cameraCfg.defaultDfovDeg;
/** Resolutie uit VisionPortal.Builder.setCameraResolution (null = config, 640×480). */
let opModeCameraRes = null;

/** Montage (positie/kanteling uit simulation.json). Camera is altijd liggend. */
function applyCameraPose() {
  if (!mujocoBundle || !cameraCfg.mount) return;
  applyCameraMount(mujocoBundle.mujoco, mujocoBundle.model, mujocoBundle.data, cameraCfg.mount);
  // Achtercamera (Webcam 2, naar de vloer): eigen montage, altijd liggend.
  if (cameraCfg.rearMount) {
    applyCameraMount(mujocoBundle.mujoco, mujocoBundle.model, mujocoBundle.data, cameraCfg.rearMount, 'robot_rear_cam');
  }
}

/** Actieve (getoonde) robotcamera: 'front' (Webcam 1, tags) of 'rear' (Webcam 2, vloer). */
let activeCamera = 'front';
let activeCameraToggle = null;
function setActiveCamera(id, { quiet = false } = {}) {
  const shown = viewer?.setActiveCamera?.(id) ?? id;
  activeCamera = activeCameraToggle?.setValue?.(shown) ?? shown;
  adapter?.setActiveCamera?.(activeCamera);
  if (!quiet) log(`Actieve camera: ${activeCamera === 'rear' ? 'achter (Webcam 2, vloer)' : 'voor (Webcam 1, tags)'}`);
  return activeCamera;
}

function applyCameraFov() {
  const fov = cameraFov(cameraCfg, { dfovDeg: cameraDfov, ...(opModeCameraRes || {}) });
  adapter?.setCameraFov?.(fov);
  viewer?.setCameraFov?.(fov);
  // Achtercamera: zelfde preset en resolutie, liggend.
  const rearFov = cameraFov(cameraCfg, { dfovDeg: cameraDfov, ...(opModeCameraRes || {}), rollDeg: 0 });
  adapter?.setRearCameraFov?.(rearFov);
  viewer?.setRearCameraFov?.(rearFov);
  const info = $('camFovInfo');
  if (info) {
    info.textContent = `${Math.round(fov.hfovDeg)}° × ${Math.round(fov.vfovDeg)}° · ${fov.width}×${fov.height}`;
    info.title = describeFov(fov);
  }
  const sel = $('camFovSelect');
  if (sel) sel.title = `${fov.model}: ${describeFov(fov)}`;
  return fov;
}

/**
 * OpMode-resolutie (pseudo-command `__camera` uit setCameraResolution) volgen, alleen
 * zolang de OpMode de robot bezit. Blijft staan na STOP; INIT en Reset sim zetten terug.
 */
function syncCameraResolution(cmds) {
  const cam = cmds && cmds.__camera;
  const res = cam && cam.type === 'cameraResolution' ? normalizeResolution(cam.width, cam.height) : null;
  if (!res) return;
  if (opModeCameraRes && opModeCameraRes.width === res.width && opModeCameraRes.height === res.height) return;
  opModeCameraRes = res;
  const fov = applyCameraFov();
  log(`Camera-resolutie ${res.width}×${res.height} → zichtveld ${describeFov(fov)}`);
}

/**
 * Actieve camera van de OpMode volgen (pseudo-command `__activeCamera`): in de sim is er net als op
 * de robot maar één camera actief (switchable camera / het portal dat streamt). Voor/Achter volgt mee.
 */
let lastOpModeCamera = null;
function syncActiveCamera(cmds) {
  const c = cmds && cmds.__activeCamera;
  const name = c && c.type === 'activeCamera' ? c.camera : null;
  if (!name || name === lastOpModeCamera) return;
  lastOpModeCamera = name;
  setActiveCamera(name);
}

function resetCameraResolution() {
  if (!opModeCameraRes) return;
  opModeCameraRes = null;
  applyCameraFov();
}

// ——— Blok-debugger ———
let debugMode = false; // toolbar-toggle (alleen te wisselen buiten een OpMode-sessie)
let debugSession = false; // huidige OpMode draait met debug-JS
/** 'off' | 'running' | 'pauseRequested' | 'paused' */
let debugState = 'off';
let simPaused = false; // fysica + simtijd bevroren zolang de debugger pauzeert
const breakpointIds = new Set();
let lastPhase = 'Idle';
let lastLabel = '';
let pausedText = '';
let pauseSeq = 0;
/** Laatste variabelen-lijst van de worker (bij pauze) + wat de blokken aanraken. */
let lastVars = [];
let lastTouched = null;
let lastDepth = null;

/** @type {{ applyPreset: (name: string) => void, destroy: () => void } | null} */
let splitLayoutApi = null;

function initAppSplitLayout() {
  const mainEl = document.getElementById('mainSplit') || document.querySelector('main.main');
  if (!mainEl || splitLayoutApi) return;
  splitLayoutApi = initSplitLayout({
    mainEl,
    panels: {
      editor: mainEl.querySelector('.editor-panel'),
      sim: mainEl.querySelector('.sim-panel'),
      code: mainEl.querySelector('.side-panel'),
    },
    splitters: [
      document.getElementById('splitter0'),
      document.getElementById('splitter1'),
    ].filter(Boolean),
    onLayoutChange: () => {
      try {
        viewer?.resize?.();
      } catch {
        /* viewer may not be ready yet */
      }
      autoRefresh?.notifyMaybeReady();
    },
  });
}

/** jsId → defaultDirection for every motor in simulation.json (drive + soft motors). */
function collectDefaultDirections(cfg) {
  const out = {};
  for (const e of [cfg.drive?.left, cfg.drive?.right, ...Object.values(cfg.motors || {})]) {
    if (e?.jsId && e.defaultDirection) out[e.jsId] = e.defaultDirection;
  }
  return out;
}

const START_POSE_STORAGE_KEY = 'ftc-biobuzz.startPose';

function loadStartPose() {
  try {
    const pose = JSON.parse(localStorage.getItem(START_POSE_STORAGE_KEY));
    if (pose && [pose.x, pose.y, pose.yaw].every(Number.isFinite)
      && Math.abs(pose.x) <= FIELD_SIZE_M / 2 && Math.abs(pose.y) <= FIELD_SIZE_M / 2) {
      return pose;
    }
  } catch {
    // Opslag kan geblokkeerd zijn of ongeldige JSON bevatten.
  }
  return null;
}

function saveStartPose(pose) {
  try {
    localStorage.setItem(START_POSE_STORAGE_KEY, JSON.stringify(pose));
  } catch {
    // De gekozen pose blijft beschikbaar zolang deze pagina open staat.
  }
}

async function boot() {
  initAppSplitLayout();
  initHelpPanel(); // werkt onafhankelijk van MuJoCo-laden

  const configUrl = publicUrl('robots/BIOBUZZ/simulation.json');

  simConfig = await (await fetch(configUrl)).json();
  runtime = createRuntime(simConfig, {
    onTelemetry: (t) => {
      $('telemetryOut').textContent = mergeTelemetry(t);
    },
  });

  $('runStatus').textContent = 'MuJoCo laden…';
  $('brandSub').textContent = 'BIOBUZZ field + soft mechanisms';

  mujocoBundle = await loadBiobuzzSim((s) => {
    $('runStatus').textContent = s;
  });
  cameraCfg = resolveCameraConfig(simConfig.webcam?.camera);
  // Camerapositie/-kanteling uit simulation.json (webcam.camera.mount); altijd liggend.
  applyCameraPose();
  adapter = new BiobuzzHardwareAdapter(
    mujocoBundle.mujoco,
    mujocoBundle.model,
    mujocoBundle.data,
    simConfig,
  );
  adapter.startPose = loadStartPose();
  if (adapter.startPose) adapter.resetPose();
  robotImpacts = new RobotImpacts(mujocoBundle.mujoco, mujocoBundle.model);
  robotAudio = new RobotAudio(
    Object.fromEntries(['flywheel', 'intake', 'drive', 'collision'].map((name) => [name, publicUrl(`audio/${name}.m4a`)])),
    { onError: (error) => {
      $('btnSound').textContent = 'Geluid opnieuw proberen';
      $('btnSound').setAttribute('aria-pressed', 'false');
      log(`Geluid niet beschikbaar: ${error.message}`);
    } },
  );
  $('btnSound').onclick = () => {
    const enabled = !robotAudio.enabled;
    $('btnSound').textContent = enabled ? 'Geluid uitzetten' : 'Geluid aanzetten';
    $('btnSound').setAttribute('aria-pressed', String(enabled));
    void robotAudio.setEnabled(enabled);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) robotAudio.stopAll();
  });
  window.addEventListener('pagehide', () => robotAudio.stopAll());
  viewer = new BiobuzzViewer(
    $('simCanvas'),
    mujocoBundle.mujoco,
    mujocoBundle.model,
    mujocoBundle.data,
  );
  await viewer.init();
  cameraDfov = loadStoredDfov(cameraCfg);
  initCameraFovSelect($('camFovSelect'), cameraCfg, {
    value: cameraDfov,
    onChange: (d) => {
      cameraDfov = d;
      const fov = applyCameraFov();
      updateBiobuzzHud();
      log(`Camera-zichtveld: ${describeFov(fov)}`);
    },
  });
  applyCameraFov();
  activeCameraToggle = initActiveCameraToggle($('camActiveToggle'), {
    value: loadStoredActiveCamera(),
    statusEl: $('camActiveInfo'),
    onChange: (id) => setActiveCamera(id),
  });
  setActiveCamera(activeCameraToggle.value(), { quiet: true });
  teleopInput = new InputHandler();
  $('biobuzzHud').hidden = false;
  scorePanel = initScorePanel({
    panel: $('scorePanel'),
    toggle: $('scoreToggle'),
    rows: $('scoreRows'),
    note: $('scoreNote'),
    sumRed: $('scoreSumRed'),
    sumBlue: $('scoreSumBlue'),
    hud: $('biobuzzHud'),
  });
  scorePanel.show();
  mobileControls = initMobileControls({
    root: document.querySelector('.sim-panel'),
    toggleBtn: $('btnTouchControls'),
  });

  runner = new OpModeRunner({
    onDebugState: (msg) => onDebugState(msg),
    onStatus: (phase, label) => {
      lastPhase = phase;
      lastLabel = label || '';
      renderRunStatus();
      updateButtons(phase);
      // OpMode owns actuators only while INIT / WAIT_FOR_START / RUN.
      // STOP / DONE / ERROR / Idle → idle BIOBUZZ teleop may drive.
      const base = String(phase || '').split(' ')[0];
      const nextOwns = base === 'INIT' || base === 'WAIT_FOR_START' || base === 'RUN';
      if (opModeOwns && !nextOwns) clearGamepadOverrides();
      opModeOwns = nextOwns;
    },
    onCommands: (cmds) => {
      latestCommands = cmds;
      if (opModeOwns) {
        syncCameraResolution(cmds);
        syncActiveCamera(cmds);
        adapter.applyCommands(cmds);
      }
    },
    onTelemetryUpdate: (text) => {
      $('telemetryOut').textContent = mergeTelemetry(text);
    },
    onTelemetryClear: () => {
      $('telemetryOut').textContent = adapter.mechanismTelemetryText?.() || '';
    },
    onError: (message, label) => {
      log(`FOUT${label ? ` @ ${label}` : ''}: ${message}`);
      // Bij een fout in debug-modus blijft de laatste blok-highlight staan (toont waar het misging).
      endDebugSession({ keepHighlight: true });
      $('runStatus').textContent = 'ERROR';
      adapter.zeroAll();
      robotAudio?.stopAll();
      opModeOwns = false;
      clearGamepadOverrides();
      updateButtons('ERROR');
    },
    onDone: (reason) => {
      log(`OpMode klaar (${reason})`);
      endDebugSession();
      opModeOwns = false;
      clearGamepadOverrides();
      adapter.zeroAll();
      robotAudio?.stopAll();
      updateButtons('DONE');
    },
  });

  bridge = new BlocksBridge($('blocksFrame'));
  // Install alleen na bewuste navigatie (openProjects / openEditorWithProject).
  // Een losse load-handler race't met navigatie en injecteert soms in het oude document.
  // Lichte focus/klembord/toets-helpers (geen bridge-ping): per document idempotent, dus een load-handler is veilig.
  const blocksFrame = $('blocksFrame');
  const installHelpers = () => installEditorHelpers(blocksFrame.contentWindow);
  blocksFrame.addEventListener('load', installHelpers);
  installHelpers();

  // JS-paneel automatisch bijwerken na blokwijzigingen (debounce, niet tijdens sleep/typen).
  // Alleen de weergave; een lopende of debug-run blijft de code gebruiken die bij INIT is vastgelegd.
  autoRefresh = createAutoRefreshController({
    debounceMs: DEFAULT_DEBOUNCE_MS,
    isBusy: () => isBlocklyBusy(blocksFrame.contentWindow),
    isPanelVisible: () => isCodePanelShowing(document),
    refresh: () => refreshDisplayedCode(),
  });
  const hookAutoRefresh = () => installAutoRefresh(blocksFrame.contentWindow, autoRefresh);
  blocksFrame.addEventListener('load', hookAutoRefresh);
  hookAutoRefresh();
  // Na INIT/START/STOP de focus terug naar de editor: Ctrl+C/V/Z werken direct; gamepad-toetsen
  // worden vanuit de iframe doorgestuurd naar deze pagina (zie editorFocus.js).
  for (const id of ['btnInit', 'btnStart', 'btnStop']) {
    $(id).addEventListener('click', () => focusEditor(blocksFrame));
  }

  // Read-only hook voor smoke tests / handmatig debuggen in de console.
  window.__ftcSim = {
    get clockSec() { return runtime.clock.timeSec; },
    get simPaused() { return simPaused; },
    get debugState() { return debugState; },
    get debugVars() { return lastVars; },
    get debugDepth() { return lastDepth; },
    /** Huidig camerazichtveld (preset + resolutie) zoals AprilTag- en POLLEN-detectie het gebruiken. */
    get cameraFov() { return adapter?.cameraFov ? { ...adapter.cameraFov } : null; },
    /** Zichtveld van het PiP-beeld. */
    get pipFov() { return viewer?.cameraFov ? { ...viewer.cameraFov } : null; },
    /**
     * Alleen voor smoke tests: zet de robot stil op (x, y) m met kijkrichting yawDeg.
     * @returns {boolean}
     */
    placeRobot(x, y, yawDeg = 0) {
      const { mujoco, model, data } = mujocoBundle || {};
      const id = mujoco ? mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT.value, 'robot_free') : -1;
      if (id < 0) return false;
      const qa = model.jnt_qposadr[id];
      const va = model.jnt_dofadr[id];
      const h = ((Number(yawDeg) || 0) * Math.PI) / 360;
      data.qpos.set([Number(x) || 0, Number(y) || 0, data.qpos[qa + 2], Math.cos(h), 0, 0, Math.sin(h)], qa);
      for (let i = 0; i < 6; i++) data.qvel[va + i] = 0;
      mujoco.mj_forward(model, data);
      return true;
    },
    /**
     * BIOBUZZ-score per alliantie (TU03 §10.5, Table 10-2/10-3) uit de huidige veldtoestand; read-only kopie.
     * Zonder wedstrijdklok: LEAVE/PARK/SWARM indicatief (zie Help → Panelen).
     */
    score() {
      return adapter?.getScore ? JSON.parse(JSON.stringify(adapter.getScore())) : null;
    },
    /** Aantal elementen dat de robot nu controleert (G407, max 4). */
    get controlled() { return adapter?.mech ? adapter.mech.controlledCount : null; },
    /**
     * Alleen voor smoke tests: zet een vrij element (bv. 'pollen_00', 'nectar_red_0') stil op (x, y, z) m.
     * @returns {boolean}
     */
    placeElement(bodyName, x, y, z) {
      const { mujoco, model, data } = mujocoBundle || {};
      if (!mujoco) return false;
      const bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY.value, String(bodyName));
      const jnt = bid >= 0 ? model.body_jntadr[bid] : -1;
      if (jnt < 0) return false;
      const qa = model.jnt_qposadr[jnt];
      const va = model.jnt_dofadr[jnt];
      data.qpos.set([Number(x) || 0, Number(y) || 0, Number(z) || 0, 1, 0, 0, 0], qa);
      for (let i = 0; i < 6; i++) data.qvel[va + i] = 0;
      mujoco.mj_forward(model, data);
      return true;
    },
    /** Alleen voor smoke tests: huidige robotpose (x, y m; yawDeg tegen de klok in vanaf +X) + camerapositie. */
    robotPose() {
      const { mujoco, model, data } = mujocoBundle || {};
      const id = mujoco ? mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT.value, 'robot_free') : -1;
      if (id < 0) return null;
      const qa = model.jnt_qposadr[id];
      const [x, y, , w, qx, qy, qz] = data.qpos.slice(qa, qa + 7);
      const yawDeg = (Math.atan2(2 * (w * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz)) * 180) / Math.PI;
      const cid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE.value, 'robot_up_cam');
      const cam = cid >= 0 ? { x: data.site_xpos[cid * 3], y: data.site_xpos[cid * 3 + 1] } : null;
      return { x, y, yawDeg, cam };
    },
    /** Alleen voor smoke tests: posities (x, y, z m) van alle bodies waarvan de naam met `prefix` begint. */
    bodyPositions(prefix = 'pollen_') {
      const { mujoco, model, data } = mujocoBundle || {};
      if (!mujoco) return {};
      const out = {};
      for (let b = 0; b < model.nbody; b++) {
        const name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY.value, b);
        if (name && name.startsWith(prefix)) out[name] = [0, 1, 2].map((i) => +data.xpos[b * 3 + i].toFixed(3));
      }
      return out;
    },
    /** Alleen voor smoke tests: AprilTag-detecties (JSON) uit de laatste sensor-uitlezing. */
    aprilTags() {
      const s = adapter?.readSensors?.();
      return s?.aprilTagDetections?.json ?? '[]';
    },
    /** Alleen voor smoke tests: actieve robotcamera lezen / zetten ('front' | 'rear'). */
    activeCamera(id) {
      return id ? setActiveCamera(id, { quiet: true }) : activeCamera;
    },
    /** Aantal AprilTag-detecties en POLLEN-blobs in de laatste sensor-uitlezing. */
    visionCounts() {
      const s = adapter?.readSensors?.();
      return s ? { april: s.aprilTagDetections?.count ?? null, pollen: s.colorBlobDetections?.count ?? null,
        blobs: s.colorBlobDetections?.json ?? '[]', width: s.colorBlobDetections?.width, height: s.colorBlobDetections?.height } : null;
    },
  };

  wireUi();
  wireGamepadFallback();
  startLoop();
  $('runStatus').textContent = 'Idle';
  log('BIOBUZZ gereed — idle teleop actief; INIT/START voor Blocks OpMode.');
  updateBiobuzzHud();
}

function mergeTelemetry(opModeText) {
  if (!adapter?.mechanismTelemetryText) return opModeText || '';
  const mech = adapter.mechanismTelemetryText();
  if (!opModeText) return mech;
  return `${opModeText}\n---\n${mech}`;
}

function updateBiobuzzHud(force = false) {
  if (!adapter?.getHud) return;
  const h = adapter.getHud();
  const ctl = $('hudControl');
  if (ctl) {
    ctl.textContent = `${h.controlled} / ${h.controlLimit}`;
    ctl.classList.toggle('is-full', h.controlled >= h.controlLimit);
  }
  $('hudHopper').textContent = String(h.hopper);
  $('hudNectar').textContent = String(h.nectar);
  // Score (TU03 §10.5) ±5×/s herberekenen voor het score-paneel linksboven in het simbeeld.
  const now = performance.now();
  if (adapter.getScore && (force || !lastScore || now - lastScoreT >= 200)) {
    lastScore = adapter.getScore();
    lastScoreT = now;
    scorePanel?.update(lastScore, { force: true });
  }
  $('hudIntake').textContent = h.intake;
  if ($('hudApril')) $('hudApril').textContent = String(h.aprilCount ?? 0);
  $('hudOwner').textContent = opModeOwns ? 'OpMode' : 'Teleop';
}

function updateButtons(phase) {
  const init = $('btnInit');
  const start = $('btnStart');
  const stop = $('btnStop');
  if (phase === 'WAIT_FOR_START' || phase === 'INIT') {
    start.disabled = false;
    stop.disabled = false;
    init.disabled = true;
  } else if (phase === 'RUN') {
    start.disabled = true;
    stop.disabled = false;
    init.disabled = true;
  } else {
    start.disabled = true;
    stop.disabled = true;
    init.disabled = false;
  }
  $('btnDebug').disabled = init.disabled;
  updateDebugButtons();
}

// ——— Debugger (UI) ———

/** Kort houden: de statusregel mag de toolbar nooit verschuiven (CSS knipt af met …; volledige tekst in `title`). */
function clipText(t, n) {
  t = String(t || '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function renderRunStatus() {
  const el = $('runStatus');
  let full;
  if (debugState === 'paused') {
    full = `${pausedText} · ${lastPhase}`;
    el.classList.add('is-paused');
    const vt = varsStatusText(lastVars, lastTouched);
    el.title = `${full}${vt ? `\n${vt}` : ''}\nSimulatie (fysica + simtijd) staat stil zolang de debugger gepauzeerd is`;
  } else {
    full = lastLabel ? `${lastPhase} · ${lastLabel}` : lastPhase;
    el.classList.remove('is-paused');
    el.title = full;
  }
  el.textContent = full;
}

function updateDebugButtons() {
  const active = debugSession && debugState !== 'off';
  $('btnDbgStep').disabled = !(active && debugState === 'paused');
  $('btnDbgStepOver').disabled = !(active && debugState === 'paused');
  $('btnDbgStepOut').disabled = !(active && debugState === 'paused' && (lastDepth ?? 0) > 1);
  $('btnDbgContinue').disabled = !(active && debugState === 'paused');
  $('btnDbgPause').disabled = !(active && debugState === 'running');
  $('btnDebug').classList.toggle('is-active', debugMode);
  $('btnDebug').setAttribute('aria-pressed', String(debugMode));
  $('dbgBpCount').textContent = `${breakpointIds.size} BP`;
}

function setSimPaused(paused) {
  simPaused = paused;
  if (paused) runtime?.clock?.pause();
  else runtime?.clock?.resume();
  physicsAccumulator = 0; // geen inhaalslag na hervatten
}

// ——— Variabelen-paneel ———

function findVar(vars, ref) {
  return vars.find((v) => v.name === ref.name) || vars.find((v) => v.name === ref.display);
}

/** Bepaal welke variabelen het vorige blok schreef (waarde ná uitvoeren) en welke het huidige blok leest. */
function touchedRefs(touched) {
  const written = touched?.prev?.writes || [];
  const read = touched?.cur?.reads || [];
  const willWrite = touched?.cur?.writes || [];
  return { written, read, willWrite };
}

function renderVars(vars, touched) {
  const box = $('debugVars');
  const list = $('debugVarsList');
  const { written, read } = touchedRefs(touched);
  const isW = (v) => written.some((r) => r.name === v.name || r.display === v.name);
  const isR = (v) => read.some((r) => r.name === v.name || r.display === v.name);
  list.textContent = '';
  if (!vars.length) {
    const e = document.createElement('span');
    e.className = 'muted';
    e.textContent = '(nog geen variabelen)';
    list.appendChild(e);
  }
  // Aangeraakte variabelen eerst, dan lokaal, dan globaal (volgorde binnen groep blijft behouden).
  const rank = (v) => (isW(v) ? 0 : isR(v) ? 1 : 2);
  [...vars].sort((a, b) => rank(a) - rank(b)).forEach((v) => {
    const el = document.createElement('div');
    el.className = 'dv' + (isW(v) ? ' is-touched' : isR(v) ? ' is-read' : '');
    el.dataset.name = v.name;
    el.title = `${v.scope}: ${v.name} = ${v.text}${isW(v) ? ' · net gezet door het vorige blok' : isR(v) ? ' · gelezen door dit blok' : ''}`;
    const sc = document.createElement('span');
    sc.className = 'dv-scope';
    sc.textContent = v.scope === 'lokaal' ? 'lok' : 'glob';
    el.append(sc, `${v.name} = ${v.text}`);
    list.appendChild(el);
  });
  box.classList.remove('is-stale');
}

/** 'naam = waarde' voor de statusregel: eerst wat het vorige blok zette, anders wat het huidige blok leest. */
function varsStatusText(vars, touched) {
  const { written, read } = touchedRefs(touched);
  const parts = [];
  for (const r of written) {
    const v = findVar(vars, r);
    if (v) parts.push(`${v.name} = ${v.text}`);
  }
  if (!parts.length) {
    for (const r of read) {
      const v = findVar(vars, r);
      if (v && !parts.includes(`${v.name} = ${v.text}`)) parts.push(`${v.name} = ${v.text}`);
    }
  }
  return parts.slice(0, 3).join(', ');
}

/** Snapshot voor de hover-tooltip in de editor (null = uit). Fouten negeren: editor kan net navigeren. */
function setHoverVars(vars) {
  try {
    bridge?.setDebugVars(vars).catch(() => {});
  } catch (_) {
    /* bridge niet beschikbaar */
  }
}

function hideVars() {
  setHoverVars(null);
  lastVars = [];
  lastTouched = null;
  lastDepth = null;
  // Paneel blijft staan zolang Debug aan is (gereserveerde ruimte → geen layout-sprong); alleen de inhoud verdwijnt.
  $('debugVarsList').textContent = '';
  const e = document.createElement('span');
  e.className = 'muted';
  e.textContent = '(waarden verschijnen bij een pauze)';
  $('debugVarsList').appendChild(e);
  $('debugVars').classList.remove('is-stale');
  $('debugVarsInfo').textContent = '';
}

async function highlightBlock(blockId, prevBlockId) {
  try {
    return await bridge.debugHighlight(blockId, prevBlockId);
  } catch (e) {
    log(`Debug-highlight mislukt: ${e.message}`);
    return { found: false };
  }
}

function onDebugState(msg) {
  const state = msg.state;
  if (!debugSession && state !== 'off') return;
  if (state === 'off') {
    endDebugSession();
    return;
  }
  debugState = state;
  if (state === 'paused') {
    setSimPaused(true);
    const seq = ++pauseSeq;
    pausedText = `Gepauzeerd bij blok…`;
    lastVars = Array.isArray(msg.vars) ? msg.vars : [];
    lastDepth = typeof msg.depth === 'number' ? msg.depth : null;
    lastTouched = null;
    renderVars(lastVars, null);
    setHoverVars(lastVars);
    updateDebugButtons();
    renderRunStatus();
    (async () => {
      const info = msg.blockId ? await highlightBlock(msg.blockId, msg.prevBlockId) : { found: false };
      if (seq !== pauseSeq || debugState !== 'paused') return; // inmiddels hervat/gestopt
      if (!msg.blockId) pausedText = 'Gepauzeerd (wacht op sleep/START)';
      else if (info.found) pausedText = `Gepauzeerd bij blok: ${clipText(info.text, 48)}`;
      else pausedText = `Gepauzeerd (blok ${msg.blockId} niet gevonden in editor)`;
      if (msg.reason === 'breakpoint' && info.found) pausedText = `Breakpoint bij blok: ${clipText(info.text, 48)}`;
      lastTouched = info.touched || null;
      renderVars(lastVars, lastTouched);
      $('debugVarsInfo').textContent =
        (lastDepth != null ? `(functie-diepte ${lastDepth})` : '') +
        (lastTouched?.prev?.writes?.length ? ' · geel = net gezet' : '') +
        (lastTouched?.cur?.reads?.length ? ' · blauw = gelezen door dit blok' : '');
      renderRunStatus();
    })();
  } else {
    pauseSeq++;
    setSimPaused(false);
    $('debugVars').classList.add('is-stale'); // waarden zijn verouderd zodra de OpMode weer draait
    setHoverVars(null);
    renderRunStatus();
    updateDebugButtons();
  }
}

function endDebugSession({ keepHighlight = false } = {}) {
  const wasActive = debugSession;
  debugSession = false;
  debugState = 'off';
  pauseSeq++;
  setSimPaused(false);
  if (wasActive && !keepHighlight) {
    bridge?.clearDebugMarks().catch(() => {});
  }
  if (!keepHighlight) hideVars();
  else $('debugVars').classList.add('is-stale');
  setHoverVars(null);
  renderRunStatus();
  updateDebugButtons();
}

function wireDebugUi() {
  const applyToggle = () => {
    // Geen hidden/display-wissel: rij + knoppen houden hun plek (alleen visibility) → geen layout-sprong.
    $('debugRow').classList.toggle('is-off', !debugMode);
    $('debugVars').classList.toggle('is-off', !debugMode);
    hideVars();
    updateDebugButtons();
  };
  $('btnDebug').onclick = () => {
    if ($('btnDebug').disabled) return;
    debugMode = !debugMode;
    applyToggle();
    log(debugMode ? 'Debug-modus aan — INIT pauzeert bij het eerste blok' : 'Debug-modus uit');
  };
  const stepCommand = (cmd) => {
    if (debugState !== 'paused') return;
    pauseSeq++;
    // 'stepping': sim blijft bevroren tot de worker het volgende blok meldt (of 'running' bij sleep/wacht).
    debugState = 'stepping';
    runner.debugCommand(cmd);
    bridge.clearDebugMarks().catch(() => {});
    setHoverVars(null);
    $('debugVars').classList.add('is-stale');
    renderRunStatus();
    updateDebugButtons();
  };
  // Variabelenrij hoveren → blokken die deze variabele gebruiken blauw omranden in de editor.
  const varList = $('debugVarsList');
  varList.addEventListener('mouseover', (ev) => {
    const row = ev.target.closest?.('.dv');
    if (!row || debugState !== 'paused') return;
    bridge.highlightVarBlocks(row.dataset.name).catch(() => {});
  });
  varList.addEventListener('mouseout', (ev) => {
    if (ev.target.closest?.('.dv')) bridge.highlightVarBlocks(null).catch(() => {});
  });
  $('btnDbgStep').onclick = () => stepCommand('step');
  $('btnDbgStepOver').onclick = () => stepCommand('stepOver');
  $('btnDbgStepOut').onclick = () => {
    if ((lastDepth ?? 0) > 1) stepCommand('stepOut');
  };
  $('btnDbgContinue').onclick = () => {
    if (debugState !== 'paused') return;
    pauseSeq++;
    runner.debugCommand('continue');
    bridge.clearDebugMarks().catch(() => {});
    setHoverVars(null);
    $('debugVars').classList.add('is-stale');
    debugState = 'running';
    setSimPaused(false);
    renderRunStatus();
    updateDebugButtons();
  };
  $('btnDbgPause').onclick = () => {
    if (debugState !== 'running') return;
    runner.debugCommand('pause');
  };
  $('btnDbgBreakpoint').onclick = async () => {
    try {
      const r = await bridge.toggleBreakpointOnSelection();
      if (!r.ok) {
        log(r.message);
        return;
      }
      if (r.on) breakpointIds.add(r.id);
      else breakpointIds.delete(r.id);
      runner.setBreakpoints([...breakpointIds]);
      log(`Breakpoint ${r.on ? 'gezet' : 'verwijderd'}: ${r.text}`);
      updateDebugButtons();
    } catch (e) {
      log(`Breakpoint: ${e.message}`);
    }
  };
  $('btnDbgClearBp').onclick = async () => {
    breakpointIds.clear();
    runner.setBreakpoints([]);
    try {
      await bridge.clearDebugMarks({ breakpoints: true });
    } catch (_) {
      /* editor niet beschikbaar */
    }
    updateDebugButtons();
    log('Alle breakpoints gewist');
  };
  applyToggle();
}

function resetSimulation() {
  runner.stop(() => { adapter.zeroAll(); robotAudio?.stopAll(); });
  endDebugSession();
  adapter.resetPose();
  robotImpacts?.reset();
  runtime.resetAll();
  latestCommands = {};
  resetCameraResolution();
  lastOpModeCamera = null;
  opModeOwns = false;
  clearGamepadOverrides();
  $('telemetryOut').textContent = '';
  routePlot?.reset();
  log('Sim gereset');
  updateButtons('Idle');
  $('runStatus').textContent = 'Idle';
  updateBiobuzzHud(true);
}

function wireUi() {
  wireDebugUi();
  $('btnLoadExample').onclick = async () => {
    const name = $('exampleSelect').value;
    if (!name) return;
    try {
      log(`Laden: ${name}…`);
      const text = await (await fetch(publicUrl(`examples/${name}`))).text();
      const projectName = name.replace(/\.blk$/, '');
      // Seed IndexedDB (vendor fetch) + open editor; blokken altijd via setBlk
      breakpointIds.clear(); // block-ids horen bij het vorige project
      updateDebugButtons();
      await bridge.openProjects();
      await seedBlkProject(projectName, text);
      await bridge.openEditorWithProject(projectName);
      await bridge.setBlk(text, projectName);
      const js = await bridge.getJavaScript();
      setGeneratedCodeText($('jsOut'), js);
      log(`Voorbeeld geladen: ${name}`);
      focusEditor($('blocksFrame'));
    } catch (e) {
      log(`Laden mislukt: ${e.message}`);
    }
  };

  $('btnRefreshCode').onclick = async () => {
    try {
      await autoRefresh.refreshNow();
      log('Code vernieuwd vanuit editor');
    } catch (e) {
      log(`Code vernieuwen: ${e.message}`);
    }
  };

  $('btnExportJava').onclick = async () => {
    try {
      const java = await bridge.getJava();
      downloadText(`${currentName()}.java`, java);
    } catch (e) {
      log(e.message);
    }
  };

  $('btnReset').onclick = resetSimulation;
  $('btnResetYaw').onclick = () => {
    runner.resetYaw();
    log('Yaw gereset');
  };

  $('btnInit').onclick = async () => {
    try {
      let code = $('jsOut').textContent;
      const useDebug = debugMode;
      if (useDebug) {
        // Instrumented JS (highlightBlock per statement-blok); weergave/export blijven ongewijzigd.
        await bridge.install();
        await bridge.waitUntilReady({ requireBlocks: true });
        code = await bridge.getDebugJavaScript();
      } else if (!code || code.length < 20) {
        await bridge.install();
        await bridge.waitUntilReady({ requireBlocks: true });
        code = await bridge.getJavaScript();
        setGeneratedCodeText($('jsOut'), code);
      }
      adapter.resetPose();
      robotImpacts?.reset();
      runtime.resetAll();
      routePlot?.reset();
      latestCommands = {};
      resetCameraResolution();
      lastOpModeCamera = null;
      adapter.zeroAll();
      robotAudio?.stopAll();
      opModeOwns = true;
      const sensors = adapter.readSensors();
      endDebugSession();
      debugSession = useDebug;
      debugState = useDebug ? 'running' : 'off';
      await bridge.clearDebugMarks().catch(() => {});
      await runner.init(code, {
        sensors,
        supplyVoltage: simConfig.supplyVoltage,
        motorDefaultDirections: collectDefaultDirections(simConfig),
        debug: useDebug
          ? { enabled: true, startPaused: true, breakpoints: [...breakpointIds] }
          : { enabled: false },
      });
      updateDebugButtons();
      log(
        useDebug
          ? 'INIT (debug) — pauzeert bij eerste blok; gebruik Stap / Doorgaan'
          : 'INIT — runOpMode tot waitForStart (OpMode owns actuators)',
      );
    } catch (e) {
      log(`INIT mislukt: ${e.message}`);
      opModeOwns = false;
      clearGamepadOverrides();
    }
  };

  $('btnStart').onclick = () => {
    runner.start();
    log('START');
  };

  $('btnStop').onclick = () => {
    endDebugSession();
    runner.stop(() => {
      adapter.zeroAll();
      robotAudio?.stopAll();
      latestCommands = {};
      opModeOwns = false;
      clearGamepadOverrides();
    });
    log('STOP — drive + mechanisms zeroed; idle teleop hervat');
  };
}


/** Alleen het JS-weergavepaneel bijwerken; voedt de runner niet (INIT legt de code vast). */
async function refreshDisplayedCode() {
  await bridge.install();
  await bridge.waitUntilReady({ requireBlocks: false });
  setGeneratedCodeText($('jsOut'), await bridge.getJavaScript());
}

function currentName() {
  return $('exampleSelect').value.replace(/\.blk$/, '') || 'OpMode';
}

function downloadText(filename, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}


function clearGamepadOverrides() {
  try {
    runtime?.gamepad1?.clearOverrides?.();
    runtime?.gamepad2?.clearOverrides?.();
  } catch {
    /* ignore */
  }
}

function wireGamepadFallback() {
  window.addEventListener('keydown', (e) => {
    opModeKeys[e.key.toLowerCase()] = true;
    // During OpMode: feed gamepad1 for Blocks. Idle BIOBUZZ uses InputHandler instead.
    if (opModeOwns) {
      if (e.key.startsWith('Arrow') || e.key === ' ' || e.code === 'Space') e.preventDefault();
      applyKeys();
    }
  });
  window.addEventListener('keyup', (e) => {
    opModeKeys[e.key.toLowerCase()] = false;
    if (opModeOwns) applyKeys();
  });

  const pad = $('gamepadPad');
  pad?.querySelectorAll('button[data-axis]').forEach((btn) => {
    const axis = btn.dataset.axis;
    const dir = Number(btn.dataset.dir);
    const apply = (v) => {
      if (axis === 'ly') runtime.gamepad1.setAxisOverride('leftStickY', v);
      if (axis === 'ry') runtime.gamepad1.setAxisOverride('rightStickY', v);
    };
    btn.addEventListener('mousedown', () => apply(dir));
    btn.addEventListener('mouseup', () => apply(0));
    btn.addEventListener('mouseleave', () => apply(0));
    btn.addEventListener('touchstart', (ev) => {
      ev.preventDefault();
      apply(dir);
    });
    btn.addEventListener('touchend', () => apply(0));
  });
}

/** Feed keyboard + on-screen joystick into gamepad1 during OpMode (Blocks). */
function applyKeys() {
  // During OpMode: feed gamepad1 overrides for Blocks tank/arcade drive.
  // During biobuzz idle: InputHandler owns drive (see startLoop).
  // Axes: W/S → leftStickY · I/K or ↑/↓ → rightStickY · ←/→ → leftStickX
  // Buttons: E=RB, C=LB, X=X, Space/F=RT, G=A, B=B, Y=Y, U/J/H/L=Dpad
  // Shoot (RT), intake (RB) and left stick also come from on-screen mobile controls.
  if (!opModeOwns || !runtime?.gamepad1) return;
  const keys = opModeKeys;
  let ly = 0;
  let ry = 0;
  let lx = 0;
  if (keys.w) ly -= 1;
  if (keys.s) ly += 1;
  if (keys.i || keys.arrowup) ry -= 1;
  if (keys.k || keys.arrowdown) ry += 1;
  if (keys.arrowleft) lx -= 1;
  if (keys.arrowright) lx += 1;
  const virt = mobileControls?.getState?.() || { leftStickX: 0, leftStickY: 0, shoot: false, intake: false };
  // Keyboard wins per-axis when non-zero; otherwise use virtual stick (FTC/browser signs).
  if (!lx) lx = virt.leftStickX;
  if (!ly) ly = virt.leftStickY;
  const clamp = (v) => Math.max(-1, Math.min(1, v));
  const gp = runtime.gamepad1;
  gp.setAxisOverride('leftStickY', clamp(ly));
  gp.setAxisOverride('rightStickY', clamp(ry));
  gp.setAxisOverride('leftStickX', clamp(lx));

  const space = !!(keys[' '] || keys.space);
  const shoot = space || !!keys.f || !!virt.shoot;
  gp.setAxisOverride('rightTrigger', shoot ? 1 : 0);

  // Every named button each frame so release clears (false deletes override).
  gp.setButtonOverride('RightBumper', !!keys.e || !!virt.intake);
  gp.setButtonOverride('LeftBumper', !!keys.c);
  gp.setButtonOverride('X', !!keys.x);
  gp.setButtonOverride('A', !!keys.g);
  gp.setButtonOverride('B', !!keys.b);
  gp.setButtonOverride('Y', !!keys.y);
  gp.setButtonOverride('DpadUp', !!keys.u);
  gp.setButtonOverride('DpadDown', !!keys.j);
  gp.setButtonOverride('DpadLeft', !!keys.h);
  gp.setButtonOverride('DpadRight', !!keys.l);
}

function readGamepadSnapshot() {
  const g = (gp) => ({
    LeftStickX: gp.getLeftStickX(),
    LeftStickY: gp.getLeftStickY(),
    RightStickX: gp.getRightStickX(),
    RightStickY: gp.getRightStickY(),
    LeftTrigger: gp.getLeftTrigger(),
    RightTrigger: gp.getRightTrigger(),
    A: gp.getA(),
    B: gp.getB(),
    X: gp.getX(),
    Y: gp.getY(),
    LeftBumper: gp.getLeftBumper(),
    RightBumper: gp.getRightBumper(),
    DpadUp: gp.getDpadUp(),
    DpadDown: gp.getDpadDown(),
    DpadLeft: gp.getDpadLeft(),
    DpadRight: gp.getDpadRight(),
    AtRest: gp.getAtRest(),
  });
  return { g1: g(runtime.gamepad1), g2: g(runtime.gamepad2) };
}

/** @type {RoutePlot | null} */
let routePlot = null;
let routeStartYawDeg = 0;
let routeJointAdr = -2;
let routeLastDraw = 0;

function initRoutePanel() {
  initStackSplitters(document.getElementById('sideStack'));
  const canvas = document.getElementById('routeCanvas');
  if (!canvas) return;
  routePlot = new RoutePlot(canvas);
  fetch(publicUrl('assets/biobuzz_scene.xml'))
    .then((r) => r.text())
    .then((xml) => { routePlot.field = parseFieldElements(xml); routePlot.redraw(); })
    .catch((e) => log(`Route-plot: veldelementen niet geladen (${e.message})`));
  const show = (route) => {
    $('routeWrap').hidden = !route;
    $('jsOut').hidden = route;
    $('tabRoute').classList.toggle('active', route);
    $('tabJs').classList.toggle('active', !route);
    if (route) { routePlot.dirty = true; routePlot.draw(); }
    else autoRefresh?.notifyMaybeReady();
  };
  $('tabRoute').onclick = () => show(true);
  $('btnRouteClear').onclick = () => { routePlot.waypoints = []; routeStartYawDeg = 0; routePlot.reset(); };
  let mode = null;
  let drag = null;
  const setMode = (next) => {
    const pointerId = drag?.pointerId;
    drag = null;
    if (pointerId != null && canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    mode = next;
    routePlot.drawMode = mode === 'route';
    routePlot.preview = null;
    routePlot.startPreview = null;
    $('btnRouteDraw').classList.toggle('active', routePlot.drawMode);
    $('btnRouteStart').classList.toggle('active', mode === 'start');
    $('btnRouteStart').setAttribute('aria-pressed', String(mode === 'start'));
    canvas.classList.toggle('drawing', routePlot.drawMode);
    canvas.classList.toggle('placing-start', mode === 'start');
    if (mode) show(true);
    routePlot.redraw();
  };
  $('tabJs').onclick = () => {
    if (mode === 'start') setMode(null);
    show(false);
  };
  $('btnRouteDraw').onclick = () => setMode(mode === 'route' ? null : 'route');
  $('btnRouteStart').onclick = () => {
    if (opModeOwns) { log('Stop de OpMode om de startpositie te wijzigen'); return; }
    setMode(mode === 'start' ? null : 'start');
    if (mode === 'start') log('Klik in het veld voor de startpositie en sleep in de rijrichting');
  };
  const pointerWorld = (e, allowOutside = false) => {
    const r = canvas.getBoundingClientRect();
    return routePlot.toWorld(e.clientX - r.left, e.clientY - r.top, allowOutside);
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (mode !== 'start' || opModeOwns || drag || e.button !== 0) return;
    const position = pointerWorld(e);
    if (!position) return;
    const yaw = adapter.startPose?.yaw ?? routePlot.tracker.current?.yaw ?? 0;
    drag = { pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY, position, yaw };
    canvas.setPointerCapture(e.pointerId);
    routePlot.startPreview = { ...position, yaw };
    routePlot.redraw();
  });
  const updateStartPreview = (e) => {
    const end = pointerWorld(e, true);
    const { position, yaw } = drag;
    const moved = Math.hypot(e.clientX - drag.clientX, e.clientY - drag.clientY) >= 4;
    const heading = moved && end ? Math.atan2(end.y - position.y, end.x - position.x) : yaw;
    routePlot.startPreview = { ...position, yaw: heading };
  };
  canvas.addEventListener('pointermove', (e) => {
    if (drag?.pointerId !== e.pointerId) return;
    updateStartPreview(e);
    routePlot.redraw();
  });
  canvas.addEventListener('pointerup', (e) => {
    if (drag?.pointerId !== e.pointerId) return;
    updateStartPreview(e);
    const pose = routePlot.startPreview;
    setMode(null);
    if (opModeOwns) return;
    adapter.startPose = pose;
    saveStartPose(pose);
    if (routePlot.waypoints.length) {
      routePlot.waypoints[0] = { x: pose.x, y: pose.y };
      routeStartYawDeg = pose.yaw * 180 / Math.PI;
    }
    resetSimulation();
    routePlot.add(pose.x, pose.y, pose.yaw);
    routePlot.draw();
    log('Startpositie ingesteld');
  });
  const cancelStartDrag = (e) => {
    if (drag?.pointerId === e.pointerId) setMode(null);
  };
  canvas.addEventListener('pointercancel', cancelStartDrag);
  canvas.addEventListener('lostpointercapture', cancelStartDrag);
  const undo = () => { routePlot.waypoints.pop(); routePlot.redraw(); };
  $('btnRouteUndo').onclick = undo;
  canvas.addEventListener('contextmenu', (e) => {
    if (!routePlot.drawMode) return;
    e.preventDefault();
    undo();
  });
  canvas.addEventListener('click', (e) => {
    if (!routePlot.drawMode) return;
    const r = canvas.getBoundingClientRect();
    const p = routePlot.toWorld(e.clientX - r.left, e.clientY - r.top);
    if (!p) return;
    routePlot.preview = null;
    if (!routePlot.waypoints.length) {
      // Start = huidige robotpose; de yaw daar is IMU-heading 0.
      const cur = routePlot.tracker.current;
      routePlot.waypoints.push(cur ? { x: cur.x, y: cur.y } : { x: p.x, y: p.y });
      routeStartYawDeg = cur ? (cur.yaw * 180) / Math.PI : 0;
      if (!cur) { routePlot.redraw(); return; }
    }
    const prev = routePlot.waypoints[routePlot.waypoints.length - 1];
    routePlot.waypoints.push(e.shiftKey ? snapAxisAligned(prev, p) : p);
    routePlot.redraw();
  });
  canvas.addEventListener('mousemove', (e) => {
    if (!routePlot.drawMode || !routePlot.waypoints.length) return;
    const r = canvas.getBoundingClientRect();
    const p = routePlot.toWorld(e.clientX - r.left, e.clientY - r.top);
    const prev = routePlot.waypoints[routePlot.waypoints.length - 1];
    routePlot.preview = p ? { ...(e.shiftKey ? snapAxisAligned(prev, p) : p), snapped: e.shiftKey } : null;
    routePlot.redraw();
  });
  canvas.addEventListener('mouseleave', () => { routePlot.preview = null; routePlot.redraw(); });
  $('btnRouteBlocks').onclick = async () => {
    try {
      const segs = waypointSegments(routePlot.waypoints, routeStartYawDeg);
      if (!segs.length) { log('Teken eerst minstens twee waypoints (Teken route)'); return; }
      await bridge.install();
      await bridge.waitUntilReady({ requireBlocks: false });
      const procs = (await bridge.listProcedures()) || [];
      const missing = REQUIRED_HELPERS.filter((n) => !procs.includes(n));
      if (missing.length) {
        log(`Maak blokken: functie(s) ${missing.join(', ')} ontbreken; open het voorbeeld StarterBot_ImuHiveAuto`);
        return;
      }
      let name = 'gevolgdeRoute';
      for (let i = 2; procs.includes(name); i++) name = `gevolgdeRoute${i}`;
      await bridge.appendBlocksXml(routeToBlocksXml(segs, { name }));
      setGeneratedCodeText($('jsOut'), await bridge.getJavaScript());
      log(`Functie ${name} toegevoegd (${segs.length} segmenten). Sleep 'call ${name}' in runOpMode.`);
    } catch (e) {
      log(`Maak blokken: ${e.message}`);
    }
  };
  routePlot.draw();
}

/** Robotpose (x, y, yaw) per frame naar de route-plot; tekenen max ~20 Hz. */
function sampleRoute(mujoco, model, data) {
  if (!routePlot) return;
  if (routeJointAdr === -2) {
    const id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT.value, 'robot_free');
    routeJointAdr = id >= 0 ? model.jnt_qposadr[id] : -1;
  }
  if (routeJointAdr < 0) return;
  const q = data.qpos, a = routeJointAdr;
  const w = q[a + 3], qx = q[a + 4], qy = q[a + 5], qz = q[a + 6];
  const yaw = Math.atan2(2 * (w * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz));
  routePlot.add(q[a], q[a + 1], yaw);
  const now = performance.now();
  if (now - routeLastDraw > 50 && !$('routeWrap').hidden) {
    routeLastDraw = now;
    routePlot.draw();
  }
}

function startLoop() {
  if (!routePlot) initRoutePanel();
  routeJointAdr = -2;
  const { mujoco, model, data } = mujocoBundle;
  const timestep = model.opt.timestep;
  let last = performance.now();

  const frame = (now) => {
    anim = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    physicsAccumulator += dt;

    // On-screen joystick / shoot → idle teleop and/or OpMode gamepad1
    const virt = mobileControls?.getState?.();
    if (virt && teleopInput) {
      teleopInput.setVirtualStick(virt.leftStickX, virt.leftStickY);
      teleopInput.setVirtualShoot(virt.shoot);
      teleopInput.setVirtualIntake?.(virt.intake);
    }
    if (opModeOwns) applyKeys();

    // Idle BIOBUZZ teleop when OpMode does not own actuators
    if (!opModeOwns && teleopInput) {
      const cmd = teleopInput.poll();
      if (cmd.reset) {
        adapter.resetPose();
        robotImpacts?.reset();
        routePlot?.reset();
        log('Teleop reset (R)');
      }
      adapter.applyTeleop(cmd);
    } else if (opModeOwns) {
      adapter.applyCommands(latestCommands);
    }

    let steps = 0;
    // Debugger gepauzeerd: fysica + simtijd staan stil (motoren houden hun laatste commando).
    if (simPaused) physicsAccumulator = 0;
    while (!simPaused && physicsAccumulator >= timestep && steps < 50) {
      if (adapter.physicsTick) {
        adapter.physicsTick(timestep);
      } else if (opModeOwns) {
        adapter.applyCommands(latestCommands);
      }
      mujoco.mj_step(model, data);
      if (robotImpacts.sample(data) && !document.hidden) robotAudio.impact();
      runtime.clock.advance(timestep);
      physicsAccumulator -= timestep;
      steps++;
    }

    robotAudio.update(simPaused || document.hidden ? {} : adapter.audioState);
    const sensors = adapter.readSensors();
    runtime.bus.setSensors(sensors);
    runner.pushClock(runtime.clock.timeSec, sensors, readGamepadSnapshot());
    if (viewer.sync) viewer.sync();
    if (viewer.render) viewer.render();
    updateBiobuzzHud();
    sampleRoute(mujoco, model, data);
  };
  anim = requestAnimationFrame(frame);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

boot().catch((e) => {
  console.error(e);
  $('runStatus').textContent = 'Boot-fout';
  log(String(e.stack || e));
});
