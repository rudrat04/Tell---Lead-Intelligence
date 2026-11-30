import type { Pack } from "@tell/config";
import { collectOpportunities, rankOpportunityLeads, reachText, activeTrades, withTrades, timingLine, istDay, neonUsage, WRITER_USAGE, pendingAwards, markAwardNotified, peopleAt, withTenderImports, withConsentEvents, runConsentMinutes, withCodeFeeds, runFdaLetters, runCpppTenders, runImportAlerts, runKspcb, runTgpcb, tracked, recentRuns, sourceHealth, sourceAlarms, readyLine, type OppLead, type OppRunStats, type PendingAward } from "@tell/pipeline";
import { entityKey } from "@tell/intel";
import { WriterClient, HaikuClient, writerEffort, writeOpportunityDraft, type OppDraftInput, type LlmClient, type GovFacts, type Precedent } from "@tell/extract";
import { firstName, type Contact } from "@tell/people";
import { SHOWN_EVENTS, TOP_EVENTS } from "@tell/intel";
import { getDb, deliveries, runs, eq, and, inArray, sql } from "@tell/db";
import { assignDeliveryIds, enrichLink, enrichSignalLink, draftLink, fetchDraftRequests, ackDraftRequests } from "./label-links.js";
import type { SignalPerson } from "@tell/intel";
import { runTenderMail } from "./tender-mail.js";
import { runAlertMail } from "./alert-mail.js";
import { emailCells, fillColumnById, ensureLeadHeaders, type OppRow } from "./sheets.js";
import { appendPendingLeads } from "./sheet-sync.js";
import { sendTelegram, telegramConfigured, tgEsc, type TgMessage } from "./telegram.js";
import { greeting, emailText, sureEmail } from "./render.js";
import { gmailSender, type Sender } from "./gmail.js";
import { capOf, type UsageKey } from "@tell/config";

/**
 * Opportunity leads out (`pnpm opps`): Telegram (summary + one message per lead with Good / Bad / Find email /
 * Create draft / Brief) and the Sheet's Opportunities tab. No email is drafted here: "Create draft" queues one through the Worker
 * and `pnpm drafts:requests` writes it on click. Once per IST day (runs `opps:<day>`); --test records nothing.
 * Prints counts only (CI logs are public).
 */

/** What the on-click draft needs, stored on the delivery (deliveries.context). */
export interface OppContext {
  kind: "opportunity";
  company: string; domain: string; description: string | null;
  opportunity: string; angle: string;
  contact: { name: string; role: string | null; persona: string | null; linkedin?: string | null } | null;
  /** the other people to reach at the company (Find email looks them up too) */
  others?: { name: string; role: string | null; linkedin: string | null }[];
  events: { quote: string; url: string; reasons: string[]; about?: string }[];
  /** urls of the lead's top events (TOP_EVENTS, beyond the ones shown), so the hold-back sees what is really new */
  topEvents?: string[];
  record: string[];
  brief: string;
  /** the event kind (contract recompete vs news / signal), so the draft speaks about it the right way */
  kindOf?: string;
  draft?: { subject: string; body: string; at: string } | null;
  /** the people at the signal's company (its headline name, its full name), for the signal-side Find email click;
   *  side "winner" = a public tender's winner, whose people its suppliers sell to */
  signal?: { entity: string; full: string; people: SignalPerson[]; side?: "winner" } | null;
  /** public tenders: how this business wins it (bid / sell to the winner), for the award notice */
  role?: "direct" | "via_winner";
  gov?: boolean;
}

const MAX_EVENTS = SHOWN_EVENTS;

/** "What could follow" when the pack says nothing (pure; exported for tests): careful, never a promise. */
export function followText(l: Pick<OppLead, "opportunity">): string {
  if (l.opportunity.follow) return l.opportunity.follow;
  return l.opportunity.kind === "usaspending_expiring"
    ? "A contract ending means the agency may buy this work again (a recompete). It is not a confirmed RFP: watch SAM.gov for a sources-sought or pre-solicitation notice."
    : "Send them this signal while it is fresh, before their competitors hear of it, and offer the system that finds signals like it for them. None of the work is promised.";
}

const DAY = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
/** When the signal happened, or (a contract) when it ends (pure; exported for tests). */
export function signalWhen(l: Pick<OppLead, "opportunity">, e: { endDate: Date }, now: Date): string {
  const days = Math.round((e.endDate.getTime() - now.getTime()) / DAY);
  if (l.opportunity.kind === "usaspending_expiring") return `ends ${isoDay(e.endDate)} (in ${days} days)`;
  const ago = Math.max(0, -days);
  return `${isoDay(e.endDate)} (${ago === 0 ? "today" : `${ago} day${ago === 1 ? "" : "s"} ago`})`;
}
/** How this company benefits, in one line: why it fits the signal, from its own record or what it sells (pure). */
export const howTheyBenefit = (l: Pick<OppLead, "events" | "proof">) => [...new Set(l.events.slice(0, MAX_EVENTS).flatMap((e) => e.reasons).filter((r) => !r.startsWith("their site:") && !r.startsWith("stage:")))].join("; ")
  + (l.proof ? `; proven: they offer ${l.proof.need} ("${l.proof.quote}")` : "");

const STAGE_LABEL = { early: "early (plans, land, MoUs)", committed: "committed (approved, funded, building, ordering)", buying: "buying now (tender, RFQ, hiring drive)" } as const;
/** The fact-check of the lead's top event, in one or two lines (pure; exported for tests): what happened and the stage,
 *  each from the article's own words. Empty for federal recompetes (their record is the fact). */
export function checkedLines(e: OppLead["events"][number] | undefined): string[] {
  if (!e?.stage) return [];
  return [`Fact-checked: ${e.happened || e.quote}`, `Stage: ${STAGE_LABEL[e.stage]}${e.stageQuote ? `: "${e.stageQuote}"` : ""}`];
}

