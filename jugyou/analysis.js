// 書き起こし（segments）から数値を計算する
(function (root) {
  'use strict';
  function toSec(t) {
    if (typeof t === 'number') return t;
    if (!t) return NaN;
    const p = String(t).trim().split(':').map(Number);
    if (p.some(isNaN)) return NaN;
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p.length === 2 ? p[0] * 60 + p[1] : p[0];
  }
  function fmt(s) {
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }

  // 区間ごとの結果を整えて1本にする
  function normalize(segs, winStart, winEnd) {
    const out = [];
    for (const g of segs || []) {
      let s = toSec(g.start), e = toSec(g.end);
      if (isNaN(s)) continue;
      if (isNaN(e) || e < s) e = s + 2;
      if (e - s > 300 && g.speaker !== 'SS') e = s + 60; // 異常に長いものは切る
      if (winStart != null && (s < winStart - 5 || s >= winEnd)) continue;
      out.push({ s, e, speaker: g.speaker || 'OTHER', lang: g.lang || 'ja', type: g.type || 'other', text: (g.text || '').trim() });
    }
    return out;
  }

  function merge(all) {
    all.sort((a, b) => a.s - b.s);
    const out = [];
    for (const g of all) {
      const prev = out[out.length - 1];
      if (prev && prev.speaker === g.speaker && prev.text === g.text && Math.abs(prev.s - g.s) < 8) continue; // 境界の重複
      out.push(g);
    }
    // 次の発話の開始より後ろまで伸びている終了時刻を詰める（SSの活動は除く）
    for (let i = 0; i < out.length - 1; i++) {
      if (out[i].speaker !== 'SS' && out[i].e > out[i + 1].s && out[i + 1].s > out[i].s) out[i].e = out[i + 1].s;
    }
    return out;
  }

  // 時間の重なりを数えないように、秒単位で話者を塗る
  function stats(segs, duration) {
    const D = Math.max(1, Math.ceil(duration || (segs.length ? segs[segs.length - 1].e : 1)));
    const pri = { T: 3, S: 2, SS: 1, OTHER: 0 };
    const sec = new Array(D).fill(null);
    for (const g of segs) {
      for (let t = Math.max(0, Math.floor(g.s)); t < Math.min(D, Math.ceil(g.e)); t++) {
        if (!sec[t] || pri[g.speaker] > pri[sec[t]]) sec[t] = g.speaker;
      }
    }
    const cnt = { T: 0, S: 0, SS: 0, OTHER: 0, none: 0 };
    sec.forEach(v => cnt[v || 'none']++);

    // 教師の英語使用率（時間で重みづけ、混在は半分）
    let tAll = 0, tEn = 0, tChars = 0;
    for (const g of segs) if (g.speaker === 'T') {
      const d = Math.max(0.5, g.e - g.s);
      tAll += d; tEn += g.lang === 'en' ? d : g.lang === 'mix' ? d / 2 : 0;
      tChars += g.text.length;
    }
    let sAll = 0, sEn = 0;
    for (const g of segs) if (g.speaker === 'S' || g.speaker === 'SS') {
      if (/^（.*）$/.test(g.text)) continue;
      const d = Math.max(0.5, g.e - g.s);
      sAll += d; sEn += g.lang === 'en' ? d : g.lang === 'mix' ? d / 2 : 0;
    }

    const types = { closed_q: 0, open_q: 0, instruction: 0, explanation: 0, feedback: 0, other: 0 };
    segs.forEach(g => { if (g.speaker === 'T' && types[g.type] != null) types[g.type]++; });

    // 発問のあとの待ち時間（次が生徒の発話のとき）
    const waits = [];
    for (let i = 0; i < segs.length - 1; i++) {
      const g = segs[i];
      if (g.speaker !== 'T' || (g.type !== 'closed_q' && g.type !== 'open_q')) continue;
      const n = segs[i + 1];
      if (n.speaker === 'S' || n.speaker === 'SS') {
        const w = n.s - g.e;
        if (w >= 0 && w <= 20) waits.push({ at: g.s, w, type: g.type });
      }
    }
    const avgWait = waits.length ? waits.reduce((a, x) => a + x.w, 0) / waits.length : null;

    // 教師が続けて話した一番長い時間（3秒以内の切れ目はつながっているとみなす）
    let longest = { len: 0, at: 0 }, curS = null, curE = null;
    for (const g of segs) {
      if (g.speaker !== 'T') { if (g.speaker !== 'OTHER') curS = null; continue; }
      if (curS !== null && g.s - curE <= 3) curE = Math.max(curE, g.e);
      else { curS = g.s; curE = g.e; }
      if (curE - curS > longest.len) longest = { len: curE - curS, at: curS };
    }

    // 10分ごとの内訳
    const bins = [];
    for (let b = 0; b * 600 < D; b++) {
      const c = { T: 0, S: 0, SS: 0, OTHER: 0, none: 0 };
      for (let t = b * 600; t < Math.min(D, (b + 1) * 600); t++) c[sec[t] || 'none']++;
      bins.push(c);
    }

    return {
      duration: D, cnt, sec,
      teacherRatio: cnt.T / D, studentRatio: (cnt.S + cnt.SS) / D,
      talkShareTeacher: (cnt.T + cnt.S + cnt.SS) ? cnt.T / (cnt.T + cnt.S + cnt.SS) : 0,
      teacherEn: tAll ? tEn / tAll : null, studentEn: sAll ? sEn / sAll : null,
      teacherChars: tChars, types,
      questions: types.closed_q + types.open_q,
      openRatio: (types.closed_q + types.open_q) ? types.open_q / (types.closed_q + types.open_q) : null,
      waits, avgWait, longest, bins,
      studentUtter: segs.filter(g => g.speaker === 'S').length
    };
  }

  const api = { toSec, fmt, normalize, merge, stats };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Analysis = api;
})(this);
