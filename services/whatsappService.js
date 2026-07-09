const QRCode = require('qrcode');
const pino = require('pino');

let sock = null;
let messageStore = [];
let contactsCache = [];
let profilePicCache = {};
let isReconnecting = false;

let makeWASocket, useMultiFileAuthState, Browsers, DisconnectReason;

async function loadBaileys() {
  if (makeWASocket) return; // already loaded
  const baileys = await import('@whiskeysockets/baileys');
  makeWASocket = baileys.default;
  useMultiFileAuthState = baileys.useMultiFileAuthState;
  Browsers = baileys.Browsers;
  DisconnectReason = baileys.DisconnectReason;
}

function isConnected() {
  return sock && sock.user !== undefined && sock.user !== null;
}

function getSocket() {
  return sock;
}

async function getProfilePic(jid) {
  if (!sock || !sock.user) return null;
  if (profilePicCache.hasOwnProperty(jid)) return profilePicCache[jid];
  try {
    const url = await sock.profilePictureUrl(jid, 'image');
    profilePicCache[jid] = url || null;
    return url;
  } catch (err) {
    profilePicCache[jid] = null;
    return null;
  }
}

async function startWhatsApp({ onQR, onStatus, onMessage, onReceipt }, usePairing = false, phoneNumber = null) {
  await loadBaileys();

  // Clean up existing socket
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch (e) {}
    try { sock.end(undefined); } catch (e) {}
    sock = null;
  }

  const { state, saveCreds } = await useMultiFileAuthState('./sessions');

  const socketOptions = {
    auth: state,
    browser: Browsers.macOS('Chrome'),
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    retryRequestDelayMs: 2000,
    maxMsgRetryCount: 5,
    syncFullHistory: false,
  };

  if (usePairing && phoneNumber) {
    socketOptions.mobile = false;
  }

  sock = makeWASocket(socketOptions);
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, qr, lastDisconnect } = update;

    if (qr) {
      console.log('✅ QR RECEIVED');
      try {
        const qrImage = await QRCode.toDataURL(qr);
        if (onQR) onQR(qrImage);
      } catch (err) {
        console.error('QR conversion error:', err);
      }
    }

    if (connection === 'open') {
      console.log('✅ WhatsApp Connected as:', sock.user?.id);
      isReconnecting = false;
      onStatus && onStatus('connected');

      // Build contacts from synced chats
      try {
        const chats = sock.chats || {};
        const chatList = Object.values(chats).filter(c => c.id);
        if (chatList.length > 0) {
          contactsCache = chatList.map(chat => ({
            jid: chat.id,
            name: chat.name || chat.pushName || chat.id.split('@')[0],
          }));
          console.log(`📇 Built ${contactsCache.length} contacts from sock.chats`);
        }
      } catch (e) {
        console.error('Error building contacts:', e);
      }
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason?.loggedOut && statusCode !== 401;

      console.log(`❌ Connection closed. Status: ${statusCode}, Reconnect: ${shouldReconnect}`);
      onStatus && onStatus('disconnected');

      if (shouldReconnect && !isReconnecting) {
        isReconnecting = true;
        console.log('🔄 Reconnecting in 5 seconds...');
        setTimeout(async () => {
          try {
            await startWhatsApp({ onQR, onStatus, onMessage, onReceipt });
          } catch (e) {
            console.error('Reconnect error:', e);
            isReconnecting = false;
          }
        }, 5000);
      } else if (!shouldReconnect) {
        console.log('🚫 Logged out. Not reconnecting.');
        onStatus && onStatus('logged_out');
      }
    }
  });

  // Contacts real-time updates
  sock.ev.on('contacts.upsert', (updates) => {
    for (const contact of updates) {
      const idx = contactsCache.findIndex(c => c.jid === contact.id);
      const entry = {
        jid: contact.id,
        name: contact.notify || contact.name || contact.id.split('@')[0],
      };
      if (idx >= 0) contactsCache[idx] = entry;
      else contactsCache.push(entry);
    }
  });

  sock.ev.on('contacts.update', (updates) => {
    for (const contact of updates) {
      const idx = contactsCache.findIndex(c => c.jid === contact.id);
      if (idx >= 0) {
        contactsCache[idx] = {
          ...contactsCache[idx],
          name: contact.notify || contact.name || contactsCache[idx].name,
        };
      }
    }
  });

  // Chats upsert - build contacts from chats
  sock.ev.on('chats.upsert', (chats) => {
    for (const chat of chats) {
      if (!chat.id) continue;
      const idx = contactsCache.findIndex(c => c.jid === chat.id);
      const entry = {
        jid: chat.id,
        name: chat.name || chat.pushName || chat.id.split('@')[0],
      };
      if (idx >= 0) {
        if (!contactsCache[idx].name || contactsCache[idx].name === contactsCache[idx].jid.split('@')[0]) {
          contactsCache[idx] = entry;
        }
      } else {
        contactsCache.push(entry);
      }
    }
  });

  // Message receipts
  sock.ev.on('message-receipt.update', (receipts) => {
    for (const receipt of receipts) {
      const { key, receipt: receiptData } = receipt;
      if (onReceipt && key) {
        onReceipt({
          jid: key.remoteJid,
          messageId: key.id,
          status: receiptData?.readTimestamp ? 'read' : receiptData?.receiptTimestamp ? 'delivered' : 'sent',
          timestamp: receiptData?.readTimestamp || receiptData?.receiptTimestamp,
        });
      }
    }
  });

  // Incoming messages
  sock.ev.on('messages.upsert', async (m) => {
    if (!m.messages || m.messages.length === 0) return;

    for (const msg of m.messages) {
      if (!msg.message) continue;

      // Skip if already in store (sent by our web app)
      if (msg.key.fromMe && messageStore.find(x => x.id === msg.key.id)) continue;

      const processed = await processIncomingMessage(msg);

      if (!messageStore.find(x => x.id === processed.id)) {
        messageStore.push(processed);
      }

      // Forward live messages to frontend
      if (m.type === 'notify' && onMessage) {
        onMessage(processed);
      }
    }
  });

  // Group participants update
  sock.ev.on('group-participants.update', (update) => {
    console.log('Group update:', update);
  });

  return sock;
}

