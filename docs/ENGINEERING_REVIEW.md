# Engineering review: security, data integrity and study correctness

This document goes with the `fix/security-integrity-hardening` pull request. It records:

1. what was wrong, why it mattered, and what changed (§2);
2. the **state machines** the app relied on implicitly, now written down and enforced (§3);
3. the **invariants** the app relied on but never enforced, and where each is enforced now (§4);
4. **protocol decisions** that need the study team's sign-off (§5);
5. how the **Vercel and database constraints** are handled, plus a **deployment runbook** (§6–§9);
6. what is **still open** (§10).

Severity labels: **Critical** means an outsider can read or alter patient data, or the study's
results are invalid. **High** means data corruption or wrong clinical or research output during
normal use. **Medium** means it is wrong under specific conditions or is an operational hazard.

---

## 1. How this was verified

| Check | Result |
|---|---|
| `npm run typecheck` (`tsc --noEmit`) | clean |
| `npm test` (vitest) | 44 / 44 pass: calendar, EAT time helpers, send windows, sessions, state machines, indicators |
| `npm run build:no-migrate` (`next build`, Next 15.5) | succeeds |
| Migration on a **fresh** database (`migrate deploy` + `seed` ×2) | applies cleanly; seed is idempotent |
| Migration on a **legacy** database, created with the old schema via `db push` and loaded with deliberately dirty data (duplicate template variants, two primary phones, free-text pregnancy outcome) | `migrate resolve --applied 0_baseline` then `migrate deploy` succeeds; duplicates merged, outcome text kept in `outcomeNote`, every CHECK constraint validated |
| End-to-end HTTP checks against `next start` (production build) | all pass, listed below |

End-to-end checks that were run (production build, sandbox SMS mode):

- A forged session cookie, an unsigned `{"role":"ADMIN"}` payload, and the old `admin/admin123` login are all rejected.
- A DB user logs in with a bcrypt hash.
- A RESEARCHER gets `403` on `/api/mothers` and on appointment changes, `200` on the de-identified export, and pages redirect to `/reports`. The export contains no names or phone numbers.
- Enrolling with an Ethiopian-calendar LMP (Hamle 1 2018 EC) gives EDD 2027-04-14. The arm is assigned server-side (a `studyArm` sent by the client is ignored), and only future WHO contacts are created.
- Enrolment is refused (`400`) when consent is not confirmed, when dates are missing (previously these defaulted silently to Meskerem 1 2017), when the LMP is in the future, or when the EDD is more than 2 weeks in the past.
- The Appointments page "attend" action works (it **always** returned 400 before). Attending twice gives `409`. Rescheduling into the past gives `400`. Rescheduling the same appointment twice gives `409`.
- A PNC visit before delivery gives `409`. An "attended" date in the future gives `400`.
- The cron endpoint without the bearer token gives `401`. A MIDWIFE cannot trigger the scheduler (`403`).
- **Concurrency:** three dispatcher runs fired at the same time over three due messages sent each message **exactly once** (`attempts = 1` on every row).
- A delivery callback with a wrong token gets `401`. With the right token it sets `delivered`. A late `Failed` callback after `Delivered` does not downgrade the row.
- Inbound STOP without the secret gets `401`. With the secret, the response is byte-identical for unknown and enrolled numbers (no enumeration). The participant becomes `opted_out` and manual SMS to them is then refused (`409`).
- Withdrawal: a MIDWIFE gets `403`. An ADMIN can withdraw, and the record is kept with status `withdrawn`.
- Error responses no longer leak internal messages.

Not verified: real AfroMessage sends (no credentials), and behaviour on Vercel's runtime
itself. The code paths are the same as `next start`, but see §7 for the build-time migration step.

---

## 2. Findings and fixes

### 2.1 Authentication and access control

