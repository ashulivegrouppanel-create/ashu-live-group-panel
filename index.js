const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const pino = require('pino');
const path = require('path');
const os = require('os');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  BufferJSON,
  initAuthCreds
} = require('@whiskeysockets/baileys');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || '';
const START_TIME = Date.now();

const stats = {
  messagesSent: 0,
  iconsUpdated: 0
};

// MongoDB Models (Permanent Multi-Session Auth)
const authSchema = new mongoose.Schema({
  sessionId: String,
  key: String,
  data: String
});
authSchema.index({ sessionId: 1, key: 1 }, { unique: true });
const AuthModel = mongoose.model('AshuMultiAuth', authSchema);

const sessionMetaSchema = new mongoose.Schema({
  sessionId: { type: String, unique: true },
  phone: String,
  createdAt: { type: Date, default: Date.now }
});
const SessionMeta = mongoose.model('AshuSessionMeta', sessionMetaSchema);

const sessions = {};
const activeTasks = {};

// India Live Clock (Day, Date, Month, Year + 12-Hour AM/PM Time)
function getLiveClock() {
  const now = new Date();
  const timeZone = 'Asia/Kolkata';

  const date = now.toLocaleDateString('en-IN', {
    timeZone,
    weekday: 'short', // Fri, Sat, Sun...
    day: '2-digit',   // 18, 19...
    month: 'short',   // Dec, Jan...
    year: 'numeric'   // 2026, 2027...
  });

  const time = now.toLocaleTimeString('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true      // 1 se 12 + AM/PM
  });

  return { time, date, full: `${date} | ${time}` };
}

function formatDuration(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

async function useMongoAuthState(sessionId) {
  const writeData = async (key, data) => {
    const str = JSON.stringify(data, BufferJSON.replacer);
    await AuthModel.findOneAndUpdate({ sessionId, key }, { data: str }, { upsert: true });
  };
  const readData = async (key) => {
    const doc = await AuthModel.findOne({ sessionId, key });
    if (!doc) return null;
    return JSON.parse(doc.data, BufferJSON.reviver);
  };
  const removeData = async (key) => {
    await AuthModel.deleteOne({ sessionId, key });
  };

  const creds = (await readData('creds')) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(ids.map(async (id) => {
            const val = await readData(`${type}-${id}`);
            if (val) data[id] = val;
          }));
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? writeData(key, value) : removeData(key));
            }
          }
          await Promise.all(tasks);
        }
      }
    },
    saveCreds: () => writeData('creds', creds)
  };
}

async function startSession(sessionId, phoneNumber = null) {
  const { state, saveCreds } = await useMongoAuthState(sessionId);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false
  });

  sessions[sessionId] = {
    sessionId,
    sock,
    status: 'connecting',
    phone: phoneNumber || sessions[sessionId]?.phone || '',
    pairingCode: ''
  };

  await SessionMeta.findOneAndUpdate(
    { sessionId },
    { sessionId, phone: sessions[sessionId].phone },
    { upsert: true }
  );

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      sessions[sessionId].status = 'connected';
      sessions[sessionId].pairingCode = '';
      if (sock.user?.id) {
        const cleanId = sock.user.id.split(':')[0];
        sessions[sessionId].phone = cleanId;
        await SessionMeta.findOneAndUpdate({ sessionId }, { phone: cleanId });
      }
      console.log(`Session ${sessionId} Connected!`);
    } else if (connection === 'close') {
      sessions[sessionId].status = 'disconnected';
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        await AuthModel.deleteMany({ sessionId });
        await SessionMeta.deleteOne({ sessionId });
        delete sessions[sessionId];
      } else {
        setTimeout(() => startSession(sessionId), 3000);
      }
    }
  });

  if (phoneNumber && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const cleanNum = phoneNumber.replace(/[^0-9]/g, '');
        const code = await sock.requestPairingCode(cleanNum);
        if (sessions[sessionId]) sessions[sessionId].pairingCode = code;
      } catch (e) {
        console.log('Pairing Error:', e.message);
      }
    }, 3000);
  }
}

app.get('/ping', (req, res) => res.status(200).send('ASHU LIVE SERVER ONLINE'));

