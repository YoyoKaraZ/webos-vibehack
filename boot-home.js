#!/usr/bin/env node
/*
 * Opens the launcher when a rooted TV turns on, unless it was turned off on an HDMI input or Live
 * TV, or an HDMI device (HDMI-CEC) turned it on.
 * Runs on the TV itself (Node ships with webOS), started at boot from Homebrew Channel's init.d.
 * install.sh copies it there when ROOT_SSH is set.
 *
 * Covers both a cold boot and waking from Quick Start+ standby, which never reboots. webOS brings
 * back the last input (or app) on its own a moment after waking, so the launcher is opened right
 * away and put back in front for a few seconds.
 *
 * It also stands in for LG's home: when an app is closed, webOS goes back to LG's home, so the
 * launcher is opened instead. A key bound to LG's home can still open it by touching LG_HOME_PASS
 * just before (see the inputhook keybinds in the README).
 */
'use strict';
const { spawn, execFile } = require('child_process');
const fs = require('fs');

const LAUNCHER = 'com.gathin.tvhome';
const SOURCES = /^com\.webos\.app\.(hdmi\d|livetv|externalinput\.)/;   // leave these on screen
const SETTLE_MS = 6000;      // webOS brings back the last input or app within this after power-on
const LAST_FILE = '/home/root/tvhome/last-app';   // what was in front at power-off, across reboots
const LG_HOME = 'com.webos.app.home';
const LG_HOME_PASS = '/tmp/tvhome-lghome';        // touched by a key that asks for LG's home on purpose

function log(msg) { console.log(new Date().toISOString() + ' ' + msg); }

