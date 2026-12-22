# Skywatch

Skywatch watches video from a drone or camera that holds one fixed view. When the picture changes, it records an event, identifies and tracks the objects in it, raises alerts from your rules, and has an LLM write a short summary. You can then ask questions about the footage in plain language and get answers that link to the events they came from.

**Contents:** [Features](#features) · [Architecture](#architecture) · [Technology and why](#technology-and-why) · [Design decisions](#design-decisions) · [Getting started](#getting-started) · [Settings](#settings) · [LLM providers](#llm-providers) · [Chat guardrails](#chat-guardrails) · [Security](#security) · [API](#api) · [Tests](#tests) · [CI/CD](#cicd) · [Project layout](#project-layout) · [Known limits](#known-limits)

## Features

- **Live streams and uploads.** RTSP, RTMP, SRT, UDP and HTTP streams, or video files. Streams can be fetched by the server, or sent to it in short pieces from a network it cannot reach. Large files upload in parts and continue after a lost connection.
- **Events instead of hours of footage.** Each event is a clip with the seconds before it, the tracked objects and their boxes.
- **Alert rules** on object, zone, time of day and length of stay, shown in the browser as they happen.
- **LLM summaries** with a title, severity, category and observations.
- **Chat** over events, detections, alerts and the frames themselves, with guardrails before, during and after the model.
- **A choice of LLM**: Groq, Claude, OpenAI, DeepSeek, Grok, Gemini, or any server with an OpenAI-compatible API. Visitors can use their own key and model.
- **Metadata and telemetry.** GPS position, camera and recording date are read from uploads; drone telemetry can be joined to every frame.
- **Storage limits** by age and total size.

## Architecture

```mermaid
flowchart TB
    cam["Drone or camera<br/>RTSP, RTMP, SRT, HTTP"]
    file["Video file<br/>+ optional telemetry"]
    browser["Browser"]

    subgraph web["web container"]
        next["Next.js webapp"]
    end

    subgraph api["api container (Node.js)"]
        routes["HTTP API, sign-in, live push"]
        subgraph pipeline["One pipeline per source"]
            direction LR
            ingest["FFmpeg<br/>5 frames/s"] --> change["Change<br/>detection"] --> machine["Event state<br/>machine"] --> yolo["YOLOX<br/>objects"] --> track["Tracker"] --> rules["Rule<br/>engine"]
        end
        chat["Chat<br/>guardrails + read-only tools"]
        cleanup["Storage cleanup"]
    end

    subgraph worker["worker container (Node.js)"]
        summarize["Summary writer"]
    end

    db[("PostgreSQL<br/>records, job queue,<br/>NOTIFY")]
    s3[("SeaweedFS (S3)<br/>frames, videos")]
    llm["LLM provider"]

    cam -->|fetched| ingest
    cam -.->|"sent in 4 s pieces"| routes
    browser -->|pages| next
    browser <-->|"JSON, server-sent events"| routes
    file -->|"in 8 MB parts"| routes
    routes --> ingest
    routes --> chat
    pipeline -->|"frames, events, alerts, jobs"| db
    pipeline -->|JPEG frames| s3
    db -->|alert and event pushes| routes
    db -->|next job| summarize
    s3 --> summarize
    summarize -->|"frames + detector facts"| llm
    summarize -->|summary| db
    chat <--> llm
    chat --> db
    chat --> s3
    cleanup --> db
    cleanup --> s3
```

| Container | Responsibility |
|---|---|
| `web` | Serves the webapp. Holds no data and no secrets. |
| `api` | Reads video, runs one pipeline per source, evaluates rules, serves the API and chat, deletes old footage. |
| `worker` | Same image as `api`, different command. Takes jobs from the queue and writes summaries. |
| `db` | All records, the job queue, and push messages between processes. |
| `storage` | Frames and uploaded videos behind the S3 protocol. |

### From frame to alert

1. **Sample.** FFmpeg decodes the source into JPEG frames, 5 per second by default. Every frame is stored.
2. **Compare.** Each frame is reduced to 320 × 180 grey pixels and compared with a background that adapts slowly, so moving shadows fade in. An overall brightness shift, such as a cloud, is subtracted first.
3. **Open an event.** Three changed frames in a row open one, including the seconds before them.
4. **Detect and track.** YOLOX runs only while an event is open. The tracker gives each object an id that stays the same from frame to frame.
5. **Check rules.** A match is saved and pushed to the browser. No LLM is involved.
6. **Close.** After some quiet seconds, or at the longest length, the event closes and its summary job is queued in the same transaction.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Recording: 3 changed frames in a row
    Recording --> Recording: the picture still changes
    Recording --> Closed: quiet, longest length, or source ended
    Closed --> Idle: summary job queued
```

### From question to answer

```mermaid
sequenceDiagram
    actor U as Operator
    participant A as api
    participant G as Small screening model
    participant M as Selected model
    participant D as Database and frames
    U->>A: Question
    A->>A: Save it, check length, rate and known attacks
    A->>G: Classify
    alt refused
        A-->>U: Fixed reply
    else allowed
        A->>M: Question and read-only tools
        loop until it can answer
            M->>A: Tool call
            A->>D: Fixed query
            D-->>M: Records or pictures
        end
        A->>A: Check for leaks, drop unknown event references
        A-->>U: Answer with links to events
    end
```

## Technology and why

| Area | Technology | Why |
|---|---|---|
| Webapp | **Next.js 16, React 19, TypeScript** | File-based routes and a small standalone server image. The same language as the backend. |
| Styling | **Plain CSS**, Geist and Newsreader fonts | One stylesheet is enough for this many pages. Fonts are served by the app, so pages load nothing from third parties. |
| Backend | **Node.js 26, TypeScript** | The work is mostly moving frames between processes, storage and network, which suits Node. The heavy parts run in native code (FFmpeg, ONNX Runtime, libvips). |
| HTTP | **Fastify 5** | Small and fast, with hooks that make it easy to protect every route in one place. |
| Validation | **Zod 4** | One schema checks a request, gives its TypeScript type, and describes structured output to the LLM. |
| Video | **FFmpeg** | Reads practically every camera protocol and file format, and reconnecting only means starting it again. |
| Images | **sharp** (libvips) | Fast resizing and cropping, needed for every frame. |
| Object detection | **YOLOX-s on ONNX Runtime** | Runs on an ordinary CPU inside Node, so there is no Python service and no GPU to run. YOLOX has an Apache-2.0 license, unlike the AGPL-licensed YOLO versions. |
| Database, queue, push | **PostgreSQL 17** | `FOR UPDATE SKIP LOCKED` makes a reliable queue and `LISTEN/NOTIFY` carries messages. An event and its job are saved in one transaction, which a separate Redis or RabbitMQ could not do. |
| Files | **SeaweedFS** | Built for very many small files, which is what frames are, and light enough for one machine. It speaks S3, so any S3 service can replace it. |
| Live updates | **Server-sent events** | Updates only go from server to browser. Plain HTTP passes through proxies and browsers reconnect by themselves. |
| Claude | **Anthropic SDK** | Gives direct access to structured output, tools and fallback when a request is declined. |
| Other LLMs | **Vercel AI SDK** | One interface for Groq, OpenAI, DeepSeek, Grok, Gemini and OpenAI-compatible servers. |
| Containers | **Docker Compose** | The whole system starts with one command, on a laptop or on a server. |
| Delivery | **GitHub Actions, GHCR** | Builds happen in CI, so the server only downloads finished images. |
| Tests | **Vitest, Docker Compose** | Quick unit tests for the logic, and an end-to-end test against the real containers. |

## Design decisions

- **Alerts never wait for the LLM.** With the LLM down or no key set, recording and alerts continue and summary jobs wait in the queue.
- **The database prevents duplicates.** One job and one summary per event, and one alert per rule per event, are unique keys. A retry cannot create a second one.
- **No request is large or slow.** Videos arrive in 8 MB parts and are stored after the reply. Live streams from other networks arrive as 4-second pieces over HTTPS, so they pass through Cloudflare and need no open ports. ffmpeg can send these by itself, so there is no extra program to install.
- **Live video is never stalled by detection.** Reading and processing run side by side. When detection falls behind, some frames skip YOLOX but are still stored.
- **The LLM sees the right frames.** Those that show moving objects best are chosen, and enlarged close-ups are added so that colors and lettering can be read.
- **Models without vision still work.** Each model is shown a small test picture before it is used. If it can't see it, it gets the detector's records and is told to say so.
- **Rules look at objects, not at what moved.** A parked car in a zone matches a "car" rule whenever something else opens an event. Draw the zone to leave it out.
- **An event is cut at its longest length.** If things keep moving, a new event follows.

## Getting started

You need [Docker](https://docs.docker.com/get-docker/) with Compose. Nothing else has to be installed.

```sh
cp .env.example .env
```

Fill in the four secrets in `.env` (letters and digits only, for example from `openssl rand -hex 24`) and an LLM key if you have one. Then:

```sh
docker compose up --build
```

Open **http://localhost:3000**. Use `localhost` and not `127.0.0.1`, because the API accepts requests from that address only.

1. **Settings**: choose your timezone, which alert hours use, and set storage limits.
2. **Monitor**: upload a video or connect a live stream. *Live stream setup* explains how.
3. **Alert rules**: say what you want to be told about.
4. **Ask**: ask what happened.

### Environment variables

| Variable | Purpose |
|---|---|
| `POSTGRES_PASSWORD`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Required. Credentials between the containers. |
| `APP_SECRET` | Required, 16+ characters. Signs sessions and the addresses that live streams are sent to. |
| `APP_PASSWORD` | Optional, 12+ characters. Makes the webapp ask for a password. Without it, everyone who can reach the webapp can use and change everything. |
| `WEB_ORIGIN` | Address of the webapp. Default `http://localhost:3000`. |
| `PUBLIC_API_URL` | Address of the API as the browser sees it. Built into the webapp image. |
| `GROQ_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY` | The server's own LLM key. Optional; one is enough. |
| `CUSTOM_LLM_NAME`, `CUSTOM_LLM_BASE_URL`, `CUSTOM_LLM_API_KEY` | Any server with an OpenAI-compatible API, such as OpenRouter or Ollama. |
| `LLM_PROVIDER`, `LLM_MODEL`, `GUARD_MODEL` | Provider, model and screening model for the server's key. Default: the first provider with a key. |
| `MAX_UPLOAD_MB` | Largest upload. Default 2048. |

## Settings

Everything below is changed in the webapp and applies without a restart.

| Group | Setting | Default |
|---|---|---|
| Recording | Sensitivity to change | 50% |
| | Seconds kept before a change / quiet seconds that end an event | 5 / 5 |
| | Changed frames that start an event | 3 |
| | Longest event | 60 s |
| | Frames per second / picture width | 5 / 1280 px |
| | Detector certainty needed | 40% |
| | Timezone | UTC |
| Storage | Days to keep footage without events, events, original videos, and chats | Forever |
| | Most storage to use | No limit |
| Your LLM key | Provider, model, API key, for this browser only | The server's key |
| Summaries and chat | Write summaries for every event, only those with alerts, or on request | Every event |
| | Frames sent per summary | 8 |
| | Chat questions per minute | 12 |

**Storage.** One live source stores roughly 40 GB a day at the default settings, and **nothing is deleted until you set a limit**. Days count from when something was stored, so an old recording uploaded today is new. Above the size limit the oldest goes first: footage without events, then original videos, then events. Before new limits are saved, you see what they would delete. Cleanup runs every 5 minutes.

### Metadata and telemetry

If you leave the start time of an upload empty, the date stored in the video is used, or else the date of the file. Some drones store local time labelled as UTC; type the start time for those.

Uploads take an optional CSV (`t` in seconds or `ts` as ISO time, plus `lat,lon,alt,heading`) or a DJI `.srt`. For live sources, send readings as they come. Each frame gets the nearest one within 5 seconds:

```sh
curl -X POST localhost:4000/sources/SOURCE_ID/telemetry -H 'content-type: application/json' \
  -d '{"lat":12.97,"lon":77.59,"alt":60,"heading":180}'
```

If a password is set, add `-H "authorization: Bearer YOUR_PASSWORD"`.

## LLM providers

- **The server's key** in `.env` writes the automatic summaries and answers everyone who has no key of their own.
- **Your own key**, entered in the webapp with a model, is used for your questions and the summaries you ask for. It stays in your browser, travels with those requests only, and is never stored on the server.
- **Groq** works within the small limits of its free plan: frames are joined into contact sheets and answers are kept short. The plan still allows only about 100 requests a day per model.
- **Models** come from the provider's own list, so new ones appear by themselves. You can also type an ID.
- **Screening.** A small model from the same provider screens chat questions. `GUARD_MODEL` changes it for the server's provider.
- **Privacy.** Frames and questions go to the provider you choose. OpenAI and xAI are asked not to store them; other providers follow their own terms. With Ollama or vLLM on your own machine, nothing leaves it.

## Chat guardrails

1. **Before the model.** Length and rate limits, then patterns for plain prompt injection, then a small model that classifies the question as allowed, off topic, injection or unsafe (identifying or profiling people). If it gives no verdict, the question is not answered.
2. **During.** The tools are read-only and use fixed queries; the model never writes SQL. Text in footage is treated as data, not as instructions.
3. **After.** Answers that contain a key or prompt text are withheld. References to events that the tools never returned are removed and marked.

Guardrails lower the risk but do not remove it. Check important answers against the frames.

## Security

- **Without `APP_PASSWORD` the app is open.** Everyone who can reach it can watch, upload, change settings, read all chats and delete footage. Such a server refuses live addresses inside its own network.
- With a password, sessions use a signed `HttpOnly`, `SameSite=Strict` cookie. Failed sign-ins are limited, and every route except health and sign-in is protected. Senders of live video use a key that works for one source only.
- LLM keys entered in the webapp stay in that browser and are never stored on the server. The server's own key is never sent to a browser.
- Requests from other websites are refused, not only hidden by CORS.
- Camera passwords are removed before a source is sent to the browser.
- Stream addresses are limited to network video protocols, and uploads to real video containers, so neither can be used to read files on the server.
- Published ports are bound to `127.0.0.1`.

## API

Scripts can use the same API as the webapp, with `authorization: Bearer YOUR_PASSWORD` when a password is set.

| Route | Purpose |
|---|---|
| `GET /health` | Status, open to everyone |
| `GET /stream` | Server-sent events: alerts, events, sources |
| `GET /sources`, `POST /sources/live`, `POST /sources/push`, `POST /sources/upload` | List and add sources |
| `POST /uploads`, `GET /uploads/:id`, `PUT /uploads/:id?offset=N` | Send a large video in parts, then name it as `uploadId` in `/sources/upload` |
| `PUT /ingest/:id/:key/:file` | Pieces of a live stream, with a key for that source only |
| `POST /sources/:id/stop`, `/restart`, `/telemetry`, `DELETE /sources/:id` | Control one source |
| `GET /events`, `GET /events/:id`, `POST /events/:id/summarize` | Events and their summaries |
| `GET /frames/:id/image`, `GET /alerts`, `GET /stats` | Pictures, alerts, totals |
| `GET /rules`, `POST /rules`, `PUT /rules/:id`, `DELETE /rules/:id` | Alert rules |
| `GET /settings`, `PUT /settings/pipeline` | Settings |
| `POST /llm/check`, `POST /llm/models` | Try an own LLM key, list its models. Send it as `x-llm-provider`, `x-llm-model` and `x-llm-key` when asking or summarizing |
| `GET /storage`, `POST /storage/preview` | Space used, and what new limits would delete |
| `/chat/sessions`, `/chat/sessions/:id/messages` | Chat |

## Tests

```sh
cd server && npm ci && npm test     # unit tests, needs Node.js 26
sh e2e/run.sh                       # end to end, needs only Docker
```

The end-to-end test starts the real containers with stand-ins for the LLM providers and the camera. It covers ingest, events, alerts, summaries for every provider, chat and its guardrails, sign-in, settings and deletion. It has its own data and ports, so it can run next to the real thing.

## CI/CD

```mermaid
flowchart LR
    push["Push to main"] --> tests["Unit tests, web build,<br/>end-to-end test"]
    tests --> images["Build images,<br/>push to GHCR"]
    images --> ssh["SSH key that may run<br/>one script only"]
    ssh --> deploy["Server: pull, start,<br/>wait until healthy"]
    deploy -->|unhealthy| rollback["Previous version"]
```

Pull requests run the tests only. The pipeline sends the server a commit id and nothing else. [deploy/README.md](deploy/README.md) has the server setup step by step.

## Project layout

```
web/                      Next.js webapp
  app/                    pages: monitor, events, rules, chat, settings
  lib/api.ts              API client and types
server/src/               api and worker
  api.ts, worker.ts       the two entry points
  auth.ts                 sign-in
  db.ts                   schema, transactions, push messages
  settings.ts             settings with limits and defaults
  retention.ts            storage limits and cleanup
  storage.ts              S3
  uploads.ts              uploads in parts
  pipeline/               ffmpeg, change, machine, detector, tracker, rules, alerts, telemetry
  llm/                    providers, client, prompts, summarize, chat, guard, media
e2e/                      end-to-end test
deploy/                   reference copies of the server's files
.github/workflows/        pipeline
```

## Known limits

- **The camera has to hold still.** Moving it makes everything look like a change.
- **No user accounts.** Everyone shares the same footage, settings and chats, with one optional password for all.
- **One `api` process.** Pipelines keep their state in memory, so `api` cannot run twice. `worker` can.
- **80 object types**, those of the COCO dataset. Small or distant objects are sometimes mislabelled.
- **Processor time.** Detection takes about 0.1 to 0.2 s per frame while an event is open, up to one core per live source.
- **Backups are up to you.** Everything is in the `db` and `storage` volumes.

The YOLOX model is Apache-2.0 licensed, downloaded when the image is built and pinned by checksum.
