globalThis.crypto = require('crypto');
require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const {
  startWhatsApp,
  sendMessage,
  sendImage,
  sendDocument,
  sendAudio,
  sendBulkMessages,
  sendMediaFromUrl,
  getContacts,
  getChatMessages,
  getGroups,
  sendGroupMessage,
  requestPairingCode,
  verifyPairingCode,
  getSocket,
  getProfilePic,
  resetSession,
  isConnected,
} = require('./services/whatsappService');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// ─── Uploads directory ───────────────────────────────────────────────────────
let uploadsDir;

if (process.env.VERCEL) {
  uploadsDir = "/tmp/uploads";

  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} else {
  uploadsDir = path.join(__dirname, "uploads");

  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
}
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`),
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

const statusUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

app.use('/uploads', express.static(uploadsDir));

// ─── In-memory status store ───────────────────────────────────────────────────
let statuses = [];

// ─── Connection state ─────────────────────────────────────────────────────────
let latestQR = null;
let connectionStatus = 'disconnected';

// ─── WhatsApp callbacks ───────────────────────────────────────────────────────
const waCallbacks = {
  onQR: (qrImage) => {
    latestQR = qrImage;
    io.emit('qr', qrImage);
    io.emit('status', 'scan_qr');
    connectionStatus = 'scan_qr';
  },
  onStatus: (status) => {
    connectionStatus = status;
    io.emit('status', status);
    if (status === 'connected') {
      latestQR = null;
      io.emit('qr', null);
    }
  },
  onMessage: (message) => {
    io.emit('new_message', message);
  },
  onReceipt: (receipt) => {
    io.emit('message_receipt', receipt);
  },
};

// Start WhatsApp on boot
startWhatsApp(waCallbacks).catch(err => console.error('Startup error:', err));

// ─── Socket.IO ────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('🔌 Frontend connected:', socket.id);

  // Send current state to newly connected client
  const currentStatus = connectionStatus === 'connected'
    ? 'connected'
    : latestQR
      ? 'scan_qr'
      : 'disconnected';

  socket.emit('status', currentStatus);
  if (latestQR) socket.emit('qr', latestQR);

  socket.on('disconnect', () => {
    console.log('🔌 Frontend disconnected:', socket.id);
  });
});

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    whatsapp: connectionStatus,
    connected: isConnected(),
    timestamp: new Date().toISOString(),
  });
});

// ─── QR / Status ─────────────────────────────────────────────────────────────
app.get('/qr', (req, res) => {
  res.json({ qr: latestQR, status: connectionStatus });
});

// ─── Reset session ────────────────────────────────────────────────────────────
app.post('/reset-session', async (req, res) => {
  try {
    await resetSession();

    const sessionsPath = path.join(__dirname, 'sessions');
    if (fs.existsSync(sessionsPath)) {
      fs.rmSync(sessionsPath, { recursive: true, force: true });
    }
    fs.mkdirSync(sessionsPath, { recursive: true });

    latestQR = null;
    connectionStatus = 'disconnected';

    // Restart WhatsApp
    startWhatsApp(waCallbacks).catch(console.error);

    res.json({ success: true, message: 'Session reset. New QR will be generated.' });
  } catch (err) {
    console.error('Reset session error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Send text message ────────────────────────────────────────────────────────
app.post('/send-message', async (req, res) => {
  const { number, message } = req.body;
  if (!number || !message) {
    return res.status(400).json({ error: 'number and message are required' });
  }
  try {
    const result = await sendMessage(number, message);
    res.json(result);
  } catch (err) {
    console.error('Send message error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Send image ───────────────────────────────────────────────────────────────
app.post('/send-image', upload.single('image'), async (req, res) => {
  const { number, caption } = req.body;
  if (!number || !req.file) {
    return res.status(400).json({ error: 'number and image are required' });
  }
  try {
    const filePath = req.file.path;
    const result = await sendImage(number, filePath, caption || '');
    res.json(result);
  } catch (err) {
    console.error('Send image error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Send document ────────────────────────────────────────────────────────────
app.post('/send-document', upload.single('document'), async (req, res) => {
  const { number } = req.body;
  if (!number || !req.file) {
    return res.status(400).json({ error: 'number and document are required' });
  }
  try {
    const filePath = req.file.path;
    const result = await sendDocument(number, filePath, req.file.originalname);
    res.json(result);
  } catch (err) {
    console.error('Send document error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Send audio ───────────────────────────────────────────────────────────────
app.post('/send-audio', upload.single('audio'), async (req, res) => {
  const { number } = req.body;
  if (!number || !req.file) {
    return res.status(400).json({ error: 'number and audio are required' });
  }
  try {
    const filePath = req.file.path;
    const result = await sendAudio(number, filePath);
    res.json(result);
  } catch (err) {
    console.error('Send audio error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Bulk send ────────────────────────────────────────────────────────────────
app.post('/send-bulk', async (req, res) => {
  const { numbers, message } = req.body;
  if (!numbers || !Array.isArray(numbers) || numbers.length === 0 || !message) {
    return res.status(400).json({ error: 'numbers (array) and message are required' });
  }
  try {
    const results = await sendBulkMessages(numbers, message);
    res.json({ success: true, results });
  } catch (err) {
    console.error('Bulk send error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Contacts ─────────────────────────────────────────────────────────────────
app.get('/contacts', async (req, res) => {
  try {
    const contacts = await getContacts();
    res.json(contacts);
  } catch (err) {
    console.error('Get contacts error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Messages ─────────────────────────────────────────────────────────────────
app.get('/messages/:jid', async (req, res) => {
  try {
    const messages = await getChatMessages(req.params.jid);
    res.json(messages);
  } catch (err) {
    console.error('Get messages error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Profile picture ─────────────────────────────────────────────────────────
app.get('/profile-pic/:jid', async (req, res) => {
  try {
    const url = await getProfilePic(req.params.jid);
    res.json({ success: true, url: url || null });
  } catch (err) {
    res.json({ success: true, url: null });
  }
});

// ─── Groups ───────────────────────────────────────────────────────────────────
app.get('/groups', async (req, res) => {
  try {
    const groups = await getGroups();
    res.json(groups);
  } catch (err) {
    console.error('Get groups error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/send-group-message', async (req, res) => {
  const { groupJid, message } = req.body;
  if (!groupJid || !message) {
    return res.status(400).json({ error: 'groupJid and message are required' });
  }
  try {
    const result = await sendGroupMessage(groupJid, message);
    res.json(result);
  } catch (err) {
    console.error('Send group message error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Pairing code ─────────────────────────────────────────────────────────────
app.post('/request-pairing-code', async (req, res) => {
  try {
    const { number } = req.body;
    if (!number) return res.status(400).json({ error: 'number required' });
    const code = await requestPairingCode(number.trim());
    res.json({ success: true, code: code || null });
  } catch (err) {
    console.error('Pairing code error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/verify-pairing-code', async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'code required' });
    await verifyPairingCode(code);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Status feature ───────────────────────────────────────────────────────────
app.get('/statuses', (req, res) => {
  const oneDay = 86400000;
  const recent = statuses.filter(s => Date.now() - s.timestamp < oneDay);
  res.json(recent);
});

app.post('/status', statusUpload.single('mediaFile'), (req, res) => {
  const { mediaType, text, caption, bgColor } = req.body;
  if (!mediaType) return res.status(400).json({ error: 'mediaType required' });

  const newMedia = { type: mediaType, timestamp: Date.now() };

  if (mediaType === 'text') {
    if (!text) return res.status(400).json({ error: 'text required' });
    newMedia.text = text;
    newMedia.bgColor = bgColor || '#075e54';
  } else {
    if (!req.file) return res.status(400).json({ error: 'file required' });
    const b64 = req.file.buffer.toString('base64');
    newMedia.url = `data:${req.file.mimetype};base64,${b64}`;
    newMedia.caption = caption || '';
  }

  const userJid = 'me@s.whatsapp.net';
  const userName = 'You';
  const existing = statuses.find(s => s.userJid === userJid);

  if (existing) {
    existing.media.unshift(newMedia);
    existing.timestamp = Date.now();
    io.emit('status_updated', existing);
    res.json(existing);
  } else {
    const newStatus = {
      id: `status-${Date.now()}`,
      userJid,
      userName,
      media: [newMedia],
      timestamp: Date.now(),
    };
    statuses.push(newStatus);
    io.emit('status_updated', newStatus);
    res.json(newStatus);
  }
});

app.delete('/status/:id', (req, res) => {
  const idx = statuses.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  statuses.splice(idx, 1);
  io.emit('status_updated', { id: req.params.id, deleted: true });
  res.json({ success: true });
});

// ─── API Key authentication middleware ────────────────────────────────────────
const API_KEY = process.env.API_KEY;

function validateApiKey(req, res, next) {
  const apikey = req.query.apikey;
  if (!apikey) {
    return res.status(401).json({ error: 'Missing apikey query parameter' });
  }
  if (apikey !== API_KEY) {
    return res.status(403).json({ error: 'Invalid API key' });
  }
  next();
}

// ─── External API: Send message via GET with API Key ─────────────────────────
// URL format: /send-message?apikey={APIKEY}&phoneNumbers={MobileNumber}&message={message}[&image=URL][&video=URL][&pdf=URL]
app.get('/send-message', validateApiKey, async (req, res) => {
  const { phoneNumbers, message, image, video, pdf } = req.query;

  if (!phoneNumbers) {
    return res.status(400).json({ error: 'phoneNumbers query parameter is required' });
  }
  if (!message && !image && !video && !pdf) {
    return res.status(400).json({ error: 'At least one of message/image/video/pdf is required' });
  }

  if (!isConnected()) {
    return res.status(503).json({ error: 'WhatsApp is not connected. Please scan QR code first.' });
  }

  // Support comma-separated multiple numbers for bulk send
  const numbers = phoneNumbers.split(',').map(n => n.trim()).filter(Boolean);

  // Determine media type
  let mediaType = null;
  let mediaUrl = null;
  if (image) { mediaType = 'image'; mediaUrl = image; }
  else if (video) { mediaType = 'video'; mediaUrl = video; }
  else if (pdf) { mediaType = 'pdf'; mediaUrl = pdf; }

  const results = [];
  for (const number of numbers) {
    try {
      let result;
      if (mediaType) {
        result = await sendMediaFromUrl(number, mediaUrl, mediaType, message || '');
      } else {
        result = await sendMessage(number, message);
      }
      results.push({ number, success: true, messageId: result.messageId });
      // Small delay to avoid rate limiting
      await new Promise(r => setTimeout(r, 1000));
    } catch (err) {
      results.push({ number, success: false, error: err.message });
    }
  }

  const allSuccess = results.every(r => r.success);
  res.json({
    success: allSuccess,
    message: allSuccess
      ? `Message(s) sent successfully to ${numbers.length} number(s)`
      : 'Some messages failed',
    results,
  });
});

// ─── 404 handler ─────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

// ─── Error handler ────────────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

// ─── Start server ─────────────────────────────────────────────────────────────
if (process.env.NODE_ENV !== "production") {
  const PORT = process.env.PORT || 5001;

  server.listen(PORT, () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`📡 Socket.IO ready`);
  });
}

module.exports = app;