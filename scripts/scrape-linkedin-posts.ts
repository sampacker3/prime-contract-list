#!/usr/bin/env npx tsx
/**
 * LinkedIn POST scraper (via Google SERP API — no LinkedIn login/scraping)
 *
 * Searches Google (through serper.dev) for public LinkedIn posts that advertise
 * UK IT contract roles / mention IR35 status, uses GPT to extract the role,
 * and saves genuine vacancies to LinkedinScrapeResults.
 *
 * Required env vars:
 *   SERPER_API_KEY
 *   SUPABASE_URL (or VITE_SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY
 *   OPENAI_API_KEY
 *
 * Optional:
 *   DRY_RUN=true   — extract and print, skip Supabase writes
 */

import { createClient } from "@supabase/supabase-js";
import OpenAI from "openai";

const SUPABASE_URL = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const SERPER_API_KEY = process.env.SERPER_API_KEY;
const DRY_RUN = process.env.DRY_RUN === "true";
const TEST_POST_URL = process.env.TEST_POST_URL; // screen one post only (no Serper)

if (!SUPABASE_URL || !SUPABASE_KEY || !OPENAI_API_KEY || (!SERPER_API_KEY && !TEST_POST_URL)) {
  console.error(
    "Missing one of SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, OPENAI_API_KEY, SERPER_API_KEY"
  );
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

// Google often indexes posts hours or days late; LinkedinPostSeen stops re-screening.
const SEARCH_WINDOW = "qdr:w";

const CORE_QUERIES = [
  'site:linkedin.com/posts "outside IR35" "day rate" "message me"',
  'site:linkedin.com/posts "outside IR35" contract',
  'site:linkedin.com/posts "inside IR35" contract',
  'site:linkedin.com/posts "IR35" "day rate" hiring',
  'site:linkedin.com/posts "contract" "outside IR35" "message me"',
];

// Google returns only one page per query, so role-specific searches surface posts
// the broad ones miss. A few run each time, to keep credit use per run flat.
const ROTATING_QUERIES = [
  "developer", "data engineer", "data analyst", "architect",
  "devops", "cloud", "security", "business analyst",
  "project manager", "test engineer", "infrastructure", "Microsoft Fabric",
  "Azure", "AWS", "SAP", "Dynamics 365",
  "ServiceNow", "network engineer",
].map((role) => `site:linkedin.com/posts "${role}" contract "IR35"`);

const ROTATING_PER_RUN = 6;

function queriesForRun(): string[] {
  const slot = Math.floor(Date.now() / (30 * 60000));
  const rotating = Array.from(
    { length: ROTATING_PER_RUN },
    (_, i) => ROTATING_QUERIES[(slot * ROTATING_PER_RUN + i) % ROTATING_QUERIES.length]
  );
  return [...CORE_QUERIES, ...rotating];
}

interface SerpResult {
  title: string;
  link: string;
  snippet: string;
  date?: string;
}

interface Extraction {
  isVacancy: boolean;
  isITTech: boolean;
  isContract: boolean;
  jobTitle: string;
  company: string | null;
  location: string | null;
  payRate: string | null;
  ir35Status: "Inside IR35" | "Outside IR35" | "Unknown";
  workingType: "Remote" | "Hybrid" | "Onsite" | "Unknown";
  contractDuration: string | null;
  summary: string;
  posterName: string | null;
  isAggregatorOrJobBoard: boolean;
  redirectsToExternalSite: boolean;
  hasDirectPersonContact: boolean;
}

// Cheap pre-filter: specific known job boards / aggregators, matched on title + URL only
const AGGREGATOR_PATTERNS: RegExp[] = [
  /it contractors uk/i,
  /outside ir35 jobs/i,
  /\|\s*in-demand/i,
  /contractor ?calculator/i,
  /\bjobserve\b/i,
  /\bcontractsgo\b/i,
  /\bjob alerts?\b/i,
];

// Posts that send people elsewhere to apply (link/QR/"apply here") are never wanted
const REDIRECT_PATTERNS: RegExp[] = [
  /lnkd\.in/i,
  /apply here/i,
  /apply (through|via|using) (the|this) link/i,
  /scan for the (job|qr)/i,
  /link in (the )?comments/i,
  /jobsrmine/i,
];

// Best-effort: public LinkedIn post pages usually expose the full text in og:description,
// and say in their structured data whether a person or a company page wrote them.
interface PostPage {
  text: string | null;
  byCompanyPage: boolean;
}

function isCompanyAuthor(html: string): boolean {
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      if (JSON.parse(m[1])?.author?.["@type"] === "Organization") return true;
    } catch {
      // ignore malformed blocks
    }
  }
  return false;
}

