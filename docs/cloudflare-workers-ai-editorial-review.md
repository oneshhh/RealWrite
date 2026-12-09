# Cloudflare Workers AI: Editorial Review

RealWrite calls Cloudflare Workers AI from the authenticated Express backend. No Cloudflare Worker deployment is required for the current app hosting setup. The Cloudflare API token stays on the server.

## Configure Cloudflare

1. In Cloudflare, open **Workers AI** and choose **Use REST API**.
2. Create a scoped API token with the account-level **Workers AI - Read** and **Workers AI - Edit** permissions, then copy the account ID.
3. Add the account ID and token to the backend host's environment variables or secrets. The Admin Settings page intentionally does not save Cloudflare credentials. For local development, put them in `backend/.env` (which must stay out of source control). Leave the model as `@cf/google/gemma-4-26b-a4b-it` unless you intentionally choose a compatible alternative.

Set these server environment variables:

```text
CLOUDFLARE_ACCOUNT_ID=your-account-id
CLOUDFLARE_API_TOKEN=your-workers-ai-token
WORKERS_AI_MODEL=@cf/google/gemma-4-26b-a4b-it
EDITORIAL_REVIEW_MAX_CHARS=150000
WRITER_SELF_REVIEW_MAX_CHARS=50000
WRITER_SELF_REVIEW_DAILY_LIMIT=10
```

Do not put the API token in frontend code, source control, or client-side configuration. The app ignores Cloudflare credentials left in an older `.runtime-config.json` and removes those retired entries on startup where the file is writable. Move those values to the server environment.

## Database setup

New workspaces create the AI review tables through `backend/db/schema.sql`. For an existing workspace, run `backend/db/migrations/20261209_ai_editorial_reviews.sql` for manager AI Editorial Review and `backend/db/migrations/20261209_writer_self_review_and_manager_ratings.sql` for writer Self-Review and manager ratings against the app's PostgreSQL database (including Supabase SQL Editor if Supabase hosts that database).

## Use and data handling

The reviewer must click **Run AI Review**. Opening or refreshing the article only retrieves a saved result. Successful results are stored separately from the article; reruns create a new history record. Reviews are bound to a SHA-256 hash of the submitted article and its writing brief, so a changed article is marked outdated. Provider errors and malformed model responses produce a retryable message and do not edit article content.

The article text and its request brief are sent to Cloudflare only after the reviewer starts the analysis. The prompt asks for editorial issues and recommendations, not replacement writing. Output is validated, quoted excerpts must match the source exactly, and the weighted score is calculated by the backend. No plagiarism detection, AI-generated-content detection, or independent fact verification is performed by this feature.

Writers can separately start **Self-Review** from the article editor. It checks only grammar, readability, structure, and repetition, does not require a brief, and does not fact-check or rewrite. Its score is advisory and submission remains available at every score. The report is stored separately and tied to the exact article text hash; identical text reuses the saved result. The default limit is 10 new writer scans per user per day, configurable with `WRITER_SELF_REVIEW_DAILY_LIMIT`. The default input limit is 50,000 characters, configurable with `WRITER_SELF_REVIEW_MAX_CHARS`. The manager can view the writer's report and independently run the full editorial review if useful.

The manager's 1–10 article rating is separate from both AI scores and is saved on the article with the manager and timestamp. It can be updated later and can serve as the source for future writer-profile averages.

Cloudflare documents a free allocation of 10,000 Neurons per day, resetting at 00:00 UTC. Once the allocation is used, requests can fail until it resets (or the account changes plan). Availability and usage can vary by model and account. See [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) and the [Gemma model page](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/).
