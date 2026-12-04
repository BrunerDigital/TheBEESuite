# Customer onboarding, support, and training scheduling

Intended public destination after release: `https://thebeesuite.io/schedule`, linked from the homepage and `/support`.

## Current state

The page supports validated Google appointment booking links. Until a verified link is configured, it states that online times are unavailable and opens an editable email request to the established `support@thebeesuite.io` address. Opening or sending that email does not confirm an appointment; the team must reply with an agreed time. The page does not create Google accounts, calendars, events, invitations, or an app-side support ticket.

This implementation is prepared in the isolated `work/customer-scheduling-20261130` branch and has not been published. As of December 4, 2026, `support@thebeesuite.io` has an active Google Workspace mailbox, and Google Calendar has loaded under that identity in the signed-in browser. Reuse this account. The older account-not-found result does not apply; do not create an account or mailbox. Confirm its actual edition under Google Admin → Billing → Subscriptions before proposing multiple scheduling pages or conflict-calendar features. The [Google feature comparison](https://support.google.com/calendar/answer/16287038?hl=en) lists one booking page on Business Starter and multiple schedules and cross-calendar checks on eligible plans such as Business Standard and Plus.

The Google Calendar connector currently lists the Kid City USA work calendar, not the BEE Suite calendar. This does not establish which calendars the BEE Suite booking editor can check. Verify the actual host's availability in that editor; a calendar connection or co-host assignment alone is not a conflict check. Preserve the existing 30-minute personal booking page and do not use it as a fallback.

First release proposal: one 60-minute school onboarding appointment with a host-provided Zoom link. Support and training stay on the email request option until their own booking links are verified. No appointment schedule or availability has been verified as published.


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
| Meeting method | Host provides the Zoom link for school onboarding; confirm the public wording before publishing |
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

For the first onboarding-only release, populate only `BEE_SUITE_ONBOARDING_BOOKING_URL`. Leave the general, support, and training variables unset so the other services stay on email. Use the single-appointment link rather than the account's all-services page. Use per-session URLs when durations or available hosts differ. A blank override uses the general link. A nonblank invalid override disables online booking for that session instead of silently using another calendar. With no valid destination, that session uses the email request fallback. No Google OAuth token or private calendar ID belongs in these variables.

Accepted public URL formats:

```text
https://calendar.google.com/calendar/appointments/schedules/BOOKING_ID
https://calendar.google.com/calendar/u/0/appointments/schedules/BOOKING_ID
https://calendar.app.google/BOOKING_ID
```

Long appointment URLs may include the optional `?gv=true` view flag. Other query parameters, credentials, nonstandard ports, URL fragments, unrelated hosts, ordinary calendar links, and private calendar embeds are rejected. URLs use ordinary navigation to the Google booking page; there is no iframe or Google script embedded in the application.

The route is rendered at build time. Set the variables before building and redeploy after a change. These destinations are public links even though the variables are server-side. Verify that each points to the intended BEE Suite account before configuration; URL validation confirms the destination format, not calendar ownership.

## Verification and release

Run `node --import tsx --test tests/customer-scheduling.test.ts tests/landing-page-current-product.test.ts tests/parent-facing-trust-copy.test.ts`, then the repository's required `npm run vercel-build` gate. Check signed-out `/schedule` on mobile and desktop, keyboard navigation, support/homepage links, email subject/body, and the configured Google page's session and host identity. Verify both configured and unavailable states. Verify the customer-facing page shows only 60-minute school onboarding. Confirm a known Busy block on the actual host conflict calendar is absent from the offered slots, without submitting a live booking. If the intended calendar is unavailable in the booking editor, hold publication rather than assuming it is checked. Do not submit a live test appointment or send a test email unless separately authorized.

Release only from a clean scoped commit. Verify the intended commit is Vercel Ready on the canonical aliases, `/api/health` is healthy, relevant logs are clean, and the public flow works after deployment. Application publication and the creation of working Google appointment schedules are separate completion states.
