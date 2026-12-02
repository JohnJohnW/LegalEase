# LegalEase: Responses API server (streaming SSE) + web

This project provides:
- A minimal Node.js API that calls the OpenAI Responses API and streams answers via Server-Sent Events (SSE), with optional file uploads and a knowledge base searched through file search.
- A Vite + React web app that renders a polished "assessment report" view from streamed markdown (with references, TOC, attachments, PDF export).

Jurisdiction note: Queensland, Australia (QLD) context is assumed in prompts and presentation.

---

## Quick start

1) API server
   - `cd server`
   - `cp .env.example .env`
   - Set your environment variables in `.env`:
     - `OPENAI_API_KEY=sk-...`
     - `VECTOR_STORE_ID=vs_...` (optional, the knowledge base; see below)
     - `MODEL=gpt-5-mini` (optional)
     - `PORT=3001` (optional)
   - `npm i`
   - `npm run dev`

2) Web app
   - `cd web`
   - `npm i`
   - `npm run dev`
   - In development the web app expects the API at `http://localhost:3001`. Override with `VITE_API_BASE_URL` if needed.

---

## API endpoints (server)

- `POST /api/chat/stream`
  - JSON: `{ "message": "Hello", "threadId": "optional conversation ID" }`
  - Multipart: `files[]` plus `message` and optional `threadId`
  - Streams SSE events:
    - `event: chunk` with `{ "text": "..." }`
    - `event: done` with `{ "message_id": "...", "thread_id": "conv_..." }`
    - `event: error` with `{ "error": "..." }`
- `GET /api/threads/:threadId/messages` returns the conversation's messages, normalized
- `GET /api/files/:fileId` proxies a download of a file uploaded through the app
- `GET /health` returns `{ ok: true }`

The instructions the model follows, including the output format (numbered concerns, a concise summary, references and a Legal-Score JSON block), are in `server/instructions.md`.

---

## The knowledge base (a vector store)

LegalEase first ran on the OpenAI Assistants API, which OpenAI shut down on 26 August 2026. Vector stores carried over: if you still have the one the old assistant used, set its ID as `VECTOR_STORE_ID` and the server searches it on every question.

To build one from scratch:

```js
import OpenAI from 'openai';
import fs from 'node:fs';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// 1) Create a vector store
const store = await openai.vectorStores.create({ name: 'LegalEase-Knowledge' });

// 2) Upload a file and add it to the store
const file = await openai.files.create({
  file: fs.createReadStream('legislation/nature-conservation-act.pdf'),
  purpose: 'assistants'
});
await openai.vectorStores.files.create(store.id, { file_id: file.id });

// 3) Put store.id in the server's .env as VECTOR_STORE_ID
```

Optionally add metadata to files (e.g., `source=legislation`, `jurisdiction=QLD`, `year=2024`) to improve grounding.

---

## Curated knowledge to include in the Vector Store

The model should consult and cite these resources where relevant.

### Legislation (Queensland)
- Nature Conservation Act
- Fisheries Act
- Environmental Protection Act
- Waste Reduction and Recycling Act
- Environmental Offsets Act
- Environmental Protection (Air) Policy
- Environmental Protection (Noise) Policy
- Environmental Protection Regulation
- Environmental Protection (Water and Wetland Biodiversity) Policy

### TERN data
- Australia’s Environment Decadal Report 2025
- Australia’s Environment Report 2024
- Drone Data Collection Protocol
- Drone RGB and Multispectral Data Processing Protocol
- Drone Lidar Data Processing Protocol
- SuperSites Vegetation Monitoring Protocols
- AusPlots Rangelands Survey Protocols Manual
- Effective Field Calibration and Validation Practices

Tip: keep document filenames descriptive (include year/edition) so citations are readable and disambiguated.

---

## Example client requests

Text‑only (JSON)
```bash
curl -N \
  -H 'Content-Type: application/json' \
  -H 'Accept: text/event-stream' \
  -X POST \
  -d '{"message":"Assess vegetation clearing near a riparian zone in QLD"}' \
  http://localhost:3001/api/chat/stream
```

With files (multipart)
```bash
curl -N \
  -H 'Accept: text/event-stream' \
  -F 'message=Please analyse the attachments' \
  -F 'files=@/path/to/map.pdf' \
  -F 'files=@/path/to/photos.zip' \
  http://localhost:3001/api/chat/stream
```

---

## Troubleshooting
- `Server not configured with OPENAI_API_KEY`: set it in `server/.env`.
- Answers ignore the knowledge base: check `VECTOR_STORE_ID` and that the files in the store finished processing.
- The browser cannot reach the server: add the web app's origin to `ALLOWED_ORIGINS`.
- File previews fail: only files uploaded through the app are served.

---

## Deploying

The web app is on GitHub Pages; the server needs somewhere to run.

1. Deploy `server/` with the `render.yaml` blueprint in this repo (Render, New, Blueprint), or any Node 20 host. Set `OPENAI_API_KEY`, and `VECTOR_STORE_ID` if you have the knowledge base.
2. In this repo's Settings, Secrets and variables, Actions, Variables, set `API_BASE_URL` to the server's URL.
3. Re-run the Pages workflow. Until then the page builds as a demo that says it is not connected.

The server only accepts browser requests from the origins in `ALLOWED_ORIGINS` and limits how many questions one address can ask, since every answer is billed to the API key.

---

## Health check
`GET /health` → `{ ok: true }`


