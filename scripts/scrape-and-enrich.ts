#!/usr/bin/env npx tsx
/**
 * LinkedIn Contract Scraper + Enricher (merged)
 *
 * For each search term in LinkedInScrapeList:
 *   1. Fetches 2 pages of LinkedIn contract search results (UK, last 24h)
 *   2. Filters out jobs already in LinkedinScrapeResults
 *   3. For each new job: fetches full detail page, parses HTML, fires a single
 *      OpenAI call (overlapping with the jitter delay), saves to LinkedinScrapeResults
 *
 * Required env vars:
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *   OPENAI_API_KEY
 *
 * Optional:
 *   MIN_DELAY_MS   (default 1500) — min ms between LinkedIn detail fetches
 *   MAX_DELAY_MS   (default 3000) — max ms between LinkedIn detail fetches
 *   DRY_RUN        (default false) — parse + enrich but skip Supabase writes
 */

import { createClient } from "@supabase/supabase-js";
import OpenAI from "openai";
import { Resend } from "resend";

// ── Config ────────────────────────────────────────────────────────────────────

const SUPABASE_URL = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.VITE_SUPABASE_ANON_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const MIN_DELAY = Number(process.env.MIN_DELAY_MS ?? 1500);
const MAX_DELAY = Number(process.env.MAX_DELAY_MS ?? 3000);
const DRY_RUN = process.env.DRY_RUN === "true";
const LIMIT = process.env.LIMIT ? Number(process.env.LIMIT) : undefined;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}
if (!OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY");
  process.exit(1);
}
if (!RESEND_API_KEY) {
  console.warn("No RESEND_API_KEY set — contract alert emails will be skipped");
}

const SEARCH_CONFIG = {
  jobType: "C",            // Contract only
  location: "United Kingdom",
  postedWithin: "r10800",  // Last 3 hours — matches the 2hr run frequency with a 1hr safety buffer
  pagesPerTerm: 2,         // 2 pages = up to 20 results per search term
};

const DELAY_BETWEEN_TERMS_MS = 3000;

// Stop cleanly before the workflow timeout so the run still finishes and sends digests
const STARTED_AT = Date.now();
const MAX_RUN_MS = Number(process.env.MAX_RUN_MINUTES ?? 150) * 60_000;
const elapsedMs = () => Date.now() - STARTED_AT;
const redactEmails = (s: string) => s.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]");

// ── Clients ───────────────────────────────────────────────────────────────────

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const openai = new OpenAI({ apiKey: OPENAI_API_KEY, maxRetries: 6 });
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

// ── Types ─────────────────────────────────────────────────────────────────────

interface AlertRow {
  id: number;
  user_id: string;
  keywords: string;
  match_count: number;
}

interface JobCard {
  postingDate: string;   // UK local date (YYYY-MM-DD)
  jobTitle: string;
  url: string;
  company: string;
  location: string;
  jobId: string;
  detailUrl: string;
}

interface JobDetail extends JobCard {
  companyUrl: string;
  posterName: string;
  postedText: string;
  salaryRaw: string;
  description: string;
  descriptionHtml: string;
  seniorityLevel: string;
  employmentType: string;
  jobFunction: string;
  industries: string[];
}

interface Enrichment {
  summary: string;
  ir35Status: string;
  workingType: string;
  payRate: string | null;
  contractDuration: string | null;
  isContract: boolean;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) =>
  min + Math.floor(Math.random() * (max - min));

const ukDateToday = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });

// Normalise a string for duplicate-signature comparison:
// lowercase, collapse whitespace, strip punctuation so minor variations don't
// prevent a match (e.g. "Data Scientist (Masters)" vs "Data Scientist (Masters) ")
function normaliseKey(s: string): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, " ").replace(/\s+/g, " ").trim();
}

// Build a dedup signature: title + company only, no date.
// Date was removed because companies like Turing post the same job with new
// LinkedIn IDs every day — including the date meant each day's re-post looked
// unique and slipped through, filling the digest with week-old duplicates.
function jobSignature(title: string, company: string): string {
  return `${normaliseKey(title)}|${normaliseKey(company)}`;
}

function cleanHtml(s: string | undefined): string {
  return (s ?? "")
    .replace(/<[^>]+>/g, "")
    // Named HTML entities
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&ndash;/g, "–")
    .replace(/&mdash;/g, "—")
    .replace(/&rsquo;/g, "'")
    .replace(/&lsquo;/g, "'")
    .replace(/&rdquo;/g, '"')
    .replace(/&ldquo;/g, '"')
    // Numeric decimal entities (e.g. &#8212; → —)
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    // Numeric hex entities (e.g. &#x2014; → —)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    // Fix common UTF-8 mojibake (em dash, smart quotes, bullet, £)
    .replace(/â€"/g, "—")
    .replace(/â€™/g, "'")
    .replace(/â€œ/g, '"')
    .replace(/â€/g, '"')
    .replace(/â€¢/g, "•")
    .replace(/Â£/g, "£")
    .replace(/\s+/g, " ")
    .trim();
}

// Shared pacing for all LinkedIn requests: slow down when rate limited, recover gradually
const MAX_PACE_MS = 20_000;
const BLOCKED_LIMIT = 10;
let paceMs = 0;
let blockedInARow = 0;

async function fetchPage(url: string, attempt = 1): Promise<string> {
  if (blockedInARow >= BLOCKED_LIMIT) throw new Error("LinkedIn is blocking this run");
  await sleep(paceMs);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
        "Accept-Language": "en-GB,en;q=0.9",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        Referer: "https://www.linkedin.com/jobs/search/",
      },
    });
  } catch (err) {
    if (attempt >= 3) throw err;
    await sleep(2000 * attempt);
    return fetchPage(url, attempt + 1);
  }

  if (res.status === 429 || res.status === 999) {
    paceMs = Math.min(paceMs * 2 || 2000, MAX_PACE_MS);
    if (attempt >= 3) {
      blockedInARow++;
      throw new Error("Rate limit: max retries reached");
    }
    const retryAfter = Number(res.headers.get("Retry-After")) * 1000;
    const waitMs = Math.min(retryAfter || 30_000 * attempt, 120_000);
    console.warn(`  LinkedIn rate limited — waiting ${waitMs / 1000}s, then pacing ${paceMs / 1000}s`);
    await sleep(waitMs);
    return fetchPage(url, attempt + 1);
  }

  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  blockedInARow = 0;
  paceMs = paceMs > 500 ? Math.round(paceMs * 0.9) : 0;
  return res.text();
}

