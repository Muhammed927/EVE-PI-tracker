// Pure logic: no DOM, no network. Shared by the app and the tests.
(function (root) {
  'use strict';

  function parseDur(str) {
    str = String(str || '').trim().toLowerCase();
    if (!str) return null;
    if (/^\d+(\.\d+)?$/.test(str)) return Math.round(parseFloat(str) * 3600e3);
    if (/^\d+(:\d{1,2}){1,3}$/.test(str)) {
      const p = str.split(':').map(Number);
      while (p.length < 4) p.splice(p.length === 2 ? 2 : 0, 0, 0);
      const [d, h, m, s] = p;
      return (((d * 24 + h) * 60 + m) * 60 + s) * 1e3;
    }
    let ms = 0, hit = false;
    const U = { d: 864e5, h: 36e5, m: 6e4, s: 1e3 };
    str.replace(/(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minutes?|s|sec|secs|seconds?)(?![a-z])/g,
      (_, n, u) => { hit = true; ms += parseFloat(n) * U[u[0]]; });
    return hit && ms > 0 ? Math.round(ms) : null;
  }

  function fmt(ms) {
    const s = Math.floor(Math.abs(ms) / 1e3), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600),
      m = Math.floor(s % 3600 / 60), x = s % 60, p = n => String(n).padStart(2, '0');
    return d ? `${d}d ${h}h ${p(m)}m` : h ? `${h}h ${p(m)}m ${p(x)}s` : `${m}m ${p(x)}s`;
  }
  function fmtShort(ms) {
    const s = Math.floor(Math.abs(ms) / 1e3), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return d ? (h ? `${d}d ${h}h` : `${d}d`) : h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
  }

  /**
   * Work out when a colony stops.
   * raw: { summary: ESI /characters/{id}/planets entry, detail: ESI /characters/{id}/planets/{pid} }
   * cycles: { [schematic_id]: cycle_time_seconds }
   * Returns times in ms since epoch.
   */
  function analyze(raw, cycles) {
    const pins = (raw.detail && raw.detail.pins) || [];
    const routes = (raw.detail && raw.detail.routes) || [];
    const lu = Date.parse(raw.summary.last_update) || Date.now();

    // Extractors
    const ext = pins.filter(p => p.extractor_details);
    const extTimes = ext.map(p => p.expiry_time ? Date.parse(p.expiry_time) : lu); // no program = already stopped
    const extStop = extTimes.length ? Math.min(...extTimes) : null;
    const extLast = extTimes.length ? Math.max(...extTimes) : null;

    // Factories and what they eat per second
    const fac = pins.filter(p => p.schematic_id || (p.factory_details && p.factory_details.schematic_id));
    const facIds = new Set(fac.map(p => p.pin_id));
    const demand = {};
    let unknownCycle = false;
    for (const p of fac) {
      const sid = p.schematic_id || p.factory_details.schematic_id;
      const cyc = cycles[sid];
      if (!cyc) { unknownCycle = true; continue; }
      for (const r of routes) if (r.destination_pin_id === p.pin_id)
        demand[r.content_type_id] = (demand[r.content_type_id] || 0) + r.quantity / cyc;
    }
    // Types made on this planet by another factory: they follow their own inputs, so skip them.
    const madeHere = new Set(routes.filter(r => facIds.has(r.source_pin_id)).map(r => r.content_type_id));

    // Extractor supply per type
    const supply = {};
    ext.forEach((p, i) => {
      const d = p.extractor_details;
      if (!d.product_type_id || !d.cycle_time || !d.qty_per_cycle) return;
      (supply[d.product_type_id] = supply[d.product_type_id] || []).push({ rate: d.qty_per_cycle / d.cycle_time, until: extTimes[i] });
    });

    // Stock on the planet (storage, launchpads, factory buffers)
    const stock = {};
    for (const p of pins) for (const c of (p.contents || [])) stock[c.type_id] = (stock[c.type_id] || 0) + c.amount;

    // When each outside-fed input runs dry
    const runs = [];
    for (const key of Object.keys(demand)) {
      const t = +key, d = demand[key];
      if (madeHere.has(t) || d <= 0) continue;
      let s = stock[t] || 0, at = lu, src = 'imported';
      const sup = (supply[t] || []).filter(x => x.until > lu).sort((a, b) => a.until - b.until);
      if (sup.length) {
        src = 'extracted';
        // Step through each extractor ending; stock grows or shrinks at (supply - demand)
        let rate = sup.reduce((a, x) => a + x.rate, 0), done = false;
        for (const x of sup) {
          const net = rate - d, span = (x.until - at) / 1e3;
          if (net < 0 && s + net * span <= 0) { at += (s / -net) * 1e3; s = 0; done = true; break; }
          s = Math.max(0, s + net * span); at = x.until; rate -= x.rate;
        }
        if (done) { runs.push({ type: t, at, src }); continue; }
      }
      runs.push({ type: t, at: at + (s / d) * 1e3, src });
    }
    runs.sort((a, b) => a.at - b.at);
    const facStop = runs.length ? runs[0].at : null;

    return {
      lastUpdate: lu,
      nExt: ext.length, nFac: fac.length,
      extStop, extLast,
      facStop, limiting: runs[0] || null, runs,
      unknownCycle,
      stock, demand
    };
  }

  function icsEscape(s) { return String(s).replace(/[\\;,]/g, m => '\\' + m).replace(/\n/g, '\\n'); }
  function icsDate(ms) { return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); }
  /** events: [{uid, title, at, note}] ; warnMin: alarm before the stop */
  function buildIcs(events, warnMin, now) {
    const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PI Timer//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:PI Timer'];
    for (const e of events) {
      L.push('BEGIN:VEVENT', 'UID:' + e.uid, 'DTSTAMP:' + icsDate(now), 'DTSTART:' + icsDate(e.at), 'DTEND:' + icsDate(e.at + 15 * 6e4),
        'SUMMARY:' + icsEscape(e.title), 'DESCRIPTION:' + icsEscape(e.note || ''),
        'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEscape(e.title), 'TRIGGER:PT0M', 'END:VALARM');
      if (warnMin > 0) L.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEscape(e.title), `TRIGGER:-PT${warnMin}M`, 'END:VALARM');
      L.push('END:VEVENT');
    }
    L.push('END:VCALENDAR');
    return L.join('\r\n') + '\r\n';
  }

  const api = { parseDur, fmt, fmtShort, analyze, buildIcs };
  if (typeof module !== 'undefined') module.exports = api; else root.PI = api;
})(this);
