// Watches Tixly box offices (Odense Teater, and many other Danish venues) for showings with
// N free seats next to each other.
//
// How the Tixly seat picker works (reverse-engineered from tix-seatpicker.min.js):
//   GET  /{culture}/buyingflow/tickets/{production}/       HTML list of showings ("events")
//   POST /{culture}/buyingflow/spinfo/                      JSON; PriceZones = zones on sale
//   GET  /{culture}/buyingflow/hallsvg/{event}/0/           SVG seat map
//   GET  /{culture}/buyingflow/takenseats/?eventId=…        JSON; `si` = ids of taken seats
// In the SVG, seats are <g class="seat s-s" id="SID-…" data-row-name data-seat-name
// data-price-zone-id>, nested in <g class="section"> > <g class="row"> > <g class="sgroup">.
// An sgroup is an unbroken run of seats in physical order (numbering is often odd/even from
// the middle, so seat names are not a reliable way to tell neighbours apart).
import { fetchJson, fetchText, runIfMain } from '../../sdk/index.ts';
import type { Fetcher, Item } from '../../sdk/index.ts';

export interface TixlySeatwatchInput {
  base_url: string;
  culture: string;
  productions: number[];
  seats: number;
  include_sold_out: boolean;
}

export interface Showing {
  eventId: number;
  name: string;
  date: string;
  time: string;
  soldOut: boolean;
}

export interface Seat {
  id: number;
  /** 1-based, in document order */
  section: number;
  row: string;
  name: string;
  priceZone: number;
  /** seats with the same group are an unbroken run, in physical order */
  group: number;
  classes: string[];
}

export interface Run {
  section: number;
  row: string;
  seats: string[];
}

type ShowingData = {
  production: number;
  event_id: number;
  name: string;
  date: string;
  time: string;
  free_seats: number;
  runs: Run[];
  description: string;
};

const MAX_RUNS_STORED = 20;
const MAX_RUNS_DESCRIBED = 8;

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

