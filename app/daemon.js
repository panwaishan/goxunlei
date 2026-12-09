/**
 * GoXunlei - 本地守护进程
 * 直接驱动迅雷官方内核 (libxl_thunder_sdk + ThunderKernel.node)
 * 运行方式: ELECTRON_RUN_AS_NODE=1 runtime/thunder app/daemon.js
 * 环境变量: XUNLEI_HOME 数据/日志目录, XUNLEI_RUNTIME_DIR 内核目录
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const { exec } = require('child_process');

const APP_DIR = __dirname;
const ROOT = path.dirname(APP_DIR);
/* 打包安装（如 /opt/gxunlei）时目录只读，运行时数据通过环境变量重定向：
 *   XUNLEI_HOME          数据与日志的存放根目录（默认安装目录本身）
 *   XUNLEI_RUNTIME_DIR   内核运行时目录（默认 <安装目录>/runtime） */
const RUNTIME = process.env.XUNLEI_RUNTIME_DIR || path.join(ROOT, 'runtime');
const HOME_DIR = process.env.XUNLEI_HOME || ROOT;
const DATA = path.join(HOME_DIR, 'data');
const TORRENT_DIR = path.join(DATA, 'torrents');
const LOG_DIR = path.join(HOME_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'daemon.log');
const CONFIG_FILE = path.join(DATA, 'config.json');
const TASKS_FILE = path.join(DATA, 'tasks.json');
const STATIC_DIR = path.join(APP_DIR, 'static');
const KERNEL_PATH = path.join(RUNTIME, 'resources/bin/ThunderKernel.node');
const DEFAULT_PORT = 23456;

/* ---------------------------------------------------------------- utils */

function mkdirp(p) {
  let cur = '';
  const parts = p.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i] && i === 0) { cur = path.sep; continue; }
    if (!parts[i]) continue;
    cur = cur ? path.join(cur, parts[i]) : parts[i];
    if (!fs.existsSync(cur)) fs.mkdirSync(cur);
  }
}

mkdirp(DATA); mkdirp(TORRENT_DIR); mkdirp(LOG_DIR); mkdirp(path.join(DATA, 'dk')); mkdirp(path.join(DATA, 'profiles'));

function log() {
  const line = '[' + new Date().toISOString() + '] ' + Array.prototype.join.call(arguments, ' ');
  try {
    const st = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE) : null;
    if (st && st.size > 5 * 1024 * 1024) fs.writeFileSync(LOG_FILE, '');
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) { /* ignore */ }
}

function readJSON(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}
function writeJSON(file, obj) {
  try { fs.writeFileSync(file, JSON.stringify(obj, null, 2)); } catch (e) { log('writeJSON failed', file, e.message); }
}

/* ---------------------------------------------------------------- config */

const config = Object.assign({
  port: DEFAULT_PORT,
  defaultSavePath: path.join(os.homedir(), '迅雷下载'),
  proxy: { auto: true, type: 'http', host: '', port: 0, username: '', password: '' },
  speedLimitKB: 0,       // 0 = 不限速
  maxConnections: 0,     // 0 = 默认
  autoStartOnBoot: true  // 重新拉起时自动继续未完成的任务
}, readJSON(CONFIG_FILE, {}));

function saveConfig() { writeJSON(CONFIG_FILE, config); }

/* ---------------------------------------------------------------- tasks state */

const tasks = [];          // [{id, vtid, kind, source, url, name, savePath, torrentPath, indices, files, autoStart, createdAt, status, received, size, speed, error, lastRecv, lastTick}]
const pending = {};        // token -> {torrentPath, info, createdAt}
let kernelReady = false;
let kernelError = null;

function saveTasks() {
  writeJSON(TASKS_FILE, { version: 1, tasks: tasks.map(function (t) {
    return {
      id: t.id, kind: t.kind, source: t.source, url: t.url, name: t.name,
      savePath: t.savePath, torrentPath: t.torrentPath, indices: t.indices || null,
      files: t.files || null, infoHash: t.infoHash || '', autoStart: !!t.autoStart, createdAt: t.createdAt
    };
  }) });
}

function findTask(id) {
  for (let i = 0; i < tasks.length; i++) if (tasks[i].id === id) return tasks[i];
  return null;
}

/* ---------------------------------------------------------------- kernel */

const TOKEN = 'bGludXhfdGh1bmRlcgClFwE=';
const KERNEL_VERSION = 'v1.8.6';

function systemInfo() {
  let name = 'Linux';
  try {
    const rel = fs.readFileSync('/etc/os-release', 'utf8');
    const m = rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (m) name = m[1];
  } catch (e) {}
  const arch = os.arch() === 'x64' ? 'x86_64' : os.arch();
  return (name + '-' + arch).replace(/[^\w.@()\- ]/g, '');
}

