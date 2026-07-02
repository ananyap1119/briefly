# Briefly

Briefly is an AI meeting notes taker for Indian languages. It records meetings,
transcribes multilingual conversations, separates speakers, and generates
structured summaries for review.

## What It Does

- Records meetings from the desktop app or through Recall.ai meeting bots.
- Transcribes Indian-language conversations with Sarvam AI.
- Uses Deepgram as a diarization fallback when speaker separation is needed.
- Generates meeting summaries and action-oriented notes with Groq.
- Stores meetings locally with transcripts, summaries, notes, and folders.

## Tech Stack

- Electron desktop app
- TypeScript
- Sarvam AI for multilingual speech-to-text
- Recall.ai for meeting bot capture
- Deepgram for speaker diarization fallback
- Groq for summaries

## Setup

```sh
npm install
npm run build
npm run build:app
```

## Run Locally

```sh
npm run app:dev
```

## Required API Keys

Configure these in the app Settings screen:

- Sarvam API key
- Recall API key
- Groq API key
- Deepgram API key, optional but recommended for speaker diarization

## Development Commands

```sh
npm run build
npm run build:app
npm run app:dev
npm test
```

## Notes

Briefly is optimized for demoing multilingual meeting intelligence across
Indian languages while keeping meeting data local on the user's machine.