/** "Headline (Outlet)" -> the headline and the outlet (pure; exported for tests). */
/** "A", "A and B", "A, B and C" (pure) */
const andList = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
/** every winner a notice or an award names (pure; exported for tests) */
export const winnersText = (w: { name: string; others?: string[] }) => andList([w.name, ...(w.others ?? [])]);
const PHASE_LABEL = { planned: "planned (no tender yet)", open: "tender open", awarded: "awarded", executing: "work under way" } as const;
const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
/** Days to a bid date, as words (pure). */
export function bidDueText(t: NonNullable<GovFacts["tender"]>, now: Date): string {
  if (!t.bidDueDay) return t.bidDue;
  const days = Math.round((Date.parse(`${t.bidDueDay}T00:00:00Z`) - Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`)) / DAY);
  return `${dayLabel(t.bidDueDay)} (${days < 0 ? "closed" : days === 0 ? "today" : `${days} day${days === 1 ? "" : "s"} left`})`;
}
/** A public body's notice as plain lines (pure; exported for tests): the phase, the tender card, the officer it prints,
 *  the winner it names. Every value is the text's own words (extract/event-check.ts holds them to it). */
export function tenderLines(g: GovFacts | null | undefined, now: Date): string[] {
  if (!g) return [];
  const t = g.tender, o = g.officer;
  return [
    `Phase: ${PHASE_LABEL[g.phase]}`,
    ...(t?.scope ? [`Scope: ${t.scope}`] : []),
    ...(t?.quantity ? [`Size: ${t.quantity}`] : []),
    ...(t?.bidDue ? [`Bids due: ${bidDueText(t, now)}`] : []),
    ...(t?.preBid ? [`Pre-bid meeting: ${t.preBid}`] : []),
    ...(t?.emd ? [`EMD / bid security: ${t.emd}`] : []),
    ...(t?.tenderId ? [`Tender no.: ${t.tenderId}`] : []),
    ...(t?.eligibility.length ? [`Eligibility: ${t.eligibility.join("; ")}`] : []),
    ...(o ? [`Officer (as printed): ${[o.name, o.title].filter(Boolean).join(", ")}${[o.email, o.phone].filter(Boolean).length ? ` · ${[o.email, o.phone].filter(Boolean).join(" · ")}` : ""}`] : []),
    ...(g.winner ? [`Awarded to: ${winnersText(g.winner)}`] : []),
    ...(!g.winner && g.bidders?.length ? [`Bidders (as reported): ${g.bidders.join(", ")}`] : []),
  ];
}
const monthOf = (iso: string | null) => (iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" }) : null);
/** One past award as a line (pure; exported for tests): "Contoso Renewables · from Northwind Power · 500 MWh · Rs 2.8 lakh/MW/month (Mar 2026)". */
export const precedentText = (p: Precedent) =>
  `${p.winner}${p.domain ? ` (${p.domain})` : ""}${[p.buyer && `from ${p.buyer}`, p.quantity, p.price].filter(Boolean).map((x) => ` · ${x}`).join("")}${monthOf(p.date) ? ` (${monthOf(p.date)})` : ""}`;
/** How this business wins it (pure; exported for tests): bid on the tender, or sell to whoever bids or wins it. Null for
 *  private events (they sell to the event company itself, as before). */
export function roleLine(l: Pick<OppLead, "events" | "precedents">, now: Date): string | null {
  const e = l.events[0], g = e?.gov;
  if (!g || !e?.need) return null;
  if (e.need.role === "via_winner") {
    if (g.winner) return g.winner.others?.length ? `Sell to the winners, ${winnersText(g.winner)}: they now have to buy ${e.need.what}.` : `Sell to the winner, ${g.winner.name}: it now has to buy ${e.need.what}.`;
    if (g.bidders?.length) return `Sell to the bidders before the award (${andList(g.bidders.slice(0, 5))}${g.bidders.length > 5 ? " and others" : ""}): whoever wins will need ${e.need.what}.`;
    return l.precedents?.length ? `Sell to whoever wins it. The companies that won similar tenders are listed with the signal: they are the likely bidders.`
      : "Sell to whoever wins it: the bidders will need this to deliver.";
  }
  // a public body's notice that is not a tender (a pollution direction, a quality control order, an approval): nobody
  // bids on it; the companies it names or affects are the ones that buy
  if (!g.tender && g.phase !== "open") return `Not a tender: reach the companies this notice affects, not the public body. They will need ${e.need.what}.`;
  return `Bid on it${g.tender?.bidDue ? `: bids due ${bidDueText(g.tender, now)}` : ""}.`;
}

export function splitSource(quote: string): { headline: string; outlet: string | null } {
  const m = quote.match(/^(.*\S)\s*\(([^()]{3,60})\)\s*$/);
  return m ? { headline: m[1]!, outlet: m[2]!.trim() } : { headline: quote, outlet: null };
}
const hostOf = (url: string) => url.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "");

export interface SignalStrength { level: 1 | 2 | 3 | 4 | 5; band: string; bar: string; why: string[] }
const BANDS = ["", "Weak", "Early", "Moderate", "Strong", "Very strong"] as const;
/**
 * How strong a signal is, 1-5 with a band (pure; exported for tests): the fact-checked stage sets the base (buying now
 * 4, committed 3, early 2), then fresh news (a week or less) +0.5, old news (over 30 days) -0.5, two or more verified
 * needs +0.5, three or more businesses that can act on it +0.5, a single job post -1 (one hire is a small purchase);
 * halves round down. How well a buyer fits is the lead's score, not the signal's strength. Federal recompetes have no
 * stage: null.
 */
export function signalStrength(group: Pick<OppLead, "events" | "opportunity">[], now: Date): SignalStrength | null {
  const l = group[0], e = l?.events[0];
  if (!l || !e?.stage || l.opportunity.kind === "usaspending_expiring") return null;
  const days = Math.max(0, Math.round((now.getTime() - e.endDate.getTime()) / DAY));
  const needs = new Set(group.map((x) => x.events[0]?.need?.what).filter(Boolean)).size;
  let s = { buying: 4, committed: 3, early: 2 }[e.stage];
  const why: string[] = [{ buying: "buying now", committed: "committed (funded / building / ordering)", early: "early (plans, land, MoUs)" }[e.stage]];
  if (days <= 7) { s += 0.5; why.push(days === 0 ? "today's news" : `${days} day${days === 1 ? "" : "s"} old`); } else if (days > 30) { s -= 0.5; why.push(`${days} days old`); } else why.push(`${days} days old`);
  if (needs >= 2) { s += 0.5; why.push(`${needs} things to buy`); }
  if (group.length >= 3) { s += 0.5; why.push(`${group.length} businesses fit`); }
  if (l.opportunity.kind === "jobs") { s -= 1; why.push("a single job post"); }
  const level = Math.max(1, Math.min(5, Math.floor(s))) as SignalStrength["level"];
  return { level, band: BANDS[level], bar: "▰".repeat(level) + "▱".repeat(5 - level), why };
}

/** Why them / the play / the next step: written for this lead when the explainer ran, else the pack's lines (pure). */
export const whyThem = (l: OppLead) => l.explain?.why ?? howTheyBenefit({ events: l.events });
export const thePlay = (l: OppLead) => l.explain?.play ?? l.opportunity.angle;
export const nextStep = (l: OppLead) => l.explain?.next ?? followText(l);

/** Everyone to reach at the lead's company, the contact first (pure). */
export const reachList = (c: OppLead["contact"]) => (c ? [c.person, ...(c.others ?? []).map((o) => o.person)] : []);
const personText = (p: Contact["person"]) => `${p.name}${p.role ? `, ${p.role}` : ""}${emailText(p) ? ` · ${emailText(p)}` : ""}${p.linkedin ? ` (${p.linkedin})` : ""}`;

/**
 * The one-page brief, written by code from the facts only (pure; exported for tests), in the order you'd pitch it:
 * the signal (what happened), the company that can benefit and how, the play, the opportunity (what could follow and
 * when), then who to reach on both sides and the sources.
 */
export function oppBrief(l: OppLead, now: Date): string {
  const a = l.account, e0 = l.events[0], t = timingLine(l, now), st = signalStrength([l], now);
  return [
    "1. THE SIGNAL",
    ...(e0 ? [e0.quote, `${signalWhen(l, e0, now)} · ${e0.url}`, ...(st ? [`Strength: ${st.level}/5 ${st.band} (${st.why.join(", ")})`] : []), ...checkedLines(e0), ...tenderLines(e0.gov, now)] : []),
    ...(l.events.length > 1 ? ["", `More signals like it (${l.events.length - 1}):`, ...l.events.slice(1, 6).map((e) => `- ${e.quote} (${signalWhen(l, e, now)})\n  ${e.url}`)] : []),
    "",
    "2. WHO CAN BENEFIT, AND HOW",
    `${a.name ?? a.domain} (${a.domain})${[a.region, a.sizeBand && `${a.sizeBand} people`].filter(Boolean).length ? ` · ${[a.region, a.sizeBand && `${a.sizeBand} people`].filter(Boolean).join(" · ")}` : ""}`,
    ...(a.description ? [a.description] : []),
    `Why them: ${whyThem(l)}`,
    ...(l.proof ? [`Proven from their own site: they offer ${l.proof.need}: "${l.proof.quote}" (${l.proof.url})`] : []),
    ...l.evidence.slice(0, 3).map((e) => `- ${e.quote}\n  ${e.url}`),
    "",
    `3. THE PLAY: ${l.opportunity.label}`,
    ...(thePlay(l) ? [thePlay(l)] : []),
    "",
    "4. THE OPPORTUNITY",
    ...(e0?.need ? [e0.need.implied ? `They will need: ${e0.need.what} (implied by: "${e0.need.quote}")` : `They will need: ${e0.need.what} (from: "${e0.need.quote}")`] : []),
    ...(roleLine(l, now) ? [`How they win it: ${roleLine(l, now)}`] : []),
    ...(l.precedents?.length ? ["Won similar tenders before (not a claim they are bidding now):", ...l.precedents.map((p) => `- ${precedentText(p)}\n  ${p.url}`)] : []),
    `Next step: ${nextStep(l)}`,
    ...(t ? [`Timing: ${t}`] : []),
    l.score.line,
    "",
    "5. WHO TO REACH",
    ...(reachList(l.contact).length ? reachList(l.contact).map((p) => `- ${personText(p)}`) : ["nobody named yet"]),
    ...(reachText(l.companyReach) ? [`Company: ${reachText(l.companyReach)}`] : []),
    ...(["winner", "bidder", "won_similar"] as const).flatMap((rel) => {
      const cs = (l.customers ?? []).filter((c) => c.relation === rel && !(rel === "winner" && l.signalSide === "winner" && c.name === l.signalEntity));
      const head = { winner: "The winners:", bidder: "The bidders, as the news named them:", won_similar: "Likely buyers (won similar tenders, not a claim they are bidding):" }[rel];
      return cs.length ? ["", head, ...cs.map((c) => `- ${c.name}${c.domain ? ` (${c.domain})` : ""}${c.people.length ? `: ${signalSideText(c.people)}` : ""}`)] : [];
    }),
    ...(l.signalContacts?.length && l.signalSide === "winner" ? ["", `At the winner, ${l.signalEntity}:`, ...l.signalContacts.map((p) => `- ${p.name}, ${p.role}${p.email ? ` · ${p.email.address} (verified)` : ""}${p.linkedin ? ` (${p.linkedin})` : ""}`)] : []),
    ...(l.signalContacts?.length && e0?.entityName && l.signalSide !== "winner" ? ["", `On the signal's side (${l.signalEntity ?? e0.entityName}${l.signalOwner?.department ? `, ${l.signalOwner.department}` : ""}${l.signalOwner?.location ? `, ${l.signalOwner.location}` : ""}):`,
      ...l.signalContacts.map((p) => `- ${p.name}, ${p.role}${p.email ? ` · ${p.email.address} (verified)` : ""}${p.linkedin ? ` (${p.linkedin})` : ""}`)] : []),
  ].join("\n");
}