function getPeerId() {
  const f = path.join(DATA, 'peerid');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const id = 'xl-' + crypto.randomBytes(10).toString('hex');
  fs.writeFileSync(f, id);
  return id;
}

let k = null;

function applyProxy() {
  if (!k) return;
  const p = config.proxy || {};
  if (!p.auto || !p.host || !p.port) {
    k.setProxy(0, '', 0, '', '');
    return;
  }
  const type = (p.type === 'socks5' || p.type === 'sock5') ? 1 : 2;
  k.setProxy(type, p.host, Number(p.port) || 0, p.username || '', p.password || '');
  log('proxy applied', p.type, p.host + ':' + p.port);
}

function applyLimits() {
  if (!k) return;
  try {
    const kb = Number(config.speedLimitKB) || 0;
    k.setSpeedLimit(kb > 0 ? kb * 1024 : -1, -1);
    const mc = Number(config.maxConnections) || 0;
    if (mc > 0) k.setGlobalConnectionLimit(mc);
  } catch (e) { log('applyLimits error', e.message); }
}

function detectSystemProxy() {
  const env = process.env;
  const raw = env.https_proxy || env.http_proxy || env.HTTP_PROXY || env.HTTPS_PROXY || '';
  const m = raw.match(/^(\w+):\/\/(?:([^:@/]+):([^@/]*)@)?([^:/]+):(\d+)/);
  if (m) return { type: m[1].indexOf('socks') >= 0 ? 'socks5' : 'http', host: m[4], port: Number(m[5]), username: m[2] || '', password: m[3] || '' };
  try {
    const { execSync } = require('child_process');
    const mode = execSync('gsettings get org.gnome.system.proxy mode 2>/dev/null', { encoding: 'utf8', timeout: 2000 }).trim().replace(/'/g, '');
    if (mode === 'manual') {
      const host = execSync('gsettings get org.gnome.system.proxy.http host 2>/dev/null', { encoding: 'utf8', timeout: 2000 }).trim().replace(/'/g, '');
      const port = Number(execSync('gsettings get org.gnome.system.proxy.http port 2>/dev/null', { encoding: 'utf8', timeout: 2000 }).trim());
      if (host && port) return { type: 'http', host: host, port: port, username: '', password: '' };
    }
  } catch (e) {}
  return null;
}

function initKernel(cb) {
  try {
    k = require(KERNEL_PATH);
  } catch (e) {
    return cb(new Error('加载迅雷内核失败: ' + e.message));
  }
  // 若配置为自动代理且未填写地址，则探测系统代理
  if (config.proxy && config.proxy.auto && !config.proxy.host) {
    const sp = detectSystemProxy();
    if (sp) { config.proxy.host = sp.host; config.proxy.port = sp.port; config.proxy.type = sp.type; saveConfig(); }
  }
  const dbPath = path.join(DATA, 'profiles', 'TaskDb.dat');
  k.initDataBase(dbPath, function (code) {
    if (code !== 0) return cb(new Error('初始化任务数据库失败: ' + code));
    const dk = path.join(DATA, 'dk');
    k.initDownloadSdk('linux_thunder', TOKEN, KERNEL_VERSION, getPeerId(), dk, systemInfo(), function (code2) {
      if (code2 !== 0) return cb(new Error('初始化下载引擎失败: ' + code2));
      kernelReady = true;
      try { k.setUserInfo('', ''); } catch (e) {}
      try { k.setGlobalExtInfo('isvip=0,viptype=,viplevel=0,userchannel=linux_thunder', false); } catch (e) {}
      applyProxy();
      applyLimits();
      log('kernel ready', systemInfo());
      cb(null);
    });
  });
}

// 屏蔽内核原生日志（非常啰嗦），仅保留我们自己的日志文件
function silenceNative() {
  try {
    fs.closeSync(1); fs.openSync('/dev/null', 'w');
    fs.closeSync(2); fs.openSync('/dev/null', 'w');
  } catch (e) {}
}

/* ---------------------------------------------------------------- parse & create */

function newId() { return 't' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'); }

function sanitizeName(n) {
  if (!n) return 'download';
  return String(n).replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/^\.+/, '').slice(0, 180) || 'download';
}

function uniqueDest(dir, name) {
  let dest = path.join(dir, name);
  if (!fs.existsSync(dest)) return dest;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    dest = path.join(dir, base + ' (' + i + ')' + ext);
    if (!fs.existsSync(dest)) return dest;
  }
  return path.join(dir, base + '-' + Date.now() + ext);
}

function parseTorrentFile(filePath, cb) {
  k.parserBtFileInfo(filePath, function (code, info) {
    if (code !== 0 || !info) return cb(new Error('种子解析失败 (code=' + code + ')'));
    cb(null, info);
  });
}

// 磁链 -> 元数据 -> torrent 文件 -> info
function resolveMagnet(url, cb) {
  const tmp = path.join(TORRENT_DIR, 'mag_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex') + '.torrent');
  let vtid;
  try {
    vtid = k.createMagnetTask(url, tmp);
  } catch (e) {
    return cb(new Error('创建磁链任务失败: ' + e.message));
  }
  if (!vtid || vtid < 0) return cb(new Error('创建磁链任务失败'));
  k.startTask(vtid);
  const deadline = Date.now() + 90000;
  let done = false;
  const timer = setInterval(function () {
    if (done) return;
    k.queryTaskInfo(vtid, function (info) {
      if (done) return;
      let fileOk = false;
      try { fileOk = fs.existsSync(tmp) && fs.statSync(tmp).size > 32; } catch (e) {}
      const st = info && info.taskStatus;
      if (fileOk && (st === 7 || st === 8 || st === 6)) {
        done = true; clearInterval(timer);
        setTimeout(function () { finishMagnet(vtid, tmp, cb); }, 300);
      } else if (st === 9) {
        done = true; clearInterval(timer);
        try { k.deleteTask(vtid); } catch (e) {}
        cb(new Error('磁链解析失败 (error=' + ((info && info.taskError) || 0) + ')，资源可能无可用节点'));
      } else if (Date.now() > deadline) {
        done = true; clearInterval(timer);
        try { k.deleteTask(vtid); } catch (e) {}
        cb(new Error('获取磁链元数据超时（90 秒），请检查网络或代理设置'));
      }
    });
  }, 800);
}

