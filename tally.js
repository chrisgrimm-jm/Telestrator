// Camera-op tally: reads program/preview straight from the ATEM and tells each
// phone on the watch port whether its camera is live or up next.
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Atem } = require('atem-connection');

const FILE = path.join(os.homedir(), '.telestrator-tally.json');
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

// assign: lower-cased operator name -> { name, input }
let config = { atemIp: '192.168.0.83', assign: {} };
try { config = { ...config, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) { /* first run */ }

function save() {
  try { fs.writeFileSync(FILE, JSON.stringify(config, null, 2)); }
  catch (e) { console.error('[tally] could not save assignments:', e.message); }
}

module.exports = function startTally({ app, watchWss }) {
  let atem = null;
  let connected = false;
  let lastOnAir = '';

  function onAir() {
    const none = { program: [], preview: [] };
    if (!connected) return none;
    try {
      // listVisibleInputs covers keyers, SuperSource and mid-transition mixes
      return {
        program: atem.listVisibleInputs('program', 0),
        preview: atem.listVisibleInputs('preview', 0)
      };
    } catch (e) {
      return none; // state still loading
    }
  }

  // The switcher's own camera names; external inputs are numbered 1-40
  function inputs() {
    return Object.entries(atem?.state?.inputs || {})
      .map(([id, i]) => ({ id: Number(id), name: i.longName }))
      .filter(i => i.id >= 1 && i.id <= 40);
  }

  const phones = () => [...watchWss.clients].filter(ws => ws.camName && ws.readyState === 1);

  function sendTally(ws, air = onAir()) {
    const input = config.assign[ws.camName.toLowerCase()]?.input || null;
    ws.send(JSON.stringify({
      type: 'tally',
      connected,
      input,
      label: inputs().find(i => i.id === input)?.name || null,
      program: air.program.includes(input),
      preview: air.preview.includes(input)
    }));
  }

  function sendAll() {
    const air = onAir();
    phones().forEach(ws => sendTally(ws, air));
  }

  function connect() {
    const a = new Atem({ disableMultithreaded: true });
    atem = a;
    connected = false;
    a.on('connected', () => { if (a === atem) { connected = true; sendAll(); console.log('[tally] ATEM connected'); } });
    a.on('disconnected', () => { if (a === atem) { connected = false; sendAll(); console.log('[tally] ATEM disconnected'); } });
    a.on('error', (e) => console.error('[tally] ATEM:', e));
    a.on('stateChanged', () => {
      if (a !== atem) return;
      const now = JSON.stringify(onAir());
      if (now !== lastOnAir) { lastOnAir = now; sendAll(); }
    });
    a.connect(config.atemIp).catch(e => console.error('[tally] ATEM connect:', e.message));
  }

  watchWss.on('connection', (ws) => {
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    // The one thing a watch client may send: who is holding this phone
    ws.on('message', (data) => {
      if (data.length > 500) return;
      try {
        const msg = JSON.parse(data);
        const name = msg.type === 'cam-name' && String(msg.name).trim().slice(0, 40);
        if (name) { ws.camName = name; sendTally(ws); }
      } catch (e) { /* ignore junk */ }
    });
  });

  // Repeat the tally every second so a phone can tell when it has gone stale
  setInterval(sendAll, 1000);
  // Drop phones that went to sleep or left Wi-Fi without saying goodbye
  setInterval(() => {
    watchWss.clients.forEach(ws => {
      if (!ws.alive) return ws.terminate();
      ws.alive = false;
      ws.ping();
    });
  }, 5000);

  // --- Control-port API for the TD panel ---
  app.get('/api/crew', (req, res) => {
    const online = new Map(phones().map(ws => [ws.camName.toLowerCase(), ws.camName]));
    const keys = new Set([...online.keys(), ...Object.keys(config.assign)]);
    res.json({
      atemIp: config.atemIp,
      connected,
      inputs: inputs(),
      crew: [...keys].sort().map(k => ({
        name: online.get(k) || config.assign[k].name,
        online: online.has(k),
        input: config.assign[k]?.input || null
      }))
    });
  });

  app.post('/api/crew/assign', express.json(), (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 40);
    const input = Number(req.body?.input) || null;
    if (!name) return res.json({ ok: false });
    if (input) config.assign[name.toLowerCase()] = { name, input };
    else delete config.assign[name.toLowerCase()];
    save();
    sendAll();
    res.json({ ok: true });
  });

  app.post('/api/atem', express.json(), async (req, res) => {
    const ip = String(req.body?.ip || '').trim();
    if (!IPV4.test(ip)) return res.json({ ok: false, reason: 'not an IP address' });
    config.atemIp = ip;
    save();
    const old = atem;
    connect();
    sendAll();
    await old.destroy().catch(() => {});
    res.json({ ok: true });
  });

  connect();
};