/** The Opportunities tab row (pure; exported for tests): signal first, then the play, the company and why, the people.
 *  The Email draft cell holds the Create draft link until you click it. */
export function oppSheetRow(l: OppLead, day: string, now: Date, links: { enrich?: string; draft?: string; enrichSignal?: string }): OppRow {
  const a = l.account, c = l.contact, e0 = l.events[0], st = signalStrength([l], now);
  const email = c ? sureEmail(c.person) : null;
  const cells = email ? emailCells(email.address, email.status) : {};
  const others = (c?.others ?? []).map((o) => personText(o.person));
  return {
    Date: day,
    Signal: e0?.quote ?? "", "Signal link": e0?.url ?? "", "Signal date": e0 ? signalWhen(l, e0, now) : "", ...(st ? { "Signal strength": `${st.level}/5 ${st.band}` } : {}), About: e0?.entityName ?? "",
    "More signals": l.events.slice(1, MAX_EVENTS).map((e) => `${e.quote} ${e.url}`).join("\n"),
    Opportunity: l.opportunity.label, "The play": thePlay(l),
    Company: a.name ?? a.domain, Website: `https://${a.domain}`, "What they do": a.description ?? "", "Why they benefit": whyThem(l), "Next step": nextStep(l),
    Score: l.score.line, Timing: timingLine(l, now), Region: a.region ?? "",
    Person: c?.person.name ?? "", Role: c?.person.role ?? "", LinkedIn: c?.person.linkedin ?? "", ...(others.length ? { "Other contacts": others.join("\n") } : {}),
    ...(reachText(l.companyReach) ? { "Company contact": reachText(l.companyReach) } : {}),
    ...(l.signalContacts?.length ? { "Signal-side contact": `${l.signalSide === "winner" ? `Winner, ${l.signalEntity}: ` : e0?.entityName ? `${e0.entityName}: ` : ""}${signalSideText(l.signalContacts)}`,
      ...(links.enrichSignal && l.signalContacts.some((p) => !p.email) ? { "Signal-side email": links.enrichSignal } : {}) } : {}),
    ...(cells.Email ? { Email: cells.Email, Verified: cells.Verified } : {}),
    ...(links.enrich && c && reachList(c).some((p) => !sureEmail(p)) ? { "Enrich email": links.enrich } : {}),
    Brief: oppBrief(l, now), ...(links.draft ? { "Email draft": links.draft } : {}),
  };
}