function finishMagnet(vtid, tmp, cb) {
  // 先重命名为最终文件，再删除磁链任务，避免文件被清理
  parseTorrentFile(tmp, function (err, info) {
    if (err) { try { k.deleteTask(vtid); } catch (e) {} return cb(err); }
    const hash = String(info.infoId || info.title || 'magnet').replace(/[^\w.-]/g, '');
    const finalPath = path.join(TORRENT_DIR, hash + '.torrent');
    try { if (!fs.existsSync(finalPath)) fs.renameSync(tmp, finalPath); else fs.unlinkSync(tmp); }
    catch (e) { log('rename torrent failed', e.message); }
    try { k.deleteTask(vtid); } catch (e) {}
    cb(null, info, finalPath);
  });
}

function createBtTask(info, torrentPath, savePath, indices, source, url, cb) {
  const realIndices = (indices && indices.length) ? indices : info.fileLists.map(function (f) { return f.realIndex; });
  const t = {
    id: newId(), vtid: null, kind: 'bt', source: source, url: url || '',
    name: info.title || 'BT 任务', savePath: savePath, torrentPath: torrentPath,
    indices: realIndices, files: info.fileLists || [], infoHash: String(info.infoId || ''), autoStart: true,
    createdAt: Date.now(), status: 0, received: 0, size: 0, speed: 0, error: 0,
    lastRecv: 0, lastTick: 0
  };
  tasks.push(t);
  const ok = startTask(t);
  saveTasks();
  log('created bt task', t.id, 'vtid', t.vtid, t.name, ok ? 'started' : 'start failed');
  cb(null, t);
}

function createUrlTask(url, savePath, cb) {
  let name = '';
  try {
    const clean = url.split('#')[0];
    const withoutQuery = clean.split('?')[0];
    name = decodeURIComponent(withoutQuery.slice(withoutQuery.lastIndexOf('/') + 1));
  } catch (e) {}
  name = sanitizeName(name || ('download_' + Date.now()));
  const kind = /^ed2k:\/\//i.test(url) ? 'emule' : 'p2sp';
  const t = {
    id: newId(), vtid: null, kind: kind, source: 'url',
    url: url, name: name, savePath: savePath, torrentPath: null, indices: null,
    files: [{ fileName: name, fileSize: 0, filePath: '' }], autoStart: true,
    createdAt: Date.now(), status: 0, received: 0, size: 0, speed: 0, error: 0,
    lastRecv: 0, lastTick: 0
  };
  tasks.push(t);
  const ok = startTask(t);
  saveTasks();
  log('created url task', t.id, 'vtid', t.vtid, url, ok ? 'started' : 'start failed');
  cb(null, t);
}

/* ---------------------------------------------------------------- trackers */