// ── Phase 1: Search ───────────────────────────────────────────────────────────

function buildSearchUrls(searchTerm: string): string[] {
  const base =
    "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search";
  const kw = encodeURIComponent(searchTerm);
  const loc = encodeURIComponent(SEARCH_CONFIG.location);
  const filters = `&f_JT=${SEARCH_CONFIG.jobType}&f_TPR=${SEARCH_CONFIG.postedWithin}`;
  const today = ukDateToday();

  return Array.from({ length: SEARCH_CONFIG.pagesPerTerm }, (_, i) =>
    `${base}?keywords=${kw}&location=${loc}&start=${i * 10}&count=10${filters}`
  );
}

function parseSearchResults(html: string): JobCard[] {
  const today = ukDateToday();
  const out: JobCard[] = [];

  for (const [, card] of html.matchAll(/<li>([\s\S]*?)<\/li>/g)) {
    if (!card.includes("jobPosting")) continue;

    const idM = card.match(/jobPosting:(\d+)/);
    const urlM = card.match(
      /href="(https:\/\/[a-z]+\.linkedin\.com\/jobs\/view\/[^?"]+)/
    );
    const titleM = card.match(/base-search-card__title[^>]*>([\s\S]*?)<\/h3>/);
    const coM = card.match(/base-search-card__subtitle[\s\S]*?>([\s\S]*?)<\/a>/);
    const locM = card.match(/job-search-card__location[^>]*>([\s\S]*?)<\/span>/);

    if (!idM || !urlM) continue;

    out.push({
      postingDate: today,
      jobTitle: titleM ? cleanHtml(titleM[1]) : "",
      url: urlM[1],
      company: coM ? cleanHtml(coM[1]) : "",
      location: locM ? cleanHtml(locM[1]) : "",
      jobId: idM[1],
      detailUrl: `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${idM[1]}`,
    });
  }

  const seen = new Set<string>();
  return out.filter((j) => {
    if (seen.has(j.jobId)) return false;
    seen.add(j.jobId);
    return true;
  });
}

// ── Phase 2: Detail parsing ───────────────────────────────────────────────────

