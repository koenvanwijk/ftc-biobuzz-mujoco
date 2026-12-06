/**
 * OpMode-worker: JS-Interpreter met instructiebudget + native FTC-bindings.
 * Sleep/waitForStart gebruiken de simulatietijd van de host (niet wall-clock).
 */
/* eslint-disable no-undef */

let interpreter = null;
let stopFlag = false;
let simTimeSec = 0;
let started = false;
let stopRequested = false;
let pendingAsync = null; // { kind, until?, resume }
let lastLabel = '';
let commandBuffer = Object.create(null);
let sensorState = Object.create(null);
let gamepadState = { g1: {}, g2: {} };
let supplyVoltage = 12.5;
const BUDGET = 5000;
/** Blok-niveau debugger (public/execution/debugController.js). */
let dbg = null;
/** Namen van globale builtins/native API's (niet tonen als variabelen). */
let varBaseline = null;
/** @type {Map<string, object>} native motor API by jsId for setDual* */
const motorApiById = new Map();
/** @type {Record<string,string>} jsId → defaultDirection from simulation.json (sent with 'init') */
let motorDefaultDirections = Object.create(null);

self.onmessage = (ev) => {
  const msg = ev.data || {};
  switch (msg.type) {
    case 'loadInterpreter':
      try {
        importScripts(msg.acornUrl, msg.interpreterUrl);
        importScripts(new URL('debugController.js', self.location.href).href);
        dbg = self.FtcDebug.createDebugController();
        self.postMessage({ type: 'ready' });
      } catch (e) {
        self.postMessage({ type: 'error', message: String(e) });
      }
      break;
    case 'init':
      stopFlag = false;
      stopRequested = false;
      started = false;
      simTimeSec = 0;
      pendingAsync = null;
      commandBuffer = Object.create(null);
      dbg?.configure(msg.debug);
      hostFrozen = false;
      motorApiById.clear();
      motorDefaultDirections = msg.motorDefaultDirections || Object.create(null);
      sensorState = msg.sensors || Object.create(null);
      supplyVoltage = msg.supplyVoltage ?? 12.5;
      try {
        startOpMode(msg.code || '');
        self.postMessage({ type: 'status', phase: 'INIT', label: lastLabel });
        pump();
      } catch (e) {
        self.postMessage({
          type: 'error',
          message: e.message || String(e),
          label: lastLabel,
        });
      }
      break;
    case 'start':
      started = true;
      if (pendingAsync?.kind === 'waitForStart') {
        const r = pendingAsync.resume;
        pendingAsync = null;
        r();
      }
      self.postMessage({ type: 'status', phase: 'RUN' });
      pump();
      break;
    case 'stop':
      stopRequested = true;
      stopFlag = true;
      if (pendingAsync) {
        const r = pendingAsync.resume;
        pendingAsync = null;
        try { r(); } catch (_) { /* ignore */ }
      }
      dbg?.reset();
      hostFrozen = false;
      zeroCommands();
      flushCommands();
      self.postMessage({ type: 'debugState', state: 'off' });
      self.postMessage({ type: 'status', phase: 'STOP' });
      self.postMessage({ type: 'done', reason: 'stop' });
      break;
    case 'clock':
      simTimeSec = msg.timeSec;
      sensorState = msg.sensors || sensorState;
      gamepadState = msg.gamepads || gamepadState;
      // Gepauzeerd: sleep niet hervatten (host bevriest ook de sim-tijd).
      if (!dbg?.paused) resolveDueSleep();
      if (!stopFlag) pump();
      break;
    case 'debug':
      handleDebugCommand(msg);
      break;
    case 'gamepads':
      gamepadState = msg.gamepads || gamepadState;
      break;
    default:
      break;
  }
};

function resolveDueSleep() {
  if (pendingAsync?.kind === 'sleep' && simTimeSec >= pendingAsync.until) {
    const r = pendingAsync.resume;
    pendingAsync = null;
    r();
  }
}

/** true zolang de host de sim bevroren heeft (na 'paused' tot we 'running' melden). */
let hostFrozen = false;

/** Geef de host de sim-tijd terug als we niet (meer) op een debug-pauze staan (async wait, budget, ...). */
function releaseHostIfFrozen() {
  if (hostFrozen && !dbg?.paused && !stopFlag) postDebugState('running');
}

function postDebugState(state) {
  hostFrozen = state === 'paused';
  const msg = {
    type: 'debugState',
    state,
    blockId: dbg.currentBlockId,
    reason: dbg.reason,
  };
  if (state === 'paused') {
    // Aanroepdiepte + variabelen (veilig geserialiseerd) voor het Variabelen-paneel.
    msg.depth = dbg.depth;
    msg.prevBlockId = dbg.prevBlockId;
    try {
      msg.vars = self.FtcDebug.collectVariables(interpreter, varBaseline);
    } catch (e) {
      msg.vars = [];
    }
  }
  self.postMessage(msg);
}

/** cmd: step | stepOver | stepOut | continue | pause | breakpoints */
function handleDebugCommand(msg) {
  if (!dbg || stopFlag) return;
  switch (msg.cmd) {
    case 'breakpoints':
      dbg.setBreakpoints(msg.ids);
      break;
    case 'step':
    case 'stepOver':
    case 'stepOut':
    case 'continue': {
      const wasPaused =
        msg.cmd === 'step' ? dbg.step()
        : msg.cmd === 'stepOver' ? dbg.stepOver()
        : msg.cmd === 'stepOut' ? dbg.stepOut()
        : dbg.resume();
      if (wasPaused) {
        resolveDueSleep();
        // Host houdt de sim bevroren tot pump() 'paused' (volgend blok bereikt: Stap kost geen simtijd)
        // of 'running' (async wait/budget/Doorgaan: sim mag doorlopen) meldt.
        pump();
        releaseHostIfFrozen();
      }
      break;
    }
    case 'pause':
      if (dbg.paused) break;
      if (pendingAsync) {
        // Wacht in sleep/idle/waitForStart: pauzeer meteen (sim-tijd staat stil zodra host 'paused' ziet).
        dbg.pauseNow();
        flushCommands();
        postDebugState('paused');
      } else {
        dbg.requestPause();
        postDebugState('pauseRequested');
      }
      break;
    default:
      break;
  }
}

function startOpMode(code) {
  const initFunc = (interp, globalObject) => {
    const wrapMotor = (jsId) => createMotorPseudo(interp, globalObject, jsId);
    const motors = [
      'leftDriveAsDcMotor',
      'rightDriveAsDcMotor',
      'flywheelAsDcMotor',
      'intakeMotorAsDcMotor',
    ];
    for (const id of motors) {
      interp.setProperty(globalObject, id, wrapMotor(id));
    }
    interp.setProperty(globalObject, 'pollenServoAsServo', createServoPseudo(interp, 'pollenServoAsServo'));
    interp.setProperty(globalObject, 'crServoAsCRServo', createCrServoPseudo(interp, 'crServoAsCRServo'));
    interp.setProperty(globalObject, 'linearOpMode', createLinearOpModePseudo(interp));
    interp.setProperty(globalObject, 'telemetry', createTelemetryPseudo(interp));
    interp.setProperty(globalObject, 'gamepad1', createGamepadPseudo(interp, 'g1'));
    interp.setProperty(globalObject, 'gamepad2', createGamepadPseudo(interp, 'g2'));
    interp.setProperty(
      globalObject,
      'ControlHubAsVoltageSensor',
      createVoltagePseudo(interp),
    );
    interp.setProperty(
      globalObject,
      'ControlHubAsServoController',
      createServoControllerPseudo(interp),
    );
    interp.setProperty(
      globalObject,
      'ControlHubAsREVModule',
      createRevModulePseudo(interp),
    );

    interp.setProperty(
      globalObject,
      'startBlockExecution',
      interp.createNativeFunction((label) => {
        lastLabel = String(label);
        return true;
      }),
    );
    // Debugger: `highlightBlock('<id>');` uit STATEMENT_PREFIX (alleen in debug-JS aanwezig).
    interp.setProperty(
      globalObject,
      'highlightBlock',
      interp.createNativeFunction((id) => {
        dbg.onHighlight(id, self.FtcDebug.callDepth(interpreter));
        return true;
      }),
    );
    interp.setProperty(
      globalObject,
      'endBlockExecution',
      interp.createNativeFunction((result) => result),
    );
    interp.setProperty(
      globalObject,
      'telemetryAddTextData',
      interp.createNativeFunction((key, text) => {
        self.postMessage({ type: 'telemetryAdd', key: String(key), value: String(text) });
      }),
    );
    const miscNative = createMiscAccessNative();
    const misc = wrapNativeAccess(interp, miscNative);
    // evalIfTruthy evaluates generated expressions in the worker global scope.
    self.miscAccess = miscNative;
    interp.setProperty(globalObject, 'miscAccess', misc);

    const elapsedNative = createElapsedTimeAccessNative();
    const colorNative = createColorAccessNative();
    const rangeNative = createRangeAccessNative();
    const systemNative = createSystemAccessNative();
    self.elapsedTimeAccess = elapsedNative;
    self.colorAccess = colorNative;
    self.rangeAccess = rangeNative;
    self.systemAccess = systemNative;
    interp.setProperty(globalObject, 'elapsedTimeAccess', wrapElapsedTimeAccess(interp, elapsedNative));
    interp.setProperty(globalObject, 'colorAccess', wrapNativeAccess(interp, colorNative));
    interp.setProperty(globalObject, 'rangeAccess', wrapNativeAccess(interp, rangeNative));
    interp.setProperty(globalObject, 'systemAccess', wrapNativeAccess(interp, systemNative));
    interp.setProperty(
      globalObject,
      'listLength',
      interp.createNativeFunction((_m, list) => {
        const arr = interp.pseudoToNative(list);
        return arr && arr.length ? arr.length : 0;
      }),
    );
    interp.setProperty(
      globalObject,
      'listIsEmpty',
      interp.createNativeFunction((_m, list) => {
        const arr = interp.pseudoToNative(list);
        return !arr || !arr.length;
      }),
    );

    // Simulated IMU + Vision (explicit simulator extensions)
    bindSimulatedSensors(interp, globalObject);

    // Alles wat nu globaal bestaat (builtins + native API's) is geen gebruikersvariabele. Dit gebeurt in initFunc:
    // de interpreter hoist de var-declaraties van het programma pas ná initFunc, dus die zitten hier nog niet bij.
    varBaseline = self.FtcDebug.globalNames(interp, globalObject);

    // Auto-call runOpMode after definitions
  };

  const wrapped =
    code +
    '\n; if (typeof runOpMode === "function") { runOpMode(); }\n';
  interpreter = new Interpreter(wrapped, initFunc);
}

