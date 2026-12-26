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

const SLOT = c => Number(/^vac(\d)_/.exec(c)?.[1] ?? 0);
const G2 = c => (/^vac/.test(c) ? 'vacation' : { save_ar: 'savings', review: 'system', transfer: 'system', income_other: 'income', fixed_rent: 'fixed' }[c] ?? 'free');
const two = (spend, back, extra = {}) => [t('tab', extra.account ?? 'chk', '2026-05-16', -60000, spend, { description: 'CLUB LV' }),
  t('a', 'venmo', '2026-05-18', 15000, back, { description: `FROM PAT DOE: ${extra.note ?? 'thx'}` }), t('b', 'venmo', '2026-05-19', 20000, back, { description: `FROM SAM ROE: ${extra.note ?? 'thx'}` })];
const total = m => [...m.values()].flat().reduce((n, x) => n + x.cents, 0);

test('friends paying you back are matched however the money was coded, several to one tab', () => {
  const opt = { roles: { ...ROLES2, card: 'liability' }, categoryGroup: G2, trip: SLOT };
  for (const [spend, back, how] of [['free_alcohol', 'free_alcohol', 'account'], ['save_ar', 'save_ar', 'account'], ['vac1_food', 'vac1_entertainment', 'trip'],
    ['free_alcohol', 'review', 'guess'], ['vac1_food', 'income_other', 'guess'], ['free_alcohol', 'transfer', 'guess']]) {
    for (const account of ['chk', 'card']) {
      const m = repayments(two(spend, back, { account }), opt);
      assert.equal(total(m), 35000, `${spend} / ${back} / ${account}`);
      assert.ok([...m.values()].flat().every(x => x.how === how && x.spend.id === 'tab'), `${spend} / ${back}`);
    }
  }
});

test('the note decides between two outings, and nothing is matched without a reason or beyond what was spent', () => {
  const opt = { roles: ROLES2, categoryGroup: G2, trip: SLOT, label: c => (SLOT(c) ? '7130 Vegas · Food' : c) };
  const both = [t('tab', 'chk', '2026-05-10', -60000, 'vac1_food', { description: 'CLUB' }), t('sushi', 'chk', '2026-05-17', -30000, 'free_restaurants', { description: 'SUSHI BAR' })];
  assert.equal(repayments([...both, t('a', 'venmo', '2026-05-18', 12000, 'review', { description: 'FROM PAT: vegas!!' })], opt).get('a')[0].spend.id, 'tab');
  assert.equal(repayments([t('gum', 'chk', '2026-05-17', -500, 'free_shopping'), t('a', 'venmo', '2026-05-18', 4000, 'review', { description: 'FROM PAT: hi' })], opt).size, 0);
  assert.equal(repayments([t('rent', 'chk', '2026-05-17', -150000, 'fixed_rent'), t('a', 'venmo', '2026-05-18', 4000, 'review', { description: 'FROM PAT: hi' })], opt).size, 0);   // rent isn't an outing
  assert.equal(total(repayments([both[0], t('a', 'venmo', '2026-05-18', 90000, 'vac1_food', { description: 'FROM PAT' })], opt)), 60000);
  assert.equal(repayments([both[0], t('pay', 'chk', '2026-05-18', 20000, 'review', { description: 'ACME PAYROLL' })], opt).size, 0);   // not from a person
});

test('your own choice wins: linked to something else, or not a repayment at all', () => {
  const lines = [...two('free_alcohol', 'review'), t('hotel', 'chk', '2026-05-15', -40000, 'vac1_lodging')];
  const m = repayments(lines, { roles: ROLES2, categoryGroup: G2, trip: SLOT, links: { a: 'hotel', b: 'none' } });
  assert.deepEqual([...m].map(([id, xs]) => [id, xs[0].spend.id, xs[0].how]), [['a', 'hotel', 'hand']]);
});

test('spending is shown net, one line per purchase', () => {
  const r = traceCash(VEGAS, { roles: ROLES2, sources: ['bonus'], method: 'lifo', repaid: repayments(VEGAS, { roles: ROLES2, categoryGroup: GROUP }) });
  assert.deepEqual(r.net.map(x => [x.tx.id, x.gross, x.back, x.cents]), [['tab', 60000, 45000, 15000]]);
});