const tgLink = (url: string, text: string) => (/^https?:\/\//i.test(url) ? `<a href="${tgEsc(url)}">${tgEsc(text)}</a>` : tgEsc(text));
/** a short name for a button ("Find emails · Contoso Pow…"): Telegram buttons stay on one line */
const short = (s: string, n = 18) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const personTg = (p: { name: string; role?: string | null; linkedin?: string | null; email?: { address: string } | null }, sure: { address: string } | null) =>
  `• ${p.linkedin ? tgLink(p.linkedin, p.name) : `<b>${tgEsc(p.name)}</b>`}${p.role ? ` · ${tgEsc(p.role)}` : ""}${sure ? `\n   ✉️ <code>${tgEsc(sure.address)}</code>` : ""}`;

/** The other signals this business also fits, one readable line each (pure): "• Fabrikam invites bids for ... ·
 *  Example News · 3 days ago ↗". Not "#2 #3": a bare number says nothing about what the signal is. */
export function otherSignalsTg(l: Pick<OppLead, "events" | "opportunity">, now: Date): string[] {
  const rest = l.events.slice(1, MAX_EVENTS);
  if (!rest.length) return [];
  const more = l.events.length - 1 - rest.length;
  return ["", `📎 <b>Other signals this company fits</b> (${l.events.length - 1})`,
    ...rest.map((e) => { const { headline, outlet } = splitSource(e.quote); return `• ${tgLink(e.url, short(headline, 90))} <i>· ${tgEsc([outlet ?? hostOf(e.url), signalWhen(l, e, now)].join(" · "))}</i>`; }),
    ...(more > 0 ? [`<i>+ ${more} more in the Sheet's brief</i>`] : [])];
}

/** The signal block (pure): headline, source and date, strength, what happened and the stage. */
function signalBlock(group: OppLead[], now: Date): string[] {
  const l = group[0]!, e0 = l.events[0];
  if (!e0) return [];
  const { headline, outlet } = splitSource(e0.quote), st = signalStrength(group, now);
  return [
    "📡 <b>SIGNAL</b>",
    `<b>${tgEsc(headline)}</b>`,
    [outlet ?? hostOf(e0.url), signalWhen(l, e0, now)].map(tgEsc).join(" · ") + ` · ${tgLink(e0.url, "source")}`,
    ...(st ? ["", `${st.bar}  <b>${st.band}</b> (${st.level}/5)`, `<i>${tgEsc(st.why.join(" · "))}</i>`] : []),
    ...(e0.happened ? ["", "<b>What happened</b>", tgEsc(e0.happened)] : []),
    ...(e0.stage && e0.stageQuote ? [`<i>“${tgEsc(e0.stageQuote)}”</i>`] : []),
    ...(e0.gov ? ["", "🏛 <b>The notice</b>", ...tenderLines(e0.gov, now).map(tgEsc)] : []),
  ];
}
/** Who won this kind of tender before (pure): rivals for a bidder, likely customers for a supplier. */
function precedentBlock(l: OppLead): string[] {
  if (!l.precedents?.length) return [];
  return ["📜 <b>Won similar tenders before</b> <i>(precedents, not current bidders)</i>",
    ...l.precedents.map((p) => `• ${tgEsc(precedentText(p))} ${tgLink(p.url, "↗")}`)];
}
/** Who owns the purchase at the signal's company (pure). */
function signalPeopleBlock(l: OppLead): string[] {
  if (!l.signalContacts?.length) return [];
  const where = [l.signalOwner?.department, l.signalOwner?.location].filter(Boolean).join(" · ");
  if (l.signalSide === "winner") return [`🏆 <b>Who to reach at the winner, ${tgEsc(l.signalEntity ?? "")}</b>`, "<i>procurement and projects: they buy what the work needs</i>",
    ...l.signalContacts.map((p) => personTg(p, p.email ?? null))];
  return [`🤝 <b>Who owns it at ${tgEsc(l.signalEntity ?? l.events[0]?.entityName ?? "the signal's company")}</b>`, ...(where ? [`<i>${tgEsc(where)}</i>`] : []),
    ...l.signalContacts.map((p) => personTg(p, p.email ?? null))];
}
/** No winner yet: the companies that won similar tenders, with their people (pure). Likely bidders, never claimed to
 *  be bidding: a supplier pitches them before the award. */
function customersBlock(l: OppLead): string[] {
  const bid = (l.customers ?? []).filter((c) => c.relation === "bidder"), sim = (l.customers ?? []).filter((c) => c.relation === "won_similar");
  // more than one winner: the first with people is the signal side; the others are listed here
  const win = (l.customers ?? []).filter((c) => c.relation === "winner" && c.name !== l.signalEntity);
  const list = (cs: typeof sim) => cs.flatMap((c) => [`• <b>${tgEsc(c.name)}</b>${c.domain ? ` · ${tgEsc(c.domain)}` : ""}`, ...c.people.map((p) => `   ${personTg(p, p.email ?? null)}`)]);
  if (win.length && l.signalSide === "winner") return ["🏆 <b>The other winners</b>", ...list(win)];
  if (win.length) return ["🏆 <b>The winners</b>", ...list(win)];
  if (bid.length) return ["🎯 <b>The bidders, as the news named them</b>", "<i>one of them wins it; pitch them before the award</i>", ...list(bid)];
  if (!sim.length) return [];
  return ["🎯 <b>Likely buyers: companies that won similar tenders</b>", "<i>they are the usual bidders; pitch them before the award</i>", ...list(sim)];
}

/** One lead as a Telegram message (pure; exported for tests): who can benefit and why, the play, the next step, the
 *  score, the people to reach. `compact` = sent under its signal's own message (the signal isn't repeated). */
export function oppMessage(l: OppLead, deliveryId: string | null, now: Date, test = false, compact = false): TgMessage {
  const a = l.account, c = l.contact, t = timingLine(l, now);
  const facts = [a.region, a.sizeBand && `${a.sizeBand} people`, a.domain].filter(Boolean).map((x) => tgEsc(String(x))).join(" · ");
  const people = reachList(c);
  const lines = [
    ...(compact ? [] : [...signalBlock([l], now), ...(l.events[0]?.need ? ["", "🛒 <b>What it makes them buy</b>", `• ${tgEsc(l.events[0].need.what)}${l.events[0].need.implied ? " <i>(implied by the event, not stated in it)</i>" : ""}`] : []), ...(l.signalContacts?.length ? ["", ...signalPeopleBlock(l)] : []), ...(l.precedents?.length ? ["", ...precedentBlock(l)] : []), ...(customersBlock(l).length ? ["", ...customersBlock(l)] : []), "", "━━━━━━━━━━", ""]),
    `🏭 <b>${tgLink(`https://${a.domain}`, a.name ?? a.domain)}</b>`,
    ...(facts ? [`<i>${facts}</i>`] : []),
    ...(a.description ? [tgEsc(a.description)] : []),
    "",
    "💡 <b>Why them</b>",
    tgEsc(whyThem(l)),
    ...(roleLine(l, now) ? [`🧭 ${tgEsc(roleLine(l, now)!)}`] : []),
    ...(l.proof ? [`✅ <i>From their site:</i> “${tgEsc(l.proof.quote)}” ${tgLink(l.proof.url, "↗")}`] : []),
    ...(l.evidence[0] && l.opportunity.kind === "usaspending_expiring" ? [`Their record: ${tgLink(l.evidence[0].url, l.evidence[0].quote)}`] : []),
    "",
    `🎯 <b>The play</b> · <i>${tgEsc(l.opportunity.label)}</i>`,
    ...(thePlay(l) ? [tgEsc(thePlay(l))] : []),
    "",
    "➡️ <b>Next step</b>",
    tgEsc(nextStep(l)),
    "",
    `📊 <b>Score ${l.score.score}</b>/100${t ? ` · ⏱ ${tgEsc(t)}` : ""}`,
    `<i>${tgEsc(l.score.line.replace(/^Score \d+ = /, ""))}</i>`,
    ...otherSignalsTg(l, now),
    "",
    `👥 <b>People to reach at ${tgEsc(short(a.name ?? a.domain, 40))}</b>`,
    ...(people.length ? people.map((p) => personTg(p, sureEmail(p))) : ["<i>No named person yet.</i>"]),
    ...(l.companyReach?.email || l.companyReach?.phone ? [`🏢 Company: ${[l.companyReach.email && `✉️ <code>${tgEsc(l.companyReach.email)}</code>`, l.companyReach.phone && `📞 <code>${tgEsc(l.companyReach.phone)}</code>${l.companyReach.phoneSource === "maps" ? " <i>(Google Maps)</i>" : ""}`].filter(Boolean).join(" · ")}`] : []),
    ...(people.length && !people.some((p) => sureEmail(p)) ? ["<i>No verified email yet: tap Find emails.</i>"] : []),
  ];
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!deliveryId || test) return { text };
  const leadEmails = people.some((p) => !sureEmail(p));
  const signalEmails = !!l.signalContacts?.some((p) => !p.email);
  const finds = [...(leadEmails ? [{ text: `🔎 Find emails · ${short(a.name ?? a.domain)}`, data: `e:${deliveryId}` }] : []),
    ...(signalEmails ? [{ text: `🔎 Find emails · ${short(l.signalEntity ?? l.events[0]?.entityName ?? "signal side")}`, data: `es:${deliveryId}` }] : [])];
  return { text, buttons: [[{ text: "✍️ Draft email (to your inbox)", data: `cd:${deliveryId}` }], [{ text: "👍 Good", data: `g:${deliveryId}` }, { text: "👎 Bad", data: `b:${deliveryId}` }],
    ...finds.map((b) => [b])] };
}

/** Leads grouped by their lead signal (pure; exported for tests): the strongest group first, each group's leads
 *  strongest first. One signal, several businesses that can act on it. */