| # | Sev | Before | Impact | Fix |
|---|---|---|---|---|
| A1 | Critical | `middleware.ts` only checked that the `mnh_session` cookie **contained a dot**. The signature was never verified anywhere. | Anyone could set `mnh_session=a.b` and get full access to every page and API, including names and phone numbers of pregnant women. | `lib/auth/session.ts`: HMAC-SHA256 tokens via Web Crypto, verified in Edge middleware **and** again in every route (`lib/auth/guard.ts` re-reads the user from the DB, so a deactivated user is locked out immediately). Constant-time comparison, 12-hour expiry. |
| A2 | Critical | The signing secret fell back to `CRON_SECRET` and then to the hard-coded string `"mnh-clinical-session-key"`. | Even with A1 fixed, tokens could be minted by anyone who read the source. | `SESSION_SECRET` (≥ 32 chars) is mandatory. If it is missing, middleware returns 503 rather than falling back. |
| A3 | Critical | `admin` / `admin123` worked whenever `CLINICAL_ADMIN_PASSWORD` was unset. | Default credentials on a public URL (Deployment Protection is off). | Bootstrap admin exists only while `CLINICAL_ADMIN_PASSWORD` (≥ 12 chars) is set. It is meant for first setup only; real accounts come from `npm run user:create`. |
| A4 | Critical | Passwords were stored and compared in **plaintext** (`user.password === password`). | A DB leak or log exposes every credential. | bcrypt (cost 12) in `lib/auth/password.ts`. Plaintext values in the DB can **never** match, so legacy users must be re-issued passwords (§7 step 4). A dummy hash comparison on unknown usernames keeps timing uniform. |
| A5 | Medium | No rate limiting or lockout. | Online password guessing. | **Deliberately no account lockout:** with a single researcher, a lockout would let anyone who knows the username lock the only account. Guessing is slowed by bcrypt (cost 12, roughly 4 attempts/s per function instance), so the defence is a long password (16+ characters or a passphrase). |
| A6 | Critical | No roles were enforced. The `role` field existed but nothing checked it. | A RESEARCHER account could read PII, edit clinical data and delete participants. | `lib/auth/permissions.ts` maps permission → roles. Every route calls `requirePermission`, and middleware restricts RESEARCHER to `/reports`, `/dashboard`, `/api/reports/*`. The nav hides links the role cannot use. |
| A7 | Critical | `/api/cron/scheduler` was public unless `CRON_SECRET` happened to be set. | Anyone could trigger mass SMS sends (cost, patient harassment). | `CRON_SECRET` (≥ 16 chars) is **required**. Without it the endpoint refuses. Comparison is constant-time. |
| A8 | Critical | The inbound SMS webhook was unauthenticated. It returned `participantId` and treated **any message containing "STOP"** as an opt-out. | Anyone could opt out any participant, and probe which phone numbers belong to enrolled women (a pregnancy-status leak). "Don't stop sending" would opt the woman out. | Shared secret (`AFROMESSAGE_WEBHOOK_SECRET`) in a header or `?secret=`. The response is identical whatever the number. Keyword matching is whole-message only (STOP, STOPALL, UNSUBSCRIBE, QUIT, CANCEL, አቁም, ይቁም). |
| A9 | High | The delivery callback trusted any POST with a `message_id`. | Forged delivery reports corrupt the "SMS delivered" indicator. | Each outbox row has a random `callbackToken`. The callback URL carries `?token=`, and a mismatch gets 401. |
| A10 | Medium | Error handlers returned `error.message` to clients. | Leaks Prisma or SQL internals. | `lib/http.ts#handleRouteError`: known domain, auth and validation errors are mapped, and everything else returns a generic 500 (logged server-side). |
| A11 | Medium | The viewport had `user-scalable=no`. | Accessibility (WCAG 1.4.4). | Zoom allowed. |

### 2.2 Clinical correctness

| # | Sev | Before | Impact | Fix |
|---|---|---|---|---|
| C1 | Critical | Ethiopian→Gregorian conversion used `30 * (em - 1) + ed - 31`, which is **one month early** for every date, and built local-time `Date`s. Gregorian→Ethiopian used the server's local day. | Every LMP entered in the Ethiopian calendar gave an EDD and gestational age 30 days off. All ANC dates, reminders and "overdue" flags followed from that. On Vercel (UTC), dates near midnight could also shift by a day. | Correct day count. Dates are anchored at 09:00 EAT (`Date.UTC(y, m-1, d, 9)`). The reverse conversion uses the EAT calendar day. Integer inputs are validated. Unit tests round-trip every day 2015–2035, check the EAT day boundary, and reject invalid dates such as Pagume 6 in a common year. |
| C2 | High | Missing Ethiopian date fields fell back to year `"2017"`, month 1 and day 1. | A blank form enrolled the woman with a 2024 LMP, so all contacts were already "missed". | `EnrollBody` (zod) requires the full date for the chosen calendar. LMP must be in the past, GA ≥ 4 weeks, and EDD no more than 2 weeks past. |
| C3 | High | ANC contact slots were inferred from **date proximity** in several different places, each with its own week list and rounding. | The participant page, the dashboard and the reports disagreed about which contact a visit was. Rescheduling a visit could make it "become" a different contact. | `lib/clinical/schedule.ts` is the single source (WHO 2016: 12, 20, 26, 30, 34, 36, 38, 40 weeks; PNC day 1, 3, 10, 42). Appointments store `contactNumber` explicitly. Legacy rows are backfilled by the migration. |
| C4 | High | "Missed" meant three different things: a status, a date comparison against server-local midnight, and a different rule on the dashboard. Rows for opted-out or withdrawn women still counted. | Dashboard, appointments list and reports gave different missed counts. | `lib/domain/appointments.ts`: missed = still `scheduled` and before the start of today in EAT minus 1 day grace, active participants only. One helper is used everywhere. The scheduler flips the status with a compare-and-set. |
| C5 | High | Appointments page actions sent `{appointmentId, action: "attended"}`. The API expected `{id, action: "attend"}`. | **Marking attended and rescheduling from the Appointments page never worked** (always 400). | Shared zod contract `lib/api/contracts.ts`. The UI uses `satisfies` against the contract type so drift fails `tsc`. |
| C6 | High | Visits could be recorded for the wrong phase (PNC before delivery), with an attended date in the future, or attended twice. Rescheduling had no guard against double reschedule. | Corrupt visit history and ANC4/ANC8 counts. | `recordVisit`, `markAttended` and `rescheduleAppointment` validate phase and dates and use compare-and-set on status. `rescheduledFromId` is UNIQUE, so one appointment can have at most one successor. |
| C7 | High | Loss recording wrote free text into `Pregnancy.outcome`. Neonatal death was not distinguishable from stillbirth. The old delete path removed the whole record. | Outcome analysis is impossible, and data is lost. | Outcome enum (`miscarriage`, `stillbirth`, `other_loss`, `ongoing`, `live_birth`) plus a separate `outcomeNote`. Neonatal death marks the **baby** `deceased` with `diedAt` (only after delivery). The mother moves to `loss` only when no live baby remains, which is ready for multiple births (`babyId` required when more than one baby is alive). Legacy free text is moved to `outcomeNote`. |
| C8 | Medium | Unknown delivery place was stored as `"facility"`. | Overstates facility birth rate. | Unknown stays `null` and is excluded from the denominator. |
| C9 | Medium | Postnatal participants could be marked `completed` from `active_pregnant`, and follow-up completion depended on the scheduler noticing. | Women dropped out of PNC reminders. | Explicit state machine (§3.1): completion happens only from `postnatal` at day 49 or later after delivery. |

