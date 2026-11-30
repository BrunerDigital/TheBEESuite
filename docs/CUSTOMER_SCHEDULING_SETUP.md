# Customer onboarding, support, and training scheduling

Intended public destination after release: `https://thebeesuite.io/schedule`, linked from the homepage and `/support`.

## Current state

The page supports validated Google appointment booking links. Until a verified link is configured, it states that online times are unavailable and opens an editable email request to the established `support@thebeesuite.io` address. Opening or sending that email does not confirm an appointment; the team must reply with an agreed time. The page does not create Google accounts, calendars, events, invitations, or an app-side support ticket.

This implementation is prepared in the isolated `work/customer-scheduling-20261130` branch and has not been published. On November 30, 2026, the owner selected `support@thebeesuite.io` for Google Calendar. Google sign-in returned "Couldn't find this account" for that exact address. A Google account must be created using the existing support email, including owner-completed personal details, email verification, password creation, and acceptance of Google's terms, before appointment schedules can be configured. Google's [existing-email account instructions](https://support.google.com/accounts/answer/27441) describe this path; a new Gmail mailbox or paid Workspace subscription is not required for the basic account.

The connected Calendar profile was `brenden@kidcityusa.com`; listing calendars through the connector was blocked by missing OAuth scopes. The signed-in browser listed that account and a personal Gmail account, with no BEE Suite Google account or shared calendar available.

The exact BEE Suite Google account and appointment schedules still need to be verified. Do not treat the existing support email address as proof of Google Calendar ownership or Google Workspace service availability. Do not reuse the unrelated Kid City USA booking page as a substitute.

## Google setup

Sign in to the verified BEE Suite Google account, open Google Calendar, and inspect existing appointment schedules before creating another. Confirm the account owner, existing availability, time zone, calendars checked for conflicts, and customer-visible booking identity. Do not publish the underlying calendar or its event details.

Suggested initial settings, subject to the account owner's availability and Google plan capabilities:

| Setting | Proposal |
| --- | --- |
| Sessions | School onboarding: 60 minutes; platform support: 30 minutes; team training: 45 minutes |
| Availability | Weekdays in `America/New_York`; confirm actual working hours with the owner |
| Minimum notice | 24 hours |
| Buffers | 15 minutes around appointments |
| Booking window | Next 30 days |
| Meeting method | Google Meet |
| Conflict checks | The owner's relevant calendars |
| Customer details | Name, email, school/organization, role, and a short topic |
| Email verification | Enable if the account/plan supports it |

Keep sensitive child/family data, credentials, and payment details out of booking fields. Inspect the customer-facing title, photo/name, time zone behavior, confirmation, meeting details, and cancellation/rescheduling behavior before sharing the links. Do not buy or upgrade a Google plan as part of configuring this page without separate authorization. See Google's [appointment setup guide](https://support.google.com/calendar/answer/10729749) and [sharing guide](https://support.google.com/calendar/answer/10733297).

## Application configuration

Set these server-side environment variables in the intended deployment environment:

| Variable | Purpose |
| --- | --- |
| `BEE_SUITE_BOOKING_URL` | Optional general appointment page used by all sessions without an override |
| `BEE_SUITE_ONBOARDING_BOOKING_URL` | Optional onboarding-specific appointment page |
| `BEE_SUITE_SUPPORT_BOOKING_URL` | Optional support-specific appointment page |
| `BEE_SUITE_TRAINING_BOOKING_URL` | Optional team-training appointment page |

Use per-session URLs when durations or available hosts differ. A blank override uses the general link. A nonblank invalid override disables online booking for that session instead of silently using another calendar. With no valid destination, that session uses the email request fallback. No Google OAuth token or private calendar ID belongs in these variables.

Accepted public URL formats:

```text
https://calendar.google.com/calendar/appointments/schedules/BOOKING_ID
https://calendar.google.com/calendar/u/0/appointments/schedules/BOOKING_ID
https://calendar.app.google/BOOKING_ID
```

Long appointment URLs may include the optional `?gv=true` view flag. Other query parameters, credentials, nonstandard ports, URL fragments, unrelated hosts, ordinary calendar links, and private calendar embeds are rejected. URLs use ordinary navigation to the Google booking page; there is no iframe or Google script embedded in the application.

The route is rendered at build time. Set the variables before building and redeploy after a change. These destinations are public links even though the variables are server-side. Verify that each points to the intended BEE Suite account before configuration; URL validation confirms the destination format, not calendar ownership.

## Verification and release

Run `node --import tsx --test tests/customer-scheduling.test.ts tests/landing-page-current-product.test.ts tests/parent-facing-trust-copy.test.ts`, then the repository's required `npm run vercel-build` gate. Check signed-out `/schedule` on mobile and desktop, keyboard navigation, support/homepage links, email subject/body, and the configured Google page's session and host identity. Verify both configured and unavailable states. Do not submit a live test appointment or send a test email unless separately authorized.

Release only from a clean scoped commit. Verify the intended commit is Vercel Ready on the canonical aliases, `/api/health` is healthy, relevant logs are clean, and the public flow works after deployment. Application publication and the creation of working Google appointment schedules are separate completion states.