test('a repayment for something only partly paid by the deposit comes back only in that share', () => {
  // $1,000 already in checking; FIFO: the $600 tab is paid from that, not the bonus, so the $450 back is not the bonus's either
  const repaid = repayments(VEGAS, { roles: ROLES2, categoryGroup: GROUP });
  const r = traceCash(VEGAS, { roles: ROLES2, opening: { date: '2026-04-30', balances: { 'src:chk': 100000 } }, sources: ['bonus'], method: 'fifo', repaid });
  assert.equal(r.totals.paidBack, 0); assert.equal(r.totals.spentGross, 0);
  assert.equal(adds(r), 500000);
});

test('repaid money that helps pay the same card bill is not lost in the loop: the whole tab and the whole repayment show', () => {
  const lines = [t('pay', 'chk', '2026-05-15', 600000, 'income_bonus'), t('tab', 'card', '2026-05-17', -120000, 'free_alcohol'),
    t('friends', 'chk', '2026-05-20', 80000, 'free_alcohol'),
    t('bill', 'chk', '2026-06-05', -120000, 'transfer', { transfer: 'matched', pairId: 'paid' }), t('paid', 'card', '2026-06-05', 120000, 'transfer', { transfer: 'matched', pairId: 'bill' })];
  const roles = { chk: 'asset', card: 'liability' };
  for (const method of ['fifo', 'lifo']) {
    const r = traceCash(lines, { roles, sources: ['pay'], method, repaid: repayments(lines, { roles, categoryGroup: GROUP }) });
    assert.deepEqual([r.totals.spentGross, r.totals.paidBack, r.totals.netSpent, r.totals.held], [120000, 80000, 40000, 560000], method);
  }
});

test('money back on a one-time purchase offsets it: your own account, months later, another one-time account, Reimbursements, or a card refund', () => {
  const g = c => ({ onetime_annual: 'onetime', sub_furn: 'onetime', sub_work: 'other', income_other: 'income', other_interest: 'other' })[c] ?? 'free';
  const roles = { chk: 'asset', card: 'liability' };
  const run = (spend, back, date, account = 'chk') => repayments([t('older', 'card', '2026-02-20', -90000, spend), t('newer', 'card', '2026-03-01', -40000, spend),
    t('r', account, date, 90000, back, { description: 'EMPLOYER REIMB' })], { roles, categoryGroup: g }).get('r')?.map(x => [x.spend.id, x.cents]);
  const whole = [['older', 90000]];                                              // the one of exactly that amount, not the latest
  assert.deepEqual(run('sub_work', 'sub_work', '2026-03-20'), whole);
  assert.deepEqual(run('onetime_annual', 'onetime_annual', '2026-08-01'), whole);
  assert.deepEqual(run('sub_furn', 'onetime_annual', '2026-03-20'), whole);
  assert.deepEqual(run('onetime_annual', 'income_other', '2026-03-20'), whole);
  assert.deepEqual(run('onetime_annual', 'onetime_annual', '2026-03-20', 'card'), whole);
  assert.equal(run('other_interest', 'other_interest', '2026-03-20'), undefined);  // interest is not money back
});

test('a refund onto the card takes the purchase off what the deposit spent', () => {
  const roles = { chk: 'asset', card: 'liability' }, g = c => (c === 'income_bonus' ? 'income' : c === 'transfer' ? 'system' : 'onetime');
  const lines = [t('pay', 'chk', '2026-05-15', 300000, 'income_bonus'), t('sofa', 'card', '2026-05-17', -90000, 'onetime_annual'),
    t('bill', 'chk', '2026-06-01', -90000, 'transfer', { transfer: 'matched', pairId: 'paid' }), t('paid', 'card', '2026-06-01', 90000, 'transfer', { transfer: 'matched', pairId: 'bill' }),
    t('refund', 'card', '2026-06-10', 90000, 'onetime_annual'), t('lamp', 'card', '2026-06-12', -5000, 'onetime_annual')];
  const r = traceCash(lines, { roles, sources: ['pay'], repaid: repayments(lines, { roles, categoryGroup: g }) });
  assert.equal(r.totals.netSpent, 0); assert.equal(r.totals.held, 210000); assert.equal(r.totals.cardCredit, 90000);   // a credit sits on the card
  assert.equal(adds(r), 300000);
});