### 2.3 Messaging pipeline (outbox / AfroMessage)

| # | Sev | Before | Impact | Fix |
|---|---|---|---|---|
| M1 | Critical | Dispatch did `findMany(status pending)` → `sendSms` → `update`. There was no claim step, so a manual "send now" overlapping with cron, or two cron invocations, sent the same message twice. Vercel retries and overlapping invocations make this likely. | Duplicate SMS to patients, plus cost. | Each row is **claimed** with `updateMany({where:{id, status in [pending, queued]}, data:{status:"sending", claimedAt}})` and only the winner sends. Verified with 3 concurrent runs. |
| M2 | High | A crash between claim/send and update left no trace, or left a message retried forever. | Silent loss or double send. | Rows stuck in `sending` for more than 15 minutes become `failed` with an explanatory reason and are **not** auto-retried, because the gateway may have accepted them. Staff can resend manually. |
| M3 | High | The scheduler could send to women who had opted out, withdrawn or had a loss, when status changed between planning and sending. A loss did not cancel queued messages. | Pregnancy-education SMS after a stillbirth. This is a serious harm. | The halted status is re-checked **after** the claim. `closeOpenWork()` cancels queued messages and open appointments on opt-out, loss, withdrawal and completion, in the same transaction as the status change. |
| M4 | High | Planning created messages with ad-hoc keys and no uniqueness. Re-running the planner, or the old seed creating duplicate template variants, produced duplicates. | Duplicate messages, and arbitrary choice of template variant. | Deterministic idempotency keys (`EDU_PREG{id}_{code}`, `REMIND_APT{id}_72H`, `RESCHEDULE_APT{id}`) inserted via `createMany({skipDuplicates})`. `TemplateVariant` is UNIQUE on (template, language, framing). |
| M5 | High | Retries were immediate and unbounded in time, and could fall at night. | 2 a.m. SMS. | Retries are pushed to the next send window (08–10 or 19–21 EAT). Max 3 attempts. After 3 consecutive failures the phone is treated as unreachable. |
| M6 | High | Production without AfroMessage credentials "sent" nothing silently, or used a fake success path. | Staff believed reminders were going out. | `smsMode()` is explicit: `live` only with `SMS_LIVE=1`; `sandbox` when `SMS_SANDBOX=1` or outside production; otherwise `disabled`. The cron response and UI report the mode. Sandbox message IDs are prefixed `sandbox_` and excluded from indicators. |
| M7 | Medium | No HTTP timeout on gateway calls. A 4xx was retried like a transient error. | Hung functions (Vercel timeout), and pointless retries of permanent errors. | Request timeout. 4xx (except 429) is a permanent failure. |
| M8 | Medium | Run time was unbounded. | Vercel Hobby kills the function mid-batch, which feeds M2. | 45 s budget, batches of 25, concurrency 5. `truncated: true` is reported when the budget ran out. `maxDuration = 60`. |
| M9 | Medium | Delivery status could move backwards (`delivered` → `failed` on a late callback). | Indicator noise. | Outbox state machine (§3.2). Every callback is stored in `DeliveryEvent` with `applied: true/false`. |
| M10 | Medium | The outbox UI counted `sent` + `submitted` as "delivered". | Overstated delivery. | "Delivered" means `delivered` only. |
| M11 | Medium | Any scheduler run sent every overdue message immediately, whatever the time. | Pressing "Sync scheduler" late in the evening, or an external pinger at the wrong hour, texted patients at night. | Automated dispatch runs only inside the EAT send windows. Outside them it sends nothing and returns `outsideSendWindow: true`, and the Sync buttons show a warning. Staff-initiated single sends are unaffected. |

