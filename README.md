# Real Write

**Real Write** is an open-source editorial operations platform for agencies, content studios, and publishing teams. It brings project setup, article assignments, writing, editorial review, team communication, exports, and payment tracking into one workspace.

Real Write is built for teams that want to run the application on their own infrastructure and connect it to their own Supabase and PostgreSQL services.

![Real Write product poster](docs/screenshots/realwrite-hero.png)

## What Real Write Does

Real Write follows an article from the initial assignment through submission, human review, approval or rework, export, and payment tracking. Admins manage the workspace, managers coordinate projects and editorial work, and writers complete assigned requests and submit drafts.

### Admins

- Configure the application, Supabase, PostgreSQL, and optional integrations.
- Create and manage admin, manager, and writer accounts.
- Manage projects, users, payments, notifications, and workspace settings.
- Monitor workspace activity and operational summaries from admin dashboards.
- Invite new users and support account activation and password recovery.

### Managers and reviewers

- Create projects, manage project access, and assign managers and writers.
- Create article requests with instructions, writing briefs, and deadlines.
- Review the submitted queue and read the writer's article in the reviewer page.
- Add comments anchored to selected passages, then approve, reject, or return work for rework.
- Run optional AI-detection and workspace-similarity checks.
- Run the new AI Editorial Review when a deeper editorial assessment is useful.
- Export articles as PDF, Word (`.docx`), or text (`.txt`).
- Record payments, filter payment history, and attach payment proof where enabled.

### Writers

- View projects, assignments, deadlines, and article requests available to them.
- Draft and submit articles using the built-in editor.
- Keep private writing notes beside the article; notes autosave with the draft and are excluded from manager views and submissions.
- Optionally run a manual AI Self-Review for grammar, readability, structure, and repetition before submission.
- See an advisory score and issues with suggestions, without generated replacement text; the check never blocks submission.
- Read reviewer comments and respond through revisions and resubmissions.
- Use workspace messaging and calendar features to coordinate work.
- Track submission and payment history, including monthly paid and pending trends with date-range filters.

## New: AI Editorial Review

The reviewer page now includes **AI Editorial Review**, powered by Cloudflare Workers AI. A reviewer starts it by selecting **Run AI Review**; opening or refreshing an article does not trigger inference.

For an article and its available writing brief, the assistant returns:

- An advisory overall quality score out of 100 and an editorial summary.
- Category scores for grammar and spelling, readability and clarity, structure and flow, tone and consistency, repetition and redundancy, and brief compliance.
- Expandable findings with severity, category, location, source excerpt, explanation, and an editorial recommendation.
- Severity and category filters, issue counts, and the review timestamp.

The weighted score is calculated by the backend. If no brief is available, brief compliance is marked **Not assessed** and its weight is excluded. Quoted excerpts are checked against the article text before they are displayed.

This is an **analysis and suggestion tool**. It does not rewrite the article, make edits, approve or reject the work, or change the submission status. The article remains visible while the review runs, and the result is stored separately from the article. A reviewer can rerun the analysis manually; previous review records are retained. When the article or brief changes, the saved result is marked as outdated.

> AI-generated suggestions are advisory and may contain inaccuracies. The original article has not been modified. Final editorial decisions remain with the reviewer.

### Configure Cloudflare Workers AI

The Express backend calls Cloudflare's OpenAI-compatible Workers AI endpoint. Cloudflare credentials are **server-side environment variables**; the Admin Settings page does not store them.

```text
CLOUDFLARE_ACCOUNT_ID=your-account-id
CLOUDFLARE_API_TOKEN=your-workers-ai-api-token
WORKERS_AI_MODEL=@cf/google/gemma-4-26b-a4b-it
EDITORIAL_REVIEW_MAX_CHARS=150000
EDITORIAL_REVIEW_DAILY_LIMIT=25
```

For local development, put these in `backend/.env` and keep that file out of source control. For deployment, configure them in the hosting provider's environment/secrets settings. The token should be scoped to Workers AI and must never be placed in frontend code.

Existing databases need the editorial-review table migration:

```text
backend/db/migrations/20261209_ai_editorial_reviews.sql
```

Run it against the same PostgreSQL database configured for Real Write. New installations include the table in `backend/db/schema.sql`. See the [Cloudflare Workers AI setup guide](docs/cloudflare-workers-ai-editorial-review.md) for the full configuration and data-handling details.

### Writer Self-Review and manager rating