app.get('/api/monitor', (req, res) => {
  const memMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const cpuLoad = Math.min(99, Math.round((os.loadavg()[0] / os.cpus().length) * 100) || 15);
  const activeSessionCount = Object.values(sessions).filter(s => s.status === 'connected').length;

  const taskList = Object.values(activeTasks).map(t => ({
    id: t.id,
    type: t.type,
    sessionId: t.sessionId,
    targetName: t.targetName,
    fileLabel: t.fileLabel,
    delaySec: t.delaySec,
    sent: t.sent,
    runningFor: formatDuration(Date.now() - t.startedAt)
  }));

  res.json({
    uptime: formatDuration(Date.now() - START_TIME),
    cpuLoad,
    memMB,
    activeSessions: activeSessionCount,
    messagesSent: stats.messagesSent,
    iconsUpdated: stats.iconsUpdated,
    liveTime: getLiveClock().full,
    tasks: taskList
  });
});

app.get('/api/sessions', (req, res) => {
  const list = Object.values(sessions).map(s => ({
    sessionId: s.sessionId,
    phone: s.phone,
    status: s.status,
    pairingCode: s.pairingCode
  }));
  res.json({ sessions: list });
});

app.post('/api/pair', async (req, res) => {
  const { sessionId, phone } = req.body;
  if (!sessionId || !phone) return res.status(400).json({ error: 'Session Name aur Number dono daalein' });
  await startSession(sessionId.trim(), phone.trim());
  setTimeout(() => {
    const s = sessions[sessionId.trim()];
    res.json({ code: s?.pairingCode || 'Sessions tab mein refresh karke dekhein' });
  }, 4500);
});

app.delete('/api/sessions/:id', async (req, res) => {
  const id = req.params.id;
  if (sessions[id]?.sock) {
    try { await sessions[id].sock.logout(); } catch (e) {}
  }
  await AuthModel.deleteMany({ sessionId: id });
  await SessionMeta.deleteOne({ sessionId: id });
  delete sessions[id];
  res.json({ ok: true });
});