async function processIncomingMessage(msg) {
  const jid = msg.key.remoteJid;
  const sender = msg.key.participant || (msg.key.fromMe ? 'me' : jid);
  const senderName = msg.pushName || msg.verifiedBizName || sender?.split('@')[0] || 'Unknown';
  let text = '';
  let mediaUrl = null;
  let mediaType = null;

  if (msg.message?.conversation) {
    text = msg.message.conversation;
  } else if (msg.message?.extendedTextMessage?.text) {
    text = msg.message.extendedTextMessage.text;
  } else if (msg.message?.imageMessage) {
    text = msg.message.imageMessage.caption || '[Image]';
    mediaType = 'image';
  } else if (msg.message?.videoMessage) {
    text = msg.message.videoMessage.caption || '[Video]';
    mediaType = 'video';
  } else if (msg.message?.documentMessage) {
    text = `[Document] ${msg.message.documentMessage?.fileName || 'file'}`;
    mediaType = 'document';
  } else if (msg.message?.audioMessage) {
    text = '[Audio]';
    mediaType = 'audio';
  } else if (msg.message?.stickerMessage) {
    text = '[Sticker]';
    mediaType = 'sticker';
  } else if (msg.message?.locationMessage) {
    text = `[Location] ${msg.message.locationMessage.degreesLatitude}, ${msg.message.locationMessage.degreesLongitude}`;
  } else if (msg.message?.contactMessage) {
    text = `[Contact] ${msg.message.contactMessage.displayName}`;
  } else if (msg.message?.reactionMessage) {
    text = `[Reaction] ${msg.message.reactionMessage.text}`;
  } else if (msg.message?.templateMessage) {
    text = msg.message.templateMessage?.hydratedTemplate?.hydratedContentText || '[Template Message]';
  } else if (msg.message?.buttonsResponseMessage) {
    text = msg.message.buttonsResponseMessage?.selectedDisplayText || '[Button Response]';
  } else if (msg.message?.listResponseMessage) {
    text = msg.message.listResponseMessage?.title || '[List Response]';
  } else {
    text = '[Unsupported message]';
  }

  return {
    id: msg.key.id,
    from: jid,
    sender,
    senderName,
    text,
    mediaType,
    mediaUrl,
    timestamp: msg.messageTimestamp,
    isMine: msg.key.fromMe,
    status: msg.key.fromMe ? 'sent' : 'received',
  };
}

