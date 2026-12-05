// Title fights (owner, Dec 1, 2026).
// World titles WBC / WBA / WBO open in a weight class (per region: Contenders, Bare Knuckles) once 6 active fighters there
// have reached status 28. Golden Gloves East and West are for fighters at status 18-27 (owner, Dec 5, 2026); a Golden Gloves champion who
// reaches 28 gives up the belt ("graduates") and goes to the front of the line for a world title shot.
// Every title bout follows the fair-matchmaking rule (total ability points within 1). Champions defend about every 2 weeks.
// Two world champions in the same weight class who each have 2+ defenses must unify (all their belts on the line).
// Rookies (owner, Dec 1, 2026): one "Rookie" belt per weight class; 10 Rookie title wins and that fighter is done with Rookies.

export const WORLD = ["WBC", "WBA", "WBO"];
export const GG = ["GG East", "GG West"];
export const RK_BELT = "Rookie", RK_TITLES = 10;
export const WORLD_STATUS = 28, GG_STATUS = 18, OPEN_COUNT = 6, DEFEND_DAYS = 14, UNIFY_DEFENSES = 2;
// Contenders Crown: the undisputed champion's belt, defended monthly against the best man at 25+; challenges must be faced in 4 weeks;
// a manager's champion has 48 hours to pick his challenger for an optional defense
export const CROWN_DAYS = 28, CROWN_STATUS = 28, CHALLENGE_DAYS = 28, PICK_HOURS = 48;

const WEST = /\b(washington|oregon|california|nevada|idaho|montana|wyoming|utah|arizona|new mexico|colorado|texas|oklahoma|kansas|nebraska|north dakota|south dakota|minnesota|iowa|missouri|arkansas|louisiana|alaska|hawaii)\b/i;
const EAST = /\b(maine|new hampshire|vermont|massachusetts|rhode island|connecticut|new york|new jersey|pennsylvania|delaware|maryland|virginia|west virginia|north carolina|south carolina|georgia|florida|alabama|mississippi|tennessee|kentucky|ohio|michigan|indiana|illinois|wisconsin|district of columbia)\b/i;
// a gym's coast: states west of the Mississippi are West; no US location = split evenly by the gym's id
export function coastOf(uid: string, location: string | null | undefined): "GG East" | "GG West" {
  const l = location || "";
  if (WEST.test(l) && !/west virginia/i.test(l)) return "GG West";
  if (EAST.test(l)) return "GG East";
  let h = 0; for (const c of uid) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 2 ? "GG West" : "GG East";
}

export type Holder = { u: string; k: string; bout: number; date: string; defenses: number };
// current holder of every single belt, from the done title bouts (oldest first) and the vacancies table
export function holdersFrom(titleBouts: any[], vacancies: any[]) {
  const H: Record<string, Holder> = {}; // key: region|div|belt
  const vac = new Set(vacancies.map((v: any) => v.bout_id + "|" + v.belt));
  const sorted = titleBouts.filter((b) => b.status === "done" && b.belt && b.summary && b.summary.w != null)
    .sort((a, b) => a.fight_date.localeCompare(b.fight_date) || a.id - b.id);
  for (const b of sorted) {
    const w = b.summary.w === 0, u = w ? b.red_user : b.blue_user, k = w ? b.red_fid : b.blue_fid;
    for (const bl of String(b.belt).split("/")) {
      const key = (b.region || "") + "|" + b.div + "|" + bl, cur = H[key];
      H[key] = cur && cur.u === u && cur.k === k ? { ...cur, bout: b.id, date: b.fight_date, defenses: cur.defenses + 1 } : { u, k, bout: b.id, date: b.fight_date, defenses: 0 };
    }
  }
  for (const [key, h] of Object.entries(H)) { const bl = key.split("|")[2]; if (vac.has(h.bout + "|" + bl)) delete H[key]; }
  return H;
}
// which corner defends a belt in bout B (0/1), or null: vacant, or both men hold belts (unification)
export function champSide(B: any, H: Record<string, Holder>) {
  if (!B.belt) return null;
  const has = (u: string, k: string) => String(B.belt).split("/").some((bl) => { const h = H[(B.region || "") + "|" + B.div + "|" + bl]; return h && h.u === u && h.k === k; });
  const r = has(B.red_user, B.red_fid), l = has(B.blue_user, B.blue_fid);
  return r && !l ? 0 : l && !r ? 1 : null;
}