### 2.4 Study design (randomised trial integrity)

| # | Sev | Before | Impact | Fix |
|---|---|---|---|---|
| S1 | Critical | The study arm came from the **registration form**, defaulting to `intervention_gain`. No one was ever allocated to `control`. | This is not a randomised trial: allocation is chosen by staff, so selection bias is possible, and the control arm is empty. Results would not be publishable. | Server-side **stratified permuted-block randomisation** (`lib/study/randomization.ts`). Strata are facility × risk (low vs raised). Random block sizes are 3 or 6 with a 1:1:1 ratio, from `crypto.randomInt`. Slots are pre-generated in `AllocationSlot` and claimed with `SELECT … FOR UPDATE SKIP LOCKED`, so concurrent enrolments can't take the same slot. Any client value is ignored. Allocation is audited. |
| S2 | High | A missing template variant for the participant's framing or language silently fell back to another framing or language. | Contamination: a loss-framed participant receives gain-framed content. | Exact variant only. A missing variant is skipped and counted (`skippedNoVariant`) so it is visible. |
| S3 | High | Templates were created already `approved`, with no record of who wrote or approved them. | Unreviewed clinical content goes straight to patients. | Templates start as `draft` and move draft → in_review → approved → retired, so sending requires a deliberate approval step. `createdBy` and `approvedBy` are recorded. Requiring a *different* approver is opt-in (`REQUIRE_SEPARATE_TEMPLATE_APPROVER=1`), because this study is run by a single researcher. Retiring cancels that template's queued messages. |
| S4 | High | DELETE on a participant hard-deleted the participant and **cascaded** to pregnancies, appointments and messages. | Irrecoverable loss of trial data, and breaks intention-to-treat. | No delete. ADMIN-only **withdrawal** records `withdrawnAt`, `withdrawnBy` and the reason, and stops open work. All study foreign keys are `ON DELETE RESTRICT`. |
| S5 | Medium | Consent: `consentRecordedBy` held the *method*. There was no timestamp and no explicit confirmation. | Audit trail is insufficient for ethics review. | `consentMethod`, `consentedAt`, and `consentConfirmed: true` are required at enrolment. Data is backfilled from the old column. |
| S6 | Medium | No audit trail. | Can't answer "who changed this?" | `AuditEvent` rows for enrolment, allocation, visits, outcomes, withdrawal, template approval and exports. |

### 2.5 Reporting

| # | Sev | Before | Impact | Fix |
|---|---|---|---|---|
| R1 | High | Indicators were computed inline in the page with inconsistent denominators: all appointments rather than due ones, all births rather than births with a known place, sandbox sends counted as delivered. | Reported percentages were not the defined indicators. | `lib/reports/indicators.ts` with documented numerator and denominator for each: ANC on-time among due contacts, ANC4/ANC8 by delivery, missed-visit follow-up, facility births among known places, PNC within 7 days, SMS delivered among real sends, opt-out among non-withdrawn participants. Unit-tested. |
| R2 | Medium | The CSV export was not escaped. | Formula injection when opened in Excel. | RFC-4180 quoting with a leading `'` for `= + - @` cells. Exports are audited. |
| R3 | Medium | The WHO/EDHS "benchmark" numbers on the reports page have no source. | Misleading comparison. | **Not changed.** See §10. |

### 2.6 Operations

| # | Sev | Before | Impact | Fix |
|---|---|---|---|---|
| O1 | High | Schema was managed with `prisma db push`, with no migration history. | Cannot evolve production safely or add constraints. | `prisma/migrations/0_baseline` (the old schema exactly) plus `1_integrity_hardening`. `npm run build` (`scripts/vercel-build.mjs`) migrates on production deploys only, baselines a `db push` database automatically, and retries a rolled-back migration. |
| O2 | Medium | The seed duplicated template variants on every run and created demo participants. | Duplicate data in production. | Idempotent seed (upserts), with no demo participants. An optional admin comes from `SEED_ADMIN_*` env. |
| O3 | Medium | `.env.dev` and `.env.test` were Symfony leftovers committed to the repo. `scripts/verify.mjs` printed a phone number. | Confusion, and PII in logs. | Removed. A documented `.env.example` was added. |
| O4 | Medium | All date logic used the server's local time zone (UTC on Vercel, UTC+3 locally). | "Today", "missed" and send windows behaved differently in dev and prod. | `lib/time/eat.ts`: all day boundaries are explicit EAT (UTC+3, no DST). Tests run with `TZ=UTC` to catch regressions. |