function call(uri, params) {
  return new Promise(resolve => {
    execFile('luna-send', ['-n', '1', uri, JSON.stringify(params || {})], (err, out) => {
      try { resolve(JSON.parse(out)); } catch (e) { resolve({ returnValue: false }); }
    });
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * True if appId is an input with something to watch: not one whose device is an audio system on
 * HDMI-CEC (a sound bar on the eARC port), which webOS can switch to while the TV turns off.
 */
async function isPictureSource(appId) {
  if (!SOURCES.test(appId)) return false;
  const r = await call('luna://com.webos.service.eim/getAllInputStatus');
  const dev = (r.devices || []).find(d => d.appId === appId);
  return !(dev && (dev.subList || []).some(s => s.cecpDevType === 5));
}

function foreground() {
  return call('luna://com.webos.applicationManager/getForegroundAppInfo').then(r => r.appId || '');
}

function launchLauncher() {
  return call('luna://com.webos.applicationManager/launch', { id: LAUNCHER }).then(r => !!r.returnValue);
}

let lastApp = '';
try { lastApp = fs.readFileSync(LAST_FILE, 'utf8').trim(); } catch (e) { /* first run */ }

/** Turning off: remember what was in front, which decides what power-on does. */
async function poweringOff() {
  const app = await foreground();
  if (!app || app === 'com.webos.app.screensaver') return;
  lastApp = app;
  try { fs.writeFileSync(LAST_FILE, app); } catch (e) { /* kept in memory until a reboot */ }
  log('powering off on ' + app);
  // The light sync stops with the TV: lamps back as they were, HyperHDR and PicCap stopped.
  if (fs.existsSync(LIGHTS)) execFile('node', [LIGHTS, 'off'], err => log('powering off: lights ' + (err ? 'could not be switched off' : 'switched off')));
}

/**
 * EU firmware puts energy saving (which dims the picture) back to Auto after a reboot and whenever
 * the picture mode changes: turn it off again each time. Set ENERGY_SAVING to '' to leave the TV's
 * own setting alone.
 */
const ENERGY_SAVING = 'off';
async function keepEnergySaving(why) {
  if (!ENERGY_SAVING) return;
  const r = await call('luna://com.webos.settingsservice/getSystemSettings',
    { category: 'picture', keys: ['energySaving'] });
  const now = r.settings && r.settings.energySaving;
  if (!now || now === ENERGY_SAVING) return;
  await call('luna://com.webos.settingsservice/setSystemSettings',
    { category: 'picture', settings: { energySaving: ENERGY_SAVING } });
  log(why + ': energy saving was ' + now + ', set to ' + ENERGY_SAVING);
}

/**
 * webOS preloads apps in the background (YouTube, Netflix, LG Channels...) so they open faster,
 * at the cost of a few hundred MB of the TV's 1.7 GB, which makes everything else stutter. Its
 * per-app policy resets on wake, so preloading is stopped altogether: the setting lasts until the
 * next reboot. At boot, apps preloaded before this ran are closed too; nothing the viewer opened
 * is running yet then. Apps opened by hand still stay suspended in memory as usual.
 * Set STOP_PRELOAD to false to leave webOS's preloading alone.
 */
const STOP_PRELOAD = true;
const PRELOADED = ['youtube.leanback.v4', 'netflix', 'amazon', 'com.webos.app.lgchannels',
  'com.webos.app.browser', 'com.webos.app.voice'];
async function stopPreload(why) {
  if (!STOP_PRELOAD) return;
  await call('luna://com.webos.service.preloadmanager/setPreloadStatus', { status: 'stop' });
  if (why !== 'boot') return;
  const running = ((await call('luna://com.webos.applicationManager/running')).running || []).map(a => a.id);
  const front = await foreground();
  const closed = [];
  for (const id of PRELOADED) {
    if (running.indexOf(id) >= 0 && id !== front) {
      await call('luna://com.webos.applicationManager/closeByAppId', { id: id });
      closed.push(id);
    }
  }
  log(why + ': preloading stopped' + (closed.length ? ', closed ' + closed.join(', ') : ''));
}

/**
 * Stopping the preload manager doesn't last (it was seen preloading again minutes later), so
 * preloads are also caught as they happen: the app manager reports each one as a "preload" life
 * event, and the app is closed right away. Apps the viewer opens come as "launch" and stay.
 */
function watchPreloads() {
  if (!STOP_PRELOAD) return;
  const p = spawn('luna-send', ['-i', 'luna://com.webos.applicationManager/getAppLifeEvents', '{"subscribe":true}']);
  let buf = '';
  p.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (!msg.appId || PRELOADED.indexOf(msg.appId) < 0) continue;
      if (msg.event !== 'preload') {
        if (['launch', 'splash', 'stop', 'close'].indexOf(msg.event) >= 0) log('life event ' + msg.event + ' ' + msg.appId);
        continue;
      }
      call('luna://com.webos.service.preloadmanager/setPreloadStatus', { status: 'stop' });
      setTimeout(() => {
        call('luna://com.webos.applicationManager/closeByAppId', { id: msg.appId })
          .then(r => log('preload of ' + msg.appId + (r.returnValue ? ' closed' : ' could not be closed')));
      }, 1500);   // closing in the middle of the preload itself can fail
    }
  });
  p.on('close', () => {
    log('app life subscription ended, resubscribing');
    setTimeout(watchPreloads, 5000);
  });
}

/**
 * webOS keeps the apps listed in its keepAliveApps setting loaded for good: that is why LG's own
 * home shows up at once. Adding the launcher and the input picker spares them a reload from
 * scratch (and its splash) after webOS reclaims memory. Checked at every boot.
 */
const KEEP_ALIVE = [LAUNCHER, 'com.gathin.tvhome.inputs'];
const KEEP_ALIVE_KEY = 'com.webos.applicationManager.keepAliveApps';
async function keepAlive() {
  const r = await call('luna://com.webos.service.config/getConfigs', { configNames: [KEEP_ALIVE_KEY] });
  const list = (r.configs && r.configs[KEEP_ALIVE_KEY]) || [];
  const missing = KEEP_ALIVE.filter(id => list.indexOf(id) < 0);
  if (!missing.length) return;
  const configs = {};
  configs[KEEP_ALIVE_KEY] = list.concat(missing);
  const ok = (await call('luna://com.webos.service.config/setConfigs', { configs: configs })).returnValue;
  log('boot: keep-alive ' + (ok ? 'added ' : 'could not add ') + missing.join(', '));
}

