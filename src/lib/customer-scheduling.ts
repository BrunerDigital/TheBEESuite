export type CustomerSessionKind = "onboarding" | "support" | "training";

type SchedulingEnvironment = Record<string, string | undefined>;

const sessionEnvironmentKeys = {
  onboarding: "BEE_SUITE_ONBOARDING_BOOKING_URL",
  support: "BEE_SUITE_SUPPORT_BOOKING_URL",
  training: "BEE_SUITE_TRAINING_BOOKING_URL",
} as const;

const sessionLabels = {
  onboarding: "Onboarding",
  support: "Support",
  training: "Team training",
} as const;

/** Accept public Google appointment pages only, never ordinary/private calendars. */
export function googleAppointmentBookingUrl(value: string | undefined): string | null {
  if (!value?.trim()) return null;

  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;

    const isLongBookingUrl = url.hostname === "calendar.google.com"
      && /^\/calendar\/(?:u\/\d+\/)?appointments\/schedules\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
    const isShortBookingUrl = url.hostname === "calendar.app.google"
      && /^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
    if (!isLongBookingUrl && !isShortBookingUrl) return null;

    // The supported embed/view flag carries no attendee information. Reject
    // unexpected query parameters rather than publishing a pasted private link.
    for (const [key, value] of url.searchParams) {
      if (!isLongBookingUrl || key !== "gv" || value !== "true") return null;
    }
    if (url.searchParams.getAll("gv").length > 1) return null;

    return url.href;
  } catch {
    return null;
  }
}

export function customerBookingUrl(kind: CustomerSessionKind, env: SchedulingEnvironment): string | null {
  const override = env[sessionEnvironmentKeys[kind]]?.trim();
  // An explicitly supplied but invalid override remains unavailable. It must
  // not silently direct a customer to a different session's default calendar.
  return googleAppointmentBookingUrl(override || env.BEE_SUITE_BOOKING_URL);
}

export function customerSessionEmailUrl(kind: CustomerSessionKind): string {
  const subject = `BEE Suite ${sessionLabels[kind].toLowerCase()} session request`;
  const body = [
    `I'd like to arrange a BEE Suite ${sessionLabels[kind].toLowerCase()} session.`,
    "",
    "Name:",
    "School or organization:",
    "My role:",
    "What I'd like help with:",
    "Preferred days and times:",
    "Time zone:",
  ].join("\n");

  return `mailto:support@thebeesuite.io?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