// ---------- Message sending ----------
async function sendMessage(number, message) {
  if (!sock) throw new Error('WhatsApp not initialized');
  if (!isConnected()) throw new Error('Not connected to WhatsApp');
  const clean = number.replace(/[^\d]/g, '');
  if (!clean || clean.length < 7) throw new Error('Invalid phone number.');
  const jid = `${clean}@s.whatsapp.net`;
  try {
    const sent = await sock.sendMessage(jid, { text: message });
    if (!sent || !sent.key || !sent.key.id) throw new Error('No message ID returned.');
    // Add to message store
    const msg = {
      id: sent.key.id,
      from: jid,
      sender: 'me',
      senderName: 'You',
      text: message,
      timestamp: Math.floor(Date.now() / 1000),
      isMine: true,
      status: 'sent',
    };
    messageStore.push(msg);
    return { success: true, messageId: sent.key.id };
  } catch (err) {
    console.error('Send error:', err);
    if (String(err).includes('not-a-user') || String(err).includes('404'))
      throw new Error('Number not on WhatsApp.');
    throw new Error(`Failed to send: ${err.message}`);
  }
}

async function sendImage(number, imagePath, caption = '') {
  if (!isConnected()) throw new Error('Not connected');
  const jid = `${number.replace(/[^\d]/g, '')}@s.whatsapp.net`;
  const sent = await sock.sendMessage(jid, { image: { url: imagePath }, caption });
  const msg = {
    id: sent.key.id,
    from: jid,
    sender: 'me',
    senderName: 'You',
    text: caption || '[Image]',
    mediaType: 'image',
    timestamp: Math.floor(Date.now() / 1000),
    isMine: true,
    status: 'sent',
  };
  messageStore.push(msg);
  return { success: true, messageId: sent.key.id };
}

async function sendDocument(number, filePath, fileName) {
  if (!isConnected()) throw new Error('Not connected');
  const jid = `${number.replace(/[^\d]/g, '')}@s.whatsapp.net`;
  const sent = await sock.sendMessage(jid, {
    document: { url: filePath },
    mimetype: 'application/octet-stream',
    fileName,
  });
  const msg = {
    id: sent.key.id,
    from: jid,
    sender: 'me',
    senderName: 'You',
    text: `[Document] ${fileName}`,
    mediaType: 'document',
    timestamp: Math.floor(Date.now() / 1000),
    isMine: true,
    status: 'sent',
  };
  messageStore.push(msg);
  return { success: true, messageId: sent.key.id };
}

async function sendAudio(number, audioPath) {
  if (!isConnected()) throw new Error('Not connected');
  const jid = `${number.replace(/[^\d]/g, '')}@s.whatsapp.net`;
  const sent = await sock.sendMessage(jid, {
    audio: { url: audioPath },
    mimetype: 'audio/mp4',
    ptt: true,
  });
  return { success: true, messageId: sent.key.id };
}

async function sendBulkMessages(numbers, message) {
  if (!isConnected()) throw new Error('Not connected');
  const results = [];
  for (const number of numbers) {
    try {
      const result = await sendMessage(number, message);
      results.push({ number, success: true, messageId: result.messageId });
      // Small delay to avoid rate limiting
      await new Promise(r => setTimeout(r, 1000));
    } catch (err) {
      results.push({ number, success: false, error: err.message });
    }
  }
  return results;
}