Writers can choose **Run Self-Review** beside **Submit for Review**. It checks only grammar, readability, structure, and repetition, then returns an advisory score out of 10 with a short summary and up to eight issues. It does not assess facts or brief compliance and never provides rewritten sentences. It runs only on request, saves a report for the exact draft text, and reuses that report if the same text is checked again. Each article allows at most two scans; after that, the writer is advised to submit it to the manager for further review. A low score never blocks submission.

Managers can view the writer's saved self-review in the article review panel and can still run the separate full AI Editorial Review when needed. When a manager clicks **Approve**, a centered dialog asks for an article rating from 1 to 10: 1 is **Poor**, 5 is **Needs improvement**, and 10 is **Perfect**. **Save and approve** records the human rating and approves the article together. This rating is stored for future writer-profile averages; it is not derived from the AI score.

Existing databases need `backend/db/migrations/20261209_writer_self_review_and_manager_ratings.sql` for the Self-Review history table and manager rating columns. New databases include both in `backend/db/schema.sql`.

## Other Checks

### AI-detection check

The separate AI-detection check is optional and can use a configured Hugging Face model through `HUGGINGFACE_API_TOKEN` and `AI_DETECTOR_MODEL`. It is a screening signal, not proof of authorship.

### Plagiarism-style similarity check

The built-in similarity checker compares an article with other articles already stored in the Real Write workspace. It does **not** search the public internet or provide a comprehensive external plagiarism report.

## Other Workspace Features

- **Projects and access:** Organize work by project, assign managers and writers, and manage project membership.
- **Requests and deadlines:** Give writers a defined assignment with instructions, brief information, and due dates.
- **Article review:** Keep the original submission available to the reviewer, add passage-level feedback, and preserve the existing manual approval and rework workflow.
- **Exports:** Download submitted work as PDF, Word, or plain text.
- **Payments:** Track pending and completed payments, view payment summaries and history, and optionally store payment proof.
- **Messaging and notifications:** Coordinate within the workspace and track unread activity. Optional email notifications can be configured separately.
- **Calendar:** Keep notes and deadlines visible to workspace members.
- **Account security:** Use role-based access, invited accounts, password setup, and password recovery.

## Typical Workflow

```text
Create project -> assign writers -> create article request -> writer drafts and submits
-> reviewer comments and checks -> approve or request rework -> export -> track payment
```

AI Editorial Review is optional. A reviewer can use the normal manual review, approve, and rework actions without running it.

## Screenshots

### Project requests

Managers can raise topic requests, follow their deadlines and writer responses, and manage project access.

![Project requests, project managers, and active manager access](docs/readme-assets/project-requests-managers.webp)

### Article review

Reviewers can open the submitted queue, read an article, run checks, and export the draft. The review workspace keeps the article visible alongside review actions.

![Reviewer queue and article review workspace](docs/readme-assets/reviewer-queue.webp)

![Submitted article with reviewer actions and the full article text](docs/readme-assets/manager-article-review.webp)

### AI Editorial Review

The optional AI review provides an advisory quality score and category breakdown, then lists individual findings with excerpts and editorial recommendations.

![AI Editorial Review score and category assessments](docs/readme-assets/ai-review-summary.webp)

![Expandable AI editorial findings with location, explanation, and recommendation](docs/readme-assets/ai-review-issues.webp)

### Payments

Writers can review paid and pending totals and compare monthly payment trends over a selected date range.

![Writer payments overview with paid and pending totals and a monthly trend chart](docs/readme-assets/writer-payment-trend.webp)

### Payment history

Managers can filter payment history by project, writer, and date range, select payments, and mark them paid.

![Manager payment history with project and writer filters, payment status, and paid dates](docs/readme-assets/payment-history.webp)

## Technology

- Node.js and Express backend
- Supabase Auth and Storage
- PostgreSQL database
- Static HTML, CSS, and JavaScript frontend
- Optional Hugging Face AI-detection integration
- Optional Cloudflare Workers AI editorial analysis

## Architecture

```text
backend/
  api/          Serverless/API entrypoints
  db/           PostgreSQL schema and migrations
  middleware/   Authentication and request middleware
  models/       Data access helpers
  public/       Production frontend served by the backend
  routes/       Express API routes
  services/     AI, plagiarism, export, setup, and domain services
  tools/        Backend maintenance utilities
  utils/        Shared backend helpers

frontend/
  admin/        Admin workspace pages
  assets/       Shared CSS and images
  manager/      Manager workspace pages
  shared/       Shared browser-side utilities
  writer/       Writer workspace pages
```

The editable frontend source is in `frontend/`. The backend serves the production copy from `backend/public/`; keep corresponding files in sync when changing a page or shared asset.

