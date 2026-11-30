import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { customerBookingUrl, customerSessionEmailUrl, googleAppointmentBookingUrl } from "../src/lib/customer-scheduling";

const onboardingUrl = "https://calendar.google.com/calendar/appointments/schedules/onboarding_example";
const generalUrl = "https://calendar.app.google/general_example";

test("public booking destinations accept Google appointment links only", () => {
  for (const url of [onboardingUrl, generalUrl, `${onboardingUrl}?gv=true`, "https://calendar.google.com/calendar/u/0/appointments/schedules/example-123"]) {
    assert.equal(googleAppointmentBookingUrl(url), url);
  }
  for (const url of [
    undefined, "", "not a URL", "http://calendar.app.google/example", "javascript:alert(1)",
    "https://calendar.google.com/calendar/u/0/r", "https://calendar.google.com/calendar/embed?src=private@example.com",
    "https://calendar.google.com.evil.example/calendar/appointments/schedules/example",
    "https://calendar.app.google@evil.example/example", "https://attacker@calendar.app.google/example",
    "https://calendar.app.google:444/example", "https://calendar.app.google/example/other",
    "https://calendar.app.google/example?redirect=https://example.com", `${onboardingUrl}?token=secret`,
    `${onboardingUrl}#private`, `${onboardingUrl}?gv=true&gv=true`,
  ]) {
    assert.equal(googleAppointmentBookingUrl(url), null, String(url));
  }
});

test("session overrides are explicit and unconfigured or invalid sessions fail closed", () => {
  assert.equal(customerBookingUrl("support", {}), null);
  assert.equal(customerBookingUrl("support", { BEE_SUITE_BOOKING_URL: generalUrl }), generalUrl);
  assert.equal(customerBookingUrl("onboarding", { BEE_SUITE_BOOKING_URL: generalUrl, BEE_SUITE_ONBOARDING_BOOKING_URL: onboardingUrl }), onboardingUrl);
  assert.equal(customerBookingUrl("support", { BEE_SUITE_BOOKING_URL: generalUrl, BEE_SUITE_SUPPORT_BOOKING_URL: "https://example.com" }), null);
  assert.equal(customerBookingUrl("training", { BEE_SUITE_BOOKING_URL: generalUrl, BEE_SUITE_TRAINING_BOOKING_URL: " " }), generalUrl);
});

test("email requests use the established support mailbox and collect no submitted data", () => {
  const url = new URL(customerSessionEmailUrl("training"));
  assert.equal(url.protocol, "mailto:");
  assert.equal(url.pathname, "support@thebeesuite.io");
  assert.equal(url.searchParams.get("subject"), "BEE Suite team training session request");
  assert.match(url.searchParams.get("body") || "", /Time zone:/);
});

test("only the exact public scheduling page bypasses session refresh", () => {
  const source = readFileSync("src/proxy.ts", "utf8");
  const publicPaths = source.match(/const PUBLIC_SESSIONLESS_PATHS = new Set\(\[([\s\S]*?)\]\)/)?.[1] || "";
  assert.match(publicPaths, /"\/schedule"/);
  assert.doesNotMatch(source, /startsWith\("\/schedule/);
  assert.ok(source.indexOf("PUBLIC_SESSIONLESS_PATHS.has") < source.indexOf("return updateSession(request)"));
});
