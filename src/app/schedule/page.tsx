import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { ArrowRight, CalendarDays, Check, ChevronDown, GraduationCap, LifeBuoy, Mail, Rocket, Video } from "lucide-react";
import { customerBookingUrl, customerSessionEmailUrl } from "@/lib/customer-scheduling";

export const metadata: Metadata = {
  title: "Schedule Onboarding & Support | The BEE Suite",
  description: "Arrange BEE Suite onboarding, platform support, or practical training for your school team.",
  alternates: { canonical: "/schedule" },
};

const sessions = [
  {
    kind: "onboarding",
    icon: Rocket,
    eyebrow: "A clear path to launch",
    title: "School onboarding",
    description: "Get your school set up with a plan that fits your team and the way you work.",
    topics: ["School setup and next steps", "Data preparation and transition planning", "Launch readiness and team questions"],
    action: "Choose an onboarding time",
    emailAction: "Request onboarding",
  },
  {
    kind: "support",
    icon: LifeBuoy,
    eyebrow: "Work through it together",
    title: "Platform support",
    description: "Bring a specific question or workflow and walk through it with BEE Suite support.",
    topics: ["Sign-in, navigation, and device help", "Enrollment, billing, and daily workflows", "Troubleshooting and practical next steps"],
    action: "Choose a support time",
    emailAction: "Request a support session",
  },
  {
    kind: "training",
    icon: GraduationCap,
    eyebrow: "Confidence for your whole team",
    title: "Team training",
    description: "Build confidence with a guided session focused on your team's roles and everyday tasks.",
    topics: ["Director and classroom workflows", "Family communication and reporting", "A focused walkthrough with time for questions"],
    action: "Choose a training time",
    emailAction: "Request team training",
  },
] as const;