---

## 3. Implicit state machines, now explicit

All transition tables live in `lib/domain/stateMachines.ts`. Every status change goes through
`lib/domain/transitions.ts`. That code performs a **compare-and-set**:
`updateMany({ where: { id, status: { in: allowedFrom(to) } } })` and raises `409` if no row matched.
That makes transitions race-safe without row locks. The DB CHECK constraints (§4) reject unknown
status strings.

### 3.1 Participant

```
                 record_delivery                day ≥ 49 after delivery
active_pregnant ───────────────▶ postnatal ───────────────────────▶ completed
     │   │                         │  │
     │   └── record_loss ──▶ loss ◀┘  │        (neonatal death, when no live baby remains)
     │                                │
     ├── STOP / opt_out ─▶ opted_out ◀┤
     └── withdraw (ADMIN) ─▶ withdrawn ◀┘   (from every state, including completed/opted_out/loss)
```

Halted states (`opted_out`, `loss`, `withdrawn`, `completed`) receive no automated SMS and no new
appointments. Entering one calls `closeOpenWork()`, which cancels queued or pending messages and,
for terminal states, cancels open appointments in the same transaction.
Removed: `active_pregnant → completed` (it skipped PNC entirely).

### 3.2 OutboxMessage

```
pending ─┐            ┌─▶ submitted ─▶ sent ─▶ delivered
queued ──┴─▶ sending ─┤        │         │
   ▲            │     ├─▶ failed ◀───────┴──── (callback)
   └── retry ───┘     └─▶ cancelled
pending/queued ─▶ cancelled  (participant halted, template retired)
```

- `sending` exists only between claim and gateway response, and is the claim lock.
- `delivered` and `failed` are terminal for callbacks. A late callback never moves a row
  backwards; it is stored in `DeliveryEvent` with `applied=false`.

### 3.3 Appointment

```
scheduled ─▶ attended               (attendedAt required, not in the future)
scheduled ─▶ missed                 (scheduler, after EAT day + 1 grace)
scheduled|missed ─▶ rescheduled ──▶ new appointment (rescheduledFromId, UNIQUE)
scheduled|missed ─▶ cancelled       (participant halted)
missed ─▶ attended                  (late attendance is still recorded)
```

### 3.4 Pregnancy

`ongoing → live_birth | stillbirth | miscarriage | other_loss`. All outcomes are terminal. At most
one `ongoing` pregnancy per participant (partial unique index).

### 3.5 Baby

`alive → deceased` (`diedAt` set). This is terminal.

### 3.6 MessageTemplate

`draft → in_review → approved → retired`, plus `in_review → draft` (returned for changes) and
`draft → retired`. Only `approved` templates are used by the planner. With
`REQUIRE_SEPARATE_TEMPLATE_APPROVER=1` the approver must not be the author.

### 3.7 User session / account (implicit before, now modelled)

`active` (boolean). A session is valid only while
the signature verifies, `exp` has not passed, **and** the DB user is still active with an allowed
role. That last check happens on every API call, not just at login.

---

## 4. Invariants the app relied on but never enforced

"DB" means a Postgres constraint or index, so it holds regardless of code paths, scripts or manual
SQL. "App" means server-side validation or compare-and-set.

| Invariant | Before | Now |
|---|---|---|
| Status, arm, role, language, outcome, risk, kind, framing columns hold only known values | nothing (free strings) | DB CHECK on every enum-like column |
| At most one **primary** phone per participant | nothing | DB partial unique index |
| At most one **ongoing** pregnancy per participant | nothing | DB partial unique index |
| One template variant per (template, language, framing) | nothing (seed duplicated them) | DB UNIQUE |
| An appointment is rescheduled at most once | nothing | DB UNIQUE `rescheduledFromId` + CHECK not self |
| `attended` ⇒ `attendedAt` set | nothing | DB CHECK |
| `delivered` message ⇒ `deliveredAt` set | nothing | DB CHECK |
| `withdrawn` ⇒ `withdrawnAt` set | n/a | DB CHECK |
| `live_birth` ⇒ `deliveredAt` set; delivery ≥ LMP | nothing | DB CHECK |
| ANC contact ∈ 1..8, PNC contact ∈ 1..4 | nothing | DB CHECK |
| Phone numbers are Ethiopian E.164 mobiles (`+2519…` / `+2517…`) | normalized in some paths only | DB CHECK + normalizer |
| `attempts ≥ 0` | nothing | DB CHECK |
| Study data is never hard-deleted | cascade deletes | DB `ON DELETE RESTRICT` + no delete endpoint |
| A message is sent at most once per idempotency key | key not unique in practice | DB UNIQUE key + `createMany skipDuplicates` + claim step |
| Each participant has exactly one allocation, and each allocation slot is used at most once | nothing | DB UNIQUE (`AllocationSlot.participantId`, `blockId+position`) + `FOR UPDATE SKIP LOCKED` |
| Halted participants get no automated SMS | checked at planning only | App: re-checked after claim; `closeOpenWork` on transition |
| Messages are only sent inside the EAT send windows | first send only | App: retries are also pushed into windows |
| Visits match the pregnancy phase (no PNC before delivery) | nothing | App |
| Dates are interpreted in EAT, never server-local | nothing | App: `lib/time/eat.ts` |
| Template approver ≠ author (when `REQUIRE_SEPARATE_TEMPLATE_APPROVER=1`) | nothing | App |
| Arm framing ⇒ exact variant (no cross-framing fallback) | violated | App |
| Session ⇒ signature valid **and** user active **and** role allowed | violated (A1) | App (Edge + Node) |