async function fetchPost(url: string): Promise<PostPage> {
  const none: PostPage = { text: null, byCompanyPage: false };
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept-Language": "en-GB,en;q=0.9",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return none;
    const html = await res.text();
    const m =
      html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i) ??
      html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i);
    const byCompanyPage = isCompanyAuthor(html);
    if (!m) return { text: null, byCompanyPage };
    const text = m[1]
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .trim();
    return { text: text.length > 40 ? text : null, byCompanyPage };
  } catch {
    return none;
  }
}

const redactEmails = (s: string) => s.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ukDateToday = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });

// Strip tracking params so the same post dedupes across queries/runs
function normalisePostUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (!u.hostname.endsWith("linkedin.com")) return null;
    if (!/^\/(posts|feed\/update|pulse)\//.test(u.pathname)) return null;
    return `https://www.linkedin.com${u.pathname.replace(/\/$/, "")}`;
  } catch {
    return null;
  }
}

async function serpSearchRaw(q: string): Promise<SerpResult[]> {
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "X-API-KEY": SERPER_API_KEY!, "Content-Type": "application/json" },
    body: JSON.stringify({ q, gl: "gb", hl: "en", num: 20, tbs: SEARCH_WINDOW }),
  });
  if (!res.ok) throw new Error(`Serper ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { organic?: SerpResult[] };
  return json.organic ?? [];
}

// Free Serper accounts reject some operator patterns (e.g. site:). Fall back to
// a plain keyword query; non-post results are discarded by normalisePostUrl.
async function serpSearch(q: string): Promise<SerpResult[]> {
  const blocked = (e: unknown) => /Query pattern not allowed/.test((e as Error).message);
  try {
    return await serpSearchRaw(q);
  } catch (e) {
    if (!blocked(e)) throw e;
  }
  // Retry 1: drop site: and OR, keep quoted phrases
  const noOps = q.replace(/site:\S+\s*/, "").replace(/\bOR\b/g, " ");
  try {
    return await serpSearchRaw(`linkedin posts ${noOps}`);
  } catch (e) {
    if (!blocked(e)) throw e;
  }
  // Retry 2: plain keywords only
  return serpSearchRaw(`linkedin posts ${noOps.replace(/"/g, "")}`);
}

async function extract(r: SerpResult, text: string): Promise<Extraction | null> {
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    response_format: { type: "json_object" },
    temperature: 0,
    messages: [
      {
        role: "user",
        content: `You are screening LinkedIn POSTS (found via Google) for a UK IT contracting job board.
Decide whether the post is a recruiter/hiring manager ADVERTISING A SPECIFIC, CURRENTLY OPEN UK IT CONTRACT ROLE.

isVacancy=false for:
- candidates posting "open to work" / looking for a contract
- commentary, opinion, news or advice about IR35 or contracting
- agency marketing, event promos, generic "we're always hiring"
- permanent / salaried / fixed-term-employee roles
- roles clearly outside the UK
- posts too vague to identify a role (no job title or skills)

STRICT RULES (all must hold for a valid post):
- The post must be written by an individual person (recruiter / hiring manager / resourcer), NOT a job board, aggregator, directory, newsletter, "jobs" page or automated feed. Set isAggregatorOrJobBoard=true for those (e.g. "IT Contractors UK", "Outside IR35 Jobs", "In-Demand", daily job round-ups, lists of many roles pointing to a website).
- The post must contain a clear call to action to contact THE PERSON directly: e.g. "message me", "DM me", "drop me a message", "email me at ...", "call me on ...", "get in touch with me", "send your CV to <email>", "comment below / interested? message me". Set hasDirectPersonContact=true only if this is clearly present in the text shown.
- If applying requires clicking through to a website, job board, application form, "link in comments", "apply here: <url>" or similar, set redirectsToExternalSite=true.

isITTech=false for non-IT roles (finance, legal, HR, sales, marketing, construction, clinical).
isContract=true only for day-rate / contractor / interim roles.

Post URL: ${r.link}
Post title: ${r.title}
Post text: ${text}

Return ONLY JSON:
{
  "isVacancy": boolean,
  "isITTech": boolean,
  "isContract": boolean,
  "jobTitle": "concise role title e.g. 'Senior Azure DevOps Engineer'",
  "company": "hiring company or agency name if stated, else null",
  "location": "UK location or 'United Kingdom'/'Remote (UK)' else null",
  "payRate": "concrete numeric rate only (e.g. '£500/day'), else null",
  "ir35Status": "Inside IR35" | "Outside IR35" | "Unknown",
  "workingType": "Remote" | "Hybrid" | "Onsite" | "Unknown",
  "contractDuration": "e.g. '6 months' or null",
  "summary": "2 sentence summary of the role and key skills. No company name.",
  "posterName": "name of the person posting if clear from the title/snippet, else null",
  "isAggregatorOrJobBoard": boolean,
  "redirectsToExternalSite": boolean,
  "hasDirectPersonContact": boolean
}`,
      },
    ],
  });
  try {
    return JSON.parse(response.choices[0]?.message?.content ?? "{}") as Extraction;
  } catch {
    return null;
  }
}

