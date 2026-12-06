# Jithu CAS Exam Preparation

Mock CAS / Visa Compliance interview examination for **The University of Law** (Birmingham) and **Teesside
University** (Middlesbrough). The candidate picks the university (course, campus and intake are editable and pre-filled)
and one of two exam modes, in a single Heroku app:

| Mode | How it works |
|---|---|
| **Typed exam** | Eight questions, large auto-growing answer box, **no time limit**, manual *Submit & Next*. |
| **Voice & video exam** | Camera + microphone recording with a **90-second countdown** per question. Recording stops at 0:00 but never advances automatically. A live transcript is captured where the browser supports speech recognition (Chrome/Edge) and is editable afterwards. |

Both modes: autosave (browser + Postgres), previous/next navigation, review page, confirmation before final
submit, Word (.docx) and PDF downloads generated in the browser, restart with confirmation, and a private
**resume code** (e.g. `ABCD-EFGH-JK23`) so a candidate can continue on another device.

## Questions
`public/index.html` holds a **bank of 40 questions** (the original 8 plus accommodation, expenses/finance, visa and general
questions). Each exam draws **10 at random**, always covering a spread of topics (at least one of: UK/countries, university,
course, accommodation, general, career/online; at least two finance), then orders them in a natural interview flow.
Wording adapts to the chosen university ({uni}, {short}, {city}, {campus}, {course} tokens). To change the bank edit `BANK`;
to change the exam length edit `EXAM_Q` (max `MAXQ`, 10, which the database also enforces).
The drawn questions are stored with the session, so resuming or reviewing always shows the same exam.

## Stack
* Node 22, Express, `pg` (Heroku Postgres)
* Static front end in `public/index.html` (no framework, no external dependencies; DOCX/PDF writers are built in)
* Tables are created automatically on boot (`db.js`): `sessions` and `recordings` (video stored as `bytea`)

## Deploy to Heroku
```bash
heroku create jithu-cas-exam                 # pick any free app name
heroku addons:create heroku-postgresql:essential-0
heroku config:set ADMIN_PASSWORD='choose-a-strong-password'   # enables /admin (user: admin)
heroku config:set RETENTION_DAYS=30                           # optional, default 30
git push heroku main
heroku open
```
Or connect this GitHub repository in the Heroku dashboard (Deploy tab) and enable automatic deploys.
`app.json` also allows a one-click *Deploy to Heroku* flow.

The site must be served over **https** (Heroku does this; plain http is redirected) because browsers only allow
camera/microphone access on secure origins.

## Examiner view
Set `ADMIN_PASSWORD`, then open `/admin` (username `admin`). It lists candidates, shows each answer/transcript,
plays and downloads each recording.

## Local development
```bash
npm install
createdb cas && export DATABASE_URL=postgres://localhost/cas
ADMIN_PASSWORD=secret npm start      # http://localhost:3000
```

## Data, privacy and limits
* Candidates' answers and recordings are stored in your Postgres database under an unguessable resume code; anyone
  holding the code can open that exam, so tell candidates to keep it private.
* Sessions (and their recordings) are deleted automatically after `RETENTION_DAYS` (default 30).
* Recordings include a person's face and voice. The welcome page tells candidates this before they choose voice mode.
* Heroku Postgres *Essential* has a ~1 GB limit. A 90-second answer is roughly 3-15 MB, so one full voice exam can be
  up to ~100 MB. Lower `RETENTION_DAYS` or upgrade the plan if you expect many voice candidates.
* Uploads are capped at 80 MB per recording. Heroku's router closes idle requests after 30 s; uploads stream
  continuously, so this is not normally an issue.
* Independent practice tool; not affiliated with The University of Law or UKVI.

## API (used by the page)
`POST /api/sessions` · `GET|PUT|DELETE /api/sessions/:code` · `POST /api/sessions/:code/submit` ·
`PUT|GET|DELETE /api/sessions/:code/recordings/:q` · `GET /healthz`
