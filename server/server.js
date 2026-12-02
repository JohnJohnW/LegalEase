import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import OpenAI, { toFile } from 'openai';
import multer from 'multer';
import fs from 'node:fs';

// OpenAI shut the Assistants API down on 26 August 2026, so this talks to the
// Responses API instead. A conversation stands in for the old thread, and the
// instructions that used to live on the assistant are in instructions.md.

const PORT = Number(process.env.PORT || 3001);
const MODEL = process.env.MODEL || 'gpt-5-mini';
// The knowledge base (Queensland legislation and TERN resources) as a vector
// store. Optional: without it the model answers from what it already knows.
const VECTOR_STORE_ID = process.env.VECTOR_STORE_ID || '';
const INSTRUCTIONS = fs.readFileSync(new URL('./instructions.md', import.meta.url), 'utf8');
const TIMEOUT_MS = Number(process.env.STREAM_TIMEOUT_MS || 120000);
// Browsers on any other site are turned away, so the API key behind this
// server is only spent by the LegalEase web app.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,https://johnjohnw.github.io')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
if (!process.env.OPENAI_API_KEY) console.warn('OPENAI_API_KEY is missing from .env');

const app = express();
// Hosts like Render sit one proxy in front, so the visitor's address is the
// one that proxy reports
app.set('trust proxy', 1);
app.use(cors({ origin: ALLOWED_ORIGINS }));
app.use(express.json({ limit: '1mb' }));

const upload = multer({ dest: 'uploads/', limits: { fileSize: 20 * 1024 * 1024, files: 5 } });

// A conversation ID is passed straight on to OpenAI, so only accept the shape
// one has.
const CONVERSATION_ID = /^conv_[A-Za-z0-9_-]+$/;

// ---- A small per-address limit on analyses, since each one costs money
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = Number(process.env.MAX_ANALYSES_PER_10_MIN || 20);
const seen = new Map();
function overLimit(ip) {
  const now = Date.now();
  const recent = (seen.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  seen.set(ip, recent);
  return recent.length > MAX_PER_WINDOW;
}

// ---- SSE helper
function sseSend(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

// ---- Chat streaming endpoint (supports JSON and multipart with files[])
app.post('/api/chat/stream', upload.array('files', 5), async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const files = Array.isArray(req.files) ? req.files : [];
  const removeUploads = () => { for (const f of files) fs.unlink(f.path, () => {}); };

  const rawMessage = req.body?.message;
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  const threadId = typeof req.body?.threadId === 'string' ? req.body.threadId : '';

  // Allow: text-only OR file-only. Block only if both are empty
  if (!message && files.length === 0) {
    removeUploads();
    sseSend(res, 'error', { error: 'Provide a message or at least one file.' });
    return res.end();
  }
  if (!process.env.OPENAI_API_KEY) {
    removeUploads();
    sseSend(res, 'error', { error: 'Server not configured with OPENAI_API_KEY' });
    return res.end();
  }
  if (overLimit(req.ip)) {
    removeUploads();
    sseSend(res, 'error', { error: 'Too many analyses from this address. Try again in a few minutes.' });
    return res.end();
  }

  const abort = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; abort.abort(); }, TIMEOUT_MS);
  // Stop paying for the answer if the visitor goes away mid-stream
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });

  try {
    const conversation = CONVERSATION_ID.test(threadId)
      ? threadId
      : (await openai.conversations.create()).id;

    // Uploaded files go to the model with the message itself: images as
    // images, anything else as a file it reads directly.
    const content = [{ type: 'input_text', text: message || 'Please analyze the attached file(s) and provide legal insights.' }];
    for (const f of files) {
      const file = await toFile(fs.createReadStream(f.path), f.originalname || 'upload');
      const uploaded = await openai.files.create({ file, purpose: 'user_data' });
      content.push(
        f.mimetype?.startsWith('image/')
          ? { type: 'input_image', file_id: uploaded.id, detail: 'auto' }
          : { type: 'input_file', file_id: uploaded.id }
      );
    }
    removeUploads();

    const stream = await openai.responses.create(
      {
        model: MODEL,
        instructions: INSTRUCTIONS,
        conversation,
        input: [{ role: 'user', content }],
        tools: VECTOR_STORE_ID ? [{ type: 'file_search', vector_store_ids: [VECTOR_STORE_ID] }] : undefined,
        stream: true,
      },
      { signal: abort.signal }
    );

    let responseId = '';
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') {
        sseSend(res, 'chunk', { text: event.delta });
      } else if (event.type === 'response.completed') {
        responseId = event.response.id;
      } else if (event.type === 'response.failed') {
        throw new Error(event.response.error?.message || 'The model could not complete this analysis.');
      } else if (event.type === 'response.incomplete') {
        throw new Error(`The analysis stopped early (${event.response.incomplete_details?.reason || 'incomplete'}).`);
      } else if (event.type === 'error') {
        throw new Error(event.message || 'Stream error');
      }
    }
    sseSend(res, 'done', { thread_id: conversation, message_id: responseId });
  } catch (err) {
    removeUploads();
    sseSend(res, 'error', { error: timedOut ? 'Stream timeout' : err?.message || String(err) });
  } finally {
    clearTimeout(timeout);
    res.end();
  }
});

// ---- Normalize a conversation item into the shape the web app renders
function normalizeMessage(item) {
  const parts = [];
  for (const c of item.content || []) {
    if (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') {
      parts.push({ type: 'text', text: c.text || '' });
    } else if (c.type === 'input_image') {
      parts.push({ type: 'image', file_id: c.file_id });
    } else if (c.type === 'input_file') {
      parts.push({ type: 'file', file_id: c.file_id, filename: c.filename || 'attachment' });
    }
  }
  return {
    id: item.id,
    role: item.role,
    created_at: item.created_at || Math.floor(Date.now() / 1000),
    parts,
  };
}

// ---- Fetch the conversation's messages, oldest first
app.get('/api/threads/:threadId/messages', async (req, res) => {
  const { threadId } = req.params;
  if (!CONVERSATION_ID.test(threadId)) return res.status(400).json({ error: 'Not a conversation ID' });
  try {
    const page = await openai.conversations.items.list(threadId, { order: 'asc', limit: 100 });
    const messages = (page.data || [])
      .filter((item) => item.type === 'message' && (item.role === 'user' || item.role === 'assistant'))
      .map(normalizeMessage);
    res.json({ messages });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// ---- Proxy a download of a file someone uploaded through the app. Only those:
// anything else in the OpenAI account, like the knowledge base, stays private.
app.get('/api/files/:fileId', async (req, res) => {
  const { fileId } = req.params;
  if (!/^file-[A-Za-z0-9]+$/.test(fileId)) return res.status(400).json({ error: 'Not a file ID' });
  try {
    const file = await openai.files.retrieve(fileId);
    if (file.purpose !== 'user_data') return res.status(404).json({ error: 'Not found' });
    const content = await openai.files.content(fileId);
    const filename = (file.filename || fileId).replace(/["\r\n]/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.end(Buffer.from(await content.arrayBuffer()));
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`API listening on http://localhost:${PORT} (model ${MODEL})`);
});