function parseJobDetail(html: string, card: JobCard): JobDetail {
  const m = (pattern: RegExp) => cleanHtml((html.match(pattern) ?? [])[1]);

  const descHtml =
    (html.match(/description__text--rich([\s\S]*?)<\/section>/) ?? [])[1] ?? "";

  const crit = (label: string) =>
    cleanHtml(
      (html.match(
        new RegExp(
          `${label}[\\s\\S]*?description__job-criteria-text[^>]*>([\\s\\S]*?)<\\/span>`
        )
      ) ?? [])[1]
    );

  // Poster name — LinkedIn's "Meet the hiring team" section
  const posterName =
    m(/message-the-recruiter[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/) ||
    m(/hirer-card__hirer-information[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/) ||
    "";

  const industriesRaw = crit("Industries");

  return {
    ...card,
    companyUrl:
      (html.match(/topcard__org-name-link[^>]*href="([^"]+)"/) ?? [])[1] ?? "",
    posterName,
    postedText: m(/posted-time-ago__text[^>]*>([\s\S]*?)<\/span>/),
    salaryRaw: m(/compensation__salary[^>]*>([\s\S]*?)<\/div>/),
    description: cleanHtml(descHtml),
    descriptionHtml: descHtml,
    seniorityLevel: crit("Seniority level"),
    employmentType: crit("Employment type"),
    jobFunction: crit("Job function"),
    industries: industriesRaw ? industriesRaw.split(",").map((s) => s.trim()) : [],
    // Override with parsed title/company/location if available
    jobTitle: m(/top-card-layout__title[^>]*>([\s\S]*?)<\/h2>/) || card.jobTitle,
    company:
      m(/topcard__org-name-link[^>]*>([\s\S]*?)<\/a>/) || card.company,
    location:
      m(/topcard__flavor--bullet[^>]*>([\s\S]*?)<\/span>/) || card.location,
  };
}

// ── Phase 3: Contract pre-screen + AI enrichment ─────────────────────────────

// Free instant check — catches obviously permanent LinkedIn employment types
// before spending any API credits at all.
// LinkedIn employment type values: full-time, part-time, contract, temporary,
// internship, volunteer, other. We block the clearly non-contract ones.
const PERMANENT_EMPLOYMENT_TYPES = new Set([
  "full-time", "part-time", "internship", "volunteer", "apprenticeship",
]);

/**
 * Cheap GPT pre-screen: confirms this is a genuine UK contracting role before
 * spending credits on the full enrichment.
 *
 * A genuine UK contracting role means: day rate / hourly pay, fixed duration
 * in months, IR35-relevant, Ltd/umbrella payment — NOT annual salary + benefits.
 *
 * Returns true  → proceed to full enrichment
 * Returns false → skip this job entirely
 */
const FTC_TITLE_PATTERNS = [
  /\bftc\b/i, /fixed[- ]term/i, /fixed term/i,
];
const NON_IT_TITLE_PATTERNS = [
  /\bcounsel\b/i, /\bsolicitor\b/i, /\blegal\b/i,
  /\baccountant\b/i, /\bfinance (business partner|manager|director)\b/i,
  /\bhr (manager|advisor|business partner)\b/i,
  /\btalent (development|acquisition)\b/i,
  /\brecruitment\b/i,
  /\bmarketing\b/i, /\bcontent (writer|creator)\b/i,
  /\binternal\b/i,
];

async function preScreenIsContract(job: JobDetail): Promise<boolean> {
  // Free instant checks — obvious permanent LinkedIn types
  if (PERMANENT_EMPLOYMENT_TYPES.has(job.employmentType.toLowerCase().trim())) {
    return false;
  }

  // Cheap title-level rejection before spending any GPT credits
  const title = job.jobTitle.toLowerCase();
  if (FTC_TITLE_PATTERNS.some(p => p.test(title))) return false;
  if (NON_IT_TITLE_PATTERNS.some(p => p.test(title))) return false;

  // Use the full description — contract signals (day rate, IR35, duration, Ltd/umbrella)
  // often appear later in the posting after the intro, so truncating causes misses.
  const fullText = `${job.description}\n\nSalary info: ${job.salaryRaw || "not provided"}`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    response_format: { type: "json_object" },
    messages: [{
      role: "user",
      content: `You are screening UK job postings for an IT contracting platform. You must decide TWO things:

1. IS IT A GENUINE CONTRACTING ROLE? (day-rate / freelance, NOT employee)
A genuine UK contracting role has ONE OR MORE of these signals:
✓ Day rate or hourly rate pay (e.g. £400/day, £75/hr, $80/hr) — NOT annual salary
✓ Fixed contract duration in weeks or months (3m, 6m, 12m, etc.)
✓ IR35 status mentioned (inside IR35 / outside IR35)
✓ Ltd company or umbrella company payment route
✓ Explicitly says "contract", "interim", "freelance", "contractor", "day rate"

Return isContract=false if ANY of these apply:
✗ Annual salary or salary range (e.g. "£40,000–£50,000 pa", "salary up to £X")
✗ Permanent employment benefits listed (pension, holiday allowance, private healthcare, equity/shares, sick pay)
✗ Fixed-term employment contract (FTC) — an employee role with an end date, paid as PAYE employee
✗ Title contains "FTC", "Fixed Term", or "Fixed-Term"
✗ Graduate scheme, apprenticeship, work placement, internship, training course
✗ "Permanent", "perm", "FTE", "staff", "employee" role
✗ INTERNAL posting (for existing employees only)
✗ No contracting signals at all and LinkedIn type is "temporary" or "other"

2. IS IT AN IT / TECHNOLOGY ROLE?
IT/tech roles include: software engineering, data engineering/science/analytics, cloud, DevOps/SRE,
cybersecurity, networking, ERP/CRM (SAP, Salesforce, Dynamics), BI/analytics, QA/testing,
IT architecture, infrastructure, AI/ML engineering, technical PM or BA on IT projects.

Return isITTech=false if the role is primarily:
✗ Legal / compliance / counsel (unless it's specifically legal tech or IT governance)
✗ Finance, accounting, FP&A, management accountant (unless the role is building financial IT systems)
✗ HR, L&D, talent acquisition, recruitment (unless HR tech/systems role)
✗ Sales, account management, marketing, creative
✗ Facilities, construction, logistics, supply chain operations
✗ Language specialist, translator, linguist, voice actor, content writer
✗ Non-technical AI data labeller/annotator for language tasks
✗ Healthcare clinical roles (nurse, clinician, pharmacist) — IT health informatics IS allowed

If genuinely ambiguous lean true, but be strict on obvious non-IT roles.

Job title: ${job.jobTitle}
LinkedIn employment type: ${job.employmentType || "not specified"}
Full description:
${fullText}

Return ONLY valid JSON: {"isContract": true, "isITTech": true}`,
    }],
    temperature: 0,
    max_tokens: 30,
  });

  try {
    const parsed = JSON.parse(response.choices[0]?.message?.content ?? "{}");
    if (parsed.isContract === false) return false;
    if (parsed.isITTech === false) return false;
    return true;
  } catch {
    return true; // on parse error, let it through to full enrichment
  }
}

async function enrichWithOpenAI(job: JobDetail): Promise<Enrichment> {
  // Note: isContract has already been confirmed by preScreenIsContract before
  // this function is called — no need to re-check it here.
  const prompt = `You are analysing a UK contract job posting scraped from LinkedIn.

Return ONLY valid JSON with these exact keys:

{
  "summary": "2-3 sentence summary of the role and key skills required. Do not mention the company name.",
  "ir35Status": "Inside IR35" | "Outside IR35" | "Unknown",
  "workingType": "Remote" | "Hybrid" | "Onsite" | "Unknown",
  "payRate": "a concrete numeric rate only (e.g. '£500/day', '£400-£550 per day', '£75/hr'). Return null if the rate is vague, e.g. 'competitive', 'negotiable', 'dependent on experience', 'get in touch' — anything without an actual number",
  "contractDuration": "extracted contract duration (e.g. 6 months, 12 months, ongoing), or null if not mentioned"
}

Job title: ${job.jobTitle}
Employment type (from LinkedIn): ${job.employmentType || "not specified"}
Job description:
${job.description}

Salary info: ${job.salaryRaw || "not provided"}`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    response_format: { type: "json_object" },
    messages: [{ role: "user", content: prompt }],
    temperature: 0,
  });

  try {
    const parsed = JSON.parse(response.choices[0]?.message?.content ?? "{}");
    return {
      isContract: true, // already confirmed by preScreenIsContract
      summary: parsed.summary ?? "",
      ir35Status: parsed.ir35Status ?? "Unknown",
      workingType: parsed.workingType ?? "Unknown",
      payRate: parsed.payRate ?? null,
      contractDuration: parsed.contractDuration ?? null,
    };
  } catch {
    return {
      isContract: true,
      summary: "",
      ir35Status: "Unknown",
      workingType: "Unknown",
      payRate: null,
      contractDuration: null,
    };
  }
}

// ── Email lookup (free: Clearbit domain + firstname.lastname pattern) ─────────
//
// Strategy: resolve the company domain for free via Clearbit, then construct
// firstname.lastname@domain directly. No verification, no Hunter credits.
// This format covers ~65% of UK business emails. Bounces on misses are
// acceptable — better than paying per lookup for marginal accuracy gain.

// Per-run domain cache — same company can appear across many search terms,
// no need to hit Clearbit more than once for each.
const domainCache = new Map<string, string | null>();