// ---------- Group messaging ----------
async function getGroups() {
  if (!isConnected()) throw new Error('Not connected');
  try {
    const groups = await sock.groupFetchAllParticipating();
    return Object.values(groups).map(g => ({
      jid: g.id,
      name: g.subject,
      participants: g.participants?.length || 0,
      description: g.desc || '',
    }));
  } catch (err) {
    console.error('Get groups error:', err);
    return [];
  }
}

async function sendGroupMessage(groupJid, message) {
  if (!isConnected()) throw new Error('Not connected');
  const sent = await sock.sendMessage(groupJid, { text: message });
  return { success: true, messageId: sent.key.id };
}

// ---------- Pairing code ----------
async function requestPairingCode(number) {
  if (!sock) throw new Error('WhatsApp not started.');
  if (sock.user) throw new Error('Already connected.');
  const clean = number.replace(/[^\d]/g, '');
  if (!clean || clean.length < 7) throw new Error('Invalid phone number.');
  try {
    // Register phone number for pairing
    if (!sock.authState?.creds?.registered) {
      await sock.waitForConnectionUpdate((update) => !!update.qr || !!update.connection);
    }
    const code = await sock.requestPairingCode(clean);
    console.log(`📱 Pairing code for ${clean}:`, code);
    return code;
  } catch (err) {
    console.error('Pairing code error:', err);
    throw new Error('Failed to request pairing code: ' + err.message);
  }
}

async function verifyPairingCode(code) {
  if (!sock) throw new Error('WhatsApp not initialized');
  return true;
}

// ---------- Contact & chat history ----------
async function getContacts() {
  return contactsCache.filter(c =>
    c.jid &&
    !c.jid.includes('status') &&
    !c.jid.includes('broadcast') &&
    !c.jid.includes('lid')
  );
}

async function getChatMessages(jid) {
  if (!sock || !sock.user) return [];

  const msgs = messageStore.filter(m => {
    return m.from === jid || m.from === jid.replace('@s.whatsapp.net', '') + '@s.whatsapp.net';
  });

  const unique = Object.values(
    msgs.reduce((acc, m) => { acc[m.id] = m; return acc; }, {})
  );
  unique.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  return unique;
}

async function resetSession() {
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch (e) {}
    try { sock.end(undefined); } catch (e) {}
    sock = null;
  }
  messageStore = [];
  contactsCache = [];
  profilePicCache = {};
  isReconnecting = false;
}

async function sendMediaFromUrl(number, mediaUrl, mediaType, caption = '') {
  if (!isConnected()) throw new Error('Not connected');
  const axios = require('axios');
  const jid = `${number.replace(/[^\d]/g, '')}@s.whatsapp.net`;

  // Download the file from URL
  const response = await axios.get(mediaUrl, { responseType: 'arraybuffer' });
  const buffer = Buffer.from(response.data);
  const contentType = response.headers['content-type'] || 'application/octet-stream';

  let sent;
  if (mediaType === 'image') {
    sent = await sock.sendMessage(jid, {
      image: buffer,
      caption: caption || '',
      mimetype: contentType,
    });
  } else if (mediaType === 'video') {
    sent = await sock.sendMessage(jid, {
      video: buffer,
      caption: caption || '',
      mimetype: contentType,
    });
  } else if (mediaType === 'pdf' || mediaType === 'document') {
    const fileName = mediaUrl.split('/').pop() || 'document.pdf';
    sent = await sock.sendMessage(jid, {
      document: buffer,
      mimetype: contentType || 'application/pdf',
      fileName,
    });
  } else {
    throw new Error('Unsupported media type: ' + mediaType);
  }

  const msg = {
    id: sent.key.id,
    from: jid,
    sender: 'me',
    senderName: 'You',
    text: caption || `[${mediaType}]`,
    mediaType,
    timestamp: Math.floor(Date.now() / 1000),
    isMine: true,
    status: 'sent',
  };
  messageStore.push(msg);
  return { success: true, messageId: sent.key.id };
}

module.exports = {
  startWhatsApp,
  getSocket,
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
  getProfilePic,
  resetSession,
  isConnected,
};
