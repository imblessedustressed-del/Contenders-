// Contenders nightly league runner (Supabase edge function).
// Called every 15 minutes by pg_cron; it only acts during fight night (10:40-11:59 PM Central) unless ?force=1.
// Fights run from 10:40 PM. Booking waits 24 hours (owner, Nov 13): each fight-night pass books the fighters who fought the NIGHT BEFORE,
// so managers get a full day after a fight to retire or create fighters. Fighters who fought tonight wait until tomorrow night's pass.
// Each pass: 1) vacate belts of retired champions, 2) fight every scheduled bout dated today or earlier,
// 3) book next bouts: each human fighter vs a bot in his division and region (Contenders or Bare Knuckles, 25 rounds), and the remaining bots against each other,
// on the division's next fight night: tonight's fighters get next week's night; for bots a night less than 24 hours away (tomorrow) skips to the week after.
// Managers' fighters (owner, Nov 13: "that has to run completely smooth"): every pass, all day, books any manager's fighter without a scheduled bout
// on his division's soonest night at least HUMAN_LEAD (3 days) away. A bot who already has an earlier bout (3+ days before) can take him too;
// if every fair bot is booked for that night or later, a bot-vs-bot bout on or after that night is cancelled to make room.
// This file is bundled by build.sh into /runner-lib.js on the site; the deployed edge function (index.ts) downloads it
// and the engine (/engine-core.js) on every run, so pushing the site updates the runner. No redeploy needed.
import { fightOne } from "./fight.ts";
import { WORLD, GG, WORLD_STATUS, GG_STATUS, OPEN_COUNT, DEFEND_DAYS, UNIFY_DEFENSES, CROWN_DAYS, CROWN_STATUS, CHALLENGE_DAYS, PICK_HOURS, RK_BELT, RK_TITLES, coastOf, holdersFrom, champSide } from "./titles.ts";
import { BK_TYPES, GYMS, makeFighter, PER_DIV, RK_PER_DIV, REG_TYPES, PRO_TYPES, PRO_RATING, rnd, scoutedPlan, shouldRetire, learn, typeOf, defaultGene, isRkKey } from "./botgen.ts";
import { COACH_ID, coachNote } from "./coach.ts";
import { challengeRelease, Release, resultRelease } from "./press.ts";