const focusClass = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-4 dark:focus-visible:ring-amber-300 dark:focus-visible:ring-offset-[#0b1b27]";

export default function SchedulePage() {
  const sessionOptions = sessions.map((session) => ({
    ...session,
    bookingUrl: customerBookingUrl(session.kind, process.env),
  }));
  const hasOnlineBooking = sessionOptions.some(({ bookingUrl }) => bookingUrl !== null);

  return (
    <div className="min-h-dvh bg-[#edf7ff] text-slate-950 selection:bg-amber-300 selection:text-[#071018] dark:bg-[#07131d] dark:text-white">
      <a href="#main-content" className="sr-only z-50 rounded-lg bg-[#f6bd2c] px-4 py-3 font-semibold text-[#071018] focus:not-sr-only focus:fixed focus:left-4 focus:top-4">
        Skip to main content
      </a>

      <header className="border-b border-white/10 bg-[#07131d] text-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-6 lg:px-8">
          <Link href="/" aria-label="The BEE Suite home" className={`inline-flex min-h-11 shrink-0 items-center rounded-lg ${focusClass}`}>
            <Image src="/brand/the-bee-suite/logo-primary-horizontal-white.png" alt="The BEE Suite" width={1280} height={360} sizes="(max-width: 639px) 160px, 208px" className="h-auto w-40 sm:w-52" preload />
          </Link>
          <nav aria-label="Scheduling navigation" className="flex flex-wrap items-center gap-1 sm:gap-3">
            <Link href="/support" className={`inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-medium text-slate-200 hover:text-amber-200 ${focusClass}`}>Help &amp; guides</Link>
            <Link href="/login" className={`inline-flex min-h-11 items-center rounded-xl border border-white/20 px-4 text-sm font-semibold hover:border-amber-300 hover:text-amber-200 ${focusClass}`}>Sign in</Link>
          </nav>
        </div>
      </header>

      <main id="main-content">
        <section className="relative overflow-hidden bg-[#07131d] px-4 pb-14 pt-12 text-white sm:px-6 sm:pb-20 sm:pt-16 lg:px-8">
          <div aria-hidden="true" className="pointer-events-none absolute -right-32 -top-40 size-[32rem] rounded-full border-[5rem] border-[#f6bd2c]/[0.07]" />
          <div className="relative mx-auto grid max-w-7xl gap-10 lg:grid-cols-[1.15fr_0.85fr] lg:items-end lg:gap-16">
            <div>
              <p className="flex items-center gap-2 text-sm font-semibold text-amber-300"><CalendarDays aria-hidden="true" className="size-4" /> Time with your BEE Suite team</p>
              <h1 className="mt-5 max-w-3xl text-balance text-4xl font-bold leading-[1.06] tracking-[-0.045em] sm:text-5xl lg:text-6xl">A little guidance.<br /><span className="text-[#f6bd2c]">A smoother school day.</span></h1>
              <p className="mt-6 max-w-2xl text-base leading-7 text-slate-300 sm:text-lg sm:leading-8">From your first setup to the questions that come later, make time for the help your school needs. Choose onboarding, support, or a focused session for your team.</p>
              <a href="#sessions" className={`mt-7 inline-flex min-h-12 items-center gap-3 rounded-xl bg-[#f6bd2c] px-5 py-3 text-sm font-semibold text-[#071018] transition-colors hover:bg-[#ffd15a] ${focusClass}`}>
                Choose your session <ArrowRight aria-hidden="true" className="size-4" />
              </a>
            </div>
            <div className="border-l-2 border-amber-300/60 pl-5 sm:pl-6 lg:mb-2">
              <h2 className="text-lg font-semibold">Bring your questions.<br />We&apos;ll work through them together.</h2>
              <ul className="mt-5 grid gap-4 text-sm leading-6 text-slate-300">
                <li className="flex gap-3"><Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-300" /><span>Practical help for your school and role</span></li>
                <li className="flex gap-3"><Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-300" /><span>Room to talk through your next steps</span></li>
                <li className="flex gap-3"><Video aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-300" /><span>Meeting details shared with your confirmed time</span></li>
              </ul>
            </div>
          </div>
        </section>

        <section id="sessions" aria-labelledby="sessions-heading" className="scroll-mt-6 px-4 py-12 sm:px-6 sm:py-16 lg:px-8">
          <div className="mx-auto max-w-7xl">
            <div className="mb-8 max-w-3xl">
              <p className="text-sm font-bold uppercase tracking-[0.14em] text-amber-800 dark:text-amber-300">Start with what you need</p>
              <h2 id="sessions-heading" className="mt-3 text-3xl font-semibold tracking-[-0.035em] sm:text-4xl">The right session for your next step.</h2>
              <p className="mt-4 text-base leading-7 text-slate-600 dark:text-slate-300">{hasOnlineBooking ? "Use the available Google booking pages to choose a time. If a session doesn't show online times, email us to arrange it." : "Online appointment times are not available yet. You can request any session by email, and we'll arrange a time with you."}</p>
            </div>

            <div className="grid gap-5 lg:grid-cols-3">
              {sessionOptions.map(({ kind, icon: Icon, eyebrow, title, description, topics, bookingUrl, action, emailAction }) => (
                <article key={kind} aria-labelledby={`${kind}-heading`} className="flex min-w-0 flex-col rounded-3xl border border-slate-200 bg-white p-6 shadow-[0_12px_35px_rgba(30,70,100,0.05)] dark:border-white/10 dark:bg-[#0b1b27] dark:shadow-none sm:p-7">
                  <div className="grid size-12 place-items-center rounded-2xl bg-amber-100 text-amber-900 dark:bg-amber-300/10 dark:text-amber-300"><Icon aria-hidden="true" className="size-6" /></div>
                  <p className="mt-6 text-xs font-bold uppercase tracking-[0.09em] text-slate-500 dark:text-slate-400">{eyebrow}</p>
                  <h3 id={`${kind}-heading`} className="mt-2 text-2xl font-semibold tracking-[-0.03em]">{title}</h3>
                  <p className="mt-3 text-sm leading-6 text-slate-600 dark:text-slate-300">{description}</p>
                  <ul className="mb-7 mt-6 grid gap-3 text-sm leading-6 text-slate-700 dark:text-slate-200">
                    {topics.map((topic) => <li key={topic} className="flex gap-2.5"><Check aria-hidden="true" className="mt-1 size-4 shrink-0 text-amber-700 dark:text-amber-300" /><span>{topic}</span></li>)}
                  </ul>
                  <div className="mt-auto border-t border-slate-200 pt-5 dark:border-white/10">
                    <p className="mb-3 text-xs font-medium text-slate-500 dark:text-slate-400">{bookingUrl ? "View available times on Google Calendar" : "Email us to arrange a time"}</p>
                    <a href={bookingUrl || customerSessionEmailUrl(kind)} className={`flex min-h-12 items-center justify-between gap-3 rounded-xl bg-[#f6bd2c] px-4 py-3 text-sm font-semibold text-[#071018] transition-colors hover:bg-[#ffd15a] ${focusClass}`}>
                      <span>{bookingUrl ? action : emailAction}</span>{bookingUrl ? <ArrowRight aria-hidden="true" className="size-4 shrink-0" /> : <Mail aria-hidden="true" className="size-4 shrink-0" />}
                    </a>
                    {bookingUrl ? <a href={customerSessionEmailUrl(kind)} className={`mt-2 inline-flex min-h-11 items-center rounded-lg text-sm font-medium text-slate-600 underline underline-offset-4 hover:text-slate-950 dark:text-slate-300 dark:hover:text-white ${focusClass}`}>Prefer email? Request a session</a> : <p className="mt-3 text-xs leading-5 text-slate-500 dark:text-slate-400">Opens an email for you to review and send. Your time is confirmed when our team replies.</p>}
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section aria-labelledby="before-heading" className="px-4 pb-14 sm:px-6 sm:pb-20 lg:px-8">
          <div className="mx-auto grid max-w-7xl gap-8 rounded-3xl border border-slate-200 bg-white/65 p-6 dark:border-white/10 dark:bg-white/[0.03] sm:p-8 lg:grid-cols-[0.85fr_1.15fr] lg:gap-16">
            <div>
              <p className="text-sm font-bold uppercase tracking-[0.14em] text-amber-800 dark:text-amber-300">Make the most of your time</p>
              <h2 id="before-heading" className="mt-3 text-2xl font-semibold tracking-[-0.03em] sm:text-3xl">A few details help us get started.</h2>
              <p className="mt-4 text-sm leading-7 text-slate-600 dark:text-slate-300">Share your school or organization, your role, and a short description of what you&apos;d like to cover. For an email request, include your time zone and a few times that work for you.</p>
              <Link href="/resources" className={`mt-4 inline-flex min-h-11 items-center gap-2 rounded-lg text-sm font-semibold text-slate-900 underline underline-offset-4 dark:text-amber-200 ${focusClass}`}>Explore guides while you wait <ArrowRight aria-hidden="true" className="size-4" /></Link>
            </div>
            <div className="divide-y divide-slate-200 dark:divide-white/10">
              <details className="group pb-4">
                <summary className={`flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-lg py-2 text-sm font-semibold ${focusClass}`}>How will I know my time is confirmed?<ChevronDown aria-hidden="true" className="size-4 shrink-0 transition-transform group-open:rotate-180" /></summary>
                <p className="pt-2 text-sm leading-7 text-slate-600 dark:text-slate-300">If online times are available, finish the booking steps on Google and check for your confirmation and meeting details. An email request is confirmed when the BEE Suite team replies with an agreed time.</p>
              </details>
              <details className="group py-4">
                <summary className={`flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-lg py-2 text-sm font-semibold ${focusClass}`}>What should I share before a support session?<ChevronDown aria-hidden="true" className="size-4 shrink-0 transition-transform group-open:rotate-180" /></summary>
                <p className="pt-2 text-sm leading-7 text-slate-600 dark:text-slate-300">Describe the page or task, what you expected, and what happened. Keep passwords, PINs, payment details, and sensitive child or family records out of the booking notes and email. We can arrange a secure way to review anything else needed.</p>
              </details>
              <details className="group pt-4">
                <summary className={`flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-lg py-2 text-sm font-semibold ${focusClass}`}>Can I use this for an urgent school or family issue?<ChevronDown aria-hidden="true" className="size-4 shrink-0 transition-transform group-open:rotate-180" /></summary>
                <p className="pt-2 text-sm leading-7 text-slate-600 dark:text-slate-300">Contact your school directly for urgent child safety, health, pickup changes, custody questions, or same-day school policy decisions. For platform help that does not need a meeting, email <a href="mailto:support@thebeesuite.io" className="break-words font-medium underline underline-offset-4">support@thebeesuite.io</a>.</p>
              </details>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-white/10 bg-[#07131d] px-4 py-7 text-slate-300 sm:px-6 lg:px-8">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-8 gap-y-2 text-sm">
          <p>Onboarding, support, and training with The BEE Suite.</p>
          <nav aria-label="Footer navigation" className="flex flex-wrap gap-5">
            <Link href="/support" className={`inline-flex min-h-11 items-center rounded-lg hover:text-amber-200 ${focusClass}`}>Support</Link>
            <Link href="/privacy" className={`inline-flex min-h-11 items-center rounded-lg hover:text-amber-200 ${focusClass}`}>Privacy</Link>
            <Link href="/" className={`inline-flex min-h-11 items-center rounded-lg hover:text-amber-200 ${focusClass}`}>Back to BEE Suite</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