function pump() {
  if (!interpreter || stopFlag) return;
  if (!dbg || dbg.paused) return; // nog niet geladen of gepauzeerd: OpMode bevroren, commands blijven zoals ze waren
  if (pendingAsync) {
    flushCommands();
    return;
  }
  try {
    const result = self.FtcDebug.runInterpreterSteps({
      interpreter,
      budget: BUDGET,
      controller: dbg,
      isStopped: () => stopFlag,
      isAsyncPending: () => !!pendingAsync,
    });
    if (result === 'finished') {
      flushCommands();
      dbg.reset();
      self.postMessage({ type: 'debugState', state: 'off' });
      self.postMessage({ type: 'done', reason: 'finished', label: lastLabel });
      stopFlag = true;
      return;
    }
    flushCommands();
    if (result === 'paused') {
      postDebugState('paused');
      return;
    }
    releaseHostIfFrozen();
    if (lastLabel) {
      self.postMessage({ type: 'status', phase: started ? 'RUN' : 'INIT', label: lastLabel });
    }
  } catch (e) {
    flushCommands();
    dbg.reset();
    self.postMessage({ type: 'debugState', state: 'off' });
    self.postMessage({
      type: 'error',
      message: e.message || String(e),
      label: lastLabel,
    });
    stopFlag = true;
  }
}

function flushCommands() {
  self.postMessage({ type: 'commands', commands: commandBuffer });
}

function zeroCommands() {
  for (const id of Object.keys(commandBuffer)) {
    const c = commandBuffer[id];
    if (!c) continue;
    if (c.type === 'motor') {
      commandBuffer[id] = { ...c, power: 0, velocityTicksPerSec: 0, velocityMode: false };
    } else if (c.type === 'crServo') {
      commandBuffer[id] = { ...c, power: 0 };
    }
  }
}

function pub(cmd) {
  commandBuffer[cmd.jsId] = cmd;
}

function sensor(jsId) {
  return (
    sensorState[jsId] || { positionTicks: 0, velocityTicksPerSec: 0, busy: false }
  );
}

function createMotorPseudo(interp, _global, jsId) {
  const state = {
    power: 0,
    // hardware-map defaultDirection (from simulation.json) unless the OpMode calls setDirection
    direction: motorDefaultDirections[jsId] === 'REVERSE' ? 'REVERSE' : 'FORWARD',
    mode: 'RUN_WITHOUT_ENCODER',
    zpb: 'BRAKE',
    target: 0,
    tol: 10,
    vel: 0,
    velocityMode: false,
    enabled: true,
    encOff: 0,
  };
  const obj = interp.nativeToPseudo({});
  const dirSign = () => (state.direction === 'REVERSE' ? -1 : 1);
  const emit = () => {
    pub({
      type: 'motor',
      jsId,
      power: state.enabled ? state.power * dirSign() : 0,
      direction: state.direction,
      mode: state.mode,
      zeroPowerBehavior: state.zpb,
      targetPosition: state.target,
      targetTolerance: state.tol,
      velocityTicksPerSec: state.vel * dirSign(),
      velocityMode: state.velocityMode,
      enabled: state.enabled,
      encoderOffsetTicks: state.encOff,
    });
  };

  const setNative = (name, fn) => {
    interp.setProperty(obj, name, interp.createNativeFunction(fn));
  };

  setNative('setPower', (p) => {
    state.power = clamp(Number(p), -1, 1);
    state.velocityMode = false;
    emit();
  });
  setNative('getPower', () => state.power);
  setNative('setDirection', (d) => {
    state.direction = String(d);
    emit();
  });
  setNative('getDirection', () => state.direction);
  setNative('setZeroPowerBehavior', (z) => {
    state.zpb = String(z);
    emit();
  });
  setNative('getZeroPowerBehavior', () => state.zpb);
  setNative('setMode', (mode) => {
    const m = String(mode);
    if (m === 'STOP_AND_RESET_ENCODER') {
      state.encOff = sensor(jsId).positionTicks;
      state.power = 0;
      state.mode = 'RUN_WITHOUT_ENCODER';
      emit();
      return;
    }
    state.mode = m;
    emit();
  });
  setNative('getMode', () => state.mode);
  setNative('setTargetPosition', (t) => {
    state.target = Math.round(Number(t));
    emit();
  });
  setNative('getTargetPosition', () => state.target);
  setNative('setTargetPositionTolerance', (t) => {
    state.tol = Number(t);
    emit();
  });
  setNative('getTargetPositionTolerance', () => state.tol);
  setNative('getCurrentPosition', () =>
    Math.round((sensor(jsId).positionTicks - state.encOff) * dirSign()),
  );
  setNative('setVelocity', (v) => {
    state.vel = Number(v);
    state.velocityMode = true;
    emit();
  });
  setNative('getVelocity', () => sensor(jsId).velocityTicksPerSec * dirSign());
  // isBusy wordt lokaal berekend uit de eigen (altijd actuele) mode/target/power + de encoderstand
  // van de laatste 'clock'. De host-vlag sensor().busy loopt minstens één frame achter: commando's
  // gaan pas aan het eind van pump() naar de host, dus direct na setPower zag de while-lus altijd false.
  setNative('isBusy', () => {
    if (state.mode !== 'RUN_TO_POSITION' || !state.enabled) return false;
    const driving = state.velocityMode ? state.vel !== 0 : state.power !== 0;
    if (!driving) return false;
    const pos = Math.round((sensor(jsId).positionTicks - state.encOff) * dirSign());
    return Math.abs(state.target - pos) > state.tol;
  });
  setNative('setMotorEnable', () => {
    state.enabled = true;
    emit();
  });
  setNative('setMotorDisable', () => {
    state.enabled = false;
    emit();
  });
  setNative('isMotorEnabled', () => state.enabled);
  setNative('getMaxSpeed', () => 0);
  setNative('setMaxSpeed', () => {});
  setNative('getPowerFloat', () => state.zpb === 'FLOAT');

  // Dual helpers — other motor is a pseudo object; we call its methods via interpreter
  setNative('setDualPower', function (p1, other, p2) {
    state.power = clamp(Number(p1), -1, 1);
    state.velocityMode = false;
    emit();
    callOtherSet(interp, other, 'setPower', p2);
  });
  setNative('setDualMode', function (m1, other, m2) {
    // reuse setMode path
    const sm = obj.properties.setMode;
    interp.setProperty; // keep lint calm
    // direct:
    const modeSetter = (mode) => {
      const m = String(mode);
      if (m === 'STOP_AND_RESET_ENCODER') {
        state.encOff = sensor(jsId).positionTicks;
        state.power = 0;
        state.mode = 'RUN_WITHOUT_ENCODER';
      } else state.mode = m;
      emit();
    };
    modeSetter(m1);
    callOtherSet(interp, other, 'setMode', m2);
  });
  setNative('setDualTargetPosition', (t1, other, t2) => {
    state.target = Math.round(Number(t1));
    emit();
    callOtherSet(interp, other, 'setTargetPosition', t2);
  });
  setNative('setDualZeroPowerBehavior', (z1, other, z2) => {
    state.zpb = String(z1);
    emit();
    callOtherSet(interp, other, 'setZeroPowerBehavior', z2);
  });
  setNative('setDualDirection', (d1, other, d2) => {
    state.direction = String(d1);
    emit();
    callOtherSet(interp, other, 'setDirection', d2);
  });
  setNative('setDualVelocity', (v1, other, v2) => {
    state.vel = Number(v1);
    state.velocityMode = true;
    emit();
    callOtherSet(interp, other, 'setVelocity', v2);
  });

  const unsupported = [
    'setPIDFCoefficients',
    'getPIDFCoefficients',
    'setVelocityPIDFCoefficients',
    'setPositionPIDFCoefficients',
    'getCurrent',
    'setCurrentAlert',
    'getCurrentAlert',
    'isOverCurrent',
  ];
  for (const u of unsupported) {
    setNative(u, () => {
      throw new Error(`Niet ondersteund in simulator: ${jsId}.${u}()`);
    });
  }

  interp.setProperty(obj, '_jsId', jsId);
  motorApiById.set(jsId, {
    setPower: (p) => {
      state.power = clamp(Number(p), -1, 1);
      state.velocityMode = false;
      emit();
    },
    setMode: (mode) => {
      const m = String(mode);
      if (m === 'STOP_AND_RESET_ENCODER') {
        state.encOff = sensor(jsId).positionTicks;
        state.power = 0;
        state.mode = 'RUN_WITHOUT_ENCODER';
      } else state.mode = m;
      emit();
    },
    setTargetPosition: (t) => {
      state.target = Math.round(Number(t));
      emit();
    },
    setZeroPowerBehavior: (z) => {
      state.zpb = String(z);
      emit();
    },
    setDirection: (d) => {
      state.direction = String(d);
      emit();
    },
    setVelocity: (v) => {
      state.vel = Number(v);
      state.velocityMode = true;
      emit();
    },
  });

  emit();
  return obj;
}

function readPseudoJsId(otherPseudo) {
  if (!otherPseudo || !otherPseudo.properties) return null;
  const p = otherPseudo.properties._jsId;
  if (p == null) return null;
  if (typeof p === 'string') return p;
  if (typeof p.data === 'string') return p.data;
  if (p.a && typeof p.a[0] === 'string') return p.a[0]; // some builds
  return null;
}

function callOtherSet(_interp, otherPseudo, method, value) {
  const id = readPseudoJsId(otherPseudo);
  if (!id) return;
  const api = motorApiById.get(id);
  if (!api || typeof api[method] !== 'function') return;
  api[method](value);
}

function createServoPseudo(interp, jsId) {
  const state = { position: 0.5, direction: 'FORWARD', min: 0, max: 1, pwm: true };
  const obj = interp.nativeToPseudo({});
  const emit = () => {
    let p = state.direction === 'REVERSE' ? 1 - state.position : state.position;
    p = state.min + p * (state.max - state.min);
    pub({ type: 'servo', jsId, position01: clamp(p, 0, 1), pwm: state.pwm });
  };
  const setNative = (n, fn) => interp.setProperty(obj, n, interp.createNativeFunction(fn));
  setNative('setPosition', (p) => {
    state.position = clamp(Number(p), 0, 1);
    emit();
  });
  setNative('getPosition', () => state.position);
  setNative('setDirection', (d) => {
    state.direction = String(d);
    emit();
  });
  setNative('getDirection', () => state.direction);
  setNative('scaleRange', (a, b) => {
    state.min = Number(a);
    state.max = Number(b);
    emit();
  });
  setNative('setPwmEnable', () => {
    state.pwm = true;
    emit();
  });
  setNative('setPwmDisable', () => {
    state.pwm = false;
    emit();
  });
  setNative('isPwmEnabled', () => state.pwm);
  emit();
  return obj;
}