const TRACKERS_FILE = path.join(DATA, 'trackers.json');
const TRACKER_URL = 'http://plugin.xl7.xunlei.com/7.9/normal/trackers.json';
const FALLBACK_TRACKERS = [
  'http://tracker.opentrackr.org:1337/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'udp://tracker.openbittorrent.com:80/announce',
  'http://tracker.torrent.eu.org:451/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  'https://tracker.gbitt.info/announce',
  'udp://tracker.internetwarriors.net:1337/announce'
];
let extraTrackers = [];

function loadTrackers(cb) {
  const cached = readJSON(TRACKERS_FILE, null);
  if (cached && cached.time && Date.now() - cached.time < 7 * 24 * 3600 * 1000 && cached.list && cached.list.length) {
    extraTrackers = cached.list;
    return cb();
  }
  fetchJson(TRACKER_URL, function (err, data) {
    if (!err && data && data.trackers && Array.isArray(data.trackers.tracker) && data.trackers.tracker.length) {
      extraTrackers = data.trackers.tracker.filter(function (t) { return typeof t === 'string' && t; });
      writeJSON(TRACKERS_FILE, { time: Date.now(), list: extraTrackers });
      log('trackers fetched:', extraTrackers.length);
    } else {
      extraTrackers = cached && cached.list ? cached.list : FALLBACK_TRACKERS;
      log('trackers fallback:', extraTrackers.length);
    }
    cb();
  });
}

// 通过（可选）HTTP 代理请求 http:// 地址
function fetchJson(url, cb) {
  const target = require('url').parse(url);
  const p = config.proxy || {};
  const useProxy = p.host && p.port;
  const opts = useProxy ? {
    host: p.host, port: p.port, method: 'GET', timeout: 15000,
    path: url, headers: { Host: target.host, 'User-Agent': 'xunlei-download-station' }
  } : {
    host: target.hostname, port: target.port || 80, method: 'GET', timeout: 15000,
    path: target.path, headers: { 'User-Agent': 'xunlei-download-station' }
  };
  const req = http.request(opts, function (res) {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', function (c) { body += c; if (body.length > 5 * 1024 * 1024) res.destroy(); });
    res.on('end', function () {
      try { cb(null, JSON.parse(body)); } catch (e) { cb(e); }
    });
  });
  req.on('error', function (e) { cb(e); });
  req.on('timeout', function () { req.destroy(new Error('timeout')); });
  req.end();
}

function applyExtraTrackers(vtid) {
  if (!extraTrackers.length) return;
  try { k.setBTExtraTrackers(vtid, extraTrackers); } catch (e) { log('setBTExtraTrackers error', e.message); }
}

/* ---------------------------------------------------------------- task control */

function createKernelTask(t) {
  let vtid = -1;
  if (t.kind === 'bt') {
    if (!t.torrentPath || !fs.existsSync(t.torrentPath)) return -1;
    const idx = (t.indices && t.indices.length) ? t.indices : [0];
    vtid = k.createBtTask(t.torrentPath, t.savePath, idx);
    if (vtid >= 0) applyExtraTrackers(vtid);
  } else if (t.kind === 'emule') {
    vtid = k.createEmuleTask(t.url, t.savePath, t.name);
  } else {
    vtid = k.createP2spTask(t.url, '', '', t.savePath, t.name);
  }
  return vtid;
}

function startTask(t) {
  if (!t || !kernelReady) return false;
  // 迅雷内核不支持对已停止任务直接 startTask，按官方客户端做法重建内核任务
  if (t.vtid !== null && t.vtid !== undefined && t.vtid >= 0) {
    try { k.stopTask(t.vtid); } catch (e) {}
    try { k.deleteTask(t.vtid); } catch (e) {}
  }
  let vtid;
  try { vtid = createKernelTask(t); } catch (e) { log('createKernelTask error', e.message); return false; }
  if (!vtid || vtid < 0) { log('startTask create failed', t.id); return false; }
  t.vtid = vtid;
  t.autoStart = true;
  t.error = 0;
  saveTasks();
  const r = k.startTask(vtid);
  return r >= 0;
}

function stopTask(t) {
  if (!t || t.vtid === null || t.vtid === undefined) return false;
  const r = k.stopTask(t.vtid);
  t.autoStart = false;
  saveTasks();
  return r >= 0;
}

function safeInside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel && rel.indexOf('..') !== 0 && !path.isAbsolute(rel);
}

// 收集某目录下所有活动任务需要保护的状态文件名（内核删除任务后不会清理 .<hash>.js / .<文件名>.js）
function protectedStateNames(savePath) {
  const protect = {};
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!t || path.resolve(t.savePath || '') !== path.resolve(savePath)) continue;
    if (t.infoHash) protect[String(t.infoHash).toUpperCase()] = true;
    const files = t.files || [];
    for (let j = 0; j < files.length; j++) {
      const f = files[j];
      if (f && f.fileName) protect[path.basename(f.fileName)] = true;
    }
    if (t.name) protect[t.name] = true;
  }
  return protect;
}