async function main() {
  console.log(`LinkedIn post scraper (SERP)${DRY_RUN ? " [DRY RUN]" : ""}\n`);

  const sevenDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  const { data: existing, error } = await supabase
    .from("LinkedinScrapeResults")
    .select("LinkedInJobID")
    .gte("created_at", sevenDaysAgo)
    .limit(10000);
  if (error) {
    console.error("Failed to load existing IDs:", error.message);
    process.exit(1);
  }
  const seen = new Set(
    (existing ?? []).map((r: { LinkedInJobID: string }) => String(r.LinkedInJobID ?? ""))
  );

  // URLs already screened (saved OR rejected) — table may not exist yet, so fail soft
  let seenTableOk = true;
  const { data: seenRows, error: seenErr } = await supabase
    .from("LinkedinPostSeen")
    .select("url")
    .gte("created_at", sevenDaysAgo)
    .limit(50000);
  if (seenErr) {
    seenTableOk = false;
    console.warn(`LinkedinPostSeen unavailable (${seenErr.message}) — rejected posts will be re-screened`);
  } else {
    for (const r of seenRows ?? []) seen.add((r as { url: string }).url);
  }
  console.log(`Search window: ${SEARCH_WINDOW}; ${seen.size} known URLs`);

  const candidates = new Map<string, SerpResult>();
  let failedQueries = 0;
  if (TEST_POST_URL) {
    const u = normalisePostUrl(TEST_POST_URL) ?? TEST_POST_URL;
    candidates.set(u, { title: "(test post)", link: TEST_POST_URL, snippet: "" });
  }
  const queries = TEST_POST_URL ? [] : queriesForRun();
  for (const q of queries) {
    try {
      const results = await serpSearch(q);
      let kept = 0;
      for (const r of results) {
        const url = normalisePostUrl(r.link);
        if (!url || candidates.has(url) || seen.has(url)) continue;
        candidates.set(url, r);
        kept++;
      }
      console.log(`"${q}" → ${results.length} results, ${kept} new`);
    } catch (e) {
      failedQueries++;
      console.error(`Query failed: ${q}`, (e as Error).message);
    }
    await sleep(500);
  }
  if (!TEST_POST_URL && failedQueries === queries.length) {
    console.error("All search queries failed — aborting.");
    process.exit(1);
  }

  console.log(`\n${candidates.size} new candidate posts. Screening…\n`);

  let saved = 0;
  let rejected = 0;
  for (const [url, r] of candidates) {
    if (seenTableOk && !DRY_RUN && !TEST_POST_URL) {
      const { error: markErr } = await supabase
        .from("LinkedinPostSeen")
        .upsert({ url }, { onConflict: "url", ignoreDuplicates: true });
      if (markErr) console.error(`    could not record seen URL: ${markErr.message}`);
    }
    const titleAndUrl = `${r.title}\n${r.link}`;
    const hit = AGGREGATOR_PATTERNS.find((p) => p.test(titleAndUrl));
    if (hit) {
      rejected++;
      console.log(`  ✗ [aggregator:name ${hit}] ${r.title.slice(0, 70)}`);
      continue;
    }
    const { text: full, byCompanyPage } = await fetchPost(url);
    if (byCompanyPage) {
      rejected++;
      console.log(`  ✗ [company page, not a person] ${r.title.slice(0, 70)}`);
      continue;
    }
    const text = full ?? r.snippet;
    const src = full ? "full text" : "snippet only";
    const redirect = REDIRECT_PATTERNS.find((p) => p.test(`${r.title}\n${text}`));
    if (redirect) {
      rejected++;
      console.log(`  ✗ [redirects to site: ${redirect}] (${src}) ${r.title.slice(0, 70)}`);
      continue;
    }
    const ex = await extract(r, text);
    if (TEST_POST_URL) console.log(`\nGPT verdict:\n${redactEmails(JSON.stringify(ex, null, 2))}\n`);
    if (!ex || !ex.isVacancy || !ex.isITTech || !ex.isContract || !ex.jobTitle) {
      rejected++;
      console.log(`  ✗ [not a vacancy] (${src}) ${r.title.slice(0, 70)}`);
      continue;
    }
    if (ex.isAggregatorOrJobBoard || ex.redirectsToExternalSite || !ex.hasDirectPersonContact) {
      rejected++;
      const why = ex.isAggregatorOrJobBoard
        ? "aggregator:gpt"
        : ex.redirectsToExternalSite
          ? "redirects to site"
          : "no direct contact CTA";
      console.log(`  ✗ [${why}] (${src}) ${ex.jobTitle}`);
      if (DRY_RUN) console.log(`      "${redactEmails(text).replace(/\s+/g, " ").slice(0, 220)}"`);
      continue;
    }
    console.log(
      `  ✓ (${src}) ${ex.jobTitle} | ${ex.posterName ?? "?"} | ${ex.company ?? "?"} | ${ex.payRate ?? "no rate"} | ${ex.ir35Status}`
    );
    if (DRY_RUN) continue;

    const { error: insertErr } = await supabase.from("LinkedinScrapeResults").insert({
      PostedDate: ukDateToday(),
      JobTitle: ex.jobTitle,
      URL: url,
      Company: ex.company ?? "Via LinkedIn post",
      Location: ex.location ?? "United Kingdom",
      EmploymentType: "Contract (LinkedIn post)",
      PostedText: r.date ?? "",
      LinkedInJobID: url,
      Description: ex.summary,
      RawDescription: `${r.title}\n\n${text}`,
      PayRate: ex.payRate,
      IR35Status: ex.ir35Status,
      WorkType: ex.workingType,
      ContractDuration: ex.contractDuration,
      PosterName: ex.posterName ?? "",
      PosterEmail: null,
      CompanyLinkedInURL: "",
    });
    if (insertErr) console.error(`    save failed: ${insertErr.message}`);
    else saved++;
    await sleep(300);
  }

  console.log(`\nDone. Saved ${saved}, rejected ${rejected}, candidates ${candidates.size}.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
