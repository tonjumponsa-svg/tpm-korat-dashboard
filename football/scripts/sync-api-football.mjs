#!/usr/bin/env node
// ดึงข้อมูลแมตช์จาก API-Football (v3) แล้วเขียนเป็น football/data.json ให้หน้าวิเคราะห์อ่าน
//
// ใช้:  NODE_USE_ENV_PROXY=1 node football/scripts/sync-api-football.mjs --league 39 --season 2026 --date 2026-12-20
//       NODE_USE_ENV_PROXY=1 node football/scripts/sync-api-football.mjs --league 39 --season 2026 --next 10
//
// คีย์: ส่งในเฮดเดอร์ x-apisports-key อ่านจากตัวแปร APISPORTS_KEY
// (ใน Claude Code cloud พร็อกซีใส่คีย์ให้เอง ตัวแปรนี้จึงใส่ค่าอะไรก็ได้)
// จำนวนคำขอ: 3 ต่อลีก + 2 ต่อแมตช์ (แผนฟรีได้ 100 คำขอต่อวัน)

import { writeFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HOST = "https://v3.football.api-sports.io";
const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith("--") ? [...a, [v.slice(2), all[i + 1]]] : a), [])
);
const league = Number(args.league || 39);
const season = Number(args.season || 2026);
const out = args.out || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data.json");
const key = process.env.APISPORTS_KEY || "proxy-injected";
let used = 0;

async function api(endpoint, params) {
  const url = `${HOST}/${endpoint}?${new URLSearchParams(params)}`;
  used++;
  const res = await fetch(url, { headers: { "x-apisports-key": key } });
  if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`);
  const j = await res.json();
  const errs = j.errors && (Array.isArray(j.errors) ? j.errors : Object.values(j.errors));
  if (errs && errs.length) throw new Error(`${endpoint}: ${errs.join("; ")}`);
  return j.response || [];
}

const per = (goals, played) => (played ? +(goals / played).toFixed(2) : null);
const last5 = (form) => String(form || "").toUpperCase().replace(/[^WDL]/g, "").slice(-5);

async function main() {
  // 1) แมตช์
  const fxParams = { league, season };
  if (args.date) fxParams.date = args.date;
  else if (args.from && args.to) Object.assign(fxParams, { from: args.from, to: args.to });
  else fxParams.next = Number(args.next || 10);
  const fixtures = await api("fixtures", fxParams);
  if (!fixtures.length) throw new Error("ไม่พบแมตช์ตามเงื่อนไขที่ให้");

  // 2) ตารางคะแนน: ประตูได้/เสียแยกเหย้า-เยือน ฟอร์ม และค่าเฉลี่ยลีก
  const st = await api("standings", { league, season });
  const rows = (st[0]?.league?.standings || []).flat();
  const byTeam = new Map(rows.map((r) => [r.team.id, r]));
  let hg = 0, hp = 0, ag = 0, ap = 0;
  for (const r of rows) { hg += r.home.goals.for; hp += r.home.played; ag += r.away.goals.for; ap += r.away.played; }
  const leagueInfo = { id: league, season, name: st[0]?.league?.name || fixtures[0].league.name, LH: per(hg, hp), LA: per(ag, ap) };

  // 3) ดาวยิงของลีก ใช้เป็นผู้เล่นตัวอันตราย (API-Football ไม่มี xG จึงใช้ประตูต่อ 90 นาทีแทน)
  const scorers = await api("players/topscorers", { league, season });
  const keyPlayers = new Map();
  for (const s of scorers) {
    const stt = s.statistics?.[0];
    if (!stt) continue;
    const mins = stt.games?.minutes || 0, g = stt.goals?.total || 0;
    if (mins < 270) continue;
    const list = keyPlayers.get(stt.team.id) || [];
    list.push({ id: s.player.id, name: s.player.name, g90: +((g / mins) * 90).toFixed(2), goals: g });
    keyPlayers.set(stt.team.id, list);
  }

  const side = (team, where) => {
    const r = byTeam.get(team.id);
    const s = r?.[where];
    return {
      id: team.id, name: team.name, rank: r?.rank ?? null,
      played: s?.played ?? null, gf: s ? per(s.goals.for, s.played) : null, ga: s ? per(s.goals.against, s.played) : null,
      form: last5(r?.form),
    };
  };

  // 4) ต่อแมตช์: ผู้เล่นเจ็บ/แบน และรายชื่อตัวจริงที่ประกาศแล้ว
  const out_fx = [];
  for (const f of fixtures) {
    const fid = f.fixture.id, H = f.teams.home, A = f.teams.away;
    const [inj, lu] = await Promise.all([api("injuries", { fixture: fid }), api("fixtures/lineups", { fixture: fid })]);
    const injFor = (tid) => inj.filter((x) => x.team.id === tid).map((x) => ({
      id: x.player.id, name: x.player.name, type: x.player.type, reason: x.player.reason,
      status: /missing/i.test(x.player.type) ? "o" : "r",
    }));
    const luFor = (tid) => {
      const l = lu.find((x) => x.team.id === tid);
      return l ? { formation: l.formation, start: l.startXI.map((p) => ({ id: p.player.id, name: p.player.name, pos: p.player.pos })), subs: l.substitutes.map((p) => ({ id: p.player.id, name: p.player.name, pos: p.player.pos })) } : null;
    };
    const players = (tid, injuries, lineup) => (keyPlayers.get(tid) || []).slice(0, 5).map((p) => {
      const i = injuries.find((x) => x.id === p.id);
      let status = "s", reason = "";
      if (lineup) {
        if (lineup.start.some((x) => x.id === p.id)) { status = "s"; reason = "อยู่ในรายชื่อตัวจริงที่ประกาศแล้ว"; }
        else if (lineup.subs.some((x) => x.id === p.id)) { status = "b"; reason = "อยู่ในรายชื่อสำรองที่ประกาศแล้ว"; }
        else { status = "o"; reason = "ไม่มีชื่อในรายชื่อที่ประกาศ"; }
      } else if (i) { status = i.status; reason = i.reason || i.type; }
      return { ...p, status, reason };
    });
    const ih = injFor(H.id), ia = injFor(A.id), lh = luFor(H.id), la = luFor(A.id);
    out_fx.push({
      id: fid, date: f.fixture.date, round: f.league.round, venue: f.fixture.venue?.name || "",
      status: f.fixture.status.short, score: f.goals.home == null ? null : { h: f.goals.home, a: f.goals.away },
      home: side(H, "home"), away: side(A, "away"),
      injuries: { h: ih, a: ia }, lineups: lh || la ? { h: lh, a: la } : null,
      players: { h: players(H.id, ih, lh), a: players(A.id, ia, la) },
    });
  }

  const data = { source: "API-Football v3", updated: new Date().toISOString(), requests: used, league: leagueInfo, fixtures: out_fx };
  await writeFile(out, JSON.stringify(data, null, 1) + "\n");
  console.log(`เขียน ${out_fx.length} แมตช์ลง ${out} (ใช้ ${used} คำขอ)`);
}

main().catch((e) => { console.error("ล้มเหลว:", e.message, `(ใช้ไป ${used} คำขอ)`); process.exit(1); });