// 清理下载目录里的内核残留状态文件（.<infohash>.js / .<文件名>.js / .xxx.dxn.js 等）
function sweepLeftovers(savePath) {
  if (!savePath) return 0;
  let entries;
  try { entries = fs.readdirSync(savePath); } catch (e) { return 0; }
  const protect = protectedStateNames(savePath);
  let removed = 0;
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    if (name.charAt(0) !== '.' || !/\.js$/i.test(name)) continue;
    const base = name.slice(1, -3);
    if (protect[base] || protect[base.toUpperCase()]) continue;
    try { fs.unlinkSync(path.join(savePath, name)); removed++; log('cleanup leftover', name); } catch (e) {}
  }
  return removed;
}

function deleteTaskRecord(t, deleteFiles) {
  if (deleteFiles && t.files) {
    for (let i = 0; i < t.files.length; i++) {
      const f = t.files[i];
      if (!f) continue;
      let p = null;
      if (f.filePath) p = path.isAbsolute(f.filePath) ? f.filePath : path.join(t.savePath, f.filePath);
      else if (f.fileName) p = path.join(t.savePath, f.fileName);
      if (p && safeInside(t.savePath, p)) {
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
        try { if (fs.existsSync(p + '.js')) fs.unlinkSync(p + '.js'); } catch (e) {}
        try { if (fs.existsSync(path.join(path.dirname(p), '.' + path.basename(p) + '.js'))) fs.unlinkSync(path.join(path.dirname(p), '.' + path.basename(p) + '.js')); } catch (e) {}
      }
    }
    if (t.kind === 'p2sp' || t.kind === 'emule') {
      const p = path.join(t.savePath, t.name);
      if (safeInside(t.savePath, p)) { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {} }
    }
  }
  try { k.deleteTask(t.vtid); } catch (e) { log('deleteTask error', e.message); }
  const idx = tasks.indexOf(t);
  if (idx >= 0) tasks.splice(idx, 1);
  saveTasks();
  // 任务删除后清理下载目录中的内核残留状态文件
  // 注意：内核 deleteTask 是异步的，可能在事后重写了 .js 状态文件，需延迟补扫
  sweepLeftovers(t.savePath);
  setTimeout(function () { sweepLeftovers(t.savePath); }, 3000);
  setTimeout(function () { sweepLeftovers(t.savePath); }, 8000);
}

/* ---------------------------------------------------------------- polling */

function pollTasks() {
  const now = Date.now();
  for (let i = 0; i < tasks.length; i++) {
    (function (t) {
      if (!t || t.vtid === null || t.vtid === undefined || t.vtid < 0 || t.polling) return;
      t.polling = true;
      k.queryTaskInfo(t.vtid, function (info) {
        t.polling = false;
        if (!info) return;
        const st = info.taskStatus;
        t.status = st;
        if (info.fileSize) t.size = info.fileSize;
        t.error = info.taskError || 0;
        // downloadSize = 累计已下载字节（与官方客户端同口径，用于进度与速度计算）
        const cum = info.downloadSize || 0;
        t.received = cum;
        t.receivedRaw = info.receivedSize || 0;
        // 速度 = 两次采样之间累计字节的差值，做 5 次滑动平均
        if (typeof t.lastBytes !== 'number' || cum < t.lastBytes) {
          t.lastBytes = cum;
          t.lastTime = now;
          t.samples = [];
        } else if (t.lastTime && now - t.lastTime >= 500) {
          const inst = (cum - t.lastBytes) * 1000 / (now - t.lastTime);
          t.samples = t.samples || [];
          t.samples.push(inst > 0 ? inst : 0);
          if (t.samples.length > 5) t.samples.shift();
          let sum = 0;
          for (let s = 0; s < t.samples.length; s++) sum += t.samples[s];
          t.speed = Math.round(sum / t.samples.length);
          t.lastBytes = cum;
          t.lastTime = now;
        }
        // 非下载状态一律显示 0 速度
        if (st === 0 || st === 5 || st === 7 || st === 8 || st === 9 || st === 10) {
          t.speed = 0;
          t.samples = [];
        }
      });
    })(tasks[i]);
  }
}

/* ---------------------------------------------------------------- http server */