app.get('/api/groups/:sessionId', async (req, res) => {
  const s = sessions[req.params.sessionId];
  if (!s || s.status !== 'connected') {
    return res.status(400).json({ error: 'Selected session online nahi hai' });
  }
  try {
    const groups = await s.sock.groupFetchAllParticipating();
    const list = Object.values(groups).map(g => ({
      id: g.id,
      name: g.subject,
      members: g.participants.length
    }));
    res.json({ groups: list });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 1. Group Name + Live Date, Day, Year & 12-Hour Clock
app.post('/api/group/name', (req, res) => {
  const { sessionId, groupId, groupName, baseName, useClock, loop, delaySec } = req.body;
  const s = sessions[sessionId];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session online nahi hai' });

  const lines = (baseName || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return res.status(400).json({ error: 'Group name likhein' });

  const id = `NAME_${Date.now()}`;
  let idx = 0;
  const task = {
    id, type: 'GROUP NAME', sessionId,
    targetId: groupId, targetName: groupName || groupId,
    fileLabel: 'Group Name Loop',
    lines, lastText: '', useClock: !!useClock,
    delaySec: Math.max(Number(delaySec) || 10, 1),
    sent: 0, startedAt: Date.now(), timer: null
  };

  task.wrapped = async () => {
    try {
      const { time, date, full } = getLiveClock();
      const line = task.lines[idx % task.lines.length];
      idx++;
      let finalName = line.replace(/{time}/gi, time).replace(/{date}/gi, date);
      if (task.lastText) finalName = `${finalName} ${task.lastText}`;
      if (task.useClock && !/{time}/i.test(line)) finalName = `${finalName} | ${full}`;
      await s.sock.groupUpdateSubject(task.targetId, finalName);
      task.sent++;
      stats.messagesSent++;
    } catch (e) {}
  };

  task.wrapped();
  if (loop) {
    task.timer = setInterval(task.wrapped, task.delaySec * 1000);
    activeTasks[id] = task;
  }
  res.json({ ok: true, message: loop ? 'Non-Stop Name Loop Start!' : 'Name Updated!' });
});

// 2. Group DP Loop
app.post('/api/group/dp', upload.array('images', 20), (req, res) => {
  const { sessionId, groupId, groupName, loop, delaySec } = req.body;
  const files = req.files || [];
  const s = sessions[sessionId];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session online nahi hai' });
  if (files.length === 0) return res.status(400).json({ error: 'Photo select karein' });

  const id = `ICON_${Date.now()}`;
  let idx = 0;
  const task = {
    id, type: 'GROUP ICON', sessionId,
    targetId: groupId, targetName: groupName || groupId,
    fileLabel: `${files.length} Photos Loop`,
    delaySec: Math.max(Number(delaySec) || 15, 5),
    sent: 0, startedAt: Date.now(), timer: null
  };

  task.wrapped = async () => {
    try {
      const buffer = files[idx % files.length].buffer;
      idx++;
      await s.sock.updateProfilePicture(task.targetId, buffer);
      task.sent++;
      stats.iconsUpdated++;
    } catch (e) {}
  };

  task.wrapped();
  if (loop === 'true') {
    task.timer = setInterval(task.wrapped, task.delaySec * 1000);
    activeTasks[id] = task;
  }
  res.json({ ok: true, message: loop === 'true' ? 'Non-Stop DP Loop Start!' : 'DP Updated!' });
});

// 3. Group Description Loop
app.post('/api/group/desc', (req, res) => {
  const { sessionId, groupId, groupName, descText, loop, delaySec } = req.body;
  const s = sessions[sessionId];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session online nahi hai' });

  const lines = (descText || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return res.status(400).json({ error: 'Description likhein' });

  const id = `DESC_${Date.now()}`;
  let idx = 0;
  const task = {
    id, type: 'GROUP DESC', sessionId,
    targetId: groupId, targetName: groupName || groupId,
    fileLabel: 'Description Loop',
    lines, lastText: '', useClock: false,
    delaySec: Math.max(Number(delaySec) || 10, 3),
    sent: 0, startedAt: Date.now(), timer: null
  };

  task.wrapped = async () => {
    try {
      const { time, date } = getLiveClock();
      let text = task.lines[idx % task.lines.length]
        .replace(/{time}/gi, time)
        .replace(/{date}/gi, date);
      if (task.lastText) text = `${text} ${task.lastText}`;
      idx++;
      await s.sock.groupUpdateDescription(task.targetId, text);
      task.sent++;
      stats.messagesSent++;
    } catch (e) {}
  };

  task.wrapped();
  if (loop) {
    task.timer = setInterval(task.wrapped, task.delaySec * 1000);
    activeTasks[id] = task;
  }
  res.json({ ok: true, message: loop ? 'Non-Stop Description Loop Start!' : 'Description Updated!' });
});

// Live Update Task API (From Update Modal)
app.post('/api/tasks/:id/update', upload.single('txtFile'), (req, res) => {
  const task = activeTasks[req.params.id];
  if (!task) return res.status(404).json({ error: 'Task nahi mila' });

  const { groupId, groupName, baseText, lastText, delaySec, useClock } = req.body;
  if (groupId) task.targetId = groupId;
  if (groupName) task.targetName = groupName;
  if (delaySec) task.delaySec = Math.max(Number(delaySec) || 5, 1);
  if (typeof useClock !== 'undefined') task.useClock = useClock === 'true' || useClock === true;
  if (typeof lastText !== 'undefined') task.lastText = lastText.trim();

  if (req.file) {
    task.fileLabel = req.file.originalname;
    const fileLines = req.file.buffer.toString('utf8').split('\n').map(l => l.trim()).filter(Boolean);
    if (fileLines.length > 0) task.lines = fileLines;
  } else if (baseText && baseText.trim()) {
    const newLines = baseText.split('\n').map(l => l.trim()).filter(Boolean);
    if (newLines.length > 0) task.lines = newLines;
  }

  clearInterval(task.timer);
  task.timer = setInterval(task.wrapped, task.delaySec * 1000);
  res.json({ ok: true, message: 'Task successfully update ho gaya!' });
});

app.post('/api/tasks/:id/delay', (req, res) => {
  const task = activeTasks[req.params.id];
  if (!task) return res.status(404).json({ error: 'Task nahi mila' });
  const newDelay = Math.max(Number(req.body.delaySec) || 5, 1);
  task.delaySec = newDelay;
  clearInterval(task.timer);
  task.timer = setInterval(task.wrapped, newDelay * 1000);
  res.json({ ok: true, message: `Delay updated to ${newDelay}s` });
});

app.delete('/api/tasks/:id', (req, res) => {
  const task = activeTasks[req.params.id];
  if (task) {
    clearInterval(task.timer);
    delete activeTasks[req.params.id];
  }
  res.json({ ok: true });
});

mongoose.connect(MONGO_URI)
  .then(async () => {
    console.log('MongoDB Connected!');
    const saved = await SessionMeta.find({});
    for (const s of saved) {
      startSession(s.sessionId, s.phone);
    }
    app.listen(PORT, () => console.log(`ASHU SERVER running on ${PORT}`));
  })
  .catch(err => console.log('MongoDB Error:', err.message));