/**
 * The Magic Remote's pointer shows up at the slightest motion of the remote. The remote service
 * (lginput2) can wake it only on a firm shake instead, but forgets that when it restarts, and
 * refuses it while the remote is asleep ("Magic Remote is not Ready"). So it is set each time the
 * remote connects, and at every wake. Set CURSOR_WAKE_UP to '' to leave webOS's behaviour.
 */
const CURSOR_WAKE_UP = 'shake';
async function cursorWakeUp(why) {
  if (!CURSOR_WAKE_UP) return;
  const r = await call('luna://com.webos.service.mrcu/cursor/setWakeUpCondition', { condition: CURSOR_WAKE_UP });
  log(why + ': pointer wakes on ' + CURSOR_WAKE_UP + (r.returnValue ? '' : ' (refused: ' + r.errorText + ')'));
}

function watchRemote() {
  if (!CURSOR_WAKE_UP) return;
  const p = spawn('luna-send', ['-i', 'luna://com.webos.service.mrcu/getConnectionStatus', '{"subscribe":true}']);
  let buf = '', connected = false;
  p.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (msg.connected && !connected) setTimeout(() => cursorWakeUp('remote connected'), 1000);
      connected = !!msg.connected;
    }
  });
  p.on('close', () => setTimeout(watchRemote, 5000));
}

/**
 * Aerial screensaver. On webOS 10 its app (org.aabytt.webos.custom-screensaver-aerial) bind-mounts
 * a web version over LG's screensaver from its init.d script, then restarts the app manager (SAM)
 * so webOS sees the new appinfo. After a cold boot that restart closed whatever was on screen: the
 * HDMI input went away, LG's home came up, and the PS5 had to negotiate its HDMI 2.1 HDR link all
 * over again (2026-12-05). That init.d link is removed and this service does the mount instead,
 * restarting SAM only when nothing is lost: at once if no input is on screen, otherwise when the
 * TV next goes to standby. Until then, the screensaver is LG's (or none).
 */
const AERIAL_ASSETS = '/media/developer/apps/usr/palm/applications/org.aabytt.webos.custom-screensaver-aerial/assets';
const SCREENSAVER_DIR = '/usr/palm/applications/com.webos.app.screensaver';
let samRestartPending = false;

function sh(cmd) {
  return new Promise(resolve => execFile('sh', ['-c', cmd], (err, out) => resolve({ ok: !err, out: String(out || '').trim() })));
}

async function mountAerial() {
  if (!fs.existsSync(AERIAL_ASSETS)) return;
  if ((await sh('findmnt ' + SCREENSAVER_DIR)).ok) return;   // already mounted (and SAM knows it)
  let info = '';
  try { info = fs.readFileSync(SCREENSAVER_DIR + '/appinfo.json', 'utf8'); } catch (e) { return; }
  if (!/"type"\s*:\s*"flutter"/.test(info)) return;
  const m = await sh('mount --bind ' + AERIAL_ASSETS + ' ' + SCREENSAVER_DIR);
  if (!m.ok) { log('boot: Aerial screensaver could not be mounted'); return; }
  samRestartPending = true;
  // At boot the input may not be on screen yet: the one the TV was turned off on counts too.
  if (await isPictureSource(await foreground()) || await isPictureSource(lastApp)) {
    log('boot: Aerial screensaver mounted, app manager restart deferred to standby (an input is on screen)');
  } else {
    restartSam('boot');
  }
}

async function restartSam(why) {
  if (!samRestartPending) return;
  samRestartPending = false;
  const r = await sh('systemctl restart sam.service');
  log(why + ': app manager restarted for the Aerial screensaver' + (r.ok ? '' : ' (failed)'));
}

