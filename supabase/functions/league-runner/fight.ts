// One league bout with the real engine (same as tools/league.py).

export function fightOne(C: any, B: any, red: any, blue: any, champ: number | null = null) {
  const FA = red.F, FB = blue.F, div = B.div, belt = B.belt || null, star = 1;
  const rR = FA.rating || 0, rB = FB.rating || 0;
  const f: any = (C as any).simulate(C.prepFighter(FA, FA, FB, div), C.prepFighter(FB, FA, FB, div), B.rounds || 12, belt && champ != null ? { champ } : undefined); // a level card goes to the defending champion
  const r = f.result, how = r.decision ? r.type.toLowerCase() : `${r.type} in round ${r.round} (${C.fmt(r.t)})`;
  const score = f.bk && r.decision && f.bkScore ? `knockdowns ${f.bkScore.kd.join("-")}, stuns ${f.bkScore.stuns.join("-")}${f.bkScore.dmg ? `, damage ${f.bkScore.dmg.join("-")}` : ""}` : f.totals.map((t: number[]) => t.join("-")).join(", ");
  const purse = C.boutPurses(rR, rB, belt, champ, star);
  const v = B.venue || { name: "", city: "", cap: 1000, tier: "club", tv: "stream" };
  const att = C.attendanceFor(v, Math.max(rR, rB), belt, star);
  const tier = v.tv || "stream";
  const fans = C.fightFans(f, belt, tier);
  const tv = C.broadcastResult(tier, [FA.fans || 0, FB.fans || 0], [rR, rB], [FA.home, FB.home], 0, purse);
  const d = new Date(B.fight_date + "T12:00:00");
  const date = d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const sdate = d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  // private to each manager: his tactics line at the start of each round and his damage line at the end (bout_private)
  const mgr = [0, 1].map((i) => f.rounds.map((R: any) => ({ pre: (R.mgr || [])[i] || "", post: (R.dmg || [])[i] || null })));
  f.rounds.forEach((R: any) => { delete R.mgr; delete R.dmg; });
  f.S = f.S.map((x: any) => ({ n: x.n, F: { name: x.F.name, nick: x.F.nick, home: x.F.home, hgt: x.F.hgt, fightW: x.F.fightW, ...(x.F.lefty ? { lefty: 1 } : {}) } })); // fightW = real weigh-in weight for the report intro
  const after = [structuredClone(FA), structuredClone(FB)];
  [0, 1].forEach((i) => {
    const op = i ? FA : FB, opGym = i ? red.gym : blue.gym;
    C.applyResult(after[i], i, { w: r.w, decision: r.decision, type: r.type, how, score, ip: f.ip[i], purse: purse[i] + ((tv.pay || [0, 0])[i] || 0), fans: fans[i], buys: tv.buys || 0, oppRating: i ? rR : rB, belt },
      { id: "L" + B.id, bout: B.id, oid: null, oh: C.ht(60 + op.hgt), opp: op.name, ogym: opGym, div, belt, date: sdate, week: 1 });
  });
  const summary = { w: r.w, decision: !!r.decision, type: r.type, round: r.round, how, score, ip: f.ip, ratings: [rR, rB], purse, att, fans, tv };
  // Bot-vs-bot bouts keep their public report too (owner, Nov 14, 2026), stored compressed in bouts.result_z by the runner.
  const full = { f, b: { rounds: B.rounds || 12, belt, div, gym: "", gyms: [red.gym, blue.gym], recs: [FA.rec.slice(), FB.rec.slice()], date } };
  const result = B.bot_only ? null : full;
  const en = (f.rounds[f.rounds.length - 1] || {}).en || null; // endurance left at the end, for bot learning
  return { summary, result, full: B.bot_only ? full : null, mgr: B.bot_only ? null : mgr, after, en };
}