function createCrServoPseudo(interp, jsId) {
  const state = { power: 0, direction: 'FORWARD', pwm: true };
  const obj = interp.nativeToPseudo({});
  const emit = () => {
    const s = state.direction === 'REVERSE' ? -1 : 1;
    pub({ type: 'crServo', jsId, power: state.pwm ? state.power * s : 0, pwm: state.pwm });
  };
  const setNative = (n, fn) => interp.setProperty(obj, n, interp.createNativeFunction(fn));
  setNative('setPower', (p) => {
    state.power = clamp(Number(p), -1, 1);
    emit();
  });
  setNative('getPower', () => state.power);
  setNative('setDirection', (d) => {
    state.direction = String(d);
    emit();
  });
  setNative('getDirection', () => state.direction);
  setNative('setPwmEnable', () => {
    state.pwm = true;
    emit();
  });
  setNative('setPwmDisable', () => {
    state.pwm = false;
    emit();
  });
  setNative('isPwmEnabled', () => state.pwm);
  emit();
  return obj;
}

function createLinearOpModePseudo(interp) {
  const obj = interp.nativeToPseudo({});
  const setAsync = (name, impl) => {
    interp.setProperty(obj, name, interp.createAsyncFunction(impl));
  };
  const setNative = (n, fn) => interp.setProperty(obj, n, interp.createNativeFunction(fn));

  setAsync('waitForStart', (callback) => {
    if (stopRequested) {
      callback();
      return;
    }
    if (started) {
      callback();
      return;
    }
    pendingAsync = { kind: 'waitForStart', resume: callback };
    self.postMessage({ type: 'status', phase: 'WAIT_FOR_START' });
  });

  setAsync('sleep', (millis, callback) => {
    if (stopRequested) {
      callback();
      return;
    }
    const until = simTimeSec + Number(millis) / 1000;
    pendingAsync = { kind: 'sleep', until, resume: callback };
  });

  setAsync('idle', (callback) => {
    if (stopRequested) {
      callback();
      return;
    }
    pendingAsync = { kind: 'sleep', until: simTimeSec + 0.001, resume: callback };
  });

  setNative('opModeIsActive', () => started && !stopRequested);
  setNative('opModeInInit', () => !started && !stopRequested);
  setNative('isStarted', () => started);
  setNative('isStopRequested', () => stopRequested);
  setNative('getRuntime', () => simTimeSec);
  setNative('resetRuntime', () => {});
  setNative('requestOpModeStop', () => {
    stopRequested = true;
    stopFlag = true;
  });
  setNative('terminateOpModeNow', () => {
    stopRequested = true;
    stopFlag = true;
    throw new Error('terminateOpModeNow');
  });
  return obj;
}

function createTelemetryPseudo(interp) {
  const obj = interp.nativeToPseudo({});
  const setNative = (n, fn) => interp.setProperty(obj, n, interp.createNativeFunction(fn));
  setNative('addNumericData', (k, n) => {
    self.postMessage({ type: 'telemetryAdd', key: String(k), value: Number(n) });
  });
  setNative('addData', (k, v) => {
    self.postMessage({ type: 'telemetryAdd', key: String(k), value: v });
  });
  setNative('addLine', (t) => {
    self.postMessage({ type: 'telemetryAdd', key: '', value: String(t), line: true });
  });
  setNative('update', () => {
    self.postMessage({ type: 'telemetryUpdate' });
  });
  setNative('clear', () => {
    self.postMessage({ type: 'telemetryClear' });
  });
  setNative('speak', () => {
    throw new Error('Telemetry.speak wordt niet ondersteund in de MuJoCo-simulator.');
  });
  setNative('setDisplayFormat', () => {});
  setNative('setNumDecimalPlaces', () => {});
  setNative('setMsTransmissionInterval', () => {});
  setNative('getMsTransmissionInterval', () => 100);
  setNative('getNumDecimalPlaces', () => 3);
  return obj;
}

function createGamepadPseudo(interp, which) {
  const obj = interp.nativeToPseudo({});
  const read = (prop) => {
    const g = gamepadState[which] || {};
    if (prop in g) return g[prop];
    if (String(prop).endsWith('WasPressed') || String(prop).endsWith('WasReleased')) return false;
    return typeof g[prop] === 'boolean' ? false : 0;
  };
  const props = [
    'LeftStickX', 'LeftStickY', 'RightStickX', 'RightStickY',
    'LeftTrigger', 'RightTrigger',
    'A', 'B', 'X', 'Y', 'LeftBumper', 'RightBumper',
    'DpadUp', 'DpadDown', 'DpadLeft', 'DpadRight',
    'Back', 'Start', 'AtRest',
  ];
  for (const p of props) {
    interp.setProperty(
      obj,
      `get${p}`,
      interp.createNativeFunction(() => read(p)),
    );
  }
  // PlayStation-namen (REV Starter Bot-voorbeelden) = dezelfde knoppen als Xbox A/B/X/Y.
  const ALIAS = { Cross: 'A', Circle: 'B', Square: 'X', Triangle: 'Y', Options: 'Start', Share: 'Back' };
  const button = (p) => !!read(ALIAS[p] || p);
  for (const p of Object.keys(ALIAS)) {
    interp.setProperty(obj, `get${p}`, interp.createNativeFunction(() => button(p)));
  }
  // Trigger als knop (FTC Gamepad.right_trigger_pressed).
  for (const t of ['Left', 'Right']) {
    interp.setProperty(
      obj,
      `get${t}TriggerPressed`,
      interp.createNativeFunction(() => Number(read(`${t}Trigger`)) > 0.5),
    );
  }
  // xWasPressed / xWasReleased: true één keer per indrukken / loslaten (sinds de vorige vraag).
  const BUTTONS = ['A', 'B', 'X', 'Y', 'LeftBumper', 'RightBumper', 'DpadUp', 'DpadDown', 'DpadLeft', 'DpadRight',
    'Back', 'Start', ...Object.keys(ALIAS)];
  const lastPressed = Object.create(null);
  const lastReleased = Object.create(null);
  for (const p of BUTTONS) {
    interp.setProperty(obj, `get${p}WasPressed`, interp.createNativeFunction(() => {
      const now = button(p);
      const was = !!lastPressed[p];
      lastPressed[p] = now;
      return now && !was;
    }));
    interp.setProperty(obj, `get${p}WasReleased`, interp.createNativeFunction(() => {
      const now = button(p);
      const was = lastReleased[p] === undefined ? false : lastReleased[p];
      lastReleased[p] = now;
      return !now && was;
    }));
  }
  return obj;
}

function createVoltagePseudo(interp) {
  const obj = interp.nativeToPseudo({});
  interp.setProperty(
    obj,
    'getVoltage',
    interp.createNativeFunction(() => supplyVoltage),
  );
  return obj;
}

function createServoControllerPseudo(interp) {
  let pwm = true;
  const obj = interp.nativeToPseudo({});
  interp.setProperty(obj, 'pwmEnable', interp.createNativeFunction(() => { pwm = true; }));
  interp.setProperty(obj, 'pwmDisable', interp.createNativeFunction(() => { pwm = false; }));
  interp.setProperty(obj, 'getPwmStatus', interp.createNativeFunction(() => (pwm ? 'ENABLED' : 'DISABLED')));
  return obj;
}

function createRevModulePseudo(interp) {
  const obj = interp.nativeToPseudo({});
  interp.setProperty(obj, 'setBulkCachingMode', interp.createNativeFunction(() => {}));
  interp.setProperty(obj, 'getBulkCachingMode', interp.createNativeFunction(() => 'OFF'));
  interp.setProperty(obj, 'clearBulkCache', interp.createNativeFunction(() => {}));
  interp.setProperty(obj, 'getDeviceName', interp.createNativeFunction(() => 'Control Hub (gesimuleerd)'));
  return obj;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}


/** --- Simulated IMU / Vision bridges (inlined; classic worker, no ES imports) --- */

function nullOrJson(jsonString) {
  if (jsonString == null || jsonString === '') return null;
  return JSON.parse(String(jsonString));
}

function evalIfTruthy(o, code, defaultValue) {
  if (!o) return defaultValue;
  // Native eval — aprilTagAccess etc. hang on globalThis below.
  return (0, eval)(String(code));
}

function isAngleRadians(angleUnit) {
  const u = String(angleUnit || 'DEGREES').toUpperCase();
  return u === 'RADIANS' || u === 'RADIAN';
}

function createImuPseudo(interp) {
  let yawOffsetRad = 0;
  const raw = () =>
    sensorState.imuAsIMU || {
      yawRad: 0,
      pitchRad: 0,
      rollRad: 0,
      wx: 0,
      wy: 0,
      wz: 0,
    };
  const yawRad = () => raw().yawRad - yawOffsetRad;
  const RAD2DEG = 180 / Math.PI;

  const obj = interp.nativeToPseudo({});
  const setNative = (n, fn) => interp.setProperty(obj, n, interp.createNativeFunction(fn));

  setNative('initialize', () => true);
  setNative('getRobotYawPitchRollAngles', () => {
    const r = raw();
    return interp.nativeToPseudo({
      __type: 'YawPitchRollAngles',
      yawRad: yawRad(),
      pitchRad: r.pitchRad,
      rollRad: r.rollRad,
      yaw: yawRad() * RAD2DEG,
      pitch: r.pitchRad * RAD2DEG,
      roll: r.rollRad * RAD2DEG,
    });
  });
  setNative('getRobotOrientation', (_a, _b, angleUnit) => {
    const r = raw();
    const k = isAngleRadians(angleUnit) ? 1 : RAD2DEG;
    return interp.nativeToPseudo({
      __type: 'Orientation',
      firstAngle: yawRad() * k,
      secondAngle: r.pitchRad * k,
      thirdAngle: r.rollRad * k,
      yaw: yawRad() * k,
      pitch: r.pitchRad * k,
      roll: r.rollRad * k,
      heading: yawRad() * k,
    });
  });
  setNative('getRobotAngularVelocity', (angleUnit) => {
    const r = raw();
    const k = isAngleRadians(angleUnit) ? 1 : RAD2DEG;
    return interp.nativeToPseudo({
      __type: 'AngularVelocity',
      x: (r.wx || 0) * k,
      y: (r.wy || 0) * k,
      z: (r.wz || 0) * k,
      xRotationRate: (r.wx || 0) * k,
      yRotationRate: (r.wy || 0) * k,
      zRotationRate: (r.wz || 0) * k,
    });
  });
  setNative('getRobotOrientationAsQuaternion', () => {
    const y = yawRad();
    const r = raw();
    const p = r.pitchRad;
    const rr = r.rollRad;
    const cy = Math.cos(y * 0.5);
    const sy = Math.sin(y * 0.5);
    const cp = Math.cos(p * 0.5);
    const sp = Math.sin(p * 0.5);
    const cr = Math.cos(rr * 0.5);
    const sr = Math.sin(rr * 0.5);
    return interp.nativeToPseudo({
      w: cr * cp * cy + sr * sp * sy,
      x: sr * cp * cy - cr * sp * sy,
      y: cr * sp * cy + sr * cp * sy,
      z: cr * cp * sy - sr * sp * cy,
    });
  });
  setNative('resetYaw', () => {
    yawOffsetRad = raw().yawRad;
  });
  return obj;
}