function parseLinkedInSlug(linkedInUrl: string): string {
  const match = linkedInUrl.match(/\/company\/([^/?#]+)/);
  return match ? match[1].toLowerCase() : "";
}

// Normalise a name part for use in an email address:
// lowercase, strip accents, remove all non-alphanumeric characters
function normaliseNameForEmail(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

// Score how well a Clearbit company name matches our input (0–1)
function clearbitNameScore(candidate: string, input: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, " ").trim();
  const words = norm(input).split(/\s+/).filter(Boolean);
  const candNorm = norm(candidate);
  if (!words.length) return 0;
  const hits = words.filter((w) => candNorm.includes(w)).length;
  return hits / words.length;
}

async function resolveCompanyDomain(
  company: string,
  linkedInUrl: string
): Promise<string | null> {
  const cacheKey = normaliseKey(company);
  if (domainCache.has(cacheKey)) return domainCache.get(cacheKey) ?? null;

  let domain: string | null = null;

  // Step 1: Clearbit autocomplete (free, no auth)
  try {
    const res = await fetch(
      `https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(company)}`,
      { headers: { Accept: "application/json" } }
    );
    if (res.ok) {
      const results = await res.json() as Array<{ name: string; domain: string }>;
      let best: { name: string; domain: string } | null = null;
      let bestScore = 0;
      for (const r of results.slice(0, 5)) {
        const score = clearbitNameScore(r.name, company);
        if (score > bestScore) { bestScore = score; best = r; }
      }
      if (best && bestScore > 0.5 && best.domain) {
        console.log(`  Domain (Clearbit): ${best.domain} [score=${bestScore.toFixed(2)}]`);
        domain = best.domain;
      }
    }
  } catch { /* ignore — fall through to slug */ }

  // Step 2: LinkedIn slug fallback (free) — strips hyphens to form the most
  // common domain pattern (e.g. hays-technology → haystechnology.com)
  if (!domain) {
    const slug = parseLinkedInSlug(linkedInUrl);
    if (slug) {
      domain = `${slug.replace(/-/g, "")}.com`;
      console.log(`  Domain (slug): ${domain}`);
    }
  }

  domainCache.set(cacheKey, domain);
  return domain;
}

async function findPosterEmail(
  posterName: string,
  company: string,
  companyLinkedInUrl: string
): Promise<string | null> {
  if (!posterName.trim() || !company.trim()) return null;

  const nameParts = posterName.trim().split(/\s+/);
  if (nameParts.length < 2) return null; // need at least first + last name

  const firstNorm = normaliseNameForEmail(nameParts[0]);
  const lastNorm  = normaliseNameForEmail(nameParts.slice(1).join(" "));
  if (!firstNorm || !lastNorm) return null;

  const domain = await resolveCompanyDomain(company, companyLinkedInUrl);
  if (!domain) {
    console.log(`  Email: no domain resolved for "${company}" — skipping`);
    return null;
  }

  const email = `${firstNorm}.${lastNorm}@${domain}`;
  console.log("  Email: found");
  return email;
}

// ── Alert matching ────────────────────────────────────────────────────────────

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function alertMatchesJob(keyword: string, job: JobDetail): boolean {
  const searchText = `${job.jobTitle} ${job.description}`.toLowerCase();
  const kw = keyword.toLowerCase().trim();
  if (!kw) return false;
  // Word-boundary match for short keywords (≤3 chars, e.g. "C", "JS")
  // to avoid "C" matching "Contract", "Cloud" etc.
  if (kw.length <= 3) {
    return new RegExp(`\\b${escapeRegex(kw)}\\b`, "i").test(searchText);
  }
  return searchText.includes(kw);
}

function badge(label: string, green: boolean): string {
  return green
    ? `<td style="padding-right:6px;padding-bottom:6px;"><span style="display:inline-block;background:#f0fdf4;border:1px solid #bbf7d0;color:#16a34a;font-size:11px;font-weight:600;padding:3px 10px;border-radius:999px;white-space:nowrap;">${label}</span></td>`
    : `<td style="padding-right:6px;padding-bottom:6px;"><span style="display:inline-block;background:#eff6ff;border:1px solid #bfdbfe;color:#2563eb;font-size:11px;font-weight:600;padding:3px 10px;border-radius:999px;white-space:nowrap;">${label}</span></td>`;
}

function buildAlertEmailHtml(
  keyword: string,
  job: JobDetail,
  enrichment: Enrichment,
  contractId: number | null
): string {
  const contractUrl = contractId
    ? `https://itcontracthub.co.uk/contract/${contractId}`
    : job.url;

  const badgeCells = [
    enrichment.ir35Status !== "Unknown" ? badge(enrichment.ir35Status, enrichment.ir35Status === "Outside IR35") : "",
    enrichment.workingType !== "Unknown" ? badge(enrichment.workingType, false) : "",
    enrichment.payRate                   ? badge(enrichment.payRate, true) : "",
    enrichment.contractDuration          ? badge(enrichment.contractDuration, false) : "",
  ].filter(Boolean).join("");

  const badgesHtml = badgeCells
    ? `<table cellpadding="0" cellspacing="0" style="margin-bottom:14px;"><tr>${badgeCells}</tr></table>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1.0"/>
  <title>New contract match: ${keyword}</title>
  <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet"/>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;padding:40px 16px;">
    <tr><td align="center">
      <table width="100%" style="max-width:580px;" cellpadding="0" cellspacing="0">

        <!-- Logo -->
        <tr>
          <td align="center" style="padding-bottom:28px;">
            <span style="font-family:'Space Grotesk',Inter,sans-serif;font-size:22px;font-weight:700;color:#2563eb;letter-spacing:-0.5px;">IT Contract<span style="color:#0f172a;">Hub</span></span>
          </td>
        </tr>

        <!-- Main card -->
        <tr>
          <td style="background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;padding:40px;box-shadow:0 4px 24px -4px rgba(15,23,42,0.08);">

            <!-- Icon -->
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td align="center" style="padding-bottom:20px;">
                <div style="width:52px;height:52px;background:linear-gradient(135deg,#3b82f6,#1d4ed8);border-radius:14px;display:inline-block;line-height:52px;text-align:center;font-size:26px;box-shadow:0 4px 12px -2px rgba(37,99,235,0.35);">🔔</div>
              </td></tr>
            </table>

            <h1 style="margin:0 0 8px;font-family:'Space Grotesk',Inter,sans-serif;font-size:24px;font-weight:700;color:#0f172a;text-align:center;letter-spacing:-0.3px;">New contract match</h1>
            <p style="margin:0 0 28px;font-size:15px;color:#64748b;text-align:center;line-height:1.6;">
              A new contract matching your alert for <strong style="color:#2563eb;font-weight:600;">${keyword}</strong> has just been posted.
            </p>

            <!-- Contract card -->
            <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;margin-bottom:24px;">
              <tr><td style="padding:20px 22px;">
                <p style="margin:0 0 4px;font-family:'Space Grotesk',Inter,sans-serif;font-size:17px;font-weight:600;color:#0f172a;line-height:1.3;">${job.jobTitle}</p>
                <p style="margin:0 0 14px;font-size:13px;color:#64748b;">${job.company} &nbsp;&middot;&nbsp; ${job.location}</p>
                ${badgesHtml}
                ${enrichment.summary ? `<p style="margin:0;font-size:13px;color:#475569;line-height:1.65;">${enrichment.summary}</p>` : ""}
              </td></tr>
            </table>

            <!-- CTA -->
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td align="center" style="padding-bottom:28px;">
                <a href="${contractUrl}"
                   style="display:inline-block;background:linear-gradient(135deg,#3b82f6,#1d4ed8);color:#ffffff;font-family:'Space Grotesk',Inter,sans-serif;font-size:15px;font-weight:600;text-decoration:none;padding:13px 36px;border-radius:10px;letter-spacing:0.1px;box-shadow:0 4px 14px -2px rgba(37,99,235,0.4);">
                  View contract &rarr;
                </a>
              </td></tr>
            </table>

            <p style="margin:0;font-size:12px;color:#94a3b8;text-align:center;line-height:1.5;">
              You're receiving this because you have an alert set up for <strong style="color:#64748b;">${keyword}</strong>.
            </p>

          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="padding:24px 0 0;text-align:center;">
            <p style="margin:0 0 6px;font-size:12px;color:#94a3b8;">
              <a href="https://itcontracthub.co.uk/alerts" style="color:#94a3b8;text-decoration:underline;">Manage alerts</a>
              &nbsp;&middot;&nbsp;
              <a href="https://itcontracthub.co.uk" style="color:#94a3b8;text-decoration:none;">itcontracthub.co.uk</a>
            </p>
            <p style="margin:4px 0 0;font-size:12px;color:#cbd5e1;">&copy; 2025 IT ContractHub</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// ── Alert digest ─────────────────────────────────────────────────────────────
// Matches are collected during the run, then one digest email is sent per user.

interface AlertMatch {
  keyword: string;
  alert: AlertRow;
  job: JobDetail;
  enrichment: Enrichment;
  contractId: number | null;
}

function collectAlertMatches(
  job: JobDetail,
  enrichment: Enrichment,
  alerts: AlertRow[],
  contractId: number | null,
  bucket: Map<string, AlertMatch[]> // user_id → matches
): void {
  if (!resend || !alerts.length) return;

  for (const alert of alerts) {
    if (!alertMatchesJob(alert.keywords, job)) continue;

    const existing = bucket.get(alert.user_id) ?? [];

    // Only add a job once per user per digest. Two checks:
    //   1. Same contractId — same DB row matched by multiple alerts
    //   2. Same title+company — different DB rows (Turing location variants) that
    //      both passed the scraper and both triggered alerts in the same run
    const jobSig = jobSignature(job.jobTitle, job.company);
    const alreadyAdded = existing.some((m) =>
      (contractId !== null && m.contractId === contractId) ||
      jobSignature(m.job.jobTitle, m.job.company) === jobSig
    );
    if (alreadyAdded) continue;

    existing.push({ keyword: alert.keywords, alert, job, enrichment, contractId });
    bucket.set(alert.user_id, existing);
  }
}

function buildContractCard(match: AlertMatch): string {
  const contractUrl = match.contractId
    ? `https://itcontracthub.co.uk/contract/${match.contractId}`
    : match.job.url;

  const badgeCells = [
    match.enrichment.ir35Status !== "Unknown" ? badge(match.enrichment.ir35Status, match.enrichment.ir35Status === "Outside IR35") : "",
    match.enrichment.workingType !== "Unknown" ? badge(match.enrichment.workingType, false) : "",
    match.enrichment.payRate        ? badge(match.enrichment.payRate, true) : "",
    match.enrichment.contractDuration ? badge(match.enrichment.contractDuration, false) : "",
  ].filter(Boolean).join("");

  const badgesHtml = badgeCells
    ? `<table cellpadding="0" cellspacing="0" style="margin-bottom:12px;"><tr>${badgeCells}</tr></table>`
    : "";

  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;margin-bottom:16px;">
      <tr><td style="padding:18px 20px;">
        <p style="margin:0 0 2px;font-size:11px;font-weight:600;color:#2563eb;text-transform:uppercase;letter-spacing:0.5px;">${match.keyword}</p>
        <p style="margin:0 0 4px;font-family:'Space Grotesk',Inter,sans-serif;font-size:16px;font-weight:600;color:#0f172a;line-height:1.3;">${match.job.jobTitle}</p>
        <p style="margin:0 0 12px;font-size:13px;color:#64748b;">${match.job.company} &nbsp;&middot;&nbsp; ${match.job.location}</p>
        ${badgesHtml}
        ${match.enrichment.summary ? `<p style="margin:0 0 14px;font-size:13px;color:#475569;line-height:1.6;">${match.enrichment.summary}</p>` : ""}
        <a href="${contractUrl}" style="display:inline-block;background:linear-gradient(135deg,#3b82f6,#1d4ed8);color:#ffffff;font-family:'Space Grotesk',Inter,sans-serif;font-size:13px;font-weight:600;text-decoration:none;padding:9px 20px;border-radius:8px;">View contract &rarr;</a>
      </td></tr>
    </table>`;
}

function buildDigestEmailHtml(matches: AlertMatch[]): string {
  const count = matches.length;
  const heading = count === 1 ? "1 new contract match" : `${count} new contract matches`;
  const keywords = [...new Set(matches.map((m) => m.keyword))];
  const keywordList = keywords.map((k) => `<strong style="color:#2563eb;">${k}</strong>`).join(", ");

  const cards = matches.map(buildContractCard).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1.0"/>
  <title>${heading}</title>
  <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet"/>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;padding:40px 16px;">
    <tr><td align="center">
      <table width="100%" style="max-width:580px;" cellpadding="0" cellspacing="0">

        <!-- Logo -->
        <tr>
          <td align="center" style="padding-bottom:28px;">
            <span style="font-family:'Space Grotesk',Inter,sans-serif;font-size:22px;font-weight:700;color:#2563eb;letter-spacing:-0.5px;">IT Contract<span style="color:#0f172a;">Hub</span></span>
          </td>
        </tr>

        <!-- Main card -->
        <tr>
          <td style="background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;padding:40px;box-shadow:0 4px 24px -4px rgba(15,23,42,0.08);">

            <!-- Icon -->
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td align="center" style="padding-bottom:20px;">
                <div style="width:52px;height:52px;background:linear-gradient(135deg,#3b82f6,#1d4ed8);border-radius:14px;display:inline-block;line-height:52px;text-align:center;font-size:26px;box-shadow:0 4px 12px -2px rgba(37,99,235,0.35);">🔔</div>
              </td></tr>
            </table>

            <h1 style="margin:0 0 8px;font-family:'Space Grotesk',Inter,sans-serif;font-size:24px;font-weight:700;color:#0f172a;text-align:center;letter-spacing:-0.3px;">${heading}</h1>
            <p style="margin:0 0 28px;font-size:15px;color:#64748b;text-align:center;line-height:1.6;">
              New contracts matching your alerts for ${keywordList}.
            </p>

            <!-- Contract cards -->
            ${cards}

            <p style="margin:8px 0 0;font-size:12px;color:#94a3b8;text-align:center;line-height:1.5;">
              You're receiving this because you have contract alerts set up on IT ContractHub.
            </p>

          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="padding:24px 0 0;text-align:center;">
            <p style="margin:0 0 6px;font-size:12px;color:#94a3b8;">
              <a href="https://itcontracthub.co.uk/alerts" style="color:#94a3b8;text-decoration:underline;">Manage alerts</a>
              &nbsp;&middot;&nbsp;
              <a href="https://itcontracthub.co.uk" style="color:#94a3b8;text-decoration:none;">itcontracthub.co.uk</a>
            </p>
            <p style="margin:4px 0 0;font-size:12px;color:#cbd5e1;">&copy; 2025 IT ContractHub</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

async function sendDigestEmails(
  bucket: Map<string, AlertMatch[]>,
  proUsers: Map<string, string>
): Promise<void> {
  if (!resend || !bucket.size) return;

  for (const [userId, matches] of bucket) {
    const email = proUsers.get(userId);
    if (!email || !matches.length) continue;

    const count = matches.length;
    const keywords = [...new Set(matches.map((m) => m.keyword))];
    const subject = count === 1
      ? `New contract match: ${keywords[0]}`
      : `${count} new contract matches for you`;

    try {
      await resend.emails.send({
        from: "IT ContractHub <alerts@itcontracthub.co.uk>",
        to: [email],
        subject,
        html: buildDigestEmailHtml(matches),
      });
      console.log(`  📧 Digest sent — ${count} contract(s)`);

      // Increment match_count for each alert
      for (const { alert } of matches) {
        await supabase
          .from("alerts")
          .update({ match_count: alert.match_count + 1 })
          .eq("id", alert.id);
        alert.match_count++;
      }
    } catch (err) {
      console.warn(`  Digest email failed: ${redactEmails((err as Error).message)}`);
    }
  }
}

// ── Save ──────────────────────────────────────────────────────────────────────

async function saveJob(
  detail: JobDetail,
  enrichment: Enrichment,
  posterEmail: string | null
): Promise<number | null> {
  if (DRY_RUN) {
    console.log(`  [DRY RUN] Would save: ${detail.jobTitle}${posterEmail ? " | email found" : ""}`);
    return null;
  }

  const { data, error } = await supabase.from("LinkedinScrapeResults").insert({
    PostedDate: detail.postingDate,
    JobTitle: detail.jobTitle,
    URL: detail.url,
    Company: detail.company,
    Location: detail.location,
    EmploymentType: detail.employmentType,
    PostedText: detail.postedText,
    LinkedInJobID: detail.jobId,
    Description: enrichment.summary,       // AI-generated 2-3 sentence summary
    RawDescription: detail.description,    // Full original job description from LinkedIn
    PayRate: enrichment.payRate,
    IR35Status: enrichment.ir35Status,
    WorkType: enrichment.workingType,
    ContractDuration: enrichment.contractDuration,
    PosterName: detail.posterName,
    PosterEmail: posterEmail,
    CompanyLinkedInURL: detail.companyUrl,
  }).select("id").single();

  if (error) throw new Error(error.message);
  const savedId = (data as { id: number } | null)?.id ?? null;

  // Notify Google Indexing API so the page gets crawled within hours
  if (savedId) {
    await notifyGoogleIndexing(`https://itcontracthub.co.uk/contract/${savedId}`, 'URL_UPDATED');
  }

  return savedId;
}

// ── Google Indexing API ───────────────────────────────────────────────────────

async function notifyGoogleIndexing(url: string, type: 'URL_UPDATED' | 'URL_DELETED'): Promise<void> {
  const serviceAccountJson = process.env.GOOGLE_INDEXING_SERVICE_ACCOUNT;
  if (!serviceAccountJson) return; // silently skip if not configured

  try {
    const sa = JSON.parse(serviceAccountJson);
    const token = await getGoogleAccessToken(sa);

    const res = await fetch('https://indexing.googleapis.com/v3/urlNotifications:publish', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, type }),
    });

    if (!res.ok) {
      const text = await res.text();
      console.warn(`  ⚠️  Google Indexing API ${res.status}: ${text.slice(0, 200)}`);
    } else {
      console.log(`  📡 Google notified: ${type} ${url}`);
    }
  } catch (err) {
    console.warn('  ⚠️  Google Indexing API error:', err);
  }
}