How CHECK constraints are added: each is created `NOT VALID`, so it is enforced immediately for new
writes, and then validated in a loop. If legacy rows violate one, the migration **still succeeds**
and prints a `NOTICE` naming the constraint. Fix those rows, then run
`ALTER TABLE … VALIDATE CONSTRAINT …`. The two partial unique indexes cannot work that way; the
migration repairs primary-phone duplicates automatically, and **aborts** on multiple ongoing
pregnancies, because that one needs a clinician's decision.

---

## 5. Protocol decisions that need sign-off

These are encoded as defaults. Each is a one-line change if the study team decides otherwise.

1. **Control arm receives no automated SMS** (`ARM_MESSAGE_POLICY` in `lib/study/arms.ts`).
   Manual messages from staff are still possible. If the protocol says control gets neutral
   reminders, set `control → "neutral"` for the reminder stream.
2. **Allocation ratio 1:1:1, block sizes 3 or 6, strata facility × risk (low vs elevated/high).**
   Confirm against the registered protocol. Changing this after enrolment starts must be documented.
3. **WHO 2016 ANC schedule** (8 contacts: 12, 20, 26, 30, 34, 36, 38, 40 weeks) and **PNC at
   day 1, 3, 10, 42**, follow-up ends at day 49.
4. **Missed = 1 day grace** after the scheduled EAT day. **On time = within 7 days.**
5. **Send windows 08:00–10:00 and 19:00–21:00 EAT.**
6. **Enrolment window:** GA ≥ 4 weeks, EDD not more than 2 weeks in the past.
7. **Unreachable phone after 3 consecutive failures.**
8. **STOP keywords** (whole message): STOP, STOPALL, UNSUBSCRIBE, QUIT, CANCEL, አቁም, ይቁም. Please
   confirm the Amharic list with local staff, and consider Afaan Oromo if relevant.

---

## 6. Vercel and database constraints

How each constraint in the project brief is handled:

| Constraint | How this PR handles it |
|---|---|
| **Vercel Hobby: one cron run per day** | `vercel.json` stays at `0 6 * * *` (06:00 UTC = 09:00 EAT, inside the morning send window); that run plans and dispatches. Evening-window messages go out on the next morning's run, unless you add an external trigger (§7 step 8). Any trigger is safe: claims stop double sends, and the window check stops night sends. |
| **Function timeout** | Scheduler routes set `maxDuration = 60`. Dispatch has a 45 s budget, batches of 25, concurrency 5, and a 10 s timeout per gateway call. If the budget runs out it stops cleanly (`truncated: true`) and the next run continues. Messages caught mid-send by a killed function are marked failed after 15 minutes rather than resent blindly. |
| **Serverless connections to Postgres** | Use the provider's **pooled** URL as `DATABASE_URL` with `?pgbouncer=true&connection_limit=1`. The Prisma client is reused per warm instance. Randomisation uses a short transaction with `FOR UPDATE SKIP LOCKED`, which works through PgBouncer in transaction mode. |
| **Migrations need a direct connection** | `directUrl = env("DIRECT_URL")` in the schema. `prisma migrate deploy` (run in `npm run build`) uses it. If it isn't set, the build uses `DATABASE_URL`, which is fine without a pooler. |
| **Preview deployments share the production DB** | Preview builds skip migrations entirely. Only `VERCEL_ENV=production` (or `MIGRATE_ON_BUILD=1`) migrates. |
| **No migration history (`db push`)** | `0_baseline` plus a one-time `migrate resolve` (§7). After that, schema changes ship with each deploy. |
| **Cascade deletes** | All study foreign keys are `ON DELETE RESTRICT`, and there is no delete endpoint. |
| **Deployment Protection is off (app is public)** | Every route authenticates itself: session plus role for the app, `CRON_SECRET` for cron, a per-message token for delivery callbacks, a shared secret for inbound SMS. Nothing relies on Vercel's protection. |
| **Cron auth was optional** | `CRON_SECRET` is now required. If it's missing, the endpoint refuses to run. |
| **Edge middleware** | Session verification uses Web Crypto (no Node `crypto`), so it runs on the Edge runtime. DB checks happen in the Node route handlers. |
| **Env var names in the brief** | `AFROMESSAGE_API_KEY` and `AFROMESSAGE_SENDER_ID` are accepted as aliases, so the existing Vercel settings keep working. |
| **Repo root** | The PR targets `main`, where the Next.js app sits at the repository root (base commit `fa24a27`, the same as `nextjs-main`). Vercel's Root Directory should be the repo root. |