function send(res, code, body, type) {
  const headers = { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  res.writeHead(code, headers);
  res.end(body);
}
function sendJson(res, code, obj) { send(res, code, JSON.stringify(obj)); }

function readBody(req, cb) {
  let size = 0;
  const chunks = [];
  req.on('data', function (c) {
    size += c.length;
    if (size > 30 * 1024 * 1024) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', function () {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return cb(null, {});
    try { cb(null, JSON.parse(raw)); } catch (e) { cb(e); }
  });
  req.on('error', function (e) { cb(e); });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '');
  rel = rel.replace(/\.\.+/g, '');
  const file = path.join(STATIC_DIR, rel);
  if (!file.startsWith(STATIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return send(res, 404, 'Not Found', 'text/plain');
  }
  send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
}

function taskPublic(t) {
  const done = t.status === 8 || t.status === 10 || (t.size > 0 && t.received >= t.size);
  // 进度按官方客户端口径：已下载字节 / 总大小，且不超过 100%
  const shownReceived = t.size > 0 ? Math.min(t.received, t.size) : t.received;
  let statusText = '等待开始';
  const st = t.status;
  if (t.vtid === null || t.vtid === undefined) statusText = '等待开始';
  else if (st === 1) statusText = '排队中';
  else if (st === 2) statusText = '准备中';
  else if (st === 3) statusText = (t.speed > 0 || t.received > 0) ? '下载中' : '等待资源';
  else if (st === 4) statusText = '启动中';
  else if (st === 5) statusText = '已暂停';
  else if (st === 6) statusText = '暂停中';
  else if (st === 7) statusText = done ? '已完成' : '已暂停';
  else if (st === 8) statusText = '已完成';
  else if (st === 9) statusText = '失败';
  else if (st === 10) statusText = '做种中';
  else if (st === 11) statusText = '删除中';
  else statusText = '等待开始';
  return {
    id: t.id, kind: t.kind, source: t.source, name: t.name, url: t.url,
    savePath: t.savePath, size: t.size, received: shownReceived, speed: t.speed || 0,
    status: t.status, statusText: statusText, error: t.error, done: done,
    autoStart: !!t.autoStart, createdAt: t.createdAt, paused: (st === 5),
    percent: t.size > 0 ? Math.min(100, Math.round((shownReceived / t.size) * 1000) / 10) : (done ? 100 : 0)
  };
}

const server = http.createServer(function (req, res) {
  const u = require('url').parse(req.url, true);
  const pathname = u.pathname;

  // static
  if (req.method === 'GET' && (pathname === '/' || /\.(html|js|css|svg|png|ico)$/.test(pathname))) {
    return serveStatic(res, pathname);
  }

  if (!pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'not found' });

  if (!kernelReady && pathname !== '/api/status') {
    return sendJson(res, 503, { ok: false, error: '下载引擎初始化中，请稍候' });
  }

  // GET /api/status
  if (req.method === 'GET' && pathname === '/api/status') {
    return sendJson(res, 200, {
      ok: true, kernelReady: kernelReady, kernelError: kernelError, port: config.port,
      defaultSavePath: config.defaultSavePath, config: config,
      taskCount: tasks.length, version: KERNEL_VERSION
    });
  }

  // GET /api/tasks
  if (req.method === 'GET' && pathname === '/api/tasks') {
    return sendJson(res, 200, { ok: true, tasks: tasks.map(taskPublic) });
  }

  // GET /api/tasks/:id/files
  let m = pathname.match(/^\/api\/tasks\/([^/]+)\/files$/);
  if (req.method === 'GET' && m) {
    const t = findTask(m[1]);
    if (!t) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    if (t.kind !== 'bt' || !kernelReady) return sendJson(res, 200, { ok: true, files: t.files || [] });
    return k.queryBtTaskInfo(t.vtid, function (info) {
      const live = (info && info.fileLists) ? info.fileLists : [];
      const map = {};
      for (let i = 0; i < live.length; i++) map[live[i].realIndex] = live[i];
      const files = (t.files || []).map(function (f) {
        const l = map[f.realIndex] || {};
        return {
          index: f.realIndex, name: f.fileName, path: f.filePath || '', size: f.fileSize,
          received: l.downloadSize || 0, status: l.fileStatus
        };
      });
      sendJson(res, 200, { ok: true, files: files });
    });
  }

  // POST /api/parse  {kind:'magnet', magnet} | {kind:'torrent', name, data(base64)}
  if (req.method === 'POST' && pathname === '/api/parse') {
    return readBody(req, function (err, body) {
      if (err) return sendJson(res, 400, { ok: false, error: '请求格式错误' });
      if (!body || (body.kind !== 'magnet' && body.kind !== 'torrent')) return sendJson(res, 400, { ok: false, error: '缺少参数' });

      function done(e, info, torrentPath) {
        if (e) return sendJson(res, 500, { ok: false, error: e.message });
        const token = crypto.randomBytes(8).toString('hex');
        pending[token] = { torrentPath: torrentPath, info: info, createdAt: Date.now() };
        sendJson(res, 200, {
          ok: true, token: token, title: info.title || '未命名',
          infoId: info.infoId || '', totalSize: (info.fileLists || []).reduce(function (s, f) { return s + (f.fileSize || 0); }, 0),
          single: !!info.isSingleBtTask,
          files: (info.fileLists || []).map(function (f) {
            return { index: f.realIndex, name: f.fileName, path: f.filePath || '', size: f.fileSize };
          })
        });
      }

      if (body.kind === 'magnet') {
        const magnet = String(body.magnet || '').trim();
        if (!/^magnet:\?/i.test(magnet)) return sendJson(res, 400, { ok: false, error: '磁链格式不正确' });
        log('parse magnet', magnet.slice(0, 120));
        return resolveMagnet(magnet, function (e, info, tp) { done(e, info, tp); });
      }

      // torrent upload
      let buf;
      try { buf = Buffer.from(String(body.data || ''), 'base64'); } catch (e) { return sendJson(res, 400, { ok: false, error: '文件数据无效' }); }
      if (buf.length < 20 || buf[0] !== 0x64) return sendJson(res, 400, { ok: false, error: '不是有效的 torrent 种子文件' });
      const tmp = path.join(TORRENT_DIR, 'up_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex') + '.torrent');
      try { fs.writeFileSync(tmp, buf); } catch (e) { return sendJson(res, 500, { ok: false, error: '保存种子失败' }); }
      parseTorrentFile(tmp, function (e, info) {
        if (e) return done(e);
        const hash = String(info.infoId || info.title || 'torrent').replace(/[^\w.-]/g, '');
        const finalPath = path.join(TORRENT_DIR, hash + '.torrent');
        try { if (!fs.existsSync(finalPath)) fs.renameSync(tmp, finalPath); else fs.unlinkSync(tmp); } catch (e2) { log('rename upload failed', e2.message); }
        done(null, info, finalPath);
      });
    });
  }

  // POST /api/tasks  {token, savePath, indices} | {kind:'url', url, savePath, name}
  if (req.method === 'POST' && pathname === '/api/tasks') {
    return readBody(req, function (err, body) {
      if (err) return sendJson(res, 400, { ok: false, error: '请求格式错误' });
      body = body || {};
      const savePath = String(body.savePath || config.defaultSavePath);
      try { mkdirp(savePath); } catch (e) { return sendJson(res, 400, { ok: false, error: '保存目录无法创建: ' + savePath }); }

      if (body.token) {
        const p = pending[body.token];
        if (!p) return sendJson(res, 400, { ok: false, error: '解析结果已过期，请重新解析' });
        const indices = Array.isArray(body.indices) ? body.indices.map(Number) : null;
        return createBtTask(p.info, p.torrentPath, savePath, indices, 'torrent', '', function (e, t) {
          if (e) return sendJson(res, 500, { ok: false, error: e.message });
          delete pending[body.token];
          sendJson(res, 200, { ok: true, task: taskPublic(t) });
        });
      }

      if (body.kind === 'url') {
        const url = String(body.url || '').trim();
        if (!/^(https?|ftp|ed2k):\/\//i.test(url)) return sendJson(res, 400, { ok: false, error: '链接格式不正确' });
        return createUrlTask(url, savePath, function (e, t) {
          if (e) return sendJson(res, 500, { ok: false, error: e.message });
          sendJson(res, 200, { ok: true, task: taskPublic(t) });
        });
      }

      sendJson(res, 400, { ok: false, error: '缺少参数' });
    });
  }

  // POST /api/cleanup — 手动清理各下载目录中的残留状态文件
  if (pathname === '/api/cleanup' && req.method === 'POST') {
    const dirs = {};
    for (let i = 0; i < tasks.length; i++) if (tasks[i] && tasks[i].savePath) dirs[path.resolve(tasks[i].savePath)] = tasks[i].savePath;
    if (config.defaultSavePath) dirs[path.resolve(config.defaultSavePath)] = config.defaultSavePath;
    let removed = 0;
    for (const key in dirs) removed += sweepLeftovers(dirs[key]);
    log('manual cleanup removed', removed);
    return sendJson(res, 200, { ok: true, removed: removed });
  }

  // POST /api/tasks/:id/:action
  m = pathname.match(/^\/api\/tasks\/([^/]+)\/(start|stop|delete)$/);
  if (req.method === 'POST' && m) {
    const t = findTask(m[1]);
    if (!t) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    return readBody(req, function (err, body) {
      body = body || {};
      if (m[2] === 'start') {
        const ok = startTask(t);
        return sendJson(res, ok ? 200 : 500, { ok: ok, error: ok ? undefined : '启动失败' });
      }
      if (m[2] === 'stop') {
        const ok = stopTask(t);
        return sendJson(res, ok ? 200 : 500, { ok: ok, error: ok ? undefined : '暂停失败' });
      }
      deleteTaskRecord(t, !!body.deleteFiles);
      sendJson(res, 200, { ok: true });
    });
  }

  // POST /api/tasks/:id/open
  m = pathname.match(/^\/api\/tasks\/([^/]+)\/open$/);
  if (req.method === 'POST' && m) {
    const t = findTask(m[1]);
    if (!t) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    exec('xdg-open ' + JSON.stringify(t.savePath), function () {});
    return sendJson(res, 200, { ok: true });
  }

  // GET/POST /api/config
  if (pathname === '/api/config') {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, config: config });
    return readBody(req, function (err, body) {
      if (err || !body) return sendJson(res, 400, { ok: false, error: '请求格式错误' });
      if (typeof body.defaultSavePath === 'string' && body.defaultSavePath) config.defaultSavePath = body.defaultSavePath;
      if (typeof body.speedLimitKB !== 'undefined') config.speedLimitKB = Math.max(0, Number(body.speedLimitKB) || 0);
      if (typeof body.maxConnections !== 'undefined') config.maxConnections = Math.max(0, Number(body.maxConnections) || 0);
      if (body.proxy && typeof body.proxy === 'object') {
        config.proxy = {
          auto: !!body.proxy.auto, type: body.proxy.type === 'socks5' ? 'socks5' : 'http',
          host: String(body.proxy.host || ''), port: Number(body.proxy.port) || 0,
          username: String(body.proxy.username || ''), password: String(body.proxy.password || '')
        };
      }
      saveConfig();
      applyProxy();
      applyLimits();
      sendJson(res, 200, { ok: true, config: config });
    });
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
});