async function getGoogleAccessToken(sa: {
  client_email: string;
  private_key: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/indexing',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };

  const encode = (obj: object) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');

  const unsigned = `${encode(header)}.${encode(payload)}`;

  // Sign with RS256 using Node's built-in crypto
  const { createSign } = await import('crypto');
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = signer.sign(sa.private_key, 'base64url');
  const jwt = `${unsigned}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  const json = await res.json() as { access_token?: string };
  if (!json.access_token) throw new Error('No access_token in Google OAuth response');
  return json.access_token;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`Starting LinkedIn contract scraper${DRY_RUN ? " [DRY RUN]" : ""}…\n`);

  // Load existing jobs for two dedup checks:
  //
  //   1. seenIds        — exact LinkedIn job ID match
  //   2. seenSignatures — title+company match (NO date) — catches the same job
  //                       posted day after day with fresh LinkedIn IDs (e.g. Turing)
  //
  // Window: 7 days — gives seenSignatures enough history to block daily re-posts
  // by spam recruiters while still allowing a genuinely new role with the same
  // title to appear after a week.
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data: existingRows, error: existingErr } = await supabase
    .from("LinkedinScrapeResults")
    .select("LinkedInJobID, JobTitle, Company")
    .gte("created_at", sevenDaysAgo)
    .limit(10000);

  if (existingErr) {
    console.error("Failed to fetch existing IDs:", existingErr.message);
    process.exit(1);
  }

  const seenIds = new Set(
    (existingRows ?? [])
      .map((r: { LinkedInJobID: string }) => String(r.LinkedInJobID ?? ""))
      .filter(Boolean)
  );

  // Signature set — title+company only (no date)
  const seenSignatures = new Set(
    (existingRows ?? [])
      .filter((r: { JobTitle: string; Company: string }) => r.JobTitle && r.Company)
      .map((r: { JobTitle: string; Company: string }) => jobSignature(r.JobTitle, r.Company))
  );

  console.log(`Loaded ${seenIds.size} existing job IDs and ${seenSignatures.size} signatures (last 7 days)`);

  // Load search terms
  const { data: termRows, error: termsErr } = await supabase
    .from("LinkedInScrapeList")
    .select("SearchTerm");

  if (termsErr) {
    console.error("Failed to fetch search terms:", termsErr.message);
    process.exit(1);
  }

  const searchTerms: string[] = (termRows ?? [])
    .map((r: { SearchTerm: string }) => r.SearchTerm)
    .filter(Boolean);
  for (let i = searchTerms.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [searchTerms[i], searchTerms[j]] = [searchTerms[j], searchTerms[i]];
  }

  console.log(`Found ${searchTerms.length} search terms: ${searchTerms.join(", ")}\n`);

  // Load enabled alerts + pro user emails (once, reused for every job saved)
  const alerts: AlertRow[] = [];
  const proUsers = new Map<string, string>(); // user_id → email

  if (resend) {
    const { data: alertRows } = await supabase
      .from("alerts")
      .select("id, user_id, keywords, match_count")
      .eq("enabled", true);

    if (alertRows?.length) {
      alerts.push(...(alertRows as AlertRow[]));

      // Get unique user IDs from alerts, then filter to pro subscribers only
      const userIds = [...new Set(alerts.map((a) => a.user_id))];
      const { data: profileRows } = await supabase
        .from("profiles")
        .select("id, subscription_active")
        .in("id", userIds)
        .eq("subscription_active", true);

      const proUserIds = new Set((profileRows ?? []).map((p: { id: string }) => p.id));

      // Fetch email for each pro user via auth admin API
      for (const userId of proUserIds) {
        const { data } = await supabase.auth.admin.getUserById(userId);
        if (data?.user?.email) proUsers.set(userId, data.user.email);
      }

      console.log(`Loaded ${alerts.length} alerts for ${proUsers.size} pro user(s)\n`);
    }
  }

  // Alert digest bucket — filled during the run, flushed at the end
  const alertBucket = new Map<string, AlertMatch[]>(); // user_id → matches

  // Collect all new job cards across all search terms first
  const allNewJobs: JobCard[] = [];

  for (let t = 0; t < searchTerms.length; t++) {
    if (elapsedMs() > MAX_RUN_MS / 2) {
      console.warn(`Search time budget used: ${searchTerms.length - t} term(s) not searched this run`);
      break;
    }
    if (blockedInARow >= BLOCKED_LIMIT) {
      console.warn(`LinkedIn blocking: ${searchTerms.length - t} term(s) not searched this run`);
      break;
    }
    const term = searchTerms[t];
    if (t > 0) await sleep(DELAY_BETWEEN_TERMS_MS);

    console.log(`Searching: "${term}"`);
    const urls = buildSearchUrls(term);

    for (let p = 0; p < urls.length; p++) {
      if (p > 0) await sleep(jitter(MIN_DELAY, MAX_DELAY));
      try {
        const html = await fetchPage(urls[p]);
        const cards = parseSearchResults(html);

        // Iterate one-by-one so each accepted card is registered in seenIds/seenSignatures
        // immediately — prevents multiple cards on the SAME PAGE with the same title+company
        // from all passing the check before any of them are registered (the old batch
        // filter+forEach had this race: all three Turing variants would pass the filter
        // before any was added to seenSignatures).
        let dupeSigCount = 0;
        const newCards: JobCard[] = [];
        for (const c of cards) {
          if (seenIds.has(c.jobId)) continue;
          const sig = jobSignature(c.jobTitle, c.company);
          if (seenSignatures.has(sig)) {
            dupeSigCount++;
            continue; // same title+company already seen — skip this location/ID variant
          }
          const title = c.jobTitle.toLowerCase();
          if (FTC_TITLE_PATTERNS.some((re) => re.test(title))) continue;
          if (NON_IT_TITLE_PATTERNS.some((re) => re.test(title))) continue;
          seenIds.add(c.jobId);
          seenSignatures.add(sig);
          newCards.push(c);
        }

        allNewJobs.push(...newCards);
        const dupePart = dupeSigCount ? `, ${dupeSigCount} duplicate posting(s) skipped` : "";
        console.log(`  Page ${p + 1}: ${cards.length} found, ${newCards.length} new${dupePart}`);
        if (cards.length < 10) break; // no further page to fetch
      } catch (err) {
        console.warn(`  Page ${p + 1} failed: ${(err as Error).message}`);
      }
    }
  }

  if (LIMIT) allNewJobs.splice(LIMIT);
  console.log(`\nTotal new jobs to enrich: ${allNewJobs.length} (search took ${Math.round(elapsedMs() / 60000)} min)\n`);

  if (allNewJobs.length === 0) {
    console.log("Nothing new today.");
    return;
  }

  // Fetch details + enrich with pipelined OpenAI calls.
  //
  // The pipeline chains two AI steps per job, both fired during the jitter sleep
  // so they don't add wall-clock time for genuine contracts:
  //   1. preScreenIsContract() — cheap call, ~20 tokens, returns null if not a contract
  //   2. enrichWithOpenAI()    — full enrichment, only reached if step 1 passes
  //
  // Resolves to null if the job failed pre-screening (skip without saving).
  let processed = 0;
  let failed = 0;
  let skippedNotContract = 0;

  let openAiPromise: Promise<Enrichment | null> | null = null;
  let pendingDetail: JobDetail | null = null;

  for (let i = 0; i < allNewJobs.length; i++) {
    const card = allNewJobs[i];
    console.log(`[${i + 1}/${allNewJobs.length}] ${card.jobTitle || card.jobId}`);

    // Save previous job's enrichment (was running during our sleep)
    if (openAiPromise && pendingDetail) {
      try {
        const enrichment = await openAiPromise;
        if (enrichment === null) {
          console.log(`  ✗ Skipped "${pendingDetail.jobTitle}" — not an IT contracting role`);
          skippedNotContract++;
        } else {
          const posterEmail = await findPosterEmail(pendingDetail.posterName, pendingDetail.company, pendingDetail.companyUrl);
          const savedId = await saveJob(pendingDetail, enrichment, posterEmail);
          collectAlertMatches(pendingDetail, enrichment, alerts, savedId, alertBucket);
          processed++;
          console.log(
            `  ✓ ${pendingDetail.jobTitle} — IR35: ${enrichment.ir35Status} | ${enrichment.workingType} | ${enrichment.payRate ?? "no rate"} | ${enrichment.contractDuration ?? "no duration"}${posterEmail ? " | email found" : ""}`
          );
        }
      } catch (err) {
        console.warn(`  ✗ Save failed: ${(err as Error).message}`);
        failed++;
      }
    }

    if (elapsedMs() > MAX_RUN_MS) {
      console.warn(`Time budget reached: ${allNewJobs.length - i} job(s) left unprocessed`);
      openAiPromise = null;
      pendingDetail = null;
      break;
    }

    if (blockedInARow >= BLOCKED_LIMIT) {
      console.warn(`LinkedIn blocking: ${allNewJobs.length - i} job(s) left unprocessed`);
      openAiPromise = null;
      pendingDetail = null;
      break;
    }

    // Fetch detail page for current job
    let html: string;
    try {
      html = await fetchPage(card.detailUrl);
    } catch (err) {
      console.warn(`  LinkedIn fetch failed: ${(err as Error).message} — skipping`);
      openAiPromise = null;
      pendingDetail = null;
      failed++;
      continue;
    }

    pendingDetail = parseJobDetail(html, card);

    if (!pendingDetail.description) {
      console.warn("  No description — skipping enrichment");
      openAiPromise = null;
      pendingDetail = null;
      continue;
    }

    // Fire pre-screen + enrichment in background during jitter sleep.
    // preScreenIsContract runs first; if it returns false the promise resolves
    // to null immediately without spending credits on full enrichment.
    const _pending = pendingDetail; // capture for closure
    openAiPromise = (async (): Promise<Enrichment | null> => {
      const isContract = await preScreenIsContract(_pending);
      if (!isContract) return null;
      return enrichWithOpenAI(_pending);
    })();

    if (i < allNewJobs.length - 1) {
      const delay = jitter(MIN_DELAY, MAX_DELAY);
      await sleep(delay);
    }
  }

  // Save final job
  if (openAiPromise && pendingDetail) {
    try {
      const enrichment = await openAiPromise;
      if (enrichment === null) {
        console.log(`  ✗ Skipped "${pendingDetail.jobTitle}" — not an IT contracting role`);
        skippedNotContract++;
      } else {
        const posterEmail = await findPosterEmail(pendingDetail.posterName, pendingDetail.company, pendingDetail.companyUrl);
        const savedId = await saveJob(pendingDetail, enrichment, posterEmail);
        collectAlertMatches(pendingDetail, enrichment, alerts, savedId, alertBucket);
        processed++;
        console.log(
          `  ✓ ${pendingDetail.jobTitle} — IR35: ${enrichment.ir35Status} | ${enrichment.workingType} | ${enrichment.payRate ?? "no rate"} | ${enrichment.contractDuration ?? "no duration"}${posterEmail ? " | email found" : ""}`
        );
      }
    } catch (err) {
      console.warn(`  ✗ Final save failed: ${(err as Error).message}`);
      failed++;
    }
  }

  // Send one digest email per user with all their matches for this run
  await sendDigestEmails(alertBucket, proUsers);

  console.log(`\nDone. ${processed} saved, ${skippedNotContract} skipped (not contract), ${failed} failed.`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