## 7. Deployment runbook (Vercel + Postgres)

> **What the build does.** `npm run build` runs `scripts/vercel-build.mjs`:
> - **Preview deployments never migrate.** They usually share the production `DATABASE_URL`,
>   so a branch preview must not change its schema.
> - **Production deployments** (`VERCEL_ENV=production`) migrate before `next build`:
>   - An existing `db push` database (tables but no migration history) is **baselined automatically**.
>   - `DIRECT_URL` falls back to `DATABASE_URL` if it is not set.
>   - `1_integrity_hardening` runs inside one transaction. If anything fails, **nothing in the
>     database changes**, the build fails, the previous deployment stays live, and the next deploy
>     retries automatically.
>
> All of this was tested on a copy of the old `db push` schema with dirty data: preview build,
> first production deploy, redeploy, a deliberately failing migration, and recovery after fixing
> the data.

1. **Back up the database.** Use a Neon/Supabase branch or snapshot, or `pg_dump "$DATABASE_URL" > backup.sql`.
2. **Set the environment variables** in Vercel for Production (and Preview if used); see §8.
   The new required ones are `SESSION_SECRET`, `CRON_SECRET` and `AFROMESSAGE_WEBHOOK_SECRET`.
   `DIRECT_URL` is needed only if `DATABASE_URL` goes through a pooler. Set
   `CLINICAL_ADMIN_PASSWORD` temporarily.
3. **Deploy (merge).** Check the build log for `[build]` lines and any `NOTICE` lines (§4). If it
   stops with "more than one ongoing pregnancy (MOM-…)", record the outcome of the older pregnancy
   for those participants and redeploy.
4. **Create your real account.** Existing users have plaintext passwords, which can no longer log in.
   For a single-researcher study, one ADMIN account covers everything (clinical entry, templates,
   scheduler, reports):
   ```bash
   NEW_USER_PASSWORD='…' npm run user:create -- --username <you> --email … --role ADMIN --reset
   ```
   Add MIDWIFE or RESEARCHER accounts later only if other people join.
   Then **remove `CLINICAL_ADMIN_PASSWORD`** from Vercel and redeploy.
5. **Seed templates** if needed (`npm run seed`; this is idempotent). Then review and approve them
   (submit for review → approve; you can approve your own). New templates start as drafts and **nothing is sent until approved**.
6. **Configure AfroMessage**:
   - delivery callback base: `https://<app>/api/webhook/afromessage/callback` (the per-message `?token=` is appended automatically)
   - inbound URL: `https://<app>/api/webhook/afromessage/inbound?secret=<AFROMESSAGE_WEBHOOK_SECRET>`
7. **Turn sending on** with `SMS_LIVE=1` once templates are approved. Until then, production runs
   with SMS `disabled` and the cron response says so.
8. **Cron.** Vercel Hobby allows one run per day. `vercel.json` runs it at 06:00 UTC (09:00 EAT, inside the morning send window), and that run plans and dispatches. Use the in-app
   "Sync scheduler" (ADMIN or SUPERVISOR) for extra runs. An external pinger can call
   `GET /api/cron/scheduler?mode=dispatch` with `Authorization: Bearer $CRON_SECRET` to dispatch
   inside both daily send windows (recommended: 08:05 and 19:05 EAT).

**Existing participants:** their `studyArm` was chosen by staff (S1). They have no
`AllocationSlot`. The study team must decide whether to analyse them separately, exclude them, or
re-consent. The code does not reassign them.

## 8. Environment variables

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Pooled URL (`?pgbouncer=true&connection_limit=1` on Neon/Supabase) |
| `DIRECT_URL` | if pooled | Unpooled URL for migrations. Falls back to `DATABASE_URL` when unset. |
| `MIGRATE_ON_BUILD` | no | `1` = run migrations in a non-production build (e.g. a staging DB) |
| `SESSION_SECRET` | yes | ≥ 32 random chars (`openssl rand -base64 48`). Rotating it logs everyone out. |
| `CRON_SECRET` | yes | ≥ 16 chars. Vercel Cron sends it automatically. |
| `AFROMESSAGE_WEBHOOK_SECRET` | yes for STOP | ≥ 16 chars. Without it the inbound webhook rejects everything. |
| `CALLBACK_BASE_URL` | yes for live SMS | Public base URL used to build callback URLs |
| `AFROMESSAGE_TOKEN`, `AFROMESSAGE_IDENTIFIER_ID`, `AFROMESSAGE_SENDER_NAME`, `AFROMESSAGE_BASE_URL` | for live SMS | `AFROMESSAGE_API_KEY` / `AFROMESSAGE_SENDER_ID` accepted as aliases |
| `SMS_LIVE` | no | `1` = really send |
| `SMS_SANDBOX` | no | `1` = fake successful sends (test deployments) |
| `CLINICAL_ADMIN_PASSWORD` | setup only | ≥ 12 chars. Enables bootstrap `admin`. Remove after creating users. |
| `DEFAULT_FACILITY_CODE` | no | Default `WUSH-001` |
| `REQUIRE_SEPARATE_TEMPLATE_APPROVER` | no | `1` = approver must differ from author. Off by default (single-researcher study). |
| `SEED_ADMIN_USERNAME` / `_EMAIL` / `_PASSWORD` | no | Optional admin created by `npm run seed` |