## Requirements

- Node.js 18 or newer
- Supabase project or self-hosted Supabase stack
- PostgreSQL database
- Cloudflare account and Workers AI API token only if using AI Editorial Review
- Hugging Face API token only if enabling hosted AI-detection checks

## Quick Start

Install backend dependencies:

```bash
npm --prefix backend install
```

Create local environment configuration:

```bash
copy backend\.env.example backend\.env
```

Fill in the required Supabase and PostgreSQL values in `backend/.env`, then start the application:

```bash
npm --prefix backend start
```

Open the app at:

```text
http://localhost:3000
```

If this is a new workspace, open `/setup.html` to configure the application and create the first admin account.

## Configuration

The first-run setup page configures the core app connection. Locally, environment variables can be placed in `backend/.env`. In production, configure them through the hosting provider's environment variable or secrets settings.

Required Supabase settings:

```text
SUPABASE_URL
SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
```

Required PostgreSQL connection: use either `DATABASE_URL` or all of:

```text
DB_HOST
DB_PORT
DB_USER
DB_PASSWORD
DB_NAME
```

Recommended application settings:

```text
APP_NAME
APP_URL
CORS_ORIGINS
SUPABASE_JWT_AUD
```

Optional integrations and settings:

```text
DB_SSL
HUGGINGFACE_API_TOKEN
AI_DETECTOR_MODEL
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_TOKEN
WORKERS_AI_MODEL
EDITORIAL_REVIEW_MAX_CHARS
EDITORIAL_REVIEW_DAILY_LIMIT
WRITER_SELF_REVIEW_MAX_CHARS
DEPLOY_TOKEN
```

Optional first-admin bootstrap settings:

```text
BOOTSTRAP_ADMIN_FULL_NAME
BOOTSTRAP_ADMIN_EMAIL
BOOTSTRAP_ADMIN_PASSWORD
```

Keep `.env`, service-role keys, API tokens, and `backend/.runtime-config.json` private and out of source control. Cloudflare credentials are read from the server environment; they are not entered through Admin Settings.

## Database Setup

On local startup, Real Write can prepare the schema when database connection details are configured. For an existing production database, apply new SQL migrations deliberately against the same database the app uses. Apply `backend/db/migrations/20261209_ai_editorial_reviews.sql` for AI Editorial Review and `backend/db/migrations/20261209_writer_self_review_and_manager_ratings.sql` for writer Self-Review and manager ratings when those schema changes are not already present.

The review table uses row-level security and is accessed through the authenticated backend service. Editorial-review results are stored separately from article content.

## Security And Data Handling

- API requests are authenticated, and role and project access are checked on the backend.
- Cloudflare and Supabase service credentials must remain server-side.
- AI Editorial Review sends the article and its associated request brief to Cloudflare only after an authorized reviewer clicks the review button.
- The review does not send payment information, writer contact details, or unrelated workspace data to the model.
- Do not use the AI score as an automatic approval decision.

## Development And Tests

Run backend unit tests:

```bash
npm --prefix backend test
```

When updating frontend pages or shared assets, edit `frontend/` and copy the changed files into the matching `backend/public/` path.

## Deployment

Real Write can run as an Express backend serving its static frontend from the same host. Common approaches include a Node process behind Nginx or Caddy, a VPS, Docker-based hosting, or a serverless deployment with the database and other services hosted separately.

Set production `APP_URL` and `CORS_ORIGINS`, provide the database and Supabase credentials through the host's secret settings, and apply database migrations before enabling new features. For AI Editorial Review, add the Cloudflare environment variables listed above.

## Contributing

Contributions are welcome. A useful contribution flow is:

1. Open an issue describing the bug or feature.
2. Fork the repository and create a focused branch.
3. Make the smallest useful change.
4. Test the affected workflow.
5. Include screenshots or notes for UI changes.

## Security Notes

Before deploying or publishing a fork:

- Remove real project data and user information.
- Check that `.env` and runtime config files are not committed.
- Protect Supabase service-role keys and Cloudflare API tokens.
- Configure production origins and HTTPS.
- Review which optional external AI providers receive content before enabling them.

## Read The Story

The posts below describe why Real Write was built and the problem it aims to solve for content teams:

- [Read on Dev.to](https://dev.to/_5f7af2c6355ebbaee134/building-realwrite-an-open-source-writing-collaboration-app-for-content-teams-3phe)
- [Read on Medium](https://medium.com/@vanshu2004sabharwal/building-realwrite-an-open-source-writing-collaboration-app-for-content-teams-5c20b704dba3)