/* ---------------------------------------------------------------- boot */

function restoreTasks(cb) {
  const data = readJSON(TASKS_FILE, { tasks: [] });
  const list = (data && data.tasks) || [];
  let i = 0;
  function next() {
    if (i >= list.length) return cb();
    const r = list[i++];
    if (!r || !r.id) return next();
    try {
      // 只恢复记录，任务在内核中按需重建（迅雷内核对重启后的续传依赖本地文件与 .js 进度）
      const t = {
        id: r.id, vtid: null, kind: r.kind, source: r.source, url: r.url || '',
        name: r.name || '任务', savePath: r.savePath, torrentPath: r.torrentPath || null,
        indices: r.indices || null, files: r.files || [],
        infoHash: r.infoHash || (r.torrentPath ? path.basename(r.torrentPath, '.torrent') : ''),
        autoStart: !!r.autoStart,
        createdAt: r.createdAt || Date.now(), status: 0, received: 0, size: 0, speed: 0,
        error: 0, lastRecv: 0, lastTick: 0
      };
      if (t.kind === 'bt' && (!t.torrentPath || !fs.existsSync(t.torrentPath))) {
        log('restore skipped (torrent missing)', t.id);
        return next();
      }
      tasks.push(t);
      if (t.autoStart && config.autoStartOnBoot) startTask(t);
      next();
    } catch (e) { log('restore task failed', r.id, e.message); next(); }
  }
  next();
}