## 9. Roles

The study is currently run by one researcher, who should use a single **ADMIN** account. The other
roles exist so that adding a midwife or an external analyst later doesn't mean giving them full
access.

| Permission | ADMIN | SUPERVISOR | MIDWIFE | RESEARCHER |
|---|:-:|:-:|:-:|:-:|
| Read and write clinical data (participants, visits, outcomes, phones, manual SMS) | ✓ | ✓ | ✓ | |
| Withdraw a participant | ✓ | | | |
| Author and approve templates | ✓ | ✓ | | |
| Run scheduler manually | ✓ | ✓ | | |
| Reports and de-identified export | ✓ | ✓ | | ✓ |

---

## 10. Known follow-ups (not fixed in this PR)

| Item | Why it's open | Suggested fix |
|---|---|---|
| **Possible duplicate on gateway timeout** | If AfroMessage accepts a message but the response times out, the row is marked failed or retryable and could be resent. | Use AfroMessage's idempotency or reference field if available, or don't auto-retry timeouts (treat them like stale `sending`). |
| No login rate limiting | Lockout was removed on purpose (single researcher). Online guessing is limited only by bcrypt cost and password strength. | Use a long password. If wanted later, add per-IP limiting (Vercel KV / Upstash), which slows attackers without locking out the researcher. |
| DOM-walking i18n translator | Mutates rendered text at runtime, which can mistranslate clinical values and fights React. | Move to message catalogs (`next-intl`). |
| `messages/new` UI lacks GA/PNC window fields | Templates created in the UI have no targeting window, so they rely on defaults. | Add the fields to the form and contract. |
| `ParticipantActions.tsx` is unused | Dead code. Its body shape was aligned with the contract but it is not rendered. | Delete or wire up. |
| `/api/sms/calculate-segments` returns 500 on malformed JSON | Not using `parseBody`. | Switch to the shared contract helper. |
| WHO/EDHS benchmark numbers on Reports have no citation | Unverified figures shown next to study results. | Add sources (EDHS 2016 / EMDHS 2019 tables) or remove. |
| Existing participants' non-random arms | See §7. | Study team decision. |
| No automated E2E suite in CI | The checks in §1 were run manually. | Add a GitHub Action with Postgres service + `migrate deploy` + `vitest` + scripted HTTP checks. |

---

## 11. Where things live

| Concern | File |
|---|---|
| Session signing and verification (Edge + Node) | `lib/auth/session.ts` |
| Permissions, role → path rules | `lib/auth/permissions.ts` |
| Per-request actor and permission check | `lib/auth/guard.ts` |
| Password hashing | `lib/auth/password.ts` |
| Request and response contracts (zod) | `lib/api/contracts.ts` |
| Error → HTTP mapping | `lib/http.ts` |
| State tables | `lib/domain/stateMachines.ts` |
| Compare-and-set transitions, `closeOpenWork`, audit | `lib/domain/transitions.ts` |
| Clinical use cases (enrol, visit, delivery, loss, opt-out, withdraw, phone) | `lib/domain/clinicalActions.ts` |
| Missed-appointment definition | `lib/domain/appointments.ts` |
| WHO schedule constants | `lib/clinical/schedule.ts` |
| EAT time helpers | `lib/time/eat.ts` |
| Ethiopian calendar | `lib/calendar/ethiopian.ts` |
| Arms and message policy | `lib/study/arms.ts` |
| Randomisation | `lib/study/randomization.ts` |
| Planner and dispatcher | `lib/scheduler/dispatcher.ts`, `lib/scheduler/run.ts`, `lib/scheduler/sendWindow.ts` |
| SMS gateway client | `lib/sms/afromessage.ts` |
| Webhook parsing, STOP keywords, secret check | `lib/webhooks/afromessage.ts` |
| Indicators | `lib/reports/indicators.ts` |
| Migrations | `prisma/migrations/` |
| User management | `scripts/create-user.mjs` |
| Tests | `tests/*.test.ts` |