function createYawPitchRollAccessPseudo(interp) {
  const RAD2DEG = 180 / Math.PI;
  const obj = interp.nativeToPseudo({});
  const readRad = (o, keyRad, keyDeg) => {
    const n = interp.pseudoToNative(o) || {};
    if (typeof n[keyRad] === 'number') return n[keyRad];
    if (typeof n[keyDeg] === 'number') return n[keyDeg] / RAD2DEG;
    return 0;
  };
  const get = (o, keyRad, keyDeg, angleUnit) => {
    const rad = readRad(o, keyRad, keyDeg);
    return isAngleRadians(angleUnit) ? rad : rad * RAD2DEG;
  };
  const setNative = (n, fn) => interp.setProperty(obj, n, interp.createNativeFunction(fn));
  setNative('getYaw', (o, u) => get(o, 'yawRad', 'yaw', u || 'DEGREES'));
  setNative('getPitch', (o, u) => get(o, 'pitchRad', 'pitch', u || 'DEGREES'));
  setNative('getRoll', (o, u) => get(o, 'rollRad', 'roll', u || 'DEGREES'));
  return obj;
}

function createAprilTagAccessNative() {
  let lastFreshGen = -1;
  const parseMaybe = (arg) => {
    if (arg == null) return null;
    if (typeof arg === 'string') {
      try {
        return JSON.parse(arg);
      } catch {
        return arg;
      }
    }
    return arg;
  };
  const emptyLib = () => ({ __type: 'AprilTagLibrary', tags: [] });
  return {
    easyCreateWithDefaults() {
      return { __type: 'AprilTagProcessor', decimation: 3 };
    },
    createAprilTagProcessorBuilder() {
      return { __type: 'AprilTagProcessor.Builder', _cfg: {} };
    },
    setDrawAxes(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), drawAxes: v };
    },
    setDrawCubeProjection(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), drawCube: v };
    },
    setDrawTagOutline(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), drawOutline: v };
    },
    setDrawTagID(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), drawId: v };
    },
    setCameraPose() {},
    setLensIntrinsics() {},
    setSuppressCalibrationWarnings(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), suppress: v };
    },
    setNumThreads(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), threads: v };
    },
    setOutputUnits() {},
    setTagFamily(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), family: v };
    },
    setTagLibrary(b, v) {
      if (b) b._cfg = { ...(b._cfg || {}), library: v };
    },
    buildAprilTagProcessor(b) {
      return { __type: 'AprilTagProcessor', decimation: 3, ...((b && b._cfg) || {}) };
    },
    setDecimation(p, d) {
      if (p) p.decimation = d;
    },
    setPoseSolver(p, s) {
      if (p) p.poseSolver = s;
    },
    getPerTagAvgPoseSolveTime() {
      return 0;
    },
    getDetections() {
      if (!cameraIsActive('Webcam 1')) return '[]';
      const snap = sensorState.aprilTagDetections || { json: '[]' };
      return typeof snap.json === 'string' ? snap.json : JSON.stringify(snap.json || []);
    },
    getFreshDetections() {
      if (!cameraIsActive('Webcam 1')) return null;
      const snap = sensorState.aprilTagDetections || { json: '[]', generation: 0 };
      const gen = snap.generation ?? 0;
      const json = typeof snap.json === 'string' ? snap.json : JSON.stringify(snap.json || []);
      if (gen === lastFreshGen) return null;
      lastFreshGen = gen;
      return json;
    },
    createAprilTagPoseFtc(_m, _t, _p, jsonArg) {
      return (
        parseMaybe(jsonArg) || {
          x: 0,
          y: 0,
          z: 0,
          yaw: 0,
          pitch: 0,
          roll: 0,
          range: 0,
          bearing: 0,
          elevation: 0,
        }
      );
    },
    createAprilTagPoseRaw(_m, _t, _p, jsonArg) {
      return parseMaybe(jsonArg) || { x: 0, y: 0, z: 0 };
    },
    createAprilTagPoseRobot(_m, _t, _p, jsonArg) {
      return (
        parseMaybe(jsonArg) || {
          position: { x: 0, y: 0, z: 0 },
          orientation: { pitch: 0, roll: 0, yaw: 0 },
        }
      );
    },
    createMatrixF(_m, _t, _p, jsonArg) {
      return parseMaybe(jsonArg) || [];
    },
    createQuaternion(_m, _t, _p, jsonArg) {
      return parseMaybe(jsonArg) || { w: 1, x: 0, y: 0, z: 0 };
    },
    createVectorF(_m, _t, _p, jsonArg) {
      return parseMaybe(jsonArg) || [];
    },
    createMetadata() {
      return { __type: 'AprilTagMetadata', id: -1 };
    },
    createMetadata_withoutPoseInfo() {
      return { __type: 'AprilTagMetadata', id: -1 };
    },
    getCurrentGameTagLibrary: emptyLib,
    getCenterStageTagLibrary: emptyLib,
    getIntoTheDeepTagLibrary: emptyLib,
    getDecodeTagLibrary: emptyLib,
    getBioBuzzTagLibrary: emptyLib,
    getSampleTagLibrary: emptyLib,
    createAprilTagLibraryBuilder() {
      return { __type: 'AprilTagLibrary.Builder', tags: [] };
    },
    setAllowOverwrite() {},
    addTag() {},
    addTag_WithMetadata() {},
    addTag_withoutPoseInfo() {},
    addTags() {},
    buildAprilTagLibrary(b) {
      return { __type: 'AprilTagLibrary', tags: (b && b.tags) || [] };
    },
    lookupTag() {
      return null;
    },
  };
}


const DEFAULT_EXPOSURE_NS = 10e6;

function cameraUnitName(unit) {
  if (unit == null) return 'NANOSECONDS';
  if (typeof unit === 'string') return unit.toUpperCase();
  if (typeof unit === 'object') {
    if (typeof unit.name === 'string') return unit.name.toUpperCase();
    if (typeof unit.toString === 'function') {
      const s = String(unit.toString());
      const m = s.match(/(NANOSECONDS|MILLISECONDS|MICROSECONDS|SECONDS|MINUTES|HOURS|DAYS)/i);
      if (m) return m[1].toUpperCase();
      return s.toUpperCase();
    }
  }
  return String(unit).toUpperCase();
}

function toNanoseconds(duration, unit) {
  const d = Number(duration) || 0;
  switch (cameraUnitName(unit)) {
    case 'NANOSECONDS':
    case 'NANOSECOND':
      return d;
    case 'MICROSECONDS':
    case 'MICROSECOND':
      return d * 1e3;
    case 'MILLISECONDS':
    case 'MILLISECOND':
      return d * 1e6;
    case 'SECONDS':
    case 'SECOND':
      return d * 1e9;
    case 'MINUTES':
    case 'MINUTE':
      return d * 60e9;
    case 'HOURS':
    case 'HOUR':
      return d * 3600e9;
    case 'DAYS':
    case 'DAY':
      return d * 86400e9;
    default:
      return d;
  }
}

function fromNanoseconds(ns, unit) {
  const n = Number(ns) || 0;
  switch (cameraUnitName(unit)) {
    case 'NANOSECONDS':
    case 'NANOSECOND':
      return n;
    case 'MICROSECONDS':
    case 'MICROSECOND':
      return n / 1e3;
    case 'MILLISECONDS':
    case 'MILLISECOND':
      return n / 1e6;
    case 'SECONDS':
    case 'SECOND':
      return n / 1e9;
    case 'MINUTES':
    case 'MINUTE':
      return n / 60e9;
    case 'HOURS':
    case 'HOUR':
      return n / 3600e9;
    case 'DAYS':
    case 'DAY':
      return n / 86400e9;
    default:
      return n;
  }
}

function createExposureControlNative() {
  return {
    __type: 'ExposureControl',
    mode: 'ContinuousAuto',
    exposureNs: DEFAULT_EXPOSURE_NS,
    minExposureNs: 1e3,
    maxExposureNs: 100e6,
    aePriority: true,
  };
}

function createGainControlNative() {
  return { __type: 'GainControl', gain: 0, minGain: 0, maxGain: 100 };
}

function createFocusControlNative() {
  return {
    __type: 'FocusControl',
    mode: 'ContinuousAuto',
    focusLength: 1.0,
    minFocusLength: 0.1,
    maxFocusLength: 10.0,
  };
}

function createWhiteBalanceControlNative() {
  return {
    __type: 'WhiteBalanceControl',
    mode: 'AUTO',
    temperature: 5500,
    minTemperature: 2000,
    maxTemperature: 10000,
  };
}

function createPtzControlNative() {
  return {
    __type: 'PtzControl',
    pan: 0,
    tilt: 0,
    minPan: -100,
    maxPan: 100,
    minTilt: -100,
    maxTilt: 100,
    zoom: 1,
    minZoom: 1,
    maxZoom: 10,
  };
}

function ensureCtrl(ctrl, factory) {
  return ctrl && typeof ctrl === 'object' ? ctrl : factory();
}

function parsePanTiltHolder(holder) {
  if (holder == null) return { pan: 0, tilt: 0 };
  if (typeof holder === 'string') {
    try {
      const o = JSON.parse(holder);
      return { pan: Number(o.pan) || 0, tilt: Number(o.tilt) || 0 };
    } catch (_) {
      return { pan: 0, tilt: 0 };
    }
  }
  if (typeof holder === 'object') {
    return { pan: Number(holder.pan) || 0, tilt: Number(holder.tilt) || 0 };
  }
  return { pan: 0, tilt: 0 };
}

