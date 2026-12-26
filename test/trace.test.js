import test from 'node:test';
import assert from 'node:assert/strict';
import { traceCash, deposits, repayments } from '../app/src/trace.js';

const ROLES = { chk: 'asset', sav: 'asset', card: 'liability' };
const t = (id, account, date, cents, category, extra = {}) => ({ id, account, date, cents, category, description: id, ...extra });
const adds = r => r.totals.held + r.totals.spent + r.totals.cards + r.totals.transit + r.totals.cardCredit - r.totals.paidBack;

// $1,000 in checking at the start; a $5,000 bonus on May 15; spending, a transfer to savings, and a card bill paid
const TXS = [
  t('bonus', 'chk', '2026-05-15', 500000, 'income_bonus'),
  t('dinner', 'chk', '2026-05-16', -20000, 'free_restaurants'),
  t('toSav', 'chk', '2026-05-17', -200000, 'transfer', { transfer: 'matched', pairId: 'inSav' }),
  t('inSav', 'sav', '2026-05-18', 200000, 'transfer', { transfer: 'matched', pairId: 'toSav' }),
  t('flight', 'card', '2026-05-02', -60000, 'vac0_travel'),
  t('shoes', 'card', '2026-05-20', -15000, 'free_shopping'),
  t('payCard', 'chk', '2026-05-25', -75000, 'transfer', { transfer: 'matched', pairId: 'cardPaid' }),
  t('cardPaid', 'card', '2026-05-25', 75000, 'transfer', { transfer: 'matched', pairId: 'payCard' }),
];
const OPEN = { date: '2026-04-30', balances: { 'src:chk': 100000 } };

test('FIFO: the money you had first is spent first, so the bonus goes mostly to savings and the card, and the rest stays', () => {
  const r = traceCash(TXS, { roles: ROLES, opening: OPEN, sources: ['bonus'], method: 'fifo' });
  assert.equal(r.total, 500000);
  assert.equal(adds(r), 500000);                                              // every cent accounted for
  // the $200 dinner and the first $800 of the transfer come from the $1,000 you started with
  assert.equal(r.totals.spent, 0);
  assert.deepEqual(r.moves, [{ from: 'chk', to: 'sav', date: '2026-05-18', cents: 120000 }]);
  assert.deepEqual(r.cards.map(c => [c.charge.id, c.cents]), [['flight', 60000], ['shoes', 15000]]);   // the card bill paid for these
  assert.deepEqual(r.held.sort((a, b) => a.account.localeCompare(b.account)), [{ account: 'chk', cents: 305000 }, { account: 'sav', cents: 120000 }]);
});

test('LIFO: the newest money is spent first, so the bonus paid for the dinner', () => {
  const r = traceCash(TXS, { roles: ROLES, opening: OPEN, sources: ['bonus'], method: 'lifo' });
  assert.equal(adds(r), 500000);
  assert.deepEqual(r.spent.map(s => [s.tx.id, s.cents]), [['dinner', 20000]]);
  assert.equal(r.moves[0].cents, 200000);                                     // all of the transfer to savings was bonus money
  assert.equal(r.totals.cards, 75000);
});

test('a transfer whose other half is not imported shows as in transit', () => {
  const r = traceCash([t('pay', 'chk', '2026-06-01', 100000, 'income_paycheck'), t('out', 'chk', '2026-06-02', -40000, 'transfer')], { roles: ROLES, sources: ['pay'] });
  assert.equal(r.totals.transit, 40000);
  assert.equal(adds(r), 100000);
});

test('the deposits you can follow are money in from outside, newest first, not transfers', () => {
  assert.deepEqual(deposits(TXS, ROLES).map(d => d.id), ['bonus']);
});

// the Vegas tab: the bonus paid a $600 tab, friends paid $450 back on Venmo, that went to checking and then savings took $2,000
const GROUP = id => ({ free_alcohol: 'free', income_bonus: 'income', income_other: 'income', transfer: 'system' })[id] ?? 'free';
const ROLES2 = { chk: 'asset', sav: 'asset', venmo: 'asset' };
const VEGAS = [
  t('bonus', 'chk', '2026-05-15', 500000, 'income_bonus'),
  t('tab', 'chk', '2026-05-16', -60000, 'free_alcohol'),
  t('friends', 'venmo', '2026-05-18', 45000, 'free_alcohol'),
  t('out', 'venmo', '2026-05-19', -45000, 'transfer', { transfer: 'matched', pairId: 'in' }),
  t('in', 'chk', '2026-05-20', 45000, 'transfer', { transfer: 'matched', pairId: 'out' }),
  t('toSav', 'chk', '2026-05-21', -200000, 'transfer', { transfer: 'matched', pairId: 'inSav' }),
  t('inSav', 'sav', '2026-05-21', 200000, 'transfer', { transfer: 'matched', pairId: 'toSav' }),
];

test('being paid back: the repayment is the same money coming home, so it is not spent, and where it goes next is followed', () => {
  const repaid = repayments(VEGAS, { roles: ROLES2, categoryGroup: GROUP });
  assert.deepEqual([...repaid].map(([id, xs]) => [id, xs.map(x => [x.spend.id, x.cents])]), [['friends', [['tab', 45000]]]]);
  const r = traceCash(VEGAS, { roles: ROLES2, sources: ['bonus'], method: 'lifo', repaid });
  assert.equal(adds(r), 500000);
  assert.equal(r.totals.spentGross, 60000);
  assert.equal(r.totals.paidBack, 45000);
  assert.equal(r.totals.netSpent, 15000);                                      // only $150 of the tab was really yours
  assert.deepEqual(r.moves.find(m => m.to === 'sav'), { from: 'chk', to: 'sav', date: '2026-05-21', cents: 200000 });
  assert.deepEqual(r.held.sort((a, b) => a.account.localeCompare(b.account)), [{ account: 'chk', cents: 285000 }, { account: 'sav', cents: 200000 }]);
  // without the link, the friends' money would be new money and the whole tab would count as spent
  const plain = traceCash(VEGAS, { roles: ROLES2, sources: ['bonus'], method: 'lifo' });
  assert.equal(plain.totals.netSpent, 60000);
});

test('a repayment coded as Reimbursements is linked by hand', () => {
  const lines = VEGAS.map(x => (x.id === 'friends' ? { ...x, category: 'income_other' } : x));
  assert.equal(repayments(lines, { roles: ROLES2, categoryGroup: GROUP }).size, 0);              // not linked by itself
  const repaid = repayments(lines, { roles: ROLES2, categoryGroup: GROUP, links: { friends: 'tab' } });
  assert.equal(traceCash(lines, { roles: ROLES2, sources: ['bonus'], method: 'lifo', repaid }).totals.paidBack, 45000);
});

test('a repayment for something only partly paid by the deposit comes back only in that share', () => {
  // $1,000 already in checking; FIFO: the $600 tab is paid from that, not the bonus, so the $450 back is not the bonus's either
  const repaid = repayments(VEGAS, { roles: ROLES2, categoryGroup: GROUP });
  const r = traceCash(VEGAS, { roles: ROLES2, opening: { date: '2026-04-30', balances: { 'src:chk': 100000 } }, sources: ['bonus'], method: 'fifo', repaid });
  assert.equal(r.totals.paidBack, 0); assert.equal(r.totals.spentGross, 0);
  assert.equal(adds(r), 500000);
});
