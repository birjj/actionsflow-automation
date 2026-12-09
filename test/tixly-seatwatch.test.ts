import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeEntities, describe, findRuns, isFree, parseSeats, parseShowings } from '../fetchers/tixly-seatwatch/main.ts';
import type { Seat } from '../fetchers/tixly-seatwatch/main.ts';

const showingRow = (id: number, name: string, price: string, date: string, time: string) => `
  <tr aria-expanded="false" id="accordion_${id}" class="event-select fnt-normal" data-value="${id}" data-dow="4">
    <td class="availability"><div class="red"><span>Critical</span></div></td>
    <td class="name">${name} </td>
    <td class="location">Store Scene</td>
    <td class="price strong">${price}</td>
    <td class="date">${date}</td>
    <td class="time">${time}</td>
  </tr>
  <tr id="TicketFinder_${id}" class="ticket-finder" data-min="1"><td colspan="7"></td></tr>`;

test('tixly: parses the showings table', () => {
  const html = `<table id="EventSelector" data-val="32778"><tbody>
    ${showingRow(101518, 'Hobbitten', 'Udsolgt!', 'tor 10. dec 2026', '17:30')}
    ${showingRow(101553, 'Hobbitten', '<span>fra 220 kr.</span>', 'l&#248;r 12. dec 2026', '12:00')}
  </tbody></table>`;
  assert.deepEqual(parseShowings(html), [
    { eventId: 101518, name: 'Hobbitten', date: 'tor 10. dec 2026', time: '17:30', soldOut: true },
    { eventId: 101553, name: 'Hobbitten', date: 'lør 12. dec 2026', time: '12:00', soldOut: false },
  ]);
  assert.throws(() => parseShowings('<html>maintenance</html>'), /no showings table/);
});

let nextId = 1;
const seat = (row: string, name: string, zone = 2, extra = '') => `
  <g role="button" tabindex="0" aria-label="R&#230;kke ${row}, S&#230;de ${name}"
     id="SID-${nextId++}" transform="matrix(1,0,0,1,0,0)" class="seat s-s${extra}"
     data-row-name="${row}" data-seat-name="${name}" data-price-zone-id="${zone}" data-pricezones="">
    <circle cx="8" cy="8" r="8" class="p-${zone}" /><text x="8" y="11">${name}</text>
  </g>`;
const sgroup = (...seats: string[]) => `<g class="sgroup">${seats.join('')}</g>`;
const row = (...groups: string[]) => `<g class="row">${groups.join('')}</g>`;
const section = (id: number, ...rows: string[]) => `<g class="section" id="SEID-${id}">${rows.join('')}</g>`;

test('tixly: finds free seats next to each other, respecting rows, aisles, sections and zones', () => {
  nextId = 1;
  const svg = `<svg><g class="hall">
    ${section(900,
      // ids 1-5: odd/even numbering from the middle; 3 and 1 are physical neighbours
      row(sgroup(seat('1', '5'), seat('1', '3'), seat('1', '1'), seat('1', '2'), seat('1', '4'))),
      // ids 6-7 | 8-9: an aisle (new sgroup) between seat 2 and seat 4
      row(sgroup(seat('2', '3'), seat('2', '1')), sgroup(seat('2', '2'), seat('2', '4'))))}
    ${section(901,
      // ids 10-12: 11 is in a zone that is not on sale, 12 is pre-marked unavailable
      row(sgroup(seat('1', '1'), seat('1', '2', 5), seat('1', '3', 2, ' na'))),
      // ids 13-14: last seat of a row and first of the next are not neighbours
      row(sgroup(seat('2', '9'))), row(sgroup(seat('3', '1'))))}
  </g></svg>`;
  const seats = parseSeats(svg);
  assert.equal(seats.length, 14);
  assert.deepEqual(seats.slice(0, 2).map((s) => [s.id, s.section, s.row, s.name]), [[1, 1, '1', '5'], [2, 1, '1', '3']]);
  assert.equal(seats[9]!.section, 2);

  const taken = new Set([1, 4]); // row 1: 5 and 2 taken, so 3+1 are free together, 4 alone
  const free = (s: Seat) => isFree(s, taken, new Set([1, 2, 3, 4]));
  assert.deepEqual(findRuns(seats, free, 2), [
    { section: 1, row: '1', seats: ['3', '1'] },
    { section: 1, row: '2', seats: ['3', '1'] },
    { section: 1, row: '2', seats: ['2', '4'] },
  ]);
  assert.deepEqual(findRuns(seats, free, 3), []);
  assert.equal(seats.filter(free).length, 10);

  const description = describe(findRuns(seats, free, 2), 10, 2);
  assert.match(description, /^10 free seat\(s\) in total/);
  assert.match(description, /section 1, row 1: seats 3, 1/);
});

test('tixly: decodes HTML entities', () => {
  assert.equal(decodeEntities('l&#248;r &amp; s&#xF8;n&nbsp;&bogus;'), 'lør & søn &bogus;');
});