const exposureControlAccessNative = {
  getMode(ctrl) {
    return ensureCtrl(ctrl, createExposureControlNative).mode;
  },
  setMode(ctrl, mode) {
    const c = ensureCtrl(ctrl, createExposureControlNative);
    c.mode = mode != null ? String(mode) : c.mode;
    return true;
  },
  isModeSupported() {
    return true;
  },
  getExposure(ctrl, unit) {
    return fromNanoseconds(ensureCtrl(ctrl, createExposureControlNative).exposureNs, unit);
  },
  getMinExposure(ctrl, unit) {
    return fromNanoseconds(ensureCtrl(ctrl, createExposureControlNative).minExposureNs, unit);
  },
  getMaxExposure(ctrl, unit) {
    return fromNanoseconds(ensureCtrl(ctrl, createExposureControlNative).maxExposureNs, unit);
  },
  setExposure(ctrl, duration, unit) {
    const c = ensureCtrl(ctrl, createExposureControlNative);
    c.exposureNs = toNanoseconds(duration, unit);
    return true;
  },
  isExposureSupported() {
    return true;
  },
  getAePriority(ctrl) {
    return !!ensureCtrl(ctrl, createExposureControlNative).aePriority;
  },
  setAePriority(ctrl, priority) {
    const c = ensureCtrl(ctrl, createExposureControlNative);
    c.aePriority = !!priority;
    return true;
  },
};

const gainControlAccessNative = {
  getGain(ctrl) {
    return ensureCtrl(ctrl, createGainControlNative).gain;
  },
  getMinGain(ctrl) {
    return ensureCtrl(ctrl, createGainControlNative).minGain;
  },
  getMaxGain(ctrl) {
    return ensureCtrl(ctrl, createGainControlNative).maxGain;
  },
  setGain(ctrl, gain) {
    const c = ensureCtrl(ctrl, createGainControlNative);
    c.gain = Number(gain) || 0;
    return true;
  },
};

const focusControlAccessNative = {
  getMode(ctrl) {
    return ensureCtrl(ctrl, createFocusControlNative).mode;
  },
  setMode(ctrl, mode) {
    const c = ensureCtrl(ctrl, createFocusControlNative);
    c.mode = mode != null ? String(mode) : c.mode;
    return true;
  },
  isModeSupported() {
    return true;
  },
  getFocusLength(ctrl) {
    return ensureCtrl(ctrl, createFocusControlNative).focusLength;
  },
  getMinFocusLength(ctrl) {
    return ensureCtrl(ctrl, createFocusControlNative).minFocusLength;
  },
  getMaxFocusLength(ctrl) {
    return ensureCtrl(ctrl, createFocusControlNative).maxFocusLength;
  },
  setFocusLength(ctrl, length) {
    const c = ensureCtrl(ctrl, createFocusControlNative);
    c.focusLength = Number(length);
    return true;
  },
  isFocusLengthSupported() {
    return true;
  },
};

const whiteBalanceControlAccessNative = {
  getMode(ctrl) {
    return ensureCtrl(ctrl, createWhiteBalanceControlNative).mode;
  },
  setMode(ctrl, mode) {
    const c = ensureCtrl(ctrl, createWhiteBalanceControlNative);
    c.mode = mode != null ? String(mode) : c.mode;
    return true;
  },
  getWhiteBalanceTemperature(ctrl) {
    return ensureCtrl(ctrl, createWhiteBalanceControlNative).temperature;
  },
  getMinWhiteBalanceTemperature(ctrl) {
    return ensureCtrl(ctrl, createWhiteBalanceControlNative).minTemperature;
  },
  getMaxWhiteBalanceTemperature(ctrl) {
    return ensureCtrl(ctrl, createWhiteBalanceControlNative).maxTemperature;
  },
  setWhiteBalanceTemperature(ctrl, kelvin) {
    const c = ensureCtrl(ctrl, createWhiteBalanceControlNative);
    c.temperature = Number(kelvin) || 0;
    return true;
  },
};

const ptzControlAccessNative = {
  getPanTilt(ctrl) {
    const c = ensureCtrl(ctrl, createPtzControlNative);
    return JSON.stringify({ pan: c.pan, tilt: c.tilt });
  },
  getMinPanTilt(ctrl) {
    const c = ensureCtrl(ctrl, createPtzControlNative);
    return JSON.stringify({ pan: c.minPan, tilt: c.minTilt });
  },
  getMaxPanTilt(ctrl) {
    const c = ensureCtrl(ctrl, createPtzControlNative);
    return JSON.stringify({ pan: c.maxPan, tilt: c.maxTilt });
  },
  setPanTilt(ctrl, holder) {
    const c = ensureCtrl(ctrl, createPtzControlNative);
    const pt = parsePanTiltHolder(holder);
    c.pan = pt.pan;
    c.tilt = pt.tilt;
    return true;
  },
  getZoom(ctrl) {
    return ensureCtrl(ctrl, createPtzControlNative).zoom;
  },
  getMinZoom(ctrl) {
    return ensureCtrl(ctrl, createPtzControlNative).minZoom;
  },
  getMaxZoom(ctrl) {
    return ensureCtrl(ctrl, createPtzControlNative).maxZoom;
  },
  setZoom(ctrl, zoom) {
    const c = ensureCtrl(ctrl, createPtzControlNative);
    c.zoom = Number(zoom) || 0;
    return true;
  },
};

function createVisionPortalAccessNative() {
  const controlCache = new Map();
  const st = (p) => visionState(p) || { streaming: true, legacy: true };
  /** Nieuw portal (net als VisionPortalImpl): live-view-container claimen, daarna evt. streamen. */
  const makePortal = (camera, processors, cfg = {}) => {
    // Builder-standaard: live view aan in DEFAULT_VIEW_CONTAINER_ID; enableLiveView(false) → geen view (0).
    let viewId = cfg.containerId != null ? Number(cfg.containerId) : (cfg.liveView === false ? 0 : DEFAULT_VIEW_CONTAINER_ID);
    if (cfg.containerId == null && cfg.liveView === true) viewId = DEFAULT_VIEW_CONTAINER_ID;
    if (viewId !== 0) {
      if (viewsInUse.includes(viewId)) {
        if (viewId === DEFAULT_VIEW_CONTAINER_ID) {
          throw new Error('IllegalStateException - When using multiple vision portals, you MUST use setLiveViewContainerId(int), NOT enableLiveView(bool)');
        }
        throw new Error('IllegalStateException - User code attempted to set up multiple LiveViews with the same View ID. If you are using makeMultiPortalView(...), make sure you are using different index values on the returned array for each portal.');
      }
      viewsInUse.push(viewId);
    }
    const ps = {
      streaming: false,
      closed: false,
      viewId,
      camera,
      active: camera && camera.__type === 'SwitchableCameraName' ? (camera.members || [])[0] || null : null,
    };
    const h = visionHandle('VisionPortal', ps);
    simPortals.push(ps);
    if (cfg.autoStart !== false) startPortalStream(ps);
    return { ...h, camera, processors };
  };
  const ensurePortalControls = (portal) => {
    const key = portal && typeof portal === 'object' ? (portal.__handle != null ? portal.__handle : portal) : null;
    if (!key) {
      return {
        exposure: createExposureControlNative(),
        focus: createFocusControlNative(),
        gain: createGainControlNative(),
        ptz: createPtzControlNative(),
        whiteBalance: createWhiteBalanceControlNative(),
      };
    }
    if (!controlCache.has(key)) {
      controlCache.set(key, {
        exposure: createExposureControlNative(),
        focus: createFocusControlNative(),
        gain: createGainControlNative(),
        ptz: createPtzControlNative(),
        whiteBalance: createWhiteBalanceControlNative(),
      });
    }
    return controlCache.get(key);
  };
  const unsupported = (name) => {
    throw new Error(
      'Niet ondersteund in MuJoCo-simulator (simulated VisionPortal): visionPortalAccess.' +
        name +
        '()',
    );
  };
  return {
    easyCreateWithDefaults_oneProcessor(camera, processor) {
      return makePortal(camera, processor ? [processor] : []);
    },
    easyCreateWithDefaults_twoProcessors(camera, p1, p2) {
      return makePortal(camera, [p1, p2].filter(Boolean));
    },
    createBuilder() {
      // Handle (net als ColorBlobLocator.Builder): setters wijzigen de native staat, zodat build()
      // ziet wat er gezet is ondanks dat de interpreter argumenten als kopie doorgeeft.
      return visionHandle('VisionPortal.Builder', { cfg: { processors: [] } });
    },
    setCamera(b, camera) {
      const cfg = vpCfg(b);
      if (cfg) cfg.camera = camera;
    },
    setStreamFormat(b, fmt) {
      const cfg = vpCfg(b);
      if (cfg) cfg.streamFormat = fmt;
    },
    enableLiveView(b, v) {
      const cfg = vpCfg(b);
      if (cfg) cfg.liveView = v;
    },
    setAutoStopLiveView(b, v) {
      const cfg = vpCfg(b);
      if (cfg) cfg.autoStop = v;
    },
    setAutoStartStreamOnBuild(b, v) {
      const cfg = vpCfg(b);
      if (cfg) cfg.autoStart = v;
    },
    setShowStatsOverlay(b, v) {
      const cfg = vpCfg(b);
      if (cfg) cfg.stats = v;
    },
    setLiveViewContainerId(b, id) {
      const cfg = vpCfg(b);
      if (cfg) cfg.containerId = id;
    },
    setCameraResolution(b, width, height) {
      // De sim krijgt de resolutie direct (beeldverhouding → zichtveld van PiP/detectie).
      const w = Math.round(Number(width));
      const h = Math.round(Number(height));
      if (!(w >= 16 && h >= 16 && w <= 8192 && h <= 8192)) return;
      const cfg = vpCfg(b);
      if (cfg) cfg.resolution = { width: w, height: h };
      pub({ jsId: '__camera', type: 'cameraResolution', width: w, height: h });
    },
    addProcessor(b, processor) {
      const cfg = vpCfg(b);
      if (cfg) cfg.processors = [...(cfg.processors || []), processor];
    },
    build(b) {
      const cfg = vpCfg(b) || {};
      // Net als de echte FTC SDK (VisionPortal.Builder.build).
      if (cfg.camera == null) throw new Error("IllegalArgumentException - You can't build a vision portal without setting a camera!");
      return makePortal(cfg.camera, cfg.processors || [], cfg);
    },
    getCameraState(p) {
      const ps = st(p);
      if (ps.closed) return 'CAMERA_DEVICE_CLOSED';
      if (ps.legacy) return ps.streaming ? 'STREAMING' : 'CAMERA_DEVICE_CLOSED';
      return ps.streaming ? 'STREAMING' : 'CAMERA_DEVICE_READY';
    },
    stopStreaming(p) {
      const ps = st(p);
      ps.streaming = false;
      if (!ps.legacy && simActiveCamera === portalActiveName(ps)) setSimActiveCamera(null);
    },
    resumeStreaming(p) {
      const ps = st(p);
      if (ps.legacy) { ps.streaming = true; return; }
      if (!ps.closed) startPortalStream(ps);
    },
    stopLiveView() {},
    resumeLiveView() {},
    getFps() {
      return 30;
    },
    setProcessorEnabled(_p, processor, enabled) {
      const s = visionState(processor);
      if (s) s.enabled = !!enabled;
      else if (processor) processor.enabled = !!enabled;
    },
    getProcessorEnabled(_p, processor) {
      const s = visionState(processor);
      if (s) return s.enabled !== false;
      return processor ? processor.enabled !== false : false;
    },
    close(p) {
      const ps = st(p);
      if (!ps.legacy && simActiveCamera === portalActiveName(ps) && ps.streaming) setSimActiveCamera(null);
      ps.streaming = false;
      ps.closed = true;
      viewsInUse = viewsInUse.filter((v) => v !== ps.viewId);
      simPortals = simPortals.filter((o) => o !== ps);
    },
    saveNextFrameRaw() {
      unsupported('saveNextFrameRaw');
    },
    getExposureControl(portal) {
      return ensurePortalControls(portal).exposure;
    },
    getFocusControl(portal) {
      return ensurePortalControls(portal).focus;
    },
    getGainControl(portal) {
      return ensurePortalControls(portal).gain;
    },
    getPtzControl(portal) {
      return ensurePortalControls(portal).ptz;
    },
    getWhiteBalanceControl(portal) {
      return ensurePortalControls(portal).whiteBalance;
    },
    setActiveCamera(p, webcamName) {
      // Net als VisionPortalImpl.setActiveCamera: alleen voor een switchable camera.
      const ps = st(p);
      if (!ps.camera || ps.camera.__type !== 'SwitchableCameraName') {
        throw new Error('UnsupportedOperationException - setActiveCamera is only supported for switchable webcams');
      }
      const name = webcamName && webcamName.name;
      if (!name || !(ps.camera.members || []).includes(name)) {
        throw new Error('IllegalArgumentException - setActiveCamera: camera is not a member of the switchable camera');
      }
      ps.active = name;
      if (ps.streaming) setSimActiveCamera(name);
    },
    getActiveCamera(p) {
      const ps = st(p);
      if (!ps.camera || ps.camera.__type !== 'SwitchableCameraName') {
        throw new Error('UnsupportedOperationException - getActiveCamera is only supported for switchable webcams');
      }
      return ps.active ? { __type: 'WebcamName', name: ps.active } : null;
    },
    cameraStreamServer_setSource() {},
    makeMultiPortalView(count) {
      const n = Math.max(0, Math.round(Number(count) || 0));
      return Array.from({ length: n }, (_, i) => 1001 + i);
    },
    cameraCompatibilityManager_addQuirk() {},
    cameraCompatibilityManager_removeQuirk() {},
    cameraCompatibilityManager_getQuirks() {
      return [];
    },
  };
}