/**
 * Notes every HDMI signal change webOS reports (resolution, HDR, link rate, or no signal), to tell
 * a dropped HDMI link from anything else when the picture goes black.
 */
function watchHdmi() {
  const p = spawn('tail', ['-n', '0', '-F', '/var/log/messages']);
  children.push(p);
  let buf = '', pending = null, timer = null;
  p.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const at = line.indexOf('NL_EXTINPUTS_HDMI_STATUS ');
      if (at < 0) continue;
      let msg;
      try { msg = JSON.parse(line.slice(at + 25).trim()); } catch (e) { continue; }
      if (msg.port !== undefined && pending && pending.port !== undefined) flush();   // a new change begins
      pending = Object.assign(pending || {}, msg);   // webOS splits one change over three lines
      clearTimeout(timer);
      timer = setTimeout(flush, 300);
    }
  });
  function flush() {
    clearTimeout(timer);
    const m = pending; pending = null;
    if (!m) return;
    if (!m.frl_rate && m.colorimetry === 'NODATA' && !m.vendor_name) {
      log('hdmi ' + (m.port || '?') + ': no signal' + (m.width ? ' (' + m.width + 'x' + m.height + ')' : ''));
    } else {
      log('hdmi ' + m.port + ': ' + (m.product_description || m.vendor_name || '?') + ' ' + m.width + 'x' + m.height +
        '@' + m.frame_rate + ' ' + (m.hdr_type || '?') + ' ' + (m.color_depth || '') + ' ' + (m.pixel_encoding || '') +
        ' frl ' + m.frl_rate + (m.allm ? ' allm' : '') + (m.vrr_enabled ? ' vrr' : ''));
    }
  }
  p.on('close', () => setTimeout(watchHdmi, 5000));
}

/** The light sync never starts on its own: at boot, make sure it is off (see lights.js). */
const LIGHTS = '/home/root/tvhome/lights.js';
async function restoreLights() {
  if (!fs.existsSync(LIGHTS)) return;
  const ok = await new Promise(r => execFile('node', [LIGHTS, 'apply'], err => r(!err)));
  log('boot: light sync ' + (ok ? 'off' : 'could not be switched off'));
}

/**
 * LG's home came up without being asked for. After an input (webOS restoring its "last input"
 * on top of it, or at boot) go back to that input; otherwise (an app was closed) the launcher.
 */
async function replaceLgHome(previous) {
  let target = LAUNCHER;
  if (SOURCES.test(previous)) target = previous;
  else if (!previous && await isPictureSource(lastApp)) target = lastApp;
  const ok = (await call('luna://com.webos.applicationManager/launch', { id: target })).returnValue;
  log('LG home after ' + (previous || 'nothing') + (ok ? ', opened ' : ', could not open ') + target);
}

let busy = false;
async function poweredOn(why, msg) {
  keepEnergySaving(why);
  cursorWakeUp(why);
  if (why !== 'boot') stopPreload(why);   // at boot it already ran when the script started
  if (busy) return;
  busy = true;
  try {
    if (await isPictureSource(lastApp)) {
      log(why + ': turned off on ' + lastApp + ', leaving the input');
      // webOS may have put its own home over the input before this ran: bring the input back.
      if (await foreground() === LG_HOME) {
        await call('luna://com.webos.applicationManager/launch', { id: lastApp });
        log(why + ': LG home was over the input, reopened ' + lastApp);
      }
      return;
    }
    if (/cec/i.test(JSON.stringify(msg))) {
      log(why + ': turned on by an HDMI device, leaving it');
      return;
    }
    // Open it now, then keep it in front while webOS restores the last input or app. Early in a
    // cold boot the app manager may not take launches yet, so keep trying for a while.
    const start = Date.now();
    let launched = 0;
    while (launched ? Date.now() - launched < SETTLE_MS : Date.now() - start < 40000) {
      const app = await foreground();
      if (app === LAUNCHER && !launched) launched = Date.now();   // already up: just hold it briefly
      if (app !== LAUNCHER && (await launchLauncher())) {
        log(why + ': opened the launcher' + (app ? ' over ' + app : ''));
        if (!launched) launched = Date.now();
        await sleep(800);   // give the launch time to reach the front before checking again
      }
      await sleep(200);
    }
    if (!launched) log(why + ': could not open the launcher');
  } finally {
    busy = false;
  }
}