const cellText = (row: string, cls: string): string => {
  const m = new RegExp(`<td class="${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)</td>`).exec(row);
  return m ? decodeEntities(m[1]!.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
};

/** Parses the showings table of a production's ticket page. */
export function parseShowings(html: string): Showing[] {
  if (!html.includes('id="EventSelector"')) {
    throw new Error('ticket page has no showings table (id="EventSelector"); has the page layout changed?');
  }
  const showings: Showing[] = [];
  for (const chunk of html.split(/<tr\b(?=[^>]*\bclass="event-select\b)/).slice(1)) {
    const end = chunk.indexOf('</tr>');
    const row = end === -1 ? chunk : chunk.slice(0, end);
    const id = /data-value="(\d+)"/.exec(row)?.[1];
    if (!id) continue;
    showings.push({
      eventId: Number(id),
      name: cellText(row, 'name'),
      date: cellText(row, 'date'),
      time: cellText(row, 'time'),
      soldOut: /udsolgt|sold out|utsolgt|slutsåld/i.test(cellText(row, 'price')),
    });
  }
  return showings;
}

const attrs = (tag: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) out[m[1]!] = m[2]!;
  return out;
};

/** Parses the numbered seats of a hall SVG, in document order. */
export function parseSeats(svg: string): Seat[] {
  const seats: Seat[] = [];
  let section = 0;
  let group = 0;
  for (const m of svg.matchAll(/<g\b([^>]*)>/g)) {
    const a = attrs(m[1]!);
    const classes = (a.class ?? '').split(/\s+/).filter(Boolean);
    if (classes.includes('section')) section++;
    // A new row or sgroup both break adjacency.
    if (classes.includes('row') || classes.includes('sgroup')) group++;
    if (!classes.includes('s-s')) continue;
    const id = Number(/^SID-(\d+)$/.exec(a.id ?? '')?.[1]);
    if (!Number.isInteger(id)) continue;
    seats.push({
      id,
      section: Math.max(section, 1),
      row: decodeEntities(a['data-row-name'] ?? ''),
      name: decodeEntities(a['data-seat-name'] ?? ''),
      priceZone: Number(a['data-price-zone-id'] ?? NaN),
      group,
      classes,
    });
  }
  return seats;
}

/** Same rule as the seat picker: taken, pre-marked unavailable, or a price zone not on sale. */
export function isFree(seat: Seat, taken: Set<number>, zonesOnSale: Set<number>): boolean {
  if (taken.has(seat.id)) return false;
  if (seat.classes.includes('occ') || seat.classes.includes('na')) return false;
  return seat.priceZone === -1 || zonesOnSale.has(seat.priceZone);
}

/** Maximal runs of at least `minLength` free seats next to each other. */
export function findRuns(seats: Seat[], free: (s: Seat) => boolean, minLength: number): Run[] {
  const runs: Run[] = [];
  let current: Seat[] = [];
  const flush = () => {
    if (current.length >= minLength) {
      runs.push({ section: current[0]!.section, row: current[0]!.row, seats: current.map((s) => s.name) });
    }
    current = [];
  };
  for (const seat of seats) {
    const prev = current[current.length - 1];
    if (prev && (prev.group !== seat.group || prev.row !== seat.row)) flush();
    if (free(seat)) current.push(seat);
    else flush();
  }
  flush();
  return runs;
}

export function describe(runs: Run[], freeSeats: number, sections: number): string {
  const where = (r: Run) => `${sections > 1 ? `section ${r.section}, ` : ''}row ${r.row}: seats ${r.seats.join(', ')}`;
  const lines = runs.slice(0, MAX_RUNS_DESCRIBED).map(where);
  if (runs.length > lines.length) lines.push(`…and ${runs.length - lines.length} more`);
  return `${freeSeats} free seat(s) in total. Seats together:\n${lines.join('\n')}`;
}

const isTaken = (d: unknown): d is { si: number[] } =>
  d instanceof Object && 'si' in d && Array.isArray(d.si) && d.si.every((x) => typeof x === 'number');
const isSpInfo = (d: unknown): d is { PriceZones: { Id: number }[] } =>
  d instanceof Object && 'PriceZones' in d && Array.isArray(d.PriceZones) &&
  d.PriceZones.every((z) => z instanceof Object && 'Id' in z && typeof z.Id === 'number');

const collect: Fetcher<TixlySeatwatchInput, ShowingData> = async function ({ input, log }) {
  const base = `${input.base_url}/${input.culture}/buyingflow`;
  const xhr = { 'x-requested-with': 'XMLHttpRequest' };
  const items: Item<ShowingData>[] = [];
  let complete = true;
  let anyProductionLoaded = false;

  for (const production of input.productions) {
    let showings: Showing[];
    try {
      showings = parseShowings(await fetchText(`${base}/tickets/${production}/`));
      anyProductionLoaded = true;
    } catch (err) {
      log(`production ${production}: could not load showings: ${err instanceof Error ? err.message : String(err)}`);
      complete = false;
      continue;
    }
    const toCheck = showings.filter((s) => input.include_sold_out || !s.soldOut);
    log(`production ${production}: ${showings.length} showings, checking ${toCheck.length} that are not sold out`);

    for (const showing of toCheck) {
      const { eventId } = showing;
      try {
        const spinfo = await fetchJson(`${base}/spinfo/`, {
          method: 'POST',
          headers: xhr,
          body: new URLSearchParams({ eventIds: String(eventId), encrypted: '', subscriptionId: '0', change: 'false', clean: 'false', ttLimit: '' }),
        });
        if (!isSpInfo(spinfo)) throw new Error('unexpected spinfo response');
        const svg = await fetchText(`${base}/hallsvg/${eventId}/0/`);
        const taken = await fetchJson(`${base}/takenseats/?eventId=${eventId}&groupId=0&subscriptionId=0&split=false`, { headers: xhr });
        if (!isTaken(taken)) throw new Error('unexpected takenseats response');

        const seats = parseSeats(svg);
        if (seats.length === 0) throw new Error('seat map has no numbered seats');
        const takenIds = new Set(taken.si);
        const zones = new Set(spinfo.PriceZones.map((z) => z.Id));
        const free = (s: Seat) => isFree(s, takenIds, zones);
        const freeSeats = seats.filter(free).length;
        const runs = findRuns(seats, free, input.seats);
        log(`  ${eventId} ${showing.date} ${showing.time}: ${freeSeats}/${seats.length} free, ${runs.length} run(s) of ≥${input.seats}`);
        if (runs.length === 0) continue;

        const sections = new Set(seats.map((s) => s.section)).size;
        items.push({
          id: `event-${eventId}`,
          title: `${showing.name} – ${showing.date} ${showing.time}`,
          url: `${base}/tickets/${production}/${eventId}/`,
          data: {
            production,
            event_id: eventId,
            name: showing.name,
            date: showing.date,
            time: showing.time,
            free_seats: freeSeats,
            runs: runs.slice(0, MAX_RUNS_STORED),
            description: describe(runs, freeSeats, sections),
          },
        });
      } catch (err) {
        // Keep going; complete:false stops one flaky showing from looking like a change.
        log(`  ${eventId}: could not check seats: ${err instanceof Error ? err.message : String(err)}`);
        complete = false;
      }
    }
  }
  if (!anyProductionLoaded && input.productions.length > 0) throw new Error('no production could be loaded');
  return { complete, items };
};

await runIfMain(import.meta.url, collect);