/**
 * Vision objects (ColorBlobLocator builders/processors/filters) cross the JS-Interpreter boundary as
 * copies (pseudoToNative/nativeToPseudo), so mutations on an argument would be lost. They therefore
 * travel as `{ __type, __handle }` and their state lives here. Reset per OpMode in bindSimulatedSensors.
 */
let visionHandles = new Map();
let nextVisionHandle = 1;

/**
 * Sim-camerastaat per OpMode. Net als op de robot (één USB-camerastream tegelijk) is er in de sim
 * altijd maar ÉÉN camera actief: die van het portal dat het laatst is gaan streamen; bij een
 * switchable camera het lid dat met setActiveCamera is gekozen. AprilTags zien alleen iets als
 * Webcam 1 (voor) actief is, de ColorBlobLocator alleen met de camera die de POLLEN-blobs levert.
 * viewsInUse = de live-view-containers van open portals (VisionPortalImpl.viewsInUse in de SDK).
 */
const DEFAULT_VIEW_CONTAINER_ID = -1;
let simPortals = [];
let viewsInUse = [];
let simActiveCamera = null;
function resetSimCameras() {
  simPortals = [];
  viewsInUse = [];
  simActiveCamera = null;
}
function portalActiveName(ps) {
  if (!ps || !ps.camera) return null;
  return ps.camera.__type === 'SwitchableCameraName' ? ps.active : ps.camera.name;
}
function setSimActiveCamera(name) {
  simActiveCamera = name || null;
  if (simActiveCamera) pub({ jsId: '__activeCamera', type: 'activeCamera', camera: simActiveCamera });
}
/** Portal ps gaat streamen → wordt de enige actieve camera; andere streamende portals stoppen. */
function startPortalStream(ps) {
  for (const o of simPortals) if (o !== ps && o.streaming) o.streaming = false;
  ps.streaming = true;
  setSimActiveCamera(portalActiveName(ps));
}
/** Ziet een processor beeld van camera `name`? (alleen als dat de actieve camera is) */
function cameraIsActive(name) {
  if (!simPortals.length) return true; // geen VisionPortal (oude tests / directe processor-calls)
  return simActiveCamera === name && simPortals.some((ps) => ps.streaming && portalActiveName(ps) === name);
}
function visionHandle(type, state) {
  const id = nextVisionHandle++;
  visionHandles.set(id, state);
  return { __type: type, __handle: id };
}
function visionState(obj) {
  if (obj && typeof obj === 'object' && obj.__handle != null) return visionHandles.get(obj.__handle) || null;
  return null;
}

const vpCfg = (b) => { const s = visionState(b); return s ? s.cfg : (b && b._cfg) || null; };

const COLOR_BLOB_VALUE_KEY = {
  BY_CONTOUR_AREA: 'ContourArea', BY_DENSITY: 'Density',
  BY_ASPECT_RATIO: 'AspectRatio', BY_ARC_LENGTH: 'ArcLength',
  BY_CIRCULARITY: 'Circularity',
};

/**
 * Verplichte setters van ColorBlobLocatorProcessor.Builder.build() in FTC SDK 12 (Vision-12.0.0.aar):
 * ROI (standaard ImageRegion.entireFrame(), dus alleen fout na setRoi(null)), target color range,
 * contour mode. Geeft de foutmelding van de SDK terug, of null als build() slaagt.
 */
function colorBlobBuilderMissing(cfg) {
  if (!cfg) return 'You must set a color range!';
  if ('roi' in cfg && cfg.roi == null) return 'You must set a region of interest!';
  if (cfg.targetColorRange == null) return 'You must set a color range!';
  if (cfg.contourMode == null) return 'You must set a contour mode!';
  return null;
}

function createColorBlobLocatorAccessNative() {
  const valueKey = COLOR_BLOB_VALUE_KEY;
  const cfgOf = (b) => { const s = visionState(b); return s ? s.cfg : null; };
  const set = (b, key, value) => { const cfg = cfgOf(b); if (cfg) cfg[key] = value; };
  const api = {
    createColorBlobLocatorProcessorBuilder: () => visionHandle('ColorBlobLocatorProcessor.Builder', { cfg: {} }),
    buildColorBlobLocatorProcessor: (b) => {
      // Net als de echte FTC SDK (ColorBlobLocatorProcessor.Builder.build): zelfde checks, zelfde volgorde.
      const cfg = cfgOf(b);
      const missing = colorBlobBuilderMissing(cfg);
      if (missing) throw new Error(`IllegalArgumentException - ${missing}`);
      return visionHandle('ColorBlobLocatorProcessor', { enabled: true, filters: [], sort: null, ...cfg });
    },
    addFilter(p, f) {
      const s = visionState(p);
      if (s && f) s.filters = [...s.filters, f];
    },
    removeFilter(p, f) {
      const s = visionState(p);
      if (s && f) s.filters = s.filters.filter((x) => x.__handle !== f.__handle);
    },
    removeAllFilters(p) { const s = visionState(p); if (s) s.filters = []; },
    setSort(p, sort) { const s = visionState(p); if (s) s.sort = sort; },
    createColorBlobLocatorProcessorBlobFilter: (criteria, minValue, maxValue) => {
      const f = { criteria, minValue, maxValue };
      return { ...f, ...visionHandle('ColorBlobLocatorProcessor.BlobFilter', f) };
    },
    createColorBlobLocatorProcessorBlobSort: (criteria, sortOrder) => ({ criteria, sortOrder }),
    getBlobs(processor) {
      const s = visionState(processor);
      if (!s || s.enabled === false) return '[]';
      const namedColor = s.targetColorRange && s.targetColorRange.name;
      if (namedColor && namedColor !== 'YELLOW') return '[]';
      const snap = sensorState.colorBlobDetections || { json: '[]' };
      if (!cameraIsActive(snap.camera || 'Webcam 2')) return '[]';
      let blobs = typeof snap.json === 'string' ? JSON.parse(snap.json) : (snap.json || []);
      const roi = s.roi;
      if (roi && roi.units !== 'ENTIRE') {
        // Unity-coördinaten (−1…1) → pixels van het actuele camerabeeld (setCameraResolution).
        const hw = (Number(snap.width) > 0 ? Number(snap.width) : 640) / 2;
        const hh = (Number(snap.height) > 0 ? Number(snap.height) : 480) / 2;
        const bounds = roi.units === 'UNITY'
          ? { left: hw * (roi.left + 1), right: hw * (roi.right + 1), top: hh * (1 - roi.top), bottom: hh * (1 - roi.bottom) }
          : roi;
        blobs = blobs.filter((b) => {
          const c = b.Circle;
          return c && c.X >= bounds.left && c.X <= bounds.right && c.Y >= bounds.top && c.Y <= bounds.bottom;
        });
      }
      for (const f of s.filters) {
        const key = valueKey[f.criteria];
        if (key) blobs = blobs.filter((b) => b[key] >= f.minValue && b[key] <= f.maxValue);
      }
      const key = s.sort && valueKey[s.sort.criteria];
      if (key) blobs.sort((a, b) => (s.sort.sortOrder === 'ASCENDING' ? 1 : -1) * (a[key] - b[key]));
      return JSON.stringify(blobs);
    },
  };
  for (const key of ['DrawContours', 'BoxFitColor', 'CircleFitColor', 'RoiColor', 'ContourColor',
    'TargetColorRange', 'ContourMode', 'Roi', 'BlurSize', 'MorphOperationType', 'ErodeSize', 'DilateSize']) {
    api[`set${key}`] = (b, value) => set(b, key.charAt(0).toLowerCase() + key.slice(1), value);
  }
  return api;
}

