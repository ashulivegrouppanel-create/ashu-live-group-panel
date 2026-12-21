const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const pino = require('pino');
const path = require('path');
const os = require('os');
const https = require('https');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  BufferJSON,
  initAuthCreds
} = require('@whiskeysockets/baileys');

// Global Anti-Crash Guard (ek hi baar, clean)
process.on('unhandledRejection', (reason) => {
  console.log('⚠️ Ignored Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.log('⚠️ Ignored Exception:', err?.message || err);
});

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || '';
const START_TIME = Date.now();
const SELF_URL = 'https://ashu-live-group-panel.onrender.com/ping';

const stats = {
  messagesSent: 0,
  iconsUpdated: 0
};

// MongoDB Models (Permanent Multi-Session Auth + Permanent Active Tasks)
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

const activeTaskSchema = new mongoose.Schema({
  taskId: { type: String, unique: true },
  type: String, // 'GROUP NAME', 'GROUP ICON', 'GROUP DESC', 'GROUP MSG', 'IB MSG'
  sessionId: String,
  targetId: String,
  targetName: String,
  fileLabel: String,
  lines: [String],
  hunterName: { type: String, default: '' },
  lastText: String,
  useClock: Boolean,
  imagesBase64: [String],
  delaySec: Number,
  sent: { type: Number, default: 0 },
  startedAt: { type: Number, default: Date.now }
});
const ActiveTaskModel = mongoose.model('AshuActiveTask', activeTaskSchema);

const sessions = {};
const activeTasks = {};

// Helper: Number ko WhatsApp IB JID ya Group ID mein badalna
function normalizeJid(target) {
  const raw = (target || '').trim();
  if (!raw) return '';
  if (raw.includes('@g.us') || raw.includes('@s.whatsapp.net')) return raw;
  const digits = raw.replace(/[^0-9]/g, '');
  return digits ? `${digits}@s.whatsapp.net` : raw;
}

// India Live Clock (Day, Date, Month, Year + 12-Hour AM/PM Time)
function getLiveClock() {
  const now = new Date();
  const timeZone = 'Asia/Kolkata';

  const date = now.toLocaleDateString('en-IN', {
    timeZone,
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });

  const time = now.toLocaleTimeString('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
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

// Permanent Task ko RAM + MongoDB se chalane wala function
function launchTaskLoop(taskDoc) {
  const id = taskDoc.taskId;
  if (activeTasks[id]?.timer) clearInterval(activeTasks[id].timer);

  let idx = 0;
  let isBusy = false; // Overlap rokne ke liye flag

  const task = {
    id,
    type: taskDoc.type,
    sessionId: taskDoc.sessionId,
    targetId: taskDoc.targetId,
    targetName: taskDoc.targetName || taskDoc.targetId,
    fileLabel: taskDoc.fileLabel || 'Loop',
    lines: taskDoc.lines || [],
    hunterName: taskDoc.hunterName || '',
    lastText: taskDoc.lastText || '',
    useClock: !!taskDoc.useClock,
    imagesBase64: taskDoc.imagesBase64 || [],
    delaySec: Math.max(Number(taskDoc.delaySec) || 10, 1),
    sent: taskDoc.sent || 0,
    startedAt: taskDoc.startedAt || Date.now(),
    timer: null
  };

  task.wrapped = async () => {
    if (isBusy) return;
    const s = sessions[task.sessionId];
    if (!s || s.status !== 'connected' || !s.sock) return;

    isBusy = true;
    try {
      if (task.type === 'GROUP NAME') {
        if (!task.lines.length) return;
        const { time, date, full } = getLiveClock();
        const line = task.lines[idx % task.lines.length];
        idx++;
        let finalName = line.replace(/{time}/gi, time).replace(/{date}/gi, date);
        if (task.hunterName) finalName = `${task.hunterName} ${finalName}`;
        if (task.lastText) finalName = `${finalName} ${task.lastText}`;
        if (task.useClock && !/{time}/i.test(line)) finalName = `${finalName} | ${full}`;
        await s.sock.groupUpdateSubject(task.targetId, finalName);
        task.sent++;
        stats.messagesSent++;
      } else if (task.type === 'GROUP ICON') {
        if (!task.imagesBase64.length) return;
        const b64 = task.imagesBase64[idx % task.imagesBase64.length];
        idx++;
        const buffer = Buffer.from(b64, 'base64');
        await s.sock.updateProfilePicture(task.targetId, buffer);
        task.sent++;
        stats.iconsUpdated++;
      } else if (task.type === 'GROUP DESC') {
        if (!task.lines.length) return;
        const { time, date } = getLiveClock();
        let text = task.lines[idx % task.lines.length]
          .replace(/{time}/gi, time)
          .replace(/{date}/gi, date);
        if (task.hunterName) text = `${task.hunterName} ${text}`;
        if (task.lastText) text = `${text} ${task.lastText}`;
        idx++;
        await s.sock.groupUpdateDescription(task.targetId, text);
        task.sent++;
        stats.messagesSent++;
      } else if (task.type === 'GROUP MSG' || task.type === 'IB MSG') {
        if (!task.lines.length) return;
        const { time, date, full } = getLiveClock();
        const line = task.lines[idx % task.lines.length];
        idx++;
        let msgText = line.replace(/{time}/gi, time).replace(/{date}/gi, date);
        if (task.hunterName) msgText = `${task.hunterName} ${msgText}`;
        if (task.lastText) msgText = `${msgText} ${task.lastText}`;
        if (task.useClock && !/{time}/i.test(line)) msgText = `${msgText} | ${full}`;
        await s.sock.sendMessage(task.targetId, { text: msgText });
        task.sent++;
        stats.messagesSent++;
      }

      if (task.sent % 5 === 0) {
        await ActiveTaskModel.updateOne({ taskId: id }, { sent: task.sent });
      }
    } catch (e) {
      const msg = e?.message || String(e);
      console.log(`Task ${id} error (ignored):`, msg);
      if (msg.includes('500') || msg.includes('rate-overlimit') || msg.includes('Internal Server Error')) {
        await new Promise(r => setTimeout(r, 2000));
      }
    } finally {
      isBusy = false;
    }
  };

  task.wrapped();
  task.timer = setInterval(task.wrapped, task.delaySec * 1000);
  activeTasks[id] = task;
}

// Server restart hone par saare saved tasks auto-resume karein
async function resumeTasksForSession(sessionId) {
  try {
    const savedTasks = await ActiveTaskModel.find({ sessionId });
    for (const t of savedTasks) {
      if (!activeTasks[t.taskId]) {
        console.log(`Auto-resuming task ${t.taskId} (${t.type}) for ${sessionId}`);
        launchTaskLoop(t);
      }
    }
  } catch (e) {
    console.log('Resume Tasks Error:', e.message);
  }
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
      await resumeTasksForSession(sessionId);
    } else if (connection === 'close') {
      sessions[sessionId].status = 'disconnected';
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        await AuthModel.deleteMany({ sessionId });
        await SessionMeta.deleteOne({ sessionId });
        await ActiveTaskModel.deleteMany({ sessionId });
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

// Single Ping Route (UptimeRobot aur cron-job.org ke liye)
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
    hunterName: t.hunterName || '',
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
  await ActiveTaskModel.deleteMany({ sessionId: id });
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

// 1. Group Name + Live Clock + Hunter Name (Permanent)
app.post('/api/group/name', async (req, res) => {
  const { sessionId, groupId, groupName, baseName, hunterName, useClock, loop, delaySec } = req.body;
  const s = sessions[sessionId];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session online nahi hai' });

  const lines = (baseName || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return res.status(400).json({ error: 'Group name likhein' });

  const taskId = `NAME_${Date.now()}`;
  const taskDoc = {
    taskId,
    type: 'GROUP NAME',
    sessionId,
    targetId: groupId,
    targetName: groupName || groupId,
    fileLabel: 'Group Name Loop',
    lines,
    hunterName: (hunterName || '').trim(),
    lastText: '',
    useClock: !!useClock,
    imagesBase64: [],
    delaySec: Math.max(Number(delaySec) || 10, 1),
    sent: 0,
    startedAt: Date.now()
  };

  if (loop) {
    await ActiveTaskModel.create(taskDoc);
    launchTaskLoop(taskDoc);
  } else {
    const { time, date, full } = getLiveClock();
    let finalName = lines[0].replace(/{time}/gi, time).replace(/{date}/gi, date);
    if (taskDoc.hunterName) finalName = `${taskDoc.hunterName} ${finalName}`;
    if (useClock && !/{time}/i.test(lines[0])) finalName = `${finalName} | ${full}`;
    await s.sock.groupUpdateSubject(groupId, finalName);
    stats.messagesSent++;
  }
  res.json({ ok: true, message: loop ? 'Non-Stop Name Loop Start (Saved in DB)!' : 'Name Updated!' });
});

// 2. Group DP Loop (Permanent)
app.post('/api/group/dp', upload.array('images', 20), async (req, res) => {
  const { sessionId, groupId, groupName, loop, delaySec } = req.body;
  const files = req.files || [];
  const s = sessions[sessionId];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session online nahi hai' });
  if (files.length === 0) return res.status(400).json({ error: 'Photo select karein' });

  const imagesBase64 = files.map(f => f.buffer.toString('base64'));
  const taskId = `ICON_${Date.now()}`;
  const taskDoc = {
    taskId,
    type: 'GROUP ICON',
    sessionId,
    targetId: groupId,
    targetName: groupName || groupId,
    fileLabel: `${files.length} Photos Loop`,
    lines: [],
    hunterName: '',
    lastText: '',
    useClock: false,
    imagesBase64,
    delaySec: Math.max(Number(delaySec) || 15, 5),
    sent: 0,
    startedAt: Date.now()
  };

  if (loop === 'true') {
    await ActiveTaskModel.create(taskDoc);
    launchTaskLoop(taskDoc);
  } else {
    await s.sock.updateProfilePicture(groupId, files[0].buffer);
    stats.iconsUpdated++;
  }
  res.json({ ok: true, message: loop === 'true' ? 'Non-Stop DP Loop Start (Saved in DB)!' : 'DP Updated!' });
});

// 3. Group Description Loop (Permanent)
app.post('/api/group/desc', async (req, res) => {
  const { sessionId, groupId, groupName, descText, hunterName, loop, delaySec } = req.body;
  const s = sessions[sessionId];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session online nahi hai' });

  const lines = (descText || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return res.status(400).json({ error: 'Description likhein' });

  const taskId = `DESC_${Date.now()}`;
  const taskDoc = {
    taskId,
    type: 'GROUP DESC',
    sessionId,
    targetId: groupId,
    targetName: groupName || groupId,
    fileLabel: 'Description Loop',
    lines,
    hunterName: (hunterName || '').trim(),
    lastText: '',
    useClock: false,
    imagesBase64: [],
    delaySec: Math.max(Number(delaySec) || 10, 3),
    sent: 0,
    startedAt: Date.now()
  };

  if (loop) {
    await ActiveTaskModel.create(taskDoc);
    launchTaskLoop(taskDoc);
  } else {
    const { time, date } = getLiveClock();
    let text = lines[0].replace(/{time}/gi, time).replace(/{date}/gi, date);
    if (taskDoc.hunterName) text = `${taskDoc.hunterName} ${text}`;
    await s.sock.groupUpdateDescription(groupId, text);
    stats.messagesSent++;
  }
  res.json({ ok: true, message: loop ? 'Non-Stop Description Loop Start (Saved in DB)!' : 'Description Updated!' });
});

// 4. NEW: Group / IB (Inbox) Non-Stop Message Loop + .txt File + Hunter Name
app.post('/api/message/send', upload.single('txtFile'), async (req, res) => {
  const { sessionId, targetId, targetName, messageText, hunterName, lastText, useClock, loop, delaySec } = req.body;
  const s = sessions[sessionId];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session online nahi hai' });

  const jid = normalizeJid(targetId);
  if (!jid) return res.status(400).json({ error: 'Group ID ya IB Number daalein' });

  let lines = [];
  let fileLabel = 'Text Loop';
  if (req.file) {
    fileLabel = req.file.originalname;
    lines = req.file.buffer.toString('utf8').split('\n').map(l => l.trim()).filter(Boolean);
  } else if (messageText) {
    lines = messageText.split('\n').map(l => l.trim()).filter(Boolean);
  }
  if (lines.length === 0) return res.status(400).json({ error: 'Message ya .txt file select karein' });

  const isGroup = jid.endsWith('@g.us');
  const taskType = isGroup ? 'GROUP MSG' : 'IB MSG';
  const isLoop = loop === 'true' || loop === true;
  const taskId = `${isGroup ? 'GMSG' : 'IBMSG'}_${Date.now()}`;

  const taskDoc = {
    taskId,
    type: taskType,
    sessionId,
    targetId: jid,
    targetName: targetName || targetId,
    fileLabel,
    lines,
    hunterName: (hunterName || '').trim(),
    lastText: (lastText || '').trim(),
    useClock: useClock === 'true' || useClock === true,
    imagesBase64: [],
    delaySec: Math.max(Number(delaySec) || 5, 1),
    sent: 0,
    startedAt: Date.now()
  };

  if (isLoop) {
    await ActiveTaskModel.create(taskDoc);
    launchTaskLoop(taskDoc);
  } else {
    const { time, date, full } = getLiveClock();
    let msgText = lines[0].replace(/{time}/gi, time).replace(/{date}/gi, date);
    if (taskDoc.hunterName) msgText = `${taskDoc.hunterName} ${msgText}`;
    if (taskDoc.lastText) msgText = `${msgText} ${taskDoc.lastText}`;
    if (taskDoc.useClock && !/{time}/i.test(lines[0])) msgText = `${msgText} | ${full}`;
    await s.sock.sendMessage(jid, { text: msgText });
    stats.messagesSent++;
  }
  res.json({ ok: true, message: isLoop ? `Non-Stop ${taskType} Loop Start (Saved in DB)!` : 'Message Sent!' });
});

// Live Update Task API (From Update Modal)
app.post('/api/tasks/:id/update', upload.single('txtFile'), async (req, res) => {
  const task = activeTasks[req.params.id];
  if (!task) return res.status(404).json({ error: 'Task nahi mila' });

  const { groupId, groupName, baseText, hunterName, lastText, delaySec, useClock } = req.body;
  if (groupId) task.targetId = normalizeJid(groupId);
  if (groupName) task.targetName = groupName;
  if (delaySec) task.delaySec = Math.max(Number(delaySec) || 5, 1);
  if (typeof useClock !== 'undefined') task.useClock = useClock === 'true' || useClock === true;
  if (typeof hunterName !== 'undefined') task.hunterName = hunterName.trim();
  if (typeof lastText !== 'undefined') task.lastText = lastText.trim();

  if (req.file) {
    task.fileLabel = req.file.originalname;
    const fileLines = req.file.buffer.toString('utf8').split('\n').map(l => l.trim()).filter(Boolean);
    if (fileLines.length > 0) task.lines = fileLines;
  } else if (baseText && baseText.trim()) {
    const newLines = baseText.split('\n').map(l => l.trim()).filter(Boolean);
    if (newLines.length > 0) task.lines = newLines;
  }

  await ActiveTaskModel.updateOne(
    { taskId: task.id },
    {
      targetId: task.targetId,
      targetName: task.targetName,
      delaySec: task.delaySec,
      useClock: task.useClock,
      hunterName: task.hunterName,
      lastText: task.lastText,
      fileLabel: task.fileLabel,
      lines: task.lines
    }
  );

  clearInterval(task.timer);
  task.timer = setInterval(task.wrapped, task.delaySec * 1000);
  res.json({ ok: true, message: 'Task successfully update aur DB mein save ho gaya!' });
});

app.post('/api/tasks/:id/delay', async (req, res) => {
  const task = activeTasks[req.params.id];
  if (!task) return res.status(404).json({ error: 'Task nahi mila' });
  const newDelay = Math.max(Number(req.body.delaySec) || 5, 1);
  task.delaySec = newDelay;
  await ActiveTaskModel.updateOne({ taskId: task.id }, { delaySec: newDelay });
  clearInterval(task.timer);
  task.timer = setInterval(task.wrapped, newDelay * 1000);
  res.json({ ok: true, message: `Delay updated to ${newDelay}s` });
});

app.delete('/api/tasks/:id', async (req, res) => {
  const task = activeTasks[req.params.id];
  if (task) {
    clearInterval(task.timer);
    delete activeTasks[req.params.id];
  }
  await ActiveTaskModel.deleteOne({ taskId: req.params.id });
  res.json({ ok: true });
});

mongoose.connect(MONGO_URI)
  .then(async () => {
    console.log('MongoDB Connected!');

    const saved = await SessionMeta.find({});
    for (const s of saved) {
      await startSession(s.sessionId, s.phone);
    }

    const restoreTasksWhenReady = async () => {
      try {
        const savedTasks = await ActiveTaskModel.find({});
        console.log(`[RESTORE] ${savedTasks.length} saved task(s) mile.`);

        for (const t of savedTasks) {
          if (activeTasks[t.taskId]) continue;

          let tries = 0;
          const waitAndStart = setInterval(() => {
            tries++;
            const s = sessions[t.sessionId];
            if (s && s.status === 'connected' && s.sock) {
              clearInterval(waitAndStart);
              if (!activeTasks[t.taskId]) {
                launchTaskLoop(t);
                console.log(`[RESTORE] Auto-Started ${t.type} (${t.taskId})`);
              }
            } else if (tries >= 20) {
              clearInterval(waitAndStart);
              console.log(`[RESTORE] Session ${t.sessionId} ready nahi hua (${t.taskId})`);
            }
          }, 3000);
        }
      } catch (err) {
        console.log('[RESTORE] Error:', err?.message || err);
      }
    };

    setTimeout(restoreTasksWhenReady, 8000);
    app.listen(PORT, () => console.log(`ASHU SERVER running on ${PORT}`));
  })
  .catch(err => console.log('MongoDB Error:', err.message));

// Self-Ping (har 5 minute mein wake-up request)
setInterval(() => {
  https.get(SELF_URL, (res) => {
    console.log(`[KEEP-ALIVE] Ping: ${res.statusCode}`);
  }).on('error', (err) => {
    console.log('[KEEP-ALIVE] Error:', err.message);
  });
}, 5 * 60 * 1000);

// Auto RAM Cleaner (har 2 minute mein faltu memory clear)
setInterval(() => {
  const used = process.memoryUsage();
  const rssMB = Math.round(used.rss / 1024 / 1024);
  if (global.gc) {
    global.gc();
  }
  console.log(`[RAM-CLEANER] RSS: ${rssMB}MB | GC Triggered`);
}, 2 * 60 * 1000);
