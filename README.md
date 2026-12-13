# StudyBank

A bilingual, mobile-friendly lecture question bank with an interactive AI tutor. The bank is generated in the browser. PDF, DOCX and PPTX reading loads pdf.js or JSZip from cdnjs when needed.

## Publish a public website (beginner steps)

The website can be public while its API keys remain private. **Never paste a real key into `index.html`, GitHub, a chat message, or browser storage.**

1. Sign in to GitHub and confirm the `moamen-ahmed28/studybank` repository is visible.
2. Create a free account at Vercel and choose **Add New → Project**.
3. Import `moamen-ahmed28/studybank`. Keep the default settings and select **Deploy**. Vercel will give you an HTTPS website URL.
4. Create a Redis database on Upstash's free plan. In its database console, copy the **REST URL** and **REST token**.
5. In Google AI Studio, create a Gemini API key. Keep it private; do not send it to visitors.
6. In Vercel, open the project → **Settings → Environment Variables**. Add these three variables, selecting Production (and Preview/Development if wanted):
   - `GEMINI_API_KEY` — the key from Google AI Studio
   - `GEMINI_MODEL` — optional; defaults to `gemini-3.1-flash-lite`
   - `UPSTASH_REDIS_REST_URL` — the Upstash REST URL
   - `UPSTASH_REDIS_REST_TOKEN` — the Upstash REST token
7. Save the variables, then open **Deployments** and redeploy the latest deployment so it receives them.
8. Open the Vercel HTTPS URL on your phone and laptop. Allow microphone access when the browser asks, then share that URL.

The browser never receives or stores `GEMINI_API_KEY`. AI chat, translation and Arabic/English transcription call the server endpoint. The server enforces **15 requests per rolling minute per IP address** using Upstash. Without accounts, IP is an approximation of a person: people sharing Wi-Fi share a limit, and a VPN can change it. If Upstash is unavailable or not configured, AI requests fail closed rather than bypassing the limit.

Vercel, Upstash and Gemini free tiers have usage quotas and may change; verify the current terms and set usage/billing limits before sharing widely. Lecture text, chat messages and recorded audio are sent to Google Gemini when the related AI feature is used. Local question generation works without a visitor key, and reports when the lecture text cannot supply the requested counts.

## Run locally

Install Node.js and the Vercel CLI (`npm install --global vercel`). Create an untracked `.env.local` file with the same three environment variables above, then run `vercel dev`. The microphone requires HTTPS or localhost and browser permission.

Run the API tests with `npm test`.