/**
 * Global helpers emitted by the ColorBlobLocatorProcessor.Util blocks (colorBlobsFilterByArea(...) etc.).
 * Like the Java Util methods they modify the passed (interpreter) list in place.
 */
function bindColorBlobUtil(interp, globalObject) {
  const readList = (list) => {
    const n = Number(interp.getProperty(list, 'length')) || 0;
    const items = [];
    for (let i = 0; i < n; i++) {
      const el = interp.getProperty(list, i);
      let nat = null;
      try { nat = interp.pseudoToNative(el); } catch (_) { nat = null; }
      items.push({ el, nat });
    }
    return items;
  };
  const writeList = (list, items) => {
    items.forEach((it, i) => interp.setProperty(list, i, it.el));
    interp.setProperty(list, 'length', items.length);
  };
  const value = (it, key) => Number(it.nat && it.nat[key]);
  const filterBy = (key, min, max, list) => {
    if (!key || !list || list.class !== 'Array') return;
    writeList(list, readList(list).filter((it) => value(it, key) >= min && value(it, key) <= max));
  };
  const sortBy = (key, order, list) => {
    if (!key || !list || list.class !== 'Array') return;
    const sign = String(order) === 'ASCENDING' ? 1 : -1;
    writeList(list, readList(list).sort((a, b) => sign * (value(a, key) - value(b, key))));
  };
  const fns = {
    colorBlobsFilterByCriteria: (c, min, max, list) => filterBy(COLOR_BLOB_VALUE_KEY[c], min, max, list),
    colorBlobsSortByCriteria: (c, order, list) => sortBy(COLOR_BLOB_VALUE_KEY[c], order, list),
    colorBlobsFilterByArea: (min, max, list) => filterBy('ContourArea', min, max, list),
    colorBlobsSortByArea: (order, list) => sortBy('ContourArea', order, list),
    colorBlobsFilterByDensity: (min, max, list) => filterBy('Density', min, max, list),
    colorBlobsSortByDensity: (order, list) => sortBy('Density', order, list),
    colorBlobsFilterByAspectRatio: (min, max, list) => filterBy('AspectRatio', min, max, list),
    colorBlobsSortByAspectRatio: (order, list) => sortBy('AspectRatio', order, list),
  };
  for (const [name, fn] of Object.entries(fns)) {
    interp.setProperty(globalObject, name, interp.createNativeFunction(fn));
  }
  // BlobFilter/BlobSort getter blocks: getObjectViaJson(miscAccess, obj).criteria — our objects are plain already.
  interp.setProperty(globalObject, 'getObjectViaJson', interp.createNativeFunction((_misc, obj) => obj));
}

function createElapsedTimeAccessNative() {
  const normalizeResolution = (resolution) => {
    if (resolution == null) return 'SECONDS';
    if (typeof resolution === 'object' && resolution !== null) {
      const s = resolution.name || resolution.resolution || String(resolution);
      return String(s).toUpperCase().includes('MILLI') ? 'MILLISECONDS' : 'SECONDS';
    }
    const s = String(resolution).toUpperCase();
    return s.includes('MILLI') ? 'MILLISECONDS' : 'SECONDS';
  };
  const parseStartSec = (startTime) => {
    if (startTime == null || startTime === '') return simTimeSec || 0;
    const n = Number(startTime);
    if (!Number.isFinite(n)) return simTimeSec || 0;
    if (Math.abs(n) > 1e12) return n / 1e9;
    return n;
  };
  const elapsedSec = (t) => {
    const start = t && typeof t.startSec === 'number' ? t.startSec : 0;
    return (simTimeSec || 0) - start;
  };
  return {
    create() {
      return { startSec: simTimeSec || 0, resolution: 'SECONDS' };
    },
    create_withStartTime(startTime) {
      return { startSec: parseStartSec(startTime), resolution: 'SECONDS' };
    },
    create_withResolution(resolution) {
      return { startSec: simTimeSec || 0, resolution: normalizeResolution(resolution) };
    },
    getStartTime(t) {
      const start = t && typeof t.startSec === 'number' ? t.startSec : 0;
      return normalizeResolution(t && t.resolution) === 'MILLISECONDS' ? start * 1000 : start;
    },
    getTime(t) {
      const sec = elapsedSec(t);
      return normalizeResolution(t && t.resolution) === 'MILLISECONDS' ? sec * 1000 : sec;
    },
    getSeconds(t) {
      return elapsedSec(t);
    },
    getMilliseconds(t) {
      return elapsedSec(t) * 1000;
    },
    getResolution(t) {
      return normalizeResolution(t && t.resolution);
    },
    reset(t) {
      if (t && typeof t === 'object') t.startSec = simTimeSec || 0;
    },
    log(t, label) {
      const sec = elapsedSec(t);
      const msg = (label != null ? String(label) : 'ElapsedTime') + ': ' + sec.toFixed(3) + ' s';
      try {
        self.postMessage({ type: 'log', message: msg });
      } catch (_) {
        /* ignore */
      }
      if (typeof console !== 'undefined' && console.log) console.log(msg);
    },
    toText(t) {
      return String(elapsedSec(t));
    },
  };
}

function createRangeAccessNative() {
  return {
    clip(n, min, max) {
      const v = Number(n);
      const lo = Number(min);
      const hi = Number(max);
      if (Number.isNaN(v)) return lo;
      return Math.min(Math.max(v, lo), hi);
    },
    scale(n, x1, x2, y1, y2) {
      const v = Number(n);
      const a = Number(x1);
      const b = Number(x2);
      const c = Number(y1);
      const d = Number(y2);
      if (a === b) return c;
      return c + ((v - a) * (d - c)) / (b - a);
    },
  };
}

function createSystemAccessNative() {
  return {
    nanoTime() {
      return Math.floor((simTimeSec || 0) * 1e9);
    },
    currentTimeMillis() {
      return Math.floor((simTimeSec || 0) * 1000);
    },
  };
}

function createColorAccessNative() {
  const clampByte = (n) => {
    const v = Math.round(Number(n) || 0);
    return Math.max(0, Math.min(255, v));
  };
  const argbToColor = (a, r, g, b) => {
    const aa = clampByte(a);
    const rr = clampByte(r);
    const gg = clampByte(g);
    const bb = clampByte(b);
    return ((aa << 24) | (rr << 16) | (gg << 8) | bb) | 0;
  };
  const rgbToColor = (r, g, b) => argbToColor(255, r, g, b);
  const unpack = (color) => {
    const c = Number(color) | 0;
    return {
      a: (c >>> 24) & 0xff,
      r: (c >>> 16) & 0xff,
      g: (c >>> 8) & 0xff,
      b: c & 0xff,
    };
  };
  const rgbToHsv = (r, g, b) => {
    const rr = clampByte(r) / 255;
    const gg = clampByte(g) / 255;
    const bb = clampByte(b) / 255;
    const max = Math.max(rr, gg, bb);
    const min = Math.min(rr, gg, bb);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
      if (max === rr) h = ((gg - bb) / d) % 6;
      else if (max === gg) h = (bb - rr) / d + 2;
      else h = (rr - gg) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    const s = max === 0 ? 0 : d / max;
    return { h, s, v: max };
  };
  const hsvToRgb = (h, s, v) => {
    let hh = Number(h) || 0;
    const ss = Math.max(0, Math.min(1, Number(s) || 0));
    const vv = Math.max(0, Math.min(1, Number(v) || 0));
    hh = ((hh % 360) + 360) % 360;
    const c = vv * ss;
    const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
    const m = vv - c;
    let rp = 0;
    let gp = 0;
    let bp = 0;
    if (hh < 60) { rp = c; gp = x; bp = 0; }
    else if (hh < 120) { rp = x; gp = c; bp = 0; }
    else if (hh < 180) { rp = 0; gp = c; bp = x; }
    else if (hh < 240) { rp = 0; gp = x; bp = c; }
    else if (hh < 300) { rp = x; gp = 0; bp = c; }
    else { rp = c; gp = 0; bp = x; }
    return {
      r: Math.round((rp + m) * 255),
      g: Math.round((gp + m) * 255),
      b: Math.round((bp + m) * 255),
    };
  };
  const NAMED = {
    black: 0xff000000 | 0,
    blue: 0xff0000ff | 0,
    cyan: 0xff00ffff | 0,
    dkgray: 0xff444444 | 0,
    darkgray: 0xff444444 | 0,
    gray: 0xff888888 | 0,
    grey: 0xff888888 | 0,
    green: 0xff00ff00 | 0,
    ltgray: 0xffcccccc | 0,
    lightgray: 0xffcccccc | 0,
    magenta: 0xffff00ff | 0,
    red: 0xffff0000 | 0,
    white: 0xffffffff | 0,
    yellow: 0xffffff00 | 0,
    transparent: 0x00000000 | 0,
  };
  return {
    getRed(color) { return unpack(color).r; },
    getGreen(color) { return unpack(color).g; },
    getBlue(color) { return unpack(color).b; },
    getAlpha(color) { return unpack(color).a; },
    getHue(color) { const u = unpack(color); return rgbToHsv(u.r, u.g, u.b).h; },
    getSaturation(color) { const u = unpack(color); return rgbToHsv(u.r, u.g, u.b).s; },
    getValue(color) { const u = unpack(color); return rgbToHsv(u.r, u.g, u.b).v; },
    rgbToColor,
    argbToColor,
    hsvToColor(h, s, v) {
      const rgb = hsvToRgb(h, s, v);
      return rgbToColor(rgb.r, rgb.g, rgb.b);
    },
    ahsvToColor(a, h, s, v) {
      const rgb = hsvToRgb(h, s, v);
      return argbToColor(a, rgb.r, rgb.g, rgb.b);
    },
    textToColor(text) {
      const raw = String(text == null ? '' : text).trim();
      if (!raw) return 0;
      const lower = raw.toLowerCase();
      if (lower in NAMED) return NAMED[lower];
      let hex = raw.startsWith('#')
        ? raw.slice(1)
        : raw.startsWith('0x') || raw.startsWith('0X')
          ? raw.slice(2)
          : raw;
      if (/^[0-9a-fA-F]{6}$/.test(hex)) hex = 'FF' + hex;
      if (/^[0-9a-fA-F]{8}$/.test(hex)) return parseInt(hex, 16) | 0;
      return 0;
    },
    rgbToHue(r, g, b) { return rgbToHsv(r, g, b).h; },
    rgbToSaturation(r, g, b) { return rgbToHsv(r, g, b).s; },
    rgbToValue(r, g, b) { return rgbToHsv(r, g, b).v; },
    toText(color) {
      const u = unpack(color);
      const hex = ((u.a << 24) | (u.r << 16) | (u.g << 8) | u.b) >>> 0;
      return '#' + hex.toString(16).padStart(8, '0').toUpperCase();
    },
    showColor() { return undefined; },
  };
}

