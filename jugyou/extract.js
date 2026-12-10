// MP4 / MOV / M4A から AAC 音声だけを取り出して ADTS(.aac) にする。
// ファイル全体をメモリに読み込まないので、数GBの動画でも動く。
// reader: { size: number, read: async (offset, length) => Uint8Array }
(function (root) {
  'use strict';
  const FREQS = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

  function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
  function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
  function type4(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

  // バッファ内の子ボックスを列挙
  function children(b, start, end) {
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = u32(b, p);
      const t = type4(b, p + 4);
      let hdr = 8;
      if (size === 1) { size = u64(b, p + 8); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) break;
      out.push({ type: t, start: p, data: p + hdr, end: p + size });
      p += size;
    }
    return out;
  }
  function child(b, box, t) { return children(b, box.data, box.end).find(c => c.type === t); }
  function path(b, box, types) {
    let cur = box;
    for (const t of types) { cur = cur && child(b, cur, t); }
    return cur;
  }

  // 可変長の記述子長さ
  function descLen(b, p) {
    let len = 0, n = 0, c;
    do { c = b[p + n]; len = (len << 7) | (c & 0x7f); n++; } while ((c & 0x80) && n < 4);
    return { len, n };
  }

  function parseEsds(b, start, end) {
    let p = start + 4; // version/flags
    if (b[p] !== 0x03) throw new Error('esds の形式が想定外です');
    let d = descLen(b, p + 1); p += 1 + d.n;
    p += 2; // ES_ID
    const flags = b[p]; p += 1;
    if (flags & 0x80) p += 2;
    if (flags & 0x40) p += 1 + b[p];
    if (flags & 0x20) p += 2;
    if (b[p] !== 0x04) throw new Error('DecoderConfig が見つかりません');
    d = descLen(b, p + 1); p += 1 + d.n;
    const oti = b[p];
    p += 13;
    if (b[p] !== 0x05) throw new Error('AudioSpecificConfig が見つかりません');
    d = descLen(b, p + 1); p += 1 + d.n;
    return { oti, asc: b.slice(p, Math.min(p + d.len, end)) };
  }

  function parseAsc(asc) {
    let bit = 0;
    const rd = n => { let v = 0; for (let i = 0; i < n; i++) { v = (v << 1) | ((asc[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; } return v; };
    const readAot = () => { let a = rd(5); if (a === 31) a = 32 + rd(6); return a; };
    let aot = readAot();
    let sfi = rd(4); let freq = sfi === 15 ? rd(24) : FREQS[sfi];
    const chan = rd(4);
    if (aot === 5 || aot === 29) { // HE-AAC 明示シグナリング → コアの AAC-LC として出力
      const ext = rd(4); if (ext === 15) rd(24);
      aot = readAot();
    }
    if (sfi === 15) { // 任意の周波数 → 近いインデックス
      let best = 0; FREQS.forEach((f, i) => { if (Math.abs(f - freq) < Math.abs(FREQS[best] - freq)) best = i; });
      sfi = best;
    }
    return { aot, sfi, freq: FREQS[sfi], chan };
  }

  async function findMoov(reader) {
    let p = 0;
    while (p + 8 <= reader.size) {
      const h = await reader.read(p, 16);
      let size = u32(h, 0);
      const t = type4(h, 4);
      if (size === 1) size = u64(h, 8);
      else if (size === 0) size = reader.size - p;
      if (size < 8) break;
      if (t === 'moov') {
        if (size > 300 * 1024 * 1024) throw new Error('moov が大きすぎます');
        return await reader.read(p, size);
      }
      if (t === 'moof') throw new Error('この動画は分割形式（fragmented MP4）のため読み取れません');
      p += size;
    }
    throw new Error('動画の目次（moov）が見つかりません。MP4/MOV 以外の形式かもしれません');
  }

  async function extractAac(reader, onProgress) {
    const b = await findMoov(reader);
    const moov = { type: 'moov', start: 0, data: 8, end: b.length };
    if (u32(b, 0) === 1) moov.data = 16;
    const traks = children(b, moov.data, moov.end).filter(c => c.type === 'trak');
    let trak = null;
    for (const t of traks) {
      const hdlr = path(b, t, ['mdia', 'hdlr']);
      if (hdlr && type4(b, hdlr.data + 8) === 'soun') { trak = t; break; }
    }
    if (!trak) throw new Error('音声トラックがありません');

    const mdhd = path(b, trak, ['mdia', 'mdhd']);
    let timescale, dur;
    if (b[mdhd.data] === 1) { timescale = u32(b, mdhd.data + 20); dur = u64(b, mdhd.data + 24); }
    else { timescale = u32(b, mdhd.data + 12); dur = u32(b, mdhd.data + 16); }

    const stbl = path(b, trak, ['mdia', 'minf', 'stbl']);
    const stsd = child(b, stbl, 'stsd');
    const entry = children(b, stsd.data + 8, stsd.end)[0];
    if (!entry || entry.type !== 'mp4a') {
      throw new Error('音声の形式（' + (entry ? entry.type : '不明') + '）に対応していません');
    }
    // esds は mp4a の直下または wave の中にあるので、バイト列から探す
    let esds = null;
    for (let p = entry.data; p + 8 <= entry.end; p++) {
      if (b[p] === 0x65 && b[p + 1] === 0x73 && b[p + 2] === 0x64 && b[p + 3] === 0x73) {
        const size = u32(b, p - 4);
        if (size >= 12 && p - 4 + size <= entry.end) { esds = { data: p + 4, end: p - 4 + size }; break; }
      }
    }
    if (!esds) throw new Error('音声の設定（esds）が見つかりません');
    const { oti, asc } = parseEsds(b, esds.data, esds.end);
    if (oti !== 0x40 && oti !== 0x66 && oti !== 0x67) throw new Error('AAC 以外の音声です');
    const cfg = parseAsc(asc);
    if (cfg.aot < 1 || cfg.aot > 4) throw new Error('この AAC の種類（' + cfg.aot + '）には対応していません');
    if (cfg.chan < 1 || cfg.chan > 7) throw new Error('チャンネル構成に対応していません');

    // サンプルサイズ
    const stsz = child(b, stbl, 'stsz');
    if (!stsz) throw new Error('stsz がありません');
    const fixed = u32(b, stsz.data + 4), count = u32(b, stsz.data + 8);
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || u32(b, stsz.data + 12 + i * 4);
    // チャンク位置
    let offsets;
    const stco = child(b, stbl, 'stco'), co64 = child(b, stbl, 'co64');
    if (stco) { const n = u32(b, stco.data + 4); offsets = new Array(n); for (let i = 0; i < n; i++) offsets[i] = u32(b, stco.data + 8 + i * 4); }
    else if (co64) { const n = u32(b, co64.data + 4); offsets = new Array(n); for (let i = 0; i < n; i++) offsets[i] = u64(b, co64.data + 8 + i * 8); }
    else throw new Error('チャンク位置がありません');
    // チャンクごとのサンプル数
    const stsc = child(b, stbl, 'stsc');
    const sn = u32(b, stsc.data + 4);
    const runs = [];
    for (let i = 0; i < sn; i++) { const q = stsc.data + 8 + i * 12; runs.push([u32(b, q), u32(b, q + 4)]); }

    const parts = [];
    let s = 0, outBytes = 0;
    const profile = cfg.aot - 1;
    for (let c = 0; c < offsets.length && s < count; c++) {
      let per = 0;
      for (let r = 0; r < runs.length; r++) { if (runs[r][0] <= c + 1) per = runs[r][1]; else break; }
      const n = Math.min(per, count - s);
      if (n <= 0) continue;
      let len = 0; for (let i = 0; i < n; i++) len += sizes[s + i];
      const raw = await reader.read(offsets[c], len);
      const out = new Uint8Array(len + 7 * n);
      let ip = 0, op = 0;
      for (let i = 0; i < n; i++) {
        const sz = sizes[s + i], fl = sz + 7;
        out[op] = 0xff; out[op + 1] = 0xf1;
        out[op + 2] = (profile << 6) | (cfg.sfi << 2) | (cfg.chan >> 2);
        out[op + 3] = ((cfg.chan & 3) << 6) | (fl >> 11);
        out[op + 4] = (fl >> 3) & 0xff;
        out[op + 5] = ((fl & 7) << 5) | 0x1f;
        out[op + 6] = 0xfc;
        out.set(raw.subarray(ip, ip + sz), op + 7);
        ip += sz; op += fl;
      }
      parts.push(out);
      outBytes += out.length;
      s += n;
      if (onProgress && (c % 50 === 0)) onProgress(s / count);
    }
    if (onProgress) onProgress(1);
    return { parts, bytes: outBytes, duration: dur / timescale, sampleRate: cfg.freq, channels: cfg.chan };
  }

  function fileReader(file) {
    return { size: file.size, read: async (o, l) => new Uint8Array(await file.slice(o, Math.min(o + l, file.size)).arrayBuffer()) };
  }

  const api = { extractAac, fileReader };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.AacExtract = api;
})(this);