let sb: any; // set by handle()
const MAX_FIGHTS = 250;
const ELITE_N = 50, ELITE_MIN = 50, ELITE_PCT = 0.75; // owner, Dec 26, 2026 ("make it harder"; was 0.81 from Dec 6): any human gym over 75% (from 50 decided fights) meets the pros and the Pro Technicians until it drops back. At 81% the owner's gym hovered at 80-81% (64% vs Technicians, 95% vs the rest); // "Mike Tyson's PunchOut rule" (owner, Dec 5, 2026): a manager's gym winning 80%+ of its last 50 decided fights meets the pros // per pass; the next pass picks up the rest
// Supabase stops an edge function at about 150 s wall clock (free plan); a pass that was cut off never wrote its league_runs row
// (Dec 2, 2026: two passes on the 187-bout card). So a pass stops starting new fights after FIGHT_BUDGET_MS, logs, and the next pass
// (15 minutes later) carries on; booking still waits until every due fight is done (leftDue === 0).
const FIGHT_BUDGET_MS = 100_000;
// Late finish (Dec 25, 2026): big cards (about 400 bouts) ran past midnight, and after midnight a pass was no longer a fight-night pass,
// so the night's booking of the other gyms' fighters and the roster upkeep were skipped (Dec 19-24: no bot bookings, next week's cards
// nearly empty). Until LATE_UNTIL a pass that still has last night's card to finish, or whose night has fights but no booking yet,
// runs as the fight-night pass of the night before (clock set back to 11:59 PM). NIGHT_DONE marks a night whose booking ran.
const LATE_UNTIL = 4 * 60;
const NIGHT_DONE = "night booking done";
const BOOK_AFTER_FIGHTS_MS = 60_000; // after this much fighting, booking waits for the next pass (stays under the ~150 s limit)
const HUMAN_LEAD = 3 * 24 * 60; // minutes of notice a manager gets before his fight (owner, Nov 13: at least 3 days so he can put a plan in; fights start 10:45 PM)
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const chicago = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, mins: +p.hour * 60 + +p.minute };
};
const addDays = (d: string, n: number) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const weekday = (d: string) => DAYS[new Date(d + "T12:00:00Z").getUTCDay()];
function nextNight(C: any, div: string, today: string) {
  const night = (C.FIGHT_NIGHT as Record<string, string>)[div];
  if (!night) return null;
  for (let n = 1; n <= 7; n++) { const d = addDays(today, n); if (weekday(d) === night) return n === 1 ? addDays(d, 7) : d; }
  return null;
}
// soonest fight night for a manager's fighter with at least HUMAN_LEAD minutes of notice (never tonight)
function humanNight(C: any, div: string, today: string, mins: number) {
  const night = (C.FIGHT_NIGHT as Record<string, string>)[div];
  if (!night) return null;
  for (let n = 1; n <= 14; n++) { const d = addDays(today, n); if (weekday(d) === night && n * 1440 + 22 * 60 + 45 - mins >= HUMAN_LEAD) return d; }
  return null;
}
// Rookies trial (owner, Nov 15, 2026): about two fights a week. A rookie's next fight is the soonest card at least HUMAN_LEAD
// (3 days) away, on any night of the week, instead of waiting for his division's night.
function anyNight(today: string, mins: number) {
  for (let n = 1; n <= 7; n++) if (n * 1440 + 22 * 60 + 45 - mins >= HUMAN_LEAD) return addDays(today, n);
  return null;
}
const pk = (u: string, f: string) => u + ":" + f;
// cheap check for the daytime passes: managers' fighters with no scheduled bout (skipping ones we already know can't be matched)
// 24-hour rule: a fighter who fought today isn't booked yet; one who fought yesterday is booked from tonight's 10:40 PM pass on
async function recentFights(today: string) {
  const r = (await sb.from("bouts").select("red_user,red_fid,blue_user,blue_fid,fight_date").eq("status", "done").gte("fight_date", addDays(today, -1))).data || [];
  const m = new Map<string, string>();
  r.forEach((b: any) => [pk(b.red_user, b.red_fid), pk(b.blue_user, b.blue_fid)].forEach((k) => { if (!m.has(k) || m.get(k)! < b.fight_date) m.set(k, b.fight_date); }));
  return m;
}
const restOk = (recent: Map<string, string>, k: string, today: string, mins: number) => {
  const d = recent.get(k); if (!d) return true;
  if (d >= today) return false;
  if (d === addDays(today, -1)) return mins >= 22 * 60 + 40;
  return true;
};
async function freeHumans(today: string, mins: number) {
  const hs = (await sb.from("profiles").select("id").eq("is_bot", false)).data || [];
  if (!hs.length) return [] as string[];
  const st = (await sb.from("gym_state").select("user_id,data").in("user_id", hs.map((h: any) => h.id))).data || [];
  const open = (await sb.from("bouts").select("red_user,red_fid,blue_user,blue_fid").eq("status", "scheduled").eq("bot_only", false)).data || [];
  const busy = new Set<string>(); open.forEach((b: any) => { busy.add(pk(b.red_user, b.red_fid)); busy.add(pk(b.blue_user, b.blue_fid)); });
  const recent = await recentFights(today);
  const out: string[] = [];
  st.forEach((r: any) => (r.data?.roster || []).forEach((k: string) => { const F = r.data[k]; if (F && F.div && !F.deleteAfter && !rkDone(F) && !busy.has(pk(r.user_id, k)) && restOk(recent, pk(r.user_id, k), today, mins)) out.push(pk(r.user_id, k)); }));
  return out;
}
const gk = (u: string) => (/^00000000-0000-0000-0000-0000000000b[0-9a-f]$/.test(u) ? u.slice(-2) : /^00000000-0000-0000-0000-0000000000c[0-7]$/.test(u) ? "r" + u.slice(-1) : "small"); // big bot gym key: ...00b4 -> b4; rookie gyms ...00c0 -> r0
// regions: "" Contenders, "bk" Bare Knuckles, "rk" Rookies (owner, Nov 15, 2026)
const regOf = (F: any) => (F?.region === "bk" ? "bk" : F?.region === "rk" ? "rk" : "");
const RK_CAP = 18;
const rkDone = (F: any) => F?.region === "rk" && (F._rk10 || ((F.rec || [0, 0, 0])[0] + (F.rec || [0, 0, 0])[1] + (F.rec || [0, 0, 0])[2]) >= 100);
const nm = (F: any) => String(F?.name || "?").trim();
async function postReleases(list: Release[], log: string[]) {
  for (const r of list) {
    const t = await sb.from("topics").insert({ forum: "press", title: r.title.slice(0, 120), author: r.author }).select("id").single();
    if (t.error) { log.push("press: " + t.error.message); return; }
    const p = await sb.from("posts").insert({ topic_id: t.data.id, author: r.author, body: r.body });
    if (p.error) { log.push("press: " + p.error.message); return; }
  }
}
const cardEntry = (F: any) => ({
  region: F.region || null, rec: F.rec, rating: F.rating || 0, status: F.status || 0, streak: F.streak || 0, earn: F.earn || 0, fans: F.fans || 0, ppv: F.ppv || 0,
  hist: (F.hist || []).slice(0, 25).map((h: any) => Object.fromEntries(["opp", "oh", "div", "belt", "date", "week", "res", "score", "icon", "ogym", "bout", "earned"].map((k) => [k, h[k] ?? null]))),
});
// gzip + base64 (bot-vs-bot reports are kept compressed in bouts.result_z)
async function gz(obj: unknown) {
  const st = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = new Uint8Array(await new Response(st).arrayBuffer());
  let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function all(q: () => any) { // page through a select
  const out: any[] = [];
  for (let from = 0; ; from += 1000) { const { data, error } = await q().range(from, from + 999); if (error) throw error; out.push(...data); if (data.length < 1000) return out; }
}

export async function handle(req: Request, client: any, C: any): Promise<Response> {
  sb = client;
  const t0 = Date.now();
  const url = new URL(req.url);
  // the caller must send the key kept in the private runner_key table (only pg_cron and the service role can read it)
  const { data: key } = await sb.from("runner_key").select("k").eq("id", 1).maybeSingle();
  if (!key?.k || req.headers.get("x-runner-key") !== key.k) return new Response("no", { status: 401 });
  // Fight day vs clock (owner, Nov 14, 2026): a card dated day D runs at 10:40 PM Central the night BEFORE (Sunday's card runs
  // Saturday at 10:45 PM). So the next card to run is always dated tomorrow, and the date rules below use that card day as "today";
  // the fight-time lead in humanNight and the 24-hour rule in restOk keep working unchanged (fighters who fought last night are booked tonight).
  const ck = chicago();
  let realToday = ck.date, mins = ck.mins;
  let today = addDays(realToday, 1);
  const upto = url.searchParams.get("upto"); // optional cap on which cards a forced pass may run (YYYY-MM-DD)
  const force = url.searchParams.get("force") === "1";
  const bookOnly = url.searchParams.get("book") === "1";
  let late = false;
  if (!force && !bookOnly && mins < LATE_UNTIL) {
    const { count } = await sb.from("bouts").select("id", { count: "exact", head: true }).eq("status", "scheduled").lte("fight_date", realToday);
    let need = !!count;
    if (!need) {
      const since = new Date(Date.now() - (mins + 80) * 60000).toISOString(); // from last night's 10:40 PM
      const rows = (await sb.from("league_runs").select("ran,note").gte("started_at", since)).data || [];
      need = rows.some((r: any) => (r.ran || 0) > 0) && !rows.some((r: any) => String(r.note || "").includes(NIGHT_DONE));
    }
    if (need) { late = true; realToday = addDays(realToday, -1); today = ck.date; mins = 23 * 60 + 59; }
  }
  // daytime: only book managers' fighters who have no bout yet
  let quick = !force && mins < 22 * 60 + 40;
  // a card whose day has already come and still has unfought bouts (it ran out of passes before midnight) is finished right away
  let catchUp = false; // daytime catch-up: only the overdue card(s), never tonight's card early
  if (quick && !bookOnly) {
    const { count } = await sb.from("bouts").select("id", { count: "exact", head: true }).eq("status", "scheduled").lte("fight_date", realToday);
    if (count) { quick = false; catchUp = true; }
  }
  if (quick) {
    const fh = await freeHumans(today, mins);
    const last = (await sb.from("league_runs").select("unmatched").not("unmatched", "is", null).order("id", { ascending: false }).limit(1).maybeSingle()).data;
    const known = new Set<string>(last?.unmatched || []);
    if (!fh.some((x) => !known.has(x))) return Response.json({ skipped: "not fight time, every manager's fighter is booked", today });
  }
  const { data: rid } = await sb.rpc("runner_begin");
  if (!rid) return Response.json({ skipped: "another pass is running" });
  const log: string[] = [];
  let ran = 0, booked = 0, vacated = 0, leftDue = 0, unmatched: string[] | null = null;
  const tonight: any[] = [];
  try {
    // 1) retired champions lose their belts
    const vac = await sb.rpc("vacate_retired_champs");
    if (vac.error) log.push("vacate: " + vac.error.message); else vacated = (vac.data || []).length;

    // load gyms
    const profs = await all(() => sb.from("profiles").select("id,gym,is_bot,coach_off,location,created_at,pro_start"));
    const P: Record<string, any> = Object.fromEntries(profs.map((p) => [p.id, p]));
    const states = await all(() => sb.from("gym_state").select("user_id,data"));
    const S: Record<string, any> = Object.fromEntries(states.map((s) => [s.user_id, s.data || {}]));
    for (const d of Object.values(S) as any[]) if (Array.isArray(d.roster)) d.roster = [...new Set(d.roster)]; // a fighter listed twice must not be booked twice (Dec 1, 2026 bug check)
    // Rookie titles (owner, Dec 1, 2026): 10 Rookie title wins closes the Rookies region for that fighter (counted from the bouts, never stored)
    const rkw = new Map<string, number>();
    for (const b of await all(() => sb.from("bouts").select("summary,red_user,red_fid,blue_user,blue_fid").eq("belt", RK_BELT).eq("status", "done"))) {
      if (b.summary?.w == null) continue; const x = b.summary.w === 0 ? pk(b.red_user, b.red_fid) : pk(b.blue_user, b.blue_fid); rkw.set(x, (rkw.get(x) || 0) + 1);
    }
    for (const [x, n] of rkw) if (n >= RK_TITLES) { const i = x.indexOf(":"), u = x.slice(0, i), k = x.slice(i + 1); const F = S[u]?.[k]; if (F) Object.defineProperty(F, "_rk10", { value: true, enumerable: false }); }
    // Winning gyms meet the pros (owner, Dec 5, 2026: "we haven't lost a fight this week... making it harder"): a manager's gym that won
    // ELITE_PCT+ of its last ELITE_N decided Contenders fights gets pro opponents (and the bots' smarter fight-night lines) for every
    // Contenders fighter, from his first fight. New and struggling gyms keep the regular field.
    const elite = new Set<string>();
    {
      const hb = (await sb.from("bouts").select("red_user,blue_user,summary,fight_date,id").eq("status", "done").eq("bot_only", false).is("region", null).order("fight_date", { ascending: false }).order("id", { ascending: false }).limit(3000)).data || [];
      const tally: Record<string, number[]> = {};
      for (const b of hb) {
        const w = b.summary?.w; if (w == null) continue;
        for (const [side, u] of [[0, b.red_user], [1, b.blue_user]] as [number, string][]) {
          const t = (tally[u] ||= []); if (t.length < ELITE_N) t.push(w === side ? 1 : 0);
        }
      }
      for (const [u, t] of Object.entries(tally)) if (t.length >= ELITE_MIN && t.reduce((a, b) => a + b, 0) / t.length > ELITE_PCT) elite.add(u);
    }
    // New gyms' first month (owner, Dec 6, 2026): gyms created from Dec 6 face regular bots in week 1, regular bots with the pros'
    // fight-night lines in week 2, pros from week 3. pro_start (commissioner flag: a recognized WeBL veteran) = pros from the first fight.
    const RAMP_FROM = "2026-12-06";
    const gymTier = (u: string) => { const pr = P[u]; if (!pr || pr.is_bot) return 0; if (pr.pro_start) return 2;
      const c = String(pr.created_at || "").slice(0, 10); if (!c || c < RAMP_FROM) return 0;
      const days = (Date.parse(realToday) - Date.parse(c)) / 864e5; return days >= 14 ? 2 : days >= 7 ? 1 : 0; };
    const proLevel = (u: string, F: any) => (F.rating || 0) >= PRO_RATING || (!F.region && !P[u]?.is_bot && (elite.has(u) || gymTier(u) >= 2));
    const proLinesFor = (u: string, F: any) => proLevel(u, F) || (!F.region && gymTier(u) >= 1);

    // 2) fight due bouts
    if (!bookOnly && !quick) {
      // title fights (owner, Dec 1, 2026): who holds which belt, so a level card goes to the defending champion
      const tb0 = await all(() => sb.from("bouts").select("id,div,region,belt,status,summary,fight_date,red_user,red_fid,blue_user,blue_fid").not("belt", "is", null).eq("status", "done"));
      const vac0 = (await sb.from("vacancies").select("belt,bout_id")).data || [];
      let H0 = holdersFrom(tb0, vac0);
      const due = await all(() => sb.from("bouts").select("*").eq("status", "scheduled").lte("fight_date", catchUp ? realToday : upto && upto < today ? upto : today).order("fight_date").order("id"));
      // managers' and title bouts first, so on a big card (390+ bouts, more than six passes hold) only bot-vs-bot bouts spill past midnight (Dec 6, 2026)
      due.sort((x: any, y: any) => (x.fight_date < y.fight_date ? -1 : x.fight_date > y.fight_date ? 1 : 0) || ((x.bot_only && !x.belt) ? 1 : 0) - ((y.bot_only && !y.belt) ? 1 : 0) || x.id - y.id);
      for (const B of due) {
        if (ran >= MAX_FIGHTS || Date.now() - t0 > FIGHT_BUDGET_MS) { leftDue++; continue; }

        const FA = S[B.red_user]?.[B.red_fid], FB = S[B.blue_user]?.[B.blue_fid];
        if (!FA || !FB) { log.push(`bout ${B.id}: fighter missing`); continue; }
        // fair-match rule at fight time too: a bot-vs-bot bout made fair a week ago can drift (a win in between adds ability points)
        const apOf = (F: any) => ["str", "kp", "spd", "agl", "chn", "cnd", "hgt", "cut"].reduce((t, k) => t + (+F[k] || 0), 0);
        if (B.bot_only && !B.belt && Math.abs(apOf(FA) - apOf(FB)) > 1) { await sb.from("bouts").update({ status: "cancelled" }).eq("id", B.id).eq("status", "scheduled"); log.push(`bout ${B.id}: cancelled, no longer a fair match`); continue; }
        try {
          // bots scout the opponent's public record and adjust tonight's plan
          const FA2 = P[B.red_user]?.is_bot ? { ...FA, plan: scoutedPlan(FA, gk(B.red_user), proLinesFor(B.blue_user, FB) ? { ...FB, rating: Math.max(FB.rating || 0, PRO_RATING) } : FB) || FA.plan } : FA;
          const FB2 = P[B.blue_user]?.is_bot ? { ...FB, plan: scoutedPlan(FB, gk(B.blue_user), proLinesFor(B.red_user, FA) ? { ...FA, rating: Math.max(FA.rating || 0, PRO_RATING) } : FA) || FB.plan } : FB;
          const o = fightOne(C, B, { F: FA2, gym: P[B.red_user]?.gym || "" }, { F: FB2, gym: P[B.blue_user]?.gym || "" }, champSide(B, H0));
          [[B.red_user, FA, 0], [B.blue_user, FB, 1]].forEach(([u, F0, i]: any) => {
            if (!P[u]?.is_bot) return;
            const A = o.after[i]; A.plan = F0.plan; // keep his own plan, then learn from the result
            const w = o.summary.w; learn(A, gk(u), w == null ? null : w === i, !o.summary.decision, o.en?.[i], o.en?.[1 - i]);
          });
          const { data, error } = await sb.rpc("commit_bout", { p_bout: B.id, p_summary: o.summary, p_result: o.result, p_mgr: o.mgr, p_after: o.after, p_cards: o.after.map(cardEntry) });
          if (error) { log.push(`bout ${B.id}: ${error.message}`); continue; }
          if (data === "done") {
            ran++;
            if (B.belt) { tb0.push({ ...B, status: "done", summary: o.summary }); H0 = holdersFrom(tb0, vac0); log.push(`title: bout ${B.id} (${B.belt}, ${B.div}${B.region ? " BK" : ""}) ${o.summary.w == null ? "draw" : "won by " + nm(o.summary.w === 0 ? FA : FB)}`); }
            if (o.full) { try { await sb.from("bouts").update({ result_z: await gz(o.full) }).eq("id", B.id); } catch (e) { log.push(`bout ${B.id} report: ${(e as Error).message}`); } }
            tonight.push({ B, o, FA, FB });
            // the Corner Coach writes each manager a private note on what went wrong and what to try (owner, Nov 15, 2026)
            if (!B.bot_only) for (const [u, F, O, i] of [[B.red_user, FA, FB, 0], [B.blue_user, FB, FA, 1]] as any) {
              if (P[u]?.is_bot || P[u]?.coach_off || !P[COACH_ID]) continue; // coach_off: the manager turned Corner Coach off (owner, Nov 20, 2026)
              try { const body = coachNote(C, B, o, i, F, O); if (body) { const m = await sb.from("messages").insert({ sender: COACH_ID, recipient: u, body }); if (m.error) log.push(`coach ${B.id}: ${m.error.message}`); } }
              catch (e) { log.push(`coach ${B.id}: ${(e as Error).message}`); }
            }
            // keep our in-memory copy current (retired fighters leave the roster)
            [[B.red_user, B.red_fid, o.after[0]], [B.blue_user, B.blue_fid, o.after[1]]].forEach(([u, k, F]: any) => {
              if (F.retireAfter) { S[u].roster = (S[u].roster || []).filter((x: string) => x !== k); delete S[u][k]; } else S[u][k] = F;
            });
          }
        } catch (e) { log.push(`bout ${B.id}: ${(e as Error).message}`); }
      }
    }

    // press releases about tonight's results: every fight with a manager's fighter, plus a few big bot results
    if (tonight.length) {
      const rel: Release[] = []; let botPosts = 0;
      for (const { B, o, FA, FB } of tonight) {
        const w = o.summary.w; if (w == null) continue;
        const Wu = w === 0 ? B.red_user : B.blue_user, Lu = w === 0 ? B.blue_user : B.red_user;
        const WF = w === 0 ? FA : FB, LF = w === 0 ? FB : FA;
        const vsHuman = !P[B.red_user]?.is_bot || !P[B.blue_user]?.is_bot;
        const ko = !o.summary.decision, rt = o.summary.ratings, upset = rt[w] <= rt[1 - w] - 2;
        if (!vsHuman && !(ko || upset)) continue;
        if (!vsHuman && (botPosts >= 4 || Math.random() < 0.5)) continue;
        const r = resultRelease({ botWon: !!P[Wu]?.is_bot, vsHuman, ko, upset, W: nm(WF), WG: P[Wu]?.gym || "", L: nm(LF), LG: P[Lu]?.gym || "", how: o.summary.how, authorWin: Wu, authorLose: Lu });
        if (r && P[r.author]?.is_bot) { rel.push(r); if (!vsHuman) botPosts++; }
      }
      await postReleases(rel, log);
    }

    // 3) book next bouts in the fight-night pass, right after tonight's fights (only once every due fight is done)
    const bookLater = !quick && !bookOnly && ran > 0 && Date.now() - t0 > BOOK_AFTER_FIGHTS_MS;
    if (bookLater && leftDue === 0) log.push("booking waits for the next pass (time budget)");
    if (leftDue === 0 && !bookLater && (quick || bookOnly || mins >= 22 * 60 + 40)) {
      if (!quick) log.unshift(NIGHT_DONE + (late ? " (after midnight)" : ""));
      const midnight = !quick;
      const open = await all(() => sb.from("bouts").select("id,red_user,red_fid,blue_user,blue_fid,bot_only,fight_date,belt").eq("status", "scheduled"));
      const busy = new Set<string>(); open.forEach((b) => { busy.add(pk(b.red_user, b.red_fid)); busy.add(pk(b.blue_user, b.blue_fid)); });
      // bot-vs-bot bouts after tonight can be broken up to give a manager's fighter an opponent
      const bump = new Map<string, { id: number; partner: string; date: string }>();
      const lastDate = new Map<string, string>(); // latest scheduled fight date per fighter
      open.forEach((b) => { [pk(b.red_user, b.red_fid), pk(b.blue_user, b.blue_fid)].forEach((k) => { if (!lastDate.has(k) || lastDate.get(k)! < b.fight_date) lastDate.set(k, b.fight_date); }); });
      open.forEach((b) => { if (b.bot_only && !b.belt && b.fight_date > today) { bump.set(pk(b.red_user, b.red_fid), { id: b.id, partner: pk(b.blue_user, b.blue_fid), date: b.fight_date }); bump.set(pk(b.blue_user, b.blue_fid), { id: b.id, partner: pk(b.red_user, b.red_fid), date: b.fight_date }); } });
      const cancelIds: number[] = [];
      // bot gyms keep PER_DIV active fighters per division in each region: retire the washed up, sign replacements
      const pubs = await all(() => sb.from("gym_public").select("user_id,data").in("user_id", Object.keys(S).filter((u) => P[u]?.is_bot)));
      const PUB: Record<string, any> = Object.fromEntries(pubs.map((r) => [r.user_id, r.data || {}]));
      const taken = new Set<string>(); Object.values(S).forEach((d: any) => (d.roster || []).forEach((k: string) => d[k]?.name && taken.add(nm(d[k]))));
      const allBots: any[] = []; Object.entries(S).forEach(([u, d]: any) => { if (P[u]?.is_bot) (d.roster || []).forEach((k: string) => d[k] && allBots.push({ u, k, F: d[k] })); });
      const mgmt: Release[] = []; let signed = 0, retiredN = 0, converted = 0;
      for (const [u, d] of Object.entries(S) as any) {
        const key = gk(u); if (!midnight || !P[u]?.is_bot || !PUB[u]) continue;
        let changed = false; const card = PUB[u];
        if (!GYMS[key]) {
          // small gyms keep their own size: a retiring fighter is replaced by a new one of the same style in the same division
          for (const k of [...(d.roster || [])]) {
            const F = d[k]; if (!F || busy.has(pk(u, k))) continue;
            const why = shouldRetire(F); if (!why) continue;
            const di = C.DIVS.findIndex((x: any) => x[0] === F.div); if (di < 0) continue;
            d.roster = d.roster.filter((x: string) => x !== k); delete d[k];
            d.retired = [{ ...F, fid: k, retiredOn: realToday, why }, ...(d.retired || [])];
            card.fighters = (card.fighters || []).filter((f: any) => f.id !== k);
            card.retired = [{ id: "r0", name: F.name, div: F.div, region: F.region || null, rec: F.rec, rating: F.rating || 0, status: F.status || 0, earn: F.earn || 0, fans: F.fans || 0, ppv: F.ppv || 0, hgt: F.hgt, home: F.home || "", titles: [], active: false, hist: [] }, ...(card.retired || [])].map((x: any, i: number) => ({ ...x, id: "r" + i }));
            retiredN++; changed = true;
            const t = typeOf(F) || (F.region === "bk" ? "BK Grinder" : "Slugger");
            const NF = makeFighter(C, t, F.div, C.DIVS[di][1], di ? C.DIVS[di - 1][1] : 0, key, taken, F.home || "", { a: rnd([-1, 0, 1]), d: rnd([-1, 0, 1]) });
            if (!NF) continue;
            NF.planName = F.planName || NF.planName;
            const nk = "f" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
            d[nk] = NF; d.roster = [...d.roster, nk];
            card.fighters = [...(card.fighters || []), { id: nk, region: NF.region || null, name: NF.name, nick: NF.nick, home: NF.home, div: NF.div, hgt: NF.hgt, w: C.natWeight(NF), mw: C.minWeight(NF),
              rec: [0, 0, 0, 0], hist: [], train: NF.train, active: true, rating: 0, status: 0, streak: 0, titles: [], earn: 0, fans: 0, ppv: 0 }];
            signed++;
          }
          if (changed) {
            const a = await sb.from("gym_state").update({ data: d }).eq("user_id", u);
            const b = await sb.from("gym_public").update({ data: card }).eq("user_id", u);
            if (a.error || b.error) log.push(`roster ${P[u].gym}: ${(a.error || b.error)!.message}`);
          }
          continue;
        }
        for (const reg of (isRkKey(key) ? ["rk"] : (GYMS[key].regions || ["", "bk"]))) /* bc/bd (owner, Nov 17, 2026) are Contenders-only */ for (let di = 0; di < C.DIVS.length; di++) {
          const [div, lim] = C.DIVS[di], prev = di ? C.DIVS[di - 1][1] : 0;
          // pro fighters (signed on demand for climbing managers) retire like everyone else but don't count toward the five
          const every = () => (d.roster || []).filter((k: string) => d[k] && d[k].div === div && regOf(d[k]) === reg);
          const proGym = !!GYMS[key]?.pro; // pro gyms (owner, Nov 29, 2026): every fighter is a pro and counts toward the roster
          const mine = () => proGym ? every() : every().filter((k: string) => !d[k].pro);
          for (const k of every()) {
            const F = d[k], why = busy.has(pk(u, k)) ? null : shouldRetire(F); if (!why) continue;
            d.roster = d.roster.filter((x: string) => x !== k); delete d[k];
            d.retired = [{ ...F, fid: k, div, retiredOn: realToday, why }, ...(d.retired || [])];
            card.fighters = (card.fighters || []).filter((f: any) => f.id !== k);
            card.retired = [{ id: "r0", name: F.name, div, region: F.region || null, rec: F.rec, rating: F.rating || 0, status: F.status || 0, earn: F.earn || 0, fans: F.fans || 0, ppv: F.ppv || 0, hgt: F.hgt, home: F.home || "", titles: [], active: false, hist: [] }, ...(card.retired || [])].map((x: any, i: number) => ({ ...x, id: "r" + i }));
            changed = true; retiredN++;
          }
          // pro gyms convert their regular Contenders fighters to pros (owner, Dec 7, 2026: "we have to make it harder"; all 270 pros were
          // status 0-1, so climbing managers found no status-fair pro). Same total points, record, rating, status and history; pro build and plan.
          if (proGym && reg === "") for (const k of every()) {
            const F = d[k]; if (F.pro) continue; const t0 = typeOf(F); if (!t0 || !REG_TYPES.includes(t0)) continue;
            const tot = ["str", "kp", "spd", "agl", "chn", "cnd", "hgt", "cut"].reduce((t, x) => t + (+F[x] || 0), 0);
            const NF = makeFighter(C, "Pro " + t0, div, lim, prev, key, taken, F.home || "", { ...(F.gene || {}) }, false, tot);
            if (!NF) continue;
            for (const x of ["str", "kp", "spd", "agl", "chn", "cnd", "hgt", "cut", "build"]) F[x] = NF[x];
            Object.assign(F, { bt: NF.bt, gene: NF.gene, plan: NF.plan, train: NF.train, pro: true }); delete F.train2; delete F.train3;
            const ce = (card.fighters || []).find((f: any) => f.id === k); if (ce) Object.assign(ce, { hgt: F.hgt, w: C.natWeight ? C.natWeight(F) : ce.w, mw: C.minWeight(F) });
            changed = true; converted++;
          }
          const types = reg === "bk" ? BK_TYPES : proGym ? PRO_TYPES : REG_TYPES;
          let guard = 0;
          while (mine().length < (reg === "rk" ? RK_PER_DIV : PER_DIV) && guard++ < 10) {
            const have = mine().map((k: string) => typeOf(d[k]));
            const t = [...types].sort((a, b) => have.filter((x: any) => x === a).length - have.filter((x: any) => x === b).length)[0];
            // inherit the plan gene of the best fighter of this type in this division and region, with a small mutation
            const peers = allBots.filter((x) => x.F.div === div && regOf(x.F) === reg && typeOf(x.F) === t && (x.F.rec[0] + x.F.rec[1] + x.F.rec[2]) >= 3)
              .sort((a, b) => (b.F.rec[0] - b.F.rec[1]) - (a.F.rec[0] - a.F.rec[1]));
            const g = { ...(peers[0] ? defaultGene(peers[0].F, gk(peers[0].u)) : defaultGene({}, key)) };
            if (Math.random() < 0.5) { const k = rnd(reg === "rk" ? ["a", "d"] : ["a", "d", "p"]) as "a" | "d" | "p"; g[k] = (g[k] || 0) + rnd([-1, 1]); }
            if (proGym && reg === "bk") g.p = Math.max(g.p || 0, 1); // tested: BK pace +1 wins about 58% vs the regular BK field
            if (reg === "rk") delete g.p; else if (g.p != null) g.p = reg === "bk" ? Math.max(0, Math.min(1, g.p)) : Math.max(-2, Math.min(3, g.p));
            const home = rnd(GYMS[key].towns);
            const NF = makeFighter(C, t, div, lim, prev, key, taken, home, g, reg === "rk");
            if (!NF) { log.push(`could not build a ${t} for ${P[u].gym} at ${div}`); break; }
            const nk = "n" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
            d[nk] = NF; d.roster = [...(d.roster || []), nk];
            card.fighters = [...(card.fighters || []), { id: nk, region: NF.region || null, name: NF.name, nick: NF.nick, home, div, hgt: NF.hgt, w: C.natWeight ? C.natWeight(NF) : 0, mw: C.minWeight(NF),
              rec: [0, 0, 0, 0], hist: [], train: NF.train, active: true, rating: 0, status: 0, streak: 0, titles: [], earn: 0, fans: 0, ppv: 0 }];
            allBots.push({ u, k: nk, F: NF });
            changed = true; signed++;
          }
        }
        if (changed) {
          const a = await sb.from("gym_state").update({ data: d }).eq("user_id", u);
          const b = await sb.from("gym_public").update({ data: card }).eq("user_id", u);
          if (a.error || b.error) log.push(`roster ${P[u].gym}: ${(a.error || b.error)!.message}`);
        }
      }
      if (signed || retiredN || converted) log.push(`bots: ${retiredN} retired, ${signed} signed, ${converted} made pros`);
      const recent = await recentFights(today);
      const free = (bot: boolean) => {
        const out: any[] = [];
        for (const [u, d] of Object.entries(S)) {
          if (!P[u] || !!P[u].is_bot !== bot) continue;
          for (const k of (d.roster || [])) { const F = d[k]; if (F && F.div && !rkDone(F) && !busy.has(pk(u, k)) && restOk(recent, pk(u, k), today, mins)) out.push({ u, k, F, gym: P[u].gym, reg: regOf(F) }); }
        }
        return out;
      };
      const rows: any[] = [];
      const book = (a: any, b: any, date: string, botOnly: boolean) => {
        const ra = a.F.rating || 0, rb = b.F.rating || 0, contender = Math.max(ra, rb) >= 8; // arena + TV from rating 8 (owner, Dec 5, 2026: realistic earnings; was 3)
        const v: any = C.pickVenue(C.venueTier(a.F.div, ra, rb, null, 1, contender));
        v.tv = C.broadcastTier(null, 1, contender);
        rows.push({ fight_date: date, div: a.F.div, red_user: a.u, red_fid: a.k, blue_user: b.u, blue_fid: b.k, belt: null, rounds: a.reg === "bk" ? 25 : 12, region: a.reg || null, status: "scheduled", venue: v, bot_only: botOnly });
        busy.add(pk(a.u, a.k)); busy.add(pk(b.u, b.k));
      };
      const allBotList: any[] = [];
      for (const [u, d] of Object.entries(S) as any) if (P[u]?.is_bot) for (const k of (d.roster || [])) { const F = d[k]; if (F && F.div && !rkDone(F)) allBotList.push({ u, k, F, gym: P[u].gym, reg: regOf(F) }); }
      const rkGyms = Object.keys(S).filter((u) => P[u]?.is_bot && isRkKey(gk(u)) && PUB[u]);
      let rkTurn = 0;
      const signRookieFor = async (h: any, total: number) => {
        if (!rkGyms.length) return null;
        const u = rkGyms[rkTurn++ % rkGyms.length], key = gk(u), d = S[u], card = PUB[u];
        const di = C.DIVS.findIndex((x: any) => x[0] === h.F.div); if (di < 0) return null;
        const t = rnd(REG_TYPES), home = rnd(GYMS[key].towns);
        const NF = makeFighter(C, t, h.F.div, C.DIVS[di][1], di ? C.DIVS[di - 1][1] : 0, key, taken, home, defaultGene({}, key), true, total);
        if (!NF) { log.push(`could not build a ${total}-point rookie for ${nm(h.F)}`); return null; }
        const nk = "n" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
        d[nk] = NF; d.roster = [...(d.roster || []), nk];
        card.fighters = [...(card.fighters || []), { id: nk, region: "rk", name: NF.name, nick: NF.nick, home, div: NF.div, hgt: NF.hgt, w: C.natWeight ? C.natWeight(NF) : 0, mw: C.minWeight(NF),
          rec: [0, 0, 0, 0], hist: [], train: NF.train, active: true, rating: 0, status: 0, streak: 0, titles: [], earn: 0, fans: 0, ppv: 0 }];
        const a1 = await sb.from("gym_state").update({ data: d }).eq("user_id", u), b1 = await sb.from("gym_public").update({ data: card }).eq("user_id", u);
        if (a1.error || b1.error) { log.push(`rookie signing ${P[u].gym}: ${(a1.error || b1.error)!.message}`); return null; }
        const x = { u, k: nk, F: NF, gym: P[u].gym, reg: "rk" }; allBotList.push(x); signed++;
        log.push(`${P[u].gym} signed ${NF.name} (${total} pts) to face ${nm(h.F)}`);
        return x;
      };
      // Pro fighters (owner, Nov 23, 2026: "make the opponents a little bit harder", "harder as they climb"): a manager's
      // Contenders fighter rated PRO_RATING or more meets the big gyms' pro fighters (efficient builds, smarter plans); if
      // none is free and fair, a big gym signs one built to his size (same total ability points). Newcomers are unchanged.
      const proGyms = Object.keys(S).filter((u) => P[u]?.is_bot && PUB[u] && /^b[4-9a-d]$/.test(gk(u)));
      let proTurn = Math.floor(Math.random() * 100);
      const signProFor = async (h: any, total: number) => {
        if (!proGyms.length) return null;
        const u = proGyms[proTurn++ % proGyms.length], key = gk(u), d = S[u], card = PUB[u];
        const di = C.DIVS.findIndex((x: any) => x[0] === h.F.div); if (di < 0) return null;
        const t = rnd(PRO_TYPES), home = rnd(GYMS[key].towns);
        const NF = makeFighter(C, t, h.F.div, C.DIVS[di][1], di ? C.DIVS[di - 1][1] : 0, key, taken, home, { a: 0, d: 0 }, false, total);
        if (!NF) { log.push(`could not build a ${total}-point pro for ${nm(h.F)}`); return null; }
        const nk = "p" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
        d[nk] = NF; d.roster = [...(d.roster || []), nk];
        card.fighters = [...(card.fighters || []), { id: nk, region: null, name: NF.name, nick: NF.nick, home, div: NF.div, hgt: NF.hgt, w: C.natWeight ? C.natWeight(NF) : 0, mw: C.minWeight(NF),
          rec: [0, 0, 0, 0], hist: [], train: NF.train, active: true, rating: 0, status: 0, streak: 0, titles: [], earn: 0, fans: 0, ppv: 0 }];
        const a1 = await sb.from("gym_state").update({ data: d }).eq("user_id", u), b1 = await sb.from("gym_public").update({ data: card }).eq("user_id", u);
        if (a1.error || b1.error) { log.push(`pro signing ${P[u].gym}: ${(a1.error || b1.error)!.message}`); return null; }
        const x = { u, k: nk, F: NF, gym: P[u].gym, reg: "" }; allBotList.push(x); signed++;
        log.push(`${P[u].gym} signed ${NF.name} (${t}, ${total} pts) to face ${nm(h.F)}`);
        return x;
      };
      // Elite gyms meet the Technicians (owner, Dec 17, 2026: "make it way harder for me... I'm still way above 90%"): the bot booked
      // against an elite gym's Contenders fighter is rebuilt as a Pro Technician first (same total points, name, record, rating, status,
      // history; new build and plan), like the pro gyms' conversions. Saved right away.
      const makeTech = async (b: any) => {
        const F = b.F, di = C.DIVS.findIndex((x: any) => x[0] === F.div); if (di < 0 || F.bt === "Pro Technician" || F.region) return;
        const tot = ["str", "kp", "spd", "agl", "chn", "cnd", "hgt", "cut"].reduce((t, x) => t + (+F[x] || 0), 0);
        const NF = makeFighter(C, "Pro Technician", F.div, C.DIVS[di][1], di ? C.DIVS[di - 1][1] : 0, gk(b.u), new Set([F.name]), F.home || "", { a: 0, d: 0 }, false, tot);
        if (!NF) return;
        for (const x of ["str", "kp", "spd", "agl", "chn", "cnd", "hgt", "cut", "build"]) F[x] = NF[x];
        Object.assign(F, { bt: NF.bt, gene: NF.gene, plan: NF.plan, train: NF.train, pro: true }); delete F.train2; delete F.train3;
        const card = PUB[b.u], ce = card && (card.fighters || []).find((f: any) => f.id === b.k); if (ce) Object.assign(ce, { hgt: F.hgt, w: C.natWeight ? C.natWeight(F) : ce.w, mw: C.minWeight(F) });
        const a1 = await sb.from("gym_state").update({ data: S[b.u] }).eq("user_id", b.u), b1 = card ? await sb.from("gym_public").update({ data: card }).eq("user_id", b.u) : { error: null };
        if (a1.error || b1.error) log.push(`technician ${P[b.u].gym}: ${(a1.error || b1.error)!.message}`); else techN++;
      };
      let techN = 0;
      // Fair matchmaking (owner, Nov 12, 2026): never more than 1 ability point apart in total (STR+KP+SPD+AGL+CHN+CND+HGT+CUT);
      // then the same status, closest rating (18/18 meets 18/18, then 17/18, 16/18...), then status 1 apart, and so on.
      // Nobody fit? He waits for the next night's booking instead of getting an unfair fight.
      const AP = (F: any) => ["str", "kp", "spd", "agl", "chn", "cnd", "hgt", "cut"].reduce((t, k) => t + (+F[k] || 0), 0);
      const fair = (a: any, b: any) => Math.abs(AP(a.F) - AP(b.F)) <= 1;
      const gap = (a: any, b: any) => Math.abs((a.F.status || 0) - (b.F.status || 0)) * 100 + Math.abs((a.F.rating || 0) - (b.F.rating || 0));
      // title fights (owner, Dec 1, 2026): booked before everything else in the fight-night pass, under the same fair-match rule
      if (midnight) try {
        const tb = await all(() => sb.from("bouts").select("id,div,region,belt,status,summary,fight_date,red_user,red_fid,blue_user,blue_fid").not("belt", "is", null).neq("status", "cancelled"));
        const vacs = (await sb.from("vacancies").select("belt,bout_id")).data || [];
        const H = holdersFrom(tb, vacs);
        const kb = (reg: string, div: string, bl: string) => reg + "|" + div + "|" + bl;
        const beltBooked = new Set<string>();
        tb.filter((b) => b.status === "scheduled").forEach((b) => String(b.belt).split("/").forEach((bl) => beltBooked.add(kb(b.region || "", b.div, bl))));
        const everOpen = new Set<string>(); tb.forEach((b) => { if (String(b.belt).split("/").some((bl) => WORLD.includes(bl))) everOpen.add((b.region || "") + "|" + b.div); });
        // Golden Gloves graduates: anyone who has held a Golden Gloves belt (first in line for a world title shot)
        const ggEver = new Set<string>(); tb.forEach((b) => { if (b.status === "done" && b.summary?.w != null && String(b.belt).split("/").some((bl) => GG.includes(bl))) ggEver.add(b.summary.w === 0 ? pk(b.red_user, b.red_fid) : pk(b.blue_user, b.blue_fid)); });
        // a Golden Gloves champion who reaches status 28 graduates: the belt goes vacant for the next man
        for (const [key, h] of Object.entries(H)) {
          const [reg, div, bl] = key.split("|"); if (!GG.includes(bl) || beltBooked.has(key)) continue;
          const F = S[h.u]?.[h.k];
          if (F && (F.status || 0) < WORLD_STATUS) continue;
          const why = F ? "Golden Gloves champion reached status 18 and moved up to the world title picture" : "Golden Gloves champion retired";
          const ins = await sb.from("vacancies").insert({ div, belt: bl, bout_id: h.bout, user_id: h.u, fid: h.k, reason: why });
          if (ins.error) log.push(`vacate ${bl} ${div}: ${ins.error.message}`); else { delete H[key]; log.push(`title: ${bl} ${div}${reg ? " BK" : ""} vacated (${F ? nm(F) + " graduated" : "champion gone"})`); }
        }
        for (const [key, h] of Object.entries(H)) {
          const [reg, div, bl] = key.split("|"); if (bl !== RK_BELT || beltBooked.has(key)) continue;
          const F = S[h.u]?.[h.k]; const gone = !F || !(S[h.u].roster || []).includes(h.k) || F.retireAfter || F.deleteAfter;
          if (!gone && F.region === "rk" && !rkDone(F)) continue;
          const ins = await sb.from("vacancies").insert({ div, belt: bl, bout_id: h.bout, user_id: h.u, fid: h.k, reason: gone ? "Rookie champion retired" : "Rookie champion finished his rookie career" });
          if (ins.error) log.push(`vacate ${bl} ${div}: ${ins.error.message}`); else { delete H[key]; log.push(`title: Rookie ${div} vacated (${F ? nm(F) : "champion gone"})`); }
        }
        const reqs = await all(() => sb.from("title_requests").select("*").in("status", ["pending", "accepted"]));
        const done: [number, string][] = [], newReqs: any[] = [], msgs: any[] = [], titleRel: any[] = [];
        for (const r of reqs) if (r.kind === "challenge" && Date.parse(r.created_at) < Date.now() - 42 * 864e5) done.push([r.id, "expired"]);
        const holds = (reg: string, div: string, u: string, k: string, set: string[]) => set.filter((bl) => { const h = H[kb(reg, div, bl)]; return h && h.u === u && h.k === k; });
        const pool: Record<string, any[]> = {};
        for (const [u, d] of Object.entries(S) as any) {
          if (!P[u]) continue;
          for (const k of (d.roster || [])) {
            const F = d[k]; if (!F || !F.div || F.retireAfter || F.deleteAfter) continue;
            const reg = regOf(F); if (reg === "rk" && rkDone(F)) continue; // a finished rookie is out of the Rookie title picture
            (pool[reg + "|" + F.div] ||= []).push({ u, k, F, gym: P[u].gym, reg, coast: coastOf(u, P[u].location) });
          }
        }
        const isFree = (x: any) => !busy.has(pk(x.u, x.k)) && restOk(recent, pk(x.u, x.k), today, mins);
        const order = (a: any, b: any) => (b.F.status || 0) - (a.F.status || 0) || (b.F.rating || 0) - (a.F.rating || 0) || Math.random() - .5;
        const bookTitle = (a: any, b: any, date: string, belt: string) => {
          const ra = a.F.rating || 0, rb = b.F.rating || 0, gg = belt.startsWith("GG") || belt === RK_BELT;
          const v: any = C.pickVenue(C.venueTier(a.F.div, ra, rb, belt, 1, true)); v.tv = gg ? "tv" : C.broadcastTier(belt, 1, true);
          rows.push({ fight_date: date, div: a.F.div, red_user: a.u, red_fid: a.k, blue_user: b.u, blue_fid: b.k, belt, rounds: a.reg === "bk" ? 25 : 12, region: a.reg || null, status: "scheduled", venue: v, bot_only: !!(P[a.u]?.is_bot && P[b.u]?.is_bot) });
          for (const x of [a, b]) { busy.add(pk(x.u, x.k)); lastDate.set(pk(x.u, x.k), date); }
          belt.split("/").forEach((bl) => beltBooked.add(kb(a.reg, a.F.div, bl)));
          log.push(`title: ${belt} ${a.F.div}${a.reg === "bk" ? " BK" : ""} ${date}: ${nm(a.F)} (${a.gym}) vs ${nm(b.F)} (${b.gym})`);
        };
        // best fair partner for a from list (different gym), or null
        const partner = (a: any, list: any[]) => { const c = list.filter((b) => b !== a && b.gym !== a.gym && isFree(b) && fair(a, b)); c.sort((x, y) => gap(a, x) - gap(a, y) || order(x, y)); return c[0] || null; };
        for (const [pkey, list] of Object.entries(pool)) {
          const [reg, div] = pkey.split("|");
          const date = humanNight(C, div, today, mins); if (!date) continue;
          const due = (h: any) => addDays(h.date, DEFEND_DAYS) <= date;
          const champOf = (bl: string) => { const h = H[kb(reg, div, bl)]; return h ? list.find((x) => x.u === h.u && x.k === h.k) : undefined; };
          if (reg === "rk") { // Rookie title (owner, Dec 1, 2026): one belt per weight class, defended every 2 weeks
            if (beltBooked.has(kb(reg, div, RK_BELT))) continue;
            const h = H[kb(reg, div, RK_BELT)];
            const cs = list.filter((x) => isFree(x) && (x.F.status || 0) >= RK_CAP && !(h && h.u === x.u && h.k === x.k)).sort(order); // only rookies at 18/18 fight for it (owner, Dec 5, 2026)
            if (h) { const c = champOf(RK_BELT); if (!c || !isFree(c) || !due(h)) continue; const opp = partner(c, cs); if (opp) bookTitle(c, opp, date, RK_BELT); }
            else for (const a of cs) { const b = partner(a, cs); if (b) { bookTitle(a, b, date, RK_BELT); break; } }
            continue;
          }
          // --- world titles, mandatory challengers, challenges, call-outs and the Contenders Crown (owner, Dec 1, 2026) ---
          const top = list.filter((x) => (x.F.status || 0) >= WORLD_STATUS);
          if (everOpen.has(pkey) || top.length >= OPEN_COUNT) {
            const ALL = [...WORLD, "Crown"];
            const worldHolder = (x: any) => holds(reg, div, x.u, x.k, ALL).length > 0;
            const contenders = () => top.filter((x) => isFree(x) && !worldHolder(x)).sort((a, b) => (ggEver.has(pk(b.u, b.k)) ? 1 : 0) - (ggEver.has(pk(a.u, a.k)) ? 1 : 0) || order(a, b));
            const findX = (u: string, k: string) => list.find((x) => x.u === u && x.k === k);
            const myReqs = reqs.filter((r) => r.div === div && (r.region || "") === reg);
            const beltsOf = (c: any) => holds(reg, div, c.u, c.k, ALL).sort();
            const anyBooked = (c: any) => beltsOf(c).some((x) => beltBooked.has(kb(reg, div, x)));
            const lastTitle = (c: any) => beltsOf(c).map((bl) => H[kb(reg, div, bl)].date).sort().pop() || "0000";
            const defensesOf = (c: any) => Math.max(0, ...beltsOf(c).map((bl) => H[kb(reg, div, bl)].defenses));
            const champs = [...new Map(ALL.map((bl) => champOf(bl)).filter(Boolean).map((c: any) => [pk(c.u, c.k), c])).values()] as any[];
            const undisputed = (c: any) => WORLD.every((bl) => holds(reg, div, c.u, c.k, [bl]).length);
            // 1) the Contenders Crown: an undisputed champion fights the #1 contender for it; the Crown holder defends monthly vs the best man at 25+
            for (const c of champs) {
              if (!isFree(c) || anyBooked(c)) continue;
              const crown = holds(reg, div, c.u, c.k, ["Crown"]).length > 0;
              if (!crown && !undisputed(c)) continue;
              if (addDays(lastTitle(c), crown ? CROWN_DAYS : DEFEND_DAYS) > date) continue;
              const cs = contenders(), elite = cs.filter((x) => (x.F.status || 0) >= CROWN_STATUS);
              const opp = partner(c, crown && elite.length ? elite : cs) || partner(c, cs);
              if (!opp) { log.push(`title: no fair challenger for the ${div} Crown fight (${nm(c.F)})`); continue; }
              bookTitle(c, opp, date, [...new Set([...beltsOf(c), "Crown"])].sort().join("/"));
            }
            // 2) call-outs the other champion accepted, then forced unification (two champions with 2+ defenses each)
            for (const r of myReqs.filter((r) => r.kind === "callout" && r.status === "accepted")) {
              const a = findX(r.from_user, r.from_fid), b = findX(r.to_user, r.to_fid);
              if (!a || !b || !worldHolder(a) || !worldHolder(b)) { done.push([r.id, "expired"]); continue; }
              if (!isFree(a) || !isFree(b) || anyBooked(a) || anyBooked(b) || !fair(a, b)) continue;
              bookTitle(a, b, date, [...new Set([...beltsOf(a), ...beltsOf(b)])].sort().join("/")); done.push([r.id, "booked"]);
            }
            const ready = champs.filter((c) => isFree(c) && !anyBooked(c) && !undisputed(c) && !holds(reg, div, c.u, c.k, ["Crown"]).length && defensesOf(c) >= UNIFY_DEFENSES && addDays(lastTitle(c), DEFEND_DAYS) <= date);
            if (ready.length >= 2 && fair(ready[0], ready[1])) bookTitle(ready[0], ready[1], date, [...new Set([...beltsOf(ready[0]), ...beltsOf(ready[1])])].sort().join("/"));
            // 3) defenses: an overdue challenge (4 weeks) first, then every 2nd defense the mandatory #1 contender, otherwise the champion's pick
            for (const bl of WORLD) {
              if (beltBooked.has(kb(reg, div, bl))) continue;
              const h = H[kb(reg, div, bl)];
              if (h) {
                const c = champOf(bl); if (!c || !isFree(c) || anyBooked(c) || undisputed(c) || holds(reg, div, c.u, c.k, ["Crown"]).length) continue;
                if (addDays(lastTitle(c), DEFEND_DAYS) > date) continue;
                const mine = beltsOf(c), cs = contenders();
                const ok = (x: any) => x && cs.includes(x) && x.gym !== c.gym && fair(c, x);
                const chal = myReqs.filter((r) => r.kind === "challenge" && r.status === "pending" && mine.includes(r.belt) && r.to_user === c.u && r.to_fid === c.k)
                  .sort((a, b) => a.created_at.localeCompare(b.created_at));
                const overdue = chal.find((r) => Date.parse(r.created_at) <= Date.now() - CHALLENGE_DAYS * 864e5 && ok(findX(r.from_user, r.from_fid)));
                const mandatory = (h.defenses + 1) % 2 === 0;
                let opp: any = null, used: any = null;
                if (overdue) { opp = findX(overdue.from_user, overdue.from_fid); used = overdue; }
                else if (mandatory) opp = partner(c, cs);
                else if (P[c.u]?.is_bot) { // the other gyms answer the oldest fair challenge, or pick from the top 5
                  used = chal.find((r) => ok(findX(r.from_user, r.from_fid))); opp = used ? findX(used.from_user, used.from_fid) : null;
                  if (!opp) { const t5 = cs.slice(0, 5).filter(ok); opp = t5.length ? t5[Math.floor(Math.random() * t5.length)] : partner(c, cs); }
                } else { // a manager's champion: his pick, or the mandatory after a 48-hour window
                  const pick = myReqs.find((r) => r.kind === "pick" && r.status === "pending" && r.from_user === c.u && r.from_fid === c.k);
                  if (pick && ok(findX(pick.to_user, pick.to_fid))) { opp = findX(pick.to_user, pick.to_fid); used = pick; }
                  else {
                    const win = myReqs.find((r) => r.kind === "window" && r.status === "pending" && r.from_user === c.u && r.from_fid === c.k);
                    if (!win) { newReqs.push({ kind: "window", div, region: reg || null, belt: mine.join("/"), from_user: c.u, from_fid: c.k });
                      msgs.push({ sender: COACH_ID, recipient: c.u, body: `TITLE DEFENSE DUE: your ${mine.join("/")} champion ${nm(c.F)} is due to defend. You have 48 hours to choose his challenger from the top 5 contenders on his fighter page; otherwise the league books the #1 contender.` }); continue; }
                    if (Date.parse(win.created_at) > Date.now() - PICK_HOURS * 36e5) continue;
                    opp = partner(c, cs); done.push([win.id, "expired"]);
                  }
                }
                if (!opp || !ok(opp)) { log.push(`title: no fair challenger for ${bl} ${div}${reg ? " BK" : ""} champion ${nm(c.F)}`); continue; }
                bookTitle(c, opp, date, mine.join("/")); if (used) done.push([used.id, "booked"]);
                myReqs.filter((r) => r.kind === "window" && r.status === "pending" && r.from_user === c.u && r.from_fid === c.k).forEach((r) => done.push([r.id, "booked"]));
              } else { // vacant: the two best free contenders, Golden Gloves graduates first
                const cs = contenders(); let ok2 = false;
                for (const a of cs) { const b = partner(a, cs); if (b) { bookTitle(a, b, date, bl); ok2 = true; break; } }
                if (!ok2 && cs.length) log.push(`title: no fair pair for vacant ${bl} ${div}${reg ? " BK" : ""}`);
              }
            }
            // 4) the other gyms play the game too: top-5 contenders challenge, champions call each other out
            const t5 = contenders().slice(0, 5);
            for (const x of t5) {
              if (!P[x.u]?.is_bot || Math.random() > 0.25) continue;
              const tgt = WORLD.map((bl) => [bl, champOf(bl)] as any).filter(([, c]: any) => c && c.gym !== x.gym && fair(c, x));
              if (!tgt.length || myReqs.some((r) => r.kind === "challenge" && r.status === "pending" && r.from_user === x.u && r.from_fid === x.k)) continue;
              const [bl, c] = tgt[Math.floor(Math.random() * tgt.length)];
              newReqs.push({ kind: "challenge", div, region: reg || null, belt: bl, from_user: x.u, from_fid: x.k, to_user: c.u, to_fid: c.k });
              titleRel.push({ author: x.u, title: nm(x.F), body: `${nm(x.F)} has filed a challenge for ${nm(c.F)}'s ${bl} title. "I'm next in line and everybody knows it."` });
              if (!P[c.u]?.is_bot) msgs.push({ sender: COACH_ID, recipient: c.u, body: `TITLE CHALLENGE: ${nm(x.F)} (${x.gym}) has challenged your ${bl} champion ${nm(c.F)}. A challenge must be faced within 4 weeks, or the league orders the fight.` });
            }
            for (const c of champs) {
              if (!P[c.u]?.is_bot || defensesOf(c) < 1 || Math.random() > 0.2 || undisputed(c)) continue;
              if (myReqs.some((r) => r.kind === "callout" && ["pending", "accepted"].includes(r.status) && r.from_user === c.u && r.from_fid === c.k)) continue;
              const others = champs.filter((o) => o !== c && o.gym !== c.gym && fair(c, o)); if (!others.length) continue;
              const o = others[0], ob = beltsOf(o)[0];
              newReqs.push({ kind: "callout", div, region: reg || null, belt: ob, from_user: c.u, from_fid: c.k, to_user: o.u, to_fid: o.k, status: P[o.u]?.is_bot ? "accepted" : "pending" });
              titleRel.push({ author: c.u, title: nm(c.F), body: `${nm(c.F)} calls out ${nm(o.F)}: "Two belts, one man. Let's find out who the real champion is."` });
              if (!P[o.u]?.is_bot) msgs.push({ sender: COACH_ID, recipient: o.u, body: `CALLED OUT: ${beltsOf(c).join("/")} champion ${nm(c.F)} (${c.gym}) wants a unification fight with your ${ob} champion ${nm(o.F)}. Accept or decline on your fighter's page.` });
            }
            // the other gyms answer a manager's call-out right away (they always accept)
            for (const r of myReqs.filter((r) => r.kind === "callout" && r.status === "pending" && P[r.to_user]?.is_bot)) done.push([r.id, "accepted"]);
          }
          // --- Golden Gloves East and West (status 18-27) ---
          for (const bl of GG) {
            if (beltBooked.has(kb(reg, div, bl))) continue;
            const coast = list.filter((x) => x.coast === bl && (x.F.status || 0) >= GG_STATUS && (x.F.status || 0) < WORLD_STATUS);
            const h = H[kb(reg, div, bl)];
            const cs = coast.filter((x) => isFree(x) && !(h && h.u === x.u && h.k === x.k)).sort(order);
            if (h) {
              const c = champOf(bl); if (!c || !isFree(c) || !due(h)) continue;
              const opp = partner(c, cs); if (opp) bookTitle(c, opp, date, bl);
            } else {
              for (const a of cs) { const b = partner(a, cs); if (b) { bookTitle(a, b, date, bl); break; } }
            }
          }
        }
        for (const [id, st] of done) await sb.from("title_requests").update({ status: st, answered_at: new Date().toISOString() }).eq("id", id);
        if (newReqs.length) { const x = await sb.from("title_requests").insert(newReqs); if (x.error) log.push(`title requests: ${x.error.message}`); }
        if (msgs.length) { const x = await sb.from("messages").insert(msgs); if (x.error) log.push(`title messages: ${x.error.message}`); }
        if (titleRel.length) await postReleases(titleRel.slice(0, 6), log);
      } catch (e) { log.push(`titles: ${(e as Error).message}`); }
      // humans first: the fairest bot in his division and region, preferring bots he hasn't fought and a different gym than last time
      unmatched = [];
      const humanPool = free(false);
      for (const h of humanPool) {
        if (busy.has(pk(h.u, h.k))) continue; // already booked by another manager's fighter above
        if (h.F.deleteAfter) continue;
        // Rookies book exactly like Contenders (owner, Dec 4, 2026: "everything has to be the same... rookies get scheduled like contenders"): no fast debut, no extra nights
        const date = humanNight(C, h.F.div, today, mins); if (!date) continue;
        const seen = new Set((h.F.hist || []).filter((x: any) => x.bout).map((x: any) => x.opp + "|" + x.ogym));
        const lastGym = ((h.F.hist || []).find((x: any) => x.bout) || {}).ogym;
        // a bot is open if he's free, or his last booked fight is 3+ days before this one, or his bot-vs-bot bout is on/after this night (it gets cancelled)
        const before = (b: any) => busy.has(pk(b.u, b.k)) && (lastDate.get(pk(b.u, b.k)) || "9999") <= addDays(date, -3);
        const bumpable = (b: any) => { const x = bump.get(pk(b.u, b.k)); return !!x && x.date >= date && !before(b); };
        const open2 = (b: any) => !busy.has(pk(b.u, b.k)) || before(b) || bumpable(b);
        // fairness is ability points only (owner, Dec 10, 2026: "rating doesn't matter as long as the ability point is there"); within 1 status is still preferred
        let cands = allBotList.filter((b) => b.F.div === h.F.div && b.reg === h.reg && open2(b) && fair(h, b));
        { const near = cands.filter((b) => Math.abs((b.F.status || 0) - (h.F.status || 0)) <= 1); if (near.length) cands = near; }
        if (h.reg === "" && proLevel(h.u, h.F)) {
          const pros = cands.filter((b) => b.F.pro);
          if (pros.length) cands = pros; // no status-fair pro free: an experienced regular opponent at his level instead; never a brand-new 0/0 signing (owner, Nov 29, 2026)
        }
        // Rookies: rookie gyms don't fight each other, so their fighters don't grow. When a manager's rookie has outgrown them,
        // a rookie gym signs a new fighter built to his size (same total ability points) so he always has a fair opponent.
        if (!cands.length && h.reg === "rk" && AP(h.F) <= 71 && (h.F.status || 0) <= 1) { const nb = await signRookieFor(h, 70); if (nb) cands.push(nb); } // a new signing is a real new fighter: 70 points, 0/0 (owner, Nov 29, 2026)
        // Nobody fair among the bots (owner, Dec 27, 2026: "fix everything like it's supposed to be running"): first another manager's
        // fighter at his level (different gym, same division and region, within 1 AP, free); else a big gym brings its best free
        // fighter in that division up to his level, the way a gym trains a veteran for a step-up fight (points, rating and status
        // raised to match; record and history kept). Points go to SPD/AGL/CND/CHN so he still makes weight.
        if (!cands.length) {
          const mates = humanPool.filter((o) => o !== h && o.gym !== h.gym && o.u !== h.u && o.F.div === h.F.div && o.reg === h.reg && !busy.has(pk(o.u, o.k)) && !o.F.deleteAfter && fair(h, o));
          if (mates.length) {
            mates.sort((x, y) => gap(h, x) - gap(h, y));
            const o = mates[0];
            book(h, o, date, false); lastDate.set(pk(o.u, o.k), date); lastDate.set(pk(h.u, h.k), date);
            log.push(`manager vs manager: ${nm(h.F)} (${h.gym}) vs ${nm(o.F)} (${o.gym})`); continue;
          }
          const up = allBotList.filter((b) => b.F.div === h.F.div && b.reg === h.reg && open2(b) && (h.reg === "rk" ? isRkKey(gk(b.u)) : /^b[4-9a-f]$/.test(gk(b.u))) && AP(b.F) < AP(h.F) - 1 && !b.F.retireAfter)
            .sort((x, y) => (y.F.pro ? 1 : 0) - (x.F.pro ? 1 : 0) || AP(y.F) - AP(x.F) || (y.F.status || 0) - (x.F.status || 0))[0];
          if (up) {
            const F = up.F, need = AP(h.F) - AP(F); const keys = ["spd", "agl", "cnd", "chn"];
            for (let i = 0; i < need; i++) F[keys[i % keys.length]] = (+F[keys[i % keys.length]] || 0) + 1;
            F.status = Math.max(F.status || 0, h.F.status || 0); F.rating = Math.max(F.rating || 0, (h.F.rating || 0) - 1);
            const card = PUB[up.u], ce = card && (card.fighters || []).find((f: any) => f.id === up.k);
            if (ce) Object.assign(ce, { rating: F.rating, status: F.status, w: C.natWeight ? C.natWeight(F) : ce.w, mw: C.minWeight(F) });
            const a1 = await sb.from("gym_state").update({ data: S[up.u] }).eq("user_id", up.u), b1 = card ? await sb.from("gym_public").update({ data: card }).eq("user_id", up.u) : { error: null };
            if (a1.error || b1.error) log.push(`step-up ${P[up.u].gym}: ${(a1.error || b1.error)!.message}`);
            else { log.push(`${up.gym} trained ${nm(F)} up ${need} pts (now ${AP(F)} AP, ${F.rating}/${F.status}) to face ${nm(h.F)}`); cands = [up]; }
          }
        }
        if (!cands.length) { unmatched.push(pk(h.u, h.k)); log.push(`no fair opponent free for ${nm(h.F)} (${h.F.div}, ${AP(h.F)} AP, ${h.F.rating || 0}/${h.F.status || 0})`); continue; }
        const score = (b: any) => gap(h, b) * 10 + (bumpable(b) ? 5 : before(b) ? 2 : 0) + (seen.has(b.F.name + "|" + b.gym) ? 3 : 0) + (b.gym === lastGym ? 1 : 0) + Math.random() * 0.9;
        cands.sort((x, y) => score(x) - score(y));
        const opp = cands[0], bm = bumpable(opp) ? bump.get(pk(opp.u, opp.k)) : undefined;
        if (bm) { // break up his bot-vs-bot bout; the other bot is free again
          cancelIds.push(bm.id); bump.delete(pk(opp.u, opp.k)); bump.delete(bm.partner); busy.delete(bm.partner);
          log.push(`bout ${bm.id} (bot vs bot) cancelled to make room for ${nm(h.F)}`);
        }
        if (h.reg === "" && elite.has(h.u)) await makeTech(opp);
        book(h, opp, date, false); lastDate.set(pk(opp.u, opp.k), date); lastDate.set(pk(h.u, h.k), date);
      }
      if (techN) log.push(`${techN} made Pro Technicians for elite gyms`);
      // then the other gyms against each other (owner, Nov 13: "treat the bot gyms like humans, they get fights every week"):
      // same booking rules as managers (24-hour wait, soonest night at least 3 days away), same division and region, different gyms
      const byDiv: Record<string, any[]> = {};const left: any[] = [];
      if (midnight) free(true).filter((b) => !busy.has(pk(b.u, b.k))).forEach((b) => (byDiv[b.F.div + "|" + b.reg] ||= []).push(b));
      for (const [dk, list] of Object.entries(byDiv)) {
        const div = dk.split("|")[0];
        const date = humanNight(C, div, today, mins); if (!date) continue;
        list.forEach((b) => (b.r = Math.random()));
        list.sort((x, y) => (y.F.status || 0) - (x.F.status || 0) || (y.F.rating || 0) - (x.F.rating || 0) || x.r - y.r);
        while (list.length > 1) {
          const a = list.shift();
          const recent = new Set((a.F.hist || []).slice(0, 3).map((x: any) => x.opp + "|" + x.ogym));
          let best = -1, bs = Infinity;
          list.forEach((b, j) => {
            if (b.gym === a.gym || !fair(a, b)) return;
            const sc = gap(a, b) * 10 + (recent.has(b.F.name + "|" + b.gym) ? 3 : 0) + Math.random() * 0.5;
            if (sc < bs) { bs = sc; best = j; }
          });
          if (best < 0) { left.push({ a, date }); continue; } // nobody free and fair: second chance below
          const [b] = list.splice(best, 1);
          book(a, b, date, true); lastDate.set(pk(a.u, a.k), date); lastDate.set(pk(b.u, b.k), date);
        }
        if (list.length) left.push({ a: list[0], date });
      }
      // second chance, so nobody sits out a week: a fair fighter from another gym who already has an earlier fight (3+ days before) takes him on too
      for (const { a, date } of left) {
        if (busy.has(pk(a.u, a.k))) continue;
        const before = (b: any) => (lastDate.get(pk(b.u, b.k)) || "9999") <= addDays(date, -3);
        const c = allBotList.filter((b) => b.F.div === a.F.div && b.reg === a.reg && b.gym !== a.gym && fair(a, b) && (!busy.has(pk(b.u, b.k)) || before(b)));
        if (!c.length) { log.push(`no fair opponent for ${nm(a.F)} (${P[a.u]?.gym}, ${a.F.div}${a.reg ? " " + a.reg.toUpperCase() : ""})`); continue; }
        c.sort((x, y) => gap(a, x) - gap(a, y) || Math.random() - .5);
        book(a, c[0], date, true); lastDate.set(pk(a.u, a.k), date); lastDate.set(pk(c[0].u, c[0].k), date);
      }
      if (cancelIds.length) {
        const { error } = await sb.from("bouts").update({ status: "cancelled" }).in("id", cancelIds).eq("status", "scheduled").eq("bot_only", true);
        if (error) log.push("cancel: " + error.message);
      }
      for (let i = 0; i < rows.length; i += 200) {
        const { error } = await sb.from("bouts").insert(rows.slice(i, i + 200));
        if (error) { log.push("booking: " + error.message); break; } else booked += Math.min(200, rows.length - i);
      }
      // bot gyms call out the managers' fighters they were just booked against
      for (const r of rows.filter((x) => !x.bot_only && (P[x.red_user]?.is_bot || P[x.blue_user]?.is_bot))) {
        const [hu, hk, bu, bk] = P[r.red_user]?.is_bot ? [r.blue_user, r.blue_fid, r.red_user, r.red_fid] : [r.red_user, r.red_fid, r.blue_user, r.blue_fid];
        const day = new Date(r.fight_date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
        mgmt.push(challengeRelease(bu, { B: nm(S[bu][bk]), BG: P[bu].gym, H: nm(S[hu][hk]), HG: P[hu].gym, day, venue: r.venue?.name || "the arena" }));
      }
      await postReleases(mgmt, log);
      // fight-eve reminder (Rookies trial, owner Nov 15, 2026): the Corner Coach messages each rookie's manager about tomorrow night's fight, once per bout
      if (midnight && P[COACH_ID]) {
        const eve = addDays(today, 1);
        const up = (await sb.from("bouts").select("id,red_user,red_fid,blue_user,blue_fid,div,region,fight_date,venue").eq("status", "scheduled").eq("fight_date", eve).eq("region", "rk").eq("bot_only", false)).data || [];
        if (up.length) {
          const fresh = (await sb.from("coach_reminders").upsert(up.map((b: any) => ({ bout_id: b.id })), { onConflict: "bout_id", ignoreDuplicates: true }).select("bout_id")).data || [];
          const go = new Set(fresh.map((r: any) => r.bout_id));
          for (const b of up.filter((x: any) => go.has(x.id))) for (const [u, k, ou, ok] of [[b.red_user, b.red_fid, b.blue_user, b.blue_fid], [b.blue_user, b.blue_fid, b.red_user, b.red_fid]]) {
            if (P[u]?.is_bot || P[u]?.coach_off) continue;
            const F = S[u]?.[k], O = S[ou]?.[ok]; if (!F || !O) continue;
            const r = O.rec || [0, 0, 0, 0], plan = String(F.plan || "").trim();
            const starter = !plan || plan === "6/6/8" || (F.planName || "Basic") === "Basic";
            const body = [`Fight tomorrow night! ${nm(F)} meets ${nm(O)} from ${P[ou]?.gym || "another gym"} (${b.div}weight, Rookies). The card runs at about 10:45 PM Central tomorrow${b.venue?.name ? " at " + b.venue.name : ""}.`,
              `Scouting: ${nm(O)} is ${r[0]}-${r[1]}-${r[2]} with ${r[3] || 0} KO${r[3] === 1 ? "" : "s"}, ${C.ht ? C.ht(60 + (O.hgt || 0)) : ""} tall. Click his name on your fighter's page to read his past fight reports.`,
              starter ? `Your fighter is still on the starter plan. Even two extra lines help: a rest line ("if endurance_percent < 45 then 4/5/9") and a late push ("if score < 0 and round >= 9 then 7H/8/5"). Test them in Simbot first.` : `Last chance to tune his plan. Run it 100 times in Simbot against a few different styles to check it.`,
              `Whatever plan is saved when the fights run is the one he uses. Good luck! (Automatic note; replies aren't read.)`].join("\n\n");
            const m = await sb.from("messages").insert({ sender: COACH_ID, recipient: u, body }); if (m.error) log.push(`reminder ${b.id}: ${m.error.message}`);
          }
        }
      }
    }
  } catch (e) {
    log.push("error: " + (e as Error).message);
  }
  await sb.from("league_runs").update({ finished_at: new Date().toISOString(), ran, booked, vacated, left_due: leftDue, unmatched, note: log.join("\n").slice(0, 4000) || null }).eq("id", rid);
  return Response.json({ today, ran, booked, vacated, leftDue, log });
}