function createMiscAccessNative() {
  return {
    formatNumber(n, precision) {
      return Number(n).toFixed(Number(precision) || 0);
    },
    formatNumber_withWidth(n, width, precision) {
      const formatted = Number(n).toFixed(Number(precision) || 0);
      return formatted.padStart(Math.max(0, Number(width) || 0), ' ');
    },
    roundDecimal(n, precision) {
      const p = 10 ** (Number(precision) || 0);
      return Math.round(Number(n) * p) / p;
    },
    min(a, b) {
      return Math.min(a, b);
    },
    max(a, b) {
      return Math.max(a, b);
    },
  };
}


function wrapElapsedTimeAccess(interp, native) {
  const obj = interp.nativeToPseudo({});
  for (const key of Object.keys(native)) {
    const fn = native[key];
    if (typeof fn !== 'function') {
      interp.setProperty(obj, key, fn);
      continue;
    }
    if (key === 'reset') {
      interp.setProperty(
        obj,
        key,
        interp.createNativeFunction(function (t) {
          // Mutate the interpreter pseudo-object in place (pseudoToNative would copy).
          if (t && typeof t === 'object') {
            interp.setProperty(t, 'startSec', simTimeSec || 0);
          }
        }),
      );
      continue;
    }
    interp.setProperty(
      obj,
      key,
      interp.createNativeFunction(function () {
        const args = [];
        for (let i = 0; i < arguments.length; i++) {
          try {
            args.push(interp.pseudoToNative(arguments[i]));
          } catch (_) {
            args.push(arguments[i]);
          }
        }
        const result = fn.apply(native, args);
        if (result === null || result === undefined) return result;
        if (typeof result !== 'object') return result;
        return interp.nativeToPseudo(result);
      }),
    );
  }
  return obj;
}

function wrapNativeAccess(interp, native) {
  const obj = interp.nativeToPseudo({});
  for (const key of Object.keys(native)) {
    const fn = native[key];
    if (typeof fn !== 'function') {
      interp.setProperty(obj, key, fn);
      continue;
    }
    interp.setProperty(
      obj,
      key,
      interp.createNativeFunction(function () {
        const args = [];
        for (let i = 0; i < arguments.length; i++) {
          try {
            args.push(interp.pseudoToNative(arguments[i]));
          } catch (_) {
            args.push(arguments[i]);
          }
        }
        const result = fn.apply(native, args);
        if (result === null || result === undefined) return result;
        if (typeof result !== 'object') return result;
        return interp.nativeToPseudo(result);
      }),
    );
  }
  return obj;
}

function bindSimulatedSensors(interp, globalObject) {
  visionHandles = new Map();
  nextVisionHandle = 1;
  resetSimCameras();
  const aprilNative = createAprilTagAccessNative();
  const colorBlobNative = createColorBlobLocatorAccessNative();
  const opencvNative = {
    colorRange: (name) => ({ __type: 'ColorRange', name: String(name) }),
    createColorRange: (colorSpace, min, max) => ({ __type: 'ColorRange', colorSpace, min, max }),
    asImageCoordinates: (left, top, right, bottom) => ({ units: 'PIXEL', left, top, right, bottom }),
    asUnityCenterCoordinates: (left, top, right, bottom) => ({ units: 'UNITY', left, top, right, bottom }),
    entireFrame: () => ({ units: 'ENTIRE' }),
    createScalar_with3: (v0, v1, v2) => ({ val: [v0, v1, v2, 0] }),
  };
  const visionNative = createVisionPortalAccessNative();
  /** Webcams in de robotconfiguratie (src/config/hardware.js: webcam1/webcam2). */
  const CONFIGURED_WEBCAMS = ['Webcam 1', 'Webcam 2'];
  const navNative = {
    getWebcamName(name) {
      // Net als op de Hub: een naam die niet in de robotconfiguratie staat geeft geen camera (null),
      // waarna VisionPortal.Builder.build faalt met "You can't build a vision portal without setting a camera!".
      const n = name == null ? '' : String(name);
      if (!CONFIGURED_WEBCAMS.includes(n)) return null;
      return { __type: 'WebcamName', name: n };
    },
    createSwitchableCameraNameForAllWebcams() {
      // ClassFactory.createSwitchableCameraNameForAllWebcams: alle webcams uit de configuratie.
      return { __type: 'SwitchableCameraName', members: [...CONFIGURED_WEBCAMS] };
    },
  };
  const paramsNative = {
    create(orientation) {
      return { __type: 'IMU.Parameters', imuOrientationOnRobot: orientation };
    },
  };
  const revNative = {
    create1(logo, usb) {
      return {
        __type: 'RevHubOrientationOnRobot',
        logoFacingDirection: logo,
        usbFacingDirection: usb,
      };
    },
    create2(logo, usb) {
      return revNative.create1(logo, usb);
    },
    create3(a, b, c) {
      return { __type: 'RevHubOrientationOnRobot', zyx: [a, b, c] };
    },
    zyxOrientation(z, y, x) {
      return { __type: 'YawPitchRollAngles', z, y, x };
    },
    xyzOrientation(x, y, z) {
      return { __type: 'YawPitchRollAngles', x, y, z };
    },
  };

  // For evalIfTruthy native eval
  self.aprilTagAccess = aprilNative;
  self.colorBlobLocatorAccess = colorBlobNative;
  self.opencvAccess = opencvNative;
  self.visionPortalAccess = visionNative;
  self.exposureControlAccess = exposureControlAccessNative;
  self.gainControlAccess = gainControlAccessNative;
  self.focusControlAccess = focusControlAccessNative;
  self.whiteBalanceControlAccess = whiteBalanceControlAccessNative;
  self.ptzControlAccess = ptzControlAccessNative;
  self.navigationAccess = navNative;
  self.imuParametersAccess = paramsNative;
  self.bno055imuParametersAccess = paramsNative;
  self.revHubOrientationOnRobotAccess = revNative;
  self.rev9AxisImuOrientationOnRobotAccess = revNative;
  self.yawPitchRollAnglesAccess = {
    getYaw(o, u) {
      const RAD2DEG = 180 / Math.PI;
      const n = o || {};
      const rad = typeof n.yawRad === 'number' ? n.yawRad : (n.yaw || 0) / RAD2DEG;
      return isAngleRadians(u) ? rad : rad * RAD2DEG;
    },
    getPitch(o, u) {
      const RAD2DEG = 180 / Math.PI;
      const n = o || {};
      const rad = typeof n.pitchRad === 'number' ? n.pitchRad : (n.pitch || 0) / RAD2DEG;
      return isAngleRadians(u) ? rad : rad * RAD2DEG;
    },
    getRoll(o, u) {
      const RAD2DEG = 180 / Math.PI;
      const n = o || {};
      const rad = typeof n.rollRad === 'number' ? n.rollRad : (n.roll || 0) / RAD2DEG;
      return isAngleRadians(u) ? rad : rad * RAD2DEG;
    },
  };

  interp.setProperty(globalObject, 'imuAsIMU', createImuPseudo(interp));
  interp.setProperty(globalObject, 'yawPitchRollAnglesAccess', createYawPitchRollAccessPseudo(interp));
  interp.setProperty(globalObject, 'aprilTagAccess', wrapNativeAccess(interp, aprilNative));
  interp.setProperty(globalObject, 'colorBlobLocatorAccess', wrapNativeAccess(interp, colorBlobNative));
  interp.setProperty(globalObject, 'opencvAccess', wrapNativeAccess(interp, opencvNative));
  bindColorBlobUtil(interp, globalObject);
  interp.setProperty(globalObject, 'visionPortalAccess', wrapNativeAccess(interp, visionNative));
  interp.setProperty(globalObject, 'exposureControlAccess', wrapNativeAccess(interp, exposureControlAccessNative));
  interp.setProperty(globalObject, 'gainControlAccess', wrapNativeAccess(interp, gainControlAccessNative));
  interp.setProperty(globalObject, 'focusControlAccess', wrapNativeAccess(interp, focusControlAccessNative));
  interp.setProperty(globalObject, 'whiteBalanceControlAccess', wrapNativeAccess(interp, whiteBalanceControlAccessNative));
  interp.setProperty(globalObject, 'ptzControlAccess', wrapNativeAccess(interp, ptzControlAccessNative));
  interp.setProperty(globalObject, 'navigationAccess', wrapNativeAccess(interp, navNative));
  interp.setProperty(globalObject, 'bno055imuParametersAccess', wrapNativeAccess(interp, paramsNative));
  interp.setProperty(globalObject, 'imuParametersAccess', wrapNativeAccess(interp, paramsNative));
  interp.setProperty(globalObject, 'revHubOrientationOnRobotAccess', wrapNativeAccess(interp, revNative));
  interp.setProperty(globalObject, 'rev9AxisImuOrientationOnRobotAccess', wrapNativeAccess(interp, revNative));

  interp.setProperty(
    globalObject,
    'nullOrJson',
    interp.createNativeFunction((s) => {
      const v = s && s.isPrimitive ? s.data : s == null ? null : interp.pseudoToNative(s);
      const parsed = nullOrJson(v);
      if (parsed === null || parsed === undefined) return parsed;
      if (typeof parsed !== 'object') return parsed;
      return interp.nativeToPseudo(parsed);
    }),
  );
  interp.setProperty(
    globalObject,
    'evalIfTruthy',
    interp.createNativeFunction((o, code, def) => {
      const truthy = o && (!o.isPrimitive || o.data);
      if (!truthy) return def;
      const codeStr =
        typeof code === 'string'
          ? code
          : code && code.isPrimitive
            ? String(code.data)
            : String(interp.pseudoToNative(code));
      const result = evalIfTruthy(true, codeStr, null);
      if (result === null || result === undefined) return result;
      if (typeof result !== 'object') return result;
      return interp.nativeToPseudo(result);
    }),
  );
}