// Screen Saver and Screen Off (picture off, sound on) come back to Active without a power-on.
const AWAKE = ['Active', 'Screen Saver', 'Screen Off'];
const POWER_OFF = /power ?off|suspend|standby/i;   // tvpowerd's "processing" while it shuts down
let state = null, started = false;

function watchPower() {
  const p = spawn('luna-send', ['-i', 'luna://com.webos.service.tvpower/power/getPowerState', '{"subscribe":true}']);
  let buf = '';
  p.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (!msg.state) continue;
      if (!started) {
        started = true;
        log('started, power state ' + msg.state);
        stopPreload('boot');
        restoreLights();
        keepAlive();
        watchRemote();
        mountAerial();
        if (msg.state === 'Active') poweredOn('boot', msg);
      } else if (state === null) {
        // resubscribed: just pick up the current state
      } else if (msg.state !== state) {
        log('power ' + state + ' -> ' + msg.state);
        if (AWAKE.indexOf(msg.state) < 0) setTimeout(() => restartSam('standby'), 3000);
        if (msg.state === 'Active' && AWAKE.indexOf(state) < 0) poweredOn('wake', msg);
      } else if (msg.state === 'Active' && POWER_OFF.test(msg.processing || '')) {
        poweringOff();
      }
      state = msg.state;
    }
  });
  p.on('close', () => {
    log('power subscription ended, resubscribing');
    state = null;
    setTimeout(watchPower, 5000);
  });
}

/** Swaps LG's home for the launcher, unless LG's home was asked for on purpose. */
function watchForeground() {
  const p = spawn('luna-send', ['-i', 'luna://com.webos.applicationManager/getForegroundAppInfo', '{"subscribe":true}']);
  let buf = '', previous = '';
  p.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (msg.appId === undefined) continue;
      if (msg.appId === LG_HOME && previous !== LG_HOME && !busy) {
        let asked = false;
        try {
          asked = Date.now() - fs.statSync(LG_HOME_PASS).mtimeMs < 10000;
          fs.unlinkSync(LG_HOME_PASS);
        } catch (e) { /* no pass: not asked for */ }
        if (asked) log('LG home opened on purpose');
        else replaceLgHome(previous);
      }
      if (msg.appId) previous = msg.appId;
    }
  });
  p.on('close', () => {
    log('foreground subscription ended, resubscribing');
    setTimeout(watchForeground, 5000);
  });
}

/** Re-applies ENERGY_SAVING whenever the TV changes it (picture mode switch, reboot). */
function watchEnergySaving() {
  if (!ENERGY_SAVING) return;
  const p = spawn('luna-send', ['-i', 'luna://com.webos.settingsservice/getSystemSettings',
    JSON.stringify({ category: 'picture', keys: ['energySaving'], subscribe: true })]);
  let buf = '';
  p.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      const now = msg.settings && msg.settings.energySaving;
      if (now && now !== ENERGY_SAVING) keepEnergySaving('setting changed');
    }
  });
  p.on('close', () => {
    log('energy saving subscription ended, resubscribing');
    setTimeout(watchEnergySaving, 5000);
  });
}

// The log reader would outlive the service when it is stopped (install.sh restarts it): stop it too.
const children = [];
process.on('SIGTERM', () => { children.forEach(c => { try { c.kill(); } catch (e) { /* gone */ } }); process.exit(0); });

watchPower();
watchForeground();
watchEnergySaving();
watchPreloads();
watchHdmi();