function main() {
  log('daemon starting, root=' + ROOT);
  server.timeout = 0;
  server.on('error', function (e) { log('server error', e.message); });
  server.listen(config.port, '127.0.0.1', function () {
    log('http server listening on 127.0.0.1:' + config.port);
    // 先起服务，再做耗时的内核初始化，保证界面能立即打开
    setTimeout(function () {
      initKernel(function (err) {
        if (err) { log('kernel init failed:', err.message); kernelError = err.message; return; }
        log('kernel ready');
        silenceNative();
        loadTrackers(function () {
          setTimeout(function () {
            restoreTasks(function () { log('tasks restored: ' + tasks.length); });
          }, 100);
        });
        setInterval(pollTasks, 1000);
        setInterval(function () {
          const now = Date.now();
          for (const key in pending) if (now - pending[key].createdAt > 30 * 60 * 1000) delete pending[key];
        }, 60000);
      });
    }, 200);
  });
}

process.on('uncaughtException', function (e) { log('uncaughtException', e && e.stack || e); });
process.on('unhandledRejection', function (e) { log('unhandledRejection', e && e.stack || e); });
process.on('SIGTERM', function () { log('SIGTERM, exiting'); process.exit(0); });
process.on('SIGINT', function () { log('SIGINT, exiting'); process.exit(0); });

main();