export function bySignal(leads: OppLead[]): OppLead[][] {
  const groups = new Map<string, OppLead[]>();
  for (const l of [...leads].sort((a, b) => b.score.score - a.score.score)) {
    const k = l.events[0]?.url ?? l.account.id;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  return [...groups.values()];
}

/** People at the signal's company who deal with it, for the brief and the Sheet: "Jo Doe, Head of Procurement
 *  (linkedin url) · ..." (pure). An email only when verified. */
export const signalSideText = (ps: SignalPerson[]) => ps.map((p) => `${p.name}, ${p.role}${p.email ? ` · ${p.email.address} (verified)` : ""}${p.linkedin ? ` (${p.linkedin})` : ""}`).join(" · ");

/** This signal went out on an earlier day with other businesses: when, and with whom. */
export interface EarlierSend { at: Date; names: string[] }
/** "Seen before: first sent 19 Nov with Contoso Solar" (pure; exported for tests). */
export function earlierLine(e: EarlierSend, now: Date, group: string[] = []): string {
  const when = e.at.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
  const days = Math.max(1, Math.round((now.getTime() - e.at.getTime()) / DAY));
  const who = e.names.length ? ` with ${e.names.slice(0, 3).join(", ")}${e.names.length > 3 ? ` and ${e.names.length - 3} more` : ""}` : "";
  const known = new Set(e.names.map((n) => n.toLowerCase()));
  const fresh = group.filter((n) => !known.has(n.toLowerCase()));
  return `Seen before: first sent ${when} (${days} day${days === 1 ? "" : "s"} ago)${who}.${fresh.length ? ` New for it (found or proven since): ${fresh.slice(0, 3).join(", ")}${fresh.length > 3 ? ` and ${fresh.length - 3} more` : ""}.` : ""}`;
}
/** Earlier days' opportunity deliveries whose lead signal is one of `urls`: the first send and the businesses. */
async function earlierSends(urls: string[], before: Date): Promise<Map<string, EarlierSend>> {
  const out = new Map<string, EarlierSend>();
  if (!urls.length) return out;
  const rows = await getDb().execute(sql`select d.context->'events'->0->>'url' as url, min(d.delivered_at) as at, array_agg(distinct coalesce(a.name, a.domain)) as names
    from deliveries d join accounts a on a.id = d.account_id
    where d.kind = 'opportunity' and d.delivered_at < ${before} and d.context->'events'->0->>'url' in (${sql.join(urls.map((u) => sql`${u}`), sql`, `)})
    group by 1`);
  for (const r of rows.rows as { url: string; at: string | Date; names: string[] }[]) out.set(r.url, { at: new Date(r.at), names: r.names ?? [] });
  return out;
}

/** The signal on its own message (pure; exported for tests): the signal, its strength, what it makes them buy, who owns
 *  it there, and the businesses below it that can act on it. */
export function signalMessage(group: OppLead[], now: Date, earlier?: EarlierSend): TgMessage {
  // the people shown: the signal side's (the first lead that has them; a tender's winner when its suppliers carry it)
  const l = group.find((x) => x.signalContacts?.length) ?? group[0]!;
  const needs = [...new Set(group.map((x) => x.events[0]?.need).filter((n): n is NonNullable<typeof n> => !!n?.what).map((n) => (n.implied ? `${n.what} (implied by the event, not stated in it)` : n.what)))];
  return { text: [
    ...signalBlock(group, now),
    ...(earlier ? ["", `🔁 <i>${tgEsc(earlierLine(earlier, now, group.map((x) => x.account.name ?? x.account.domain)))}</i>`] : []),
    ...(needs.length ? ["", "🛒 <b>What it makes them buy</b>", ...needs.map((n) => `• ${tgEsc(n)}`)] : []),
    ...(l.signalContacts?.length ? ["", ...signalPeopleBlock(l)] : []),
    ...(l.precedents?.length ? ["", ...precedentBlock(l)] : []),
    ...(() => { const c = group.find((x) => customersBlock(x).length); return c ? ["", ...customersBlock(c)] : []; })(),
    "",
    `🏭 <b>${group.length} business${group.length === 1 ? "" : "es"} can act on it</b> (one message each below)`,
    ...group.map((x, i) => `${i + 1}. ${tgEsc(x.account.name ?? x.account.domain)}${x.events[0]?.need?.what ? ` <i>· ${tgEsc(short(x.events[0].need.what, 50))}</i>` : ""}${x.events[0]?.gov ? ` <i>· ${x.events[0].need?.role === "via_winner" ? "sells to the winner" : "can bid"}</i>` : ""}`),
  ].join("\n").replace(/\n{3,}/g, "\n\n").trim() };
}

export function oppContext(l: OppLead, now: Date): OppContext {
  const a = l.account, c = l.contact;
  return {
    kind: "opportunity", company: a.name ?? a.domain, domain: a.domain, description: a.description, opportunity: l.opportunity.label, angle: l.opportunity.angle,
    contact: c ? { name: c.person.name, role: c.person.role, persona: c.persona, linkedin: c.person.linkedin ?? null } : null, kindOf: l.opportunity.kind,
    others: (c?.others ?? []).map((o) => ({ name: o.person.name, role: o.person.role, linkedin: o.person.linkedin ?? null })),
    events: l.events.slice(0, MAX_EVENTS).map((e) => ({ quote: e.quote, url: e.url, reasons: e.reasons, ...(e.entityName ? { about: e.entityName } : {}) })),
    topEvents: l.events.slice(0, TOP_EVENTS).map((e) => e.url), record: l.evidence.map((e) => e.quote), brief: oppBrief(l, now),
    ...(l.signalContacts?.length && l.signalSide === "winner" && l.signalEntity ? { signal: { entity: l.signalEntity, full: l.signalEntity, people: l.signalContacts, side: "winner" as const } }
      : l.signalContacts?.length && l.events[0]?.entityName ? { signal: { entity: l.events[0].entityName, full: l.signalEntity ?? l.events[0].entityName, people: l.signalContacts } } : {}),
    ...(l.events[0]?.gov ? { gov: true, role: l.events[0].need?.role ?? "direct" } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ award notices

/** A business that was sent a tender: its name, when, and how it was to win it (older deliveries carry no role). */
export interface AwardSent { name: string; at: Date; role: "direct" | "via_winner" | null }

/** The award of a tender you were sent, as one message (pure; exported for tests): who won it, the businesses that got
 *  it and what it means for each (sell to the winner now / bidding is over), and who to reach at the winner. */
export function awardMessage(a: PendingAward, sent: AwardSent[], people: SignalPerson[], now: Date): TgMessage {
  const { headline } = splitSource(a.headline), w = a.winner;
  const first = sent.reduce((m, x) => (x.at < m ? x.at : m), sent[0]?.at ?? now);
  return { text: [
    "🏆 <b>AWARDED</b>",
    `<b>${tgEsc(headline)}</b>`,
    `Won by <b>${tgEsc(winnersText({ name: w.winner, others: w.others }))}</b> · ${[w.outlet ?? hostOf(w.url), w.date].filter(Boolean).map((x) => tgEsc(String(x))).join(" · ")} · ${tgLink(w.url, "source")}`,
    `<i>“${tgEsc(w.quote)}”</i>`,
    "",
    `📨 <b>You were sent this tender</b> (first on ${tgEsc(isoDay(first))}) for:`,
    ...sent.map((x) => `• ${tgEsc(x.name)}${x.role === "via_winner" ? " · <b>sell to the winner now</b>" : x.role === "direct" ? " · <i>bidding is over</i>" : ""}`),
    "",
    `👥 <b>Who to reach at ${tgEsc(w.winner)}</b>`,
    ...(people.length ? people.map((p) => personTg(p, p.email ?? null)) : ["<i>Nobody named yet: their procurement or projects head is the person to find.</i>"]),
  ].join("\n").replace(/\n{3,}/g, "\n\n").trim() };
}

/** Award notices for tenders that were sent to businesses (marked sent only on a real run; an award nobody got is just
 *  marked: today's leads already carry the winner). */
async function awardNotices(pack: Pack, now: Date, real: boolean): Promise<{ msgs: TgMessage[]; mark: () => Promise<void> }> {
  const pending = await pendingAwards().catch(() => [] as PendingAward[]);
  const msgs: TgMessage[] = [], done: string[] = [];
  for (const a of pending) {
    const rows = await getDb().execute(sql`select coalesce(acc.name, acc.domain) as name, d.delivered_at as at, case when d.context->'events'->0->>'url' = ${a.url} then d.context->>'role' end as role
      from deliveries d join accounts acc on acc.id = d.account_id
      where d.kind = 'opportunity' and (d.context->'events'->0->>'url' = ${a.url} or jsonb_exists(coalesce(d.context->'topEvents', '[]'::jsonb), ${a.url}))`);
    const sent = (rows.rows as { name: string; at: string | Date; role: string | null }[]).map((r): AwardSent => ({ name: r.name, at: new Date(r.at), role: r.role === "via_winner" || r.role === "direct" ? r.role : null }));
    done.push(a.url);
    if (!sent.length) continue;
    const k = entityKey(a.winner.winner);
    const found = k.length >= 3 ? (await peopleAt(new Map([[k, { name: a.winner.winner, full: a.winner.winner, topic: null, words: [] }]]), pack, { now, usageKey: "exa_customer_contacts", perRun: capOf("CUSTOMER_CONTACTS_PER_RUN"), owners: false }).catch(() => null))?.found : undefined;
    msgs.push(awardMessage(a, [...new Map(sent.map((x) => [x.name, x])).values()], found?.get(k) ?? [], now));
  }
  return { msgs, mark: async () => { if (real) for (const u of done) await markAwardNotified(u, now); } };
}

export interface OppDigestResult extends Partial<OppRunStats> { status: "sent" | "dry" | "skipped" | "empty"; reason?: string; telegram?: number; sheetRows?: number; leads: number; shown?: OppLead[]; awardsSent?: number;
  tenderMail?: { mails: number; tenders: number } | { skipped: string };
  consents?: { minutes: number; rows: number; events: number; failed: number } | { skipped: string };
  feeds?: { alerts: { mails: number; items: number } | { skipped: string }; fda: { listed: number; opened: number; kept: number } | { skipped: string }; importAlerts: { alerts: number; firms: number; kept: number } | { skipped: string }; kspcb: { minutes: number; rows: number; events: number; failed: number } | { skipped: string }; tgpcb: { cfe: number; cfo: number } | { skipped: string }; cppp: { listed: number; kept: number } | { skipped: string } } }

/** One feed's run, recorded in source_runs (pipeline/src/source-runs.ts): items it stored, its skip reason, or the error;
 *  null when it threw, as before. */
const feedRun = <T extends { status: "ok" | "skipped"; reason?: string }>(source: string, fn: () => Promise<T>, items: (r: T) => number, now: Date): Promise<T | null> =>
  tracked<T | null>(source, fn, null, { now, items: (r) => (r ? items(r) : 0), skipped: (r) => (r?.status === "skipped" ? r.reason ?? "skipped" : null) });

export async function runOpportunityDigest(opts: { pack: Pack; dryRun?: boolean; test?: boolean; skipCollect?: boolean; only?: "roster" | "events" | "match"; force?: boolean; again?: boolean }): Promise<OppDigestResult> {
  const { pack } = opts;
  if (!pack.opportunities.enabled) return { status: "skipped", reason: "opportunities.enabled is false", leads: 0 };
  const db = getDb(), now = new Date(), day = istDay(now), key = `opps:${day}`;
  const real = !opts.dryRun && !opts.test;
  if (real) {
    const [prior] = await db.select({ status: runs.status }).from(runs).where(eq(runs.idempotencyKey, key)).limit(1);
    if (prior?.status === "ok" && !opts.again) return { status: "skipped", reason: `already sent today (${key})`, leads: 0 };
  }
  // tender alerts in your mailbox first: their tenders are today's signals too (facts, written on dry runs as well)
  const tenderMail = !opts.skipCollect && (!opts.only || opts.only === "events") ? await feedRun("tender_mail", () => runTenderMail(pack, { now }), (r) => r.tenders, now) : null;
  // and the pollution board's newly posted consent minutes (pipeline/consent-minutes.ts): each plant consent is a signal
  const consentRun = !opts.skipCollect && (!opts.only || opts.only === "events") ? await feedRun("mpcb_consents", () => runConsentMinutes(pack, { now }), (r) => r.events, now) : null;
  // and the free feeds (pipeline/feeds.ts): your alert emails, USFDA warning letters, CPPP tenders on GeM
  const collecting = !opts.skipCollect && (!opts.only || opts.only === "events");
  const feedRuns = collecting ? {
    alerts: await feedRun("alert_mail", () => runAlertMail(pack, { now }), (r) => r.items, now), fda: await feedRun("fda_letters", () => runFdaLetters(pack, { now }), (r) => r.kept, now),
    importAlerts: await feedRun("import_alerts", () => runImportAlerts(pack, { now }), (r) => r.kept, now), kspcb: await feedRun("kspcb", () => runKspcb(pack, { now }), (r) => r.events, now),
    tgpcb: await feedRun("tgpcb", () => runTgpcb(pack, { now }), (r) => r.cfe.events + r.cfo.events, now), cppp: await feedRun("cppp", () => runCpppTenders(pack, { now }), (r) => r.kept, now),
  } : null;
  const feeds = feedRuns ? {
    alerts: feedRuns.alerts?.status === "ok" ? { mails: feedRuns.alerts.mails, items: feedRuns.alerts.items } : { skipped: feedRuns.alerts?.reason ?? "failed" },
    fda: feedRuns.fda?.status === "ok" ? { listed: feedRuns.fda.listed, opened: feedRuns.fda.opened, kept: feedRuns.fda.kept } : { skipped: feedRuns.fda?.reason ?? "failed" },
    importAlerts: feedRuns.importAlerts?.status === "ok" ? { alerts: feedRuns.importAlerts.alerts, firms: feedRuns.importAlerts.firms, kept: feedRuns.importAlerts.kept } : { skipped: feedRuns.importAlerts?.reason ?? "failed" },
    tgpcb: feedRuns.tgpcb?.status === "ok" ? { cfe: feedRuns.tgpcb.cfe.events, cfo: feedRuns.tgpcb.cfo.events } : { skipped: feedRuns.tgpcb?.reason ?? "failed" },
    kspcb: feedRuns.kspcb?.status === "ok" ? { minutes: feedRuns.kspcb.minutes, rows: feedRuns.kspcb.rows, events: feedRuns.kspcb.events, failed: feedRuns.kspcb.failed } : { skipped: feedRuns.kspcb?.reason ?? "failed" },
    cppp: feedRuns.cppp?.status === "ok" ? { listed: feedRuns.cppp.listed, kept: feedRuns.cppp.kept } : { skipped: feedRuns.cppp?.reason ?? "failed" },
  } : undefined;
  const consents = consentRun ? (consentRun.status === "ok" ? { minutes: consentRun.minutes, rows: consentRun.rows, events: consentRun.events, failed: consentRun.failed } : { skipped: consentRun.reason ?? "" }) : undefined;
  // (the collection hands back the pack with today's trades in it; never spread into the counts: CI logs are public)
  const { pack: withT, ...collected } = opts.skipCollect ? { pack: withTrades(withCodeFeeds(pack), await activeTrades(pack, now)) } : await collectOpportunities(pack, { now, only: opts.only, force: opts.force });
  if (opts.only) return { status: "dry", ...collected, leads: 0, ...(tenderMail?.status === "ok" ? { tenderMail: { mails: tenderMail.mails, tenders: tenderMail.tenders } } : {}), ...(consents ? { consents } : {}), ...(feeds ? { feeds } : {}) };
  const ranked = await rankOpportunityLeads(withT, { now, write: !opts.dryRun });
  const base = { ...collected, ...ranked.stats, leads: ranked.leads.length, ...(tenderMail ? { tenderMail: tenderMail.status === "ok" ? { mails: tenderMail.mails, tenders: tenderMail.tenders } : { skipped: tenderMail.reason ?? "" } } : {}), ...(consents ? { consents } : {}), ...(feeds ? { feeds } : {}) };
  if (opts.dryRun) return { status: "dry", ...base, shown: ranked.leads };
  // source health: a source failing 3 runs in a row, or bringing nothing for 7, gets one line (ids and counts only),
  // sent whether or not today has leads: a broken source matters most on a quiet day
  const alarms = real ? sourceAlarms(sourceHealth(await recentRuns(30, now).catch(() => []))) : [];
  if (alarms.length && pack.delivery.channels.includes("telegram") && telegramConfigured()) {
    await sendTelegram([{ text: `⚠️ <b>Source health</b> (${alarms.length})\n${alarms.slice(0, 12).map((x) => `• ${tgEsc(x)}`).join("\n")}${alarms.length > 12 ? `\n… and ${alarms.length - 12} more (pnpm sources)` : ""}` }]).catch(() => 0);
  }
  // tenders you were sent that have since been awarded: the winner is the customer now
  const awards = pack.delivery.channels.includes("telegram") && telegramConfigured() ? await awardNotices(pack, now, real).catch(() => null) : null;
  if (!ranked.leads.length) {
    // every lead held by the check before sending: say so (a stage broke), never stay silent
    if (ranked.qa?.held.length && pack.delivery.channels.includes("telegram") && telegramConfigured())
      await sendTelegram([{ text: `⚠️ <b>No leads sent today</b>\n✔️ ${tgEsc(readyLine(0, ranked.qa.held, ranked.qa.warnings))}\n<i>pnpm leads:why &lt;domain&gt; shows each one.</i>` }]).catch(() => 0);
    if (awards?.msgs.length) { await sendTelegram(awards.msgs); await awards.mark(); }
    if (real) await db.insert(runs).values({ task: "opps", idempotencyKey: key, status: "ok", yieldCount: 0, finishedAt: now }).onConflictDoNothing();
    return { status: "empty", ...base, awardsSent: awards?.msgs.length ?? 0 };
  }
  const ids = assignDeliveryIds(ranked.leads.map((l) => l.account.id));
  const url = process.env.TELL_LABEL_URL, secret = process.env.LABEL_SECRET;
  let sheetRows = 0;
  if (real) {
    const rows = ranked.leads.map((l) => {
      const id = ids.get(l.account.id)!;
      const links = url && secret ? { enrich: enrichLink(url, secret, id), draft: draftLink(url, secret, id), enrichSignal: enrichSignalLink(url, secret, id) } : {};
      return { id, accountId: l.account.id, deliveredAt: now, kind: "opportunity", configVersion: `opps:${pack.meta.name}`, sheetRow: oppSheetRow(l, day, now, links), context: oppContext(l, now) };
    });
    // one lead per account per IST day (unique index deliveries_opp_day_uq): a retry skips what an earlier attempt wrote
    const written = new Set((await db.insert(deliveries).values(rows).onConflictDoNothing().returning({ id: deliveries.id })).map((r) => r.id));
    const skipped = rows.filter((r) => !written.has(r.id)).map((r) => r.accountId);
    if (skipped.length) {
      // the earlier attempt's delivery ids go to Telegram, so its buttons and stored texts match the rows
      const dayStart = new Date(`${day}T00:00:00+05:30`);
      const prior = await db.select({ id: deliveries.id, accountId: deliveries.accountId }).from(deliveries)
        .where(and(eq(deliveries.kind, "opportunity"), inArray(deliveries.accountId, skipped), sql`${deliveries.deliveredAt} >= ${dayStart}`));
      for (const p of prior) if (p.accountId) ids.set(p.accountId, p.id);
    }
    try { sheetRows = await appendPendingLeads(pack); } catch { /* the nightly sheet:sync retries */ }
  }
  let telegram = 0;
  if (pack.delivery.channels.includes("telegram") && telegramConfigured()) {
    const head: TgMessage = { text: `${opts.test ? "[TEST] " : ""}<b>${ranked.leads.length} opportunit${ranked.leads.length === 1 ? "y lead" : "y leads"} for ${tgEsc(day)}</b>\n<i>Each signal, then the businesses that can act on it. Tap Create draft to write the email.</i>${ranked.qa && (ranked.qa.held.length || Object.keys(ranked.qa.warnings).length) ? `\n✔️ ${tgEsc(readyLine(ranked.qa.ready, ranked.qa.held, ranked.qa.warnings))}` : ""}` };
    // one message per signal, then each business that can act on it (federal recompetes: one message each, as before)
    const msgs: TgMessage[] = [head];
    const groups = bySignal(ranked.leads);
    let earlier = new Map<string, EarlierSend>();
    try { earlier = await earlierSends(groups.map((g) => g[0]!.events[0]?.url).filter((u): u is string => !!u), new Date(`${day}T00:00:00+05:30`)); } catch { /* the note is optional */ }
    for (const g of groups) {
      const grouped = g[0]!.opportunity.kind !== "usaspending_expiring";
      if (grouped) msgs.push(signalMessage(g, now, earlier.get(g[0]!.events[0]?.url ?? "")));
      for (const l of g) msgs.push(oppMessage(l, real ? ids.get(l.account.id)! : null, now, !!opts.test, grouped));
    }
    // award notices go after today's leads
    if (awards?.msgs.length) msgs.push(...awards.msgs);
    telegram = await sendTelegram(msgs);
    await awards?.mark();
  }
  if (real) await db.insert(runs).values({ task: "opps", idempotencyKey: key, status: "ok", yieldCount: ranked.leads.length, finishedAt: new Date() })
    .onConflictDoUpdate({ target: runs.idempotencyKey, set: { status: "ok", yieldCount: ranked.leads.length, finishedAt: new Date() } });
  return { status: "sent", ...base, telegram, sheetRows, awardsSent: awards?.msgs.length ?? 0 };
}

// ------------------------------------------------------------------------------------------------ drafts on click

/** The writer for on-click drafts: Sonnet while its daily cap lasts (usage_daily "sonnet"), then Haiku with thinking. */
async function draftWriter(): Promise<{ llm: LlmClient & { spent: number }; service: UsageKey | null; cap: number } | null> {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const usage = neonUsage();
  const sCap = capOf("WRITER_DAILY_CAP_USD"), hCap = capOf("HAIKU_WRITER_DAILY_CAP_USD");
  const sLeft = sCap - (await usage.spentToday(WRITER_USAGE));
  if (sLeft > 0.01) return { llm: new WriterClient({ capUsd: sLeft, effort: writerEffort() }), service: WRITER_USAGE, cap: sCap };
  const hLeft = hCap - (await usage.spentToday("haiku_writer"));
  return hLeft > 0.002 ? { llm: new HaikuClient({ capUsd: hLeft }), service: "haiku_writer", cap: hCap } : null;
}

/**
 * The draft as an email to you (pure; exported for tests): who it's for (name, role, the verified address when there
 * is one, else the people you could try), the draft itself ready to copy, then the signal behind it.
 * `d` null = no draft passed the checks: the mail says so and gives the facts.
 */
export function draftMail(ctx: OppContext, d: { subject: string } | null, text: string, row: OppRow): { subject: string; text: string; html: string } {
  const verified = row.Verified === "yes" && row.Email ? row.Email : null;
  const who = ctx.contact ? `${ctx.contact.name}${ctx.contact.role ? `, ${ctx.contact.role}` : ""} at ${ctx.company}` : ctx.company;
  const others = (ctx.others ?? []).map((o) => `${o.name}${o.role ? `, ${o.role}` : ""}${o.linkedin ? ` (${o.linkedin})` : ""}`);
  const head = [`For: ${who}`, verified ? `Send to: ${verified} (verified)` : "Send to: no verified email yet (tap Find emails on the lead)", ...(ctx.contact?.linkedin ? [`LinkedIn: ${ctx.contact.linkedin}`] : []),
    ...(others.length ? ["Also at the company:", ...others.map((o) => `- ${o}`)] : [])];
  const signal = ctx.events[0] ? [`Signal: ${ctx.events[0].quote}`, ctx.events[0].url] : [];
  const body = d ? text : "No draft passed the checks for this lead: write this one yourself. The brief below has the facts.";
  const plain = [...head, "", "------------------------------------------------------------", body, "------------------------------------------------------------", "", ...signal, ...(d ? [] : ["", ctx.brief])].join("\n");
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:14px;color:#111827;max-width:640px">
<p style="color:#6b7280;margin:0 0 4px">${head.map(esc).join("<br>")}</p>
<div style="border:1px solid #e5e7eb;border-radius:8px;padding:16px;margin:16px 0;white-space:pre-wrap;font-size:15px">${esc(body)}</div>
<p style="color:#6b7280;font-size:13px">${signal.map(esc).join("<br>")}</p>${d ? "" : `<pre style="white-space:pre-wrap;font-size:13px">${esc(ctx.brief)}</pre>`}</div>`;
  return { subject: d ? `Draft · ${ctx.company}: ${d.subject}` : `Draft · ${ctx.company}: write this one yourself`, text: plain, html };
}

/** The finished email as it goes in the Sheet and Telegram: subject, code-written greeting, body, signature (pure). */
export function draftText(ctx: Pick<OppContext, "contact">, d: { subject: string; body: string }, pack: Pick<Pack, "copy" | "delivery">): string {
  const c: Contact | null = ctx.contact ? { person: { name: ctx.contact.name, role: ctx.contact.role, source: "context" }, persona: ctx.contact.persona, note: "" } : null;
  const sig = pack.delivery.email.signature.trim();
  return [`Subject: ${d.subject}`, "", greeting(pack.copy.greeting, c), "", d.body.trim(), ...(sig ? ["", sig] : [])].join("\n");
}

/**
 * Create-draft clicks (Telegram button / Sheet link, queued by the Worker): each delivery gets one checked draft,
 * written into the Sheet's "Email draft" cell, sent to Telegram, and stored for the Draft button. A request is acked
 * once answered (a writer outage leaves it queued). Counts only.
 */
export async function runDraftRequests(pack: Pack, opts: { writer?: LlmClient; sender?: Sender | null } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; requests: number; written: number; failed: number; cached: number; mailed?: number }> {
  const out: { status: "ok"; requests: number; written: number; failed: number; cached: number; mailed?: number } = { status: "ok" as const, requests: 0, written: 0, failed: 0, cached: 0 };
  // drafts go to your own inbox (delivery.digest.to, sent from delivery.digest.from); Telegram only when mail isn't set up
  const to = pack.delivery.digest.to, from = pack.delivery.digest.from;
  const sender = opts.sender === undefined ? (to && from && process.env.GMAIL_REFRESH_TOKEN ? gmailSender : null) : opts.sender;
  const mails: { subject: string; text: string; html: string }[] = [];
  const base = process.env.TELL_LABEL_URL, secret = process.env.LABEL_SECRET;
  if (!base || !secret) return { ...out, status: "skipped", reason: "TELL_LABEL_URL / LABEL_SECRET not set" };
  const reqs = await fetchDraftRequests(base, secret);
  out.requests = reqs.length;
  if (!reqs.length) return out;
  const db = getDb();
  const rows = await db.select({ id: deliveries.id, row: deliveries.sheetRow, context: deliveries.context }).from(deliveries).where(inArray(deliveries.id, reqs.map((r) => r.d)));
  const w = opts.writer ? { llm: opts.writer as LlmClient & { spent: number }, service: null, cap: 0 } : await draftWriter();
  const cells = new Map<string, string>(), done: string[] = [], tg: TgMessage[] = [];
  for (const req of reqs) {
    const r = rows.find((x) => x.id === req.d);
    const ctx = r?.context as OppContext | null | undefined;
    if (!ctx || ctx.kind !== "opportunity") { done.push(req.d); continue; } // not an opportunity lead: nothing to write
    let d = ctx.draft ?? null;
    if (d) out.cached++;
    else {
      if (!w) break; // no writer budget today: requests stay queued for tomorrow
      const input: OppDraftInput = { company: ctx.company, description: ctx.description, contactRole: ctx.contact?.role ?? ctx.contact?.persona ?? null, opportunity: ctx.opportunity, angle: ctx.angle, events: ctx.events, record: ctx.record, contract: (ctx.kindOf ?? "usaspending_expiring") === "usaspending_expiring" };
      const before = w.llm.spent ?? 0;
      try {
        const res = await writeOpportunityDraft(w.llm, pack, input);
        if (w.service) await neonUsage().addSpend(w.service, (w.llm.spent ?? 0) - before, w.cap);
        d = res.draft ? { ...res.draft, at: new Date().toISOString() } : null;
        if (!d) {
          out.failed++; cells.set(req.d, "no draft passed the checks (write this one yourself)");
          if (sender) mails.push(draftMail(ctx, null, "", ((r!.row ?? {}) as OppRow)));
          else tg.push({ text: `✍️ No draft passed the checks for <b>${tgEsc(ctx.company)}</b>: write this one yourself (the brief has the facts).` });
          done.push(req.d); continue;
        }
      } catch { if (w.service) await neonUsage().addSpend(w.service, (w.llm.spent ?? 0) - before, w.cap).catch(() => {}); break; }
      await db.update(deliveries).set({ context: { ...ctx, draft: d } }).where(eq(deliveries.id, req.d));
      out.written++;
    }
    const text = draftText(ctx, d, pack);
    cells.set(req.d, text);
    await db.update(deliveries).set({ sheetRow: { ...((r!.row ?? {}) as OppRow), "Email draft": text } }).where(eq(deliveries.id, req.d));
    if (sender) mails.push(draftMail(ctx, d, text, ((r!.row ?? {}) as OppRow)));
    else tg.push({ text: `✍️ <b>Draft for ${tgEsc(ctx.company)}</b>${ctx.contact ? ` (to ${tgEsc(firstName(ctx.contact.name))})` : ""}\n\n${tgEsc(text)}` });
    done.push(req.d);
  }
  const sheetId = pack.delivery.sheet.spreadsheet_id;
  if (sheetId && cells.size) { try { await ensureLeadHeaders(sheetId, "Opportunities"); await fillColumnById(sheetId, "Email draft", cells, true, "Opportunities"); } catch { /* the stored row keeps it */ } }
  for (const m of mails) {
    try { await sender!.send({ from: from!, fromName: pack.delivery.digest.from_name, to: to!, ...m }); out.mailed = (out.mailed ?? 0) + 1; }
    catch { tg.push({ text: m.text.slice(0, 3500) }); } // mail failed: the draft still reaches you
  }
  if (tg.length && telegramConfigured()) await sendTelegram(tg).catch(() => 0);
  await ackDraftRequests(base, secret, done);
  return out;
}
