// Follow the money: where did a deposit (a bonus, a paycheck) actually go?
//
// Every dollar in your bank, savings, Venmo and investment accounts carries a tag saying where it came from: the money you started
// with, or the deposit that brought it in. When money leaves an account it uses up that account's dollars oldest first (FIFO) or
// newest first (LIFO). A transfer between your accounts carries the tags with it. Paying a credit card uses the tagged dollars to pay
// off the card's charges, oldest first, so a card payment is traced through to what was bought.
//
// Being paid back: when friends pay you back for something (the bar tab you covered), the repayment is the same money coming home.
// It carries the tags of whatever paid for that spending, so it is not counted as spent, and wherever it goes next (into savings,
// say) is followed too.
//
// All money is integer cents. Every trace adds up exactly to the deposit it follows.

const OPENING = 'opening';
const NOT_SPENDING = new Set(['income', 'system', 'header']);
const LEISURE = new Set(['free', 'onetime', 'vacation']);
const BIG = 10000;                             // $100: big enough that you probably covered other people
const day = iso => Math.round(Date.parse(iso + 'T00:00:00Z') / 86400000);
const FILLER = new Set(['from', 'with', 'your', 'that', 'this', 'thanks', 'thank', 'venmo', 'zelle', 'cash', 'payment', 'transfer', 'food', 'money', 'share', 'split', 'back']);
const wordsOf = text => String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !/^\d+$/.test(w) && !FILLER.has(w));

// Money a person sent you: a Venmo payment to you, or a Zelle, Cash App or PayPal deposit.
export const fromPerson = t => t.cents > 0 && t.transfer !== 'matched'
  && (t.account === 'venmo' ? !/^VENMO TRANSFER/i.test(t.description ?? '') : /zelle|cash app|paypal/i.test(t.description ?? ''));

// Which money-in lines pay back which spending. In this order, each spending taking repayments only up to what it cost:
//   hand     you said so. links: { [repaymentId]: spendingId | 'none' } ('none' = this is not a repayment)
//   account  the money in is coded to the same account as the spending (Restaurants, a Due from friends account ...)
//   family   both are one-time accounts (a purchase in Furniture, the money back in One-time purchases)
//   trip     it is coded to the same trip, whichever of the trip's accounts either one is in
//   guess    a person sent it and it isn't coded to anything telling: matched to what you covered, by the words of the note, by being
//            an even share of the bill, or by being soon after a big outing. Money coded to Reimbursements, whoever sent it, is
//            matched to a purchase of exactly that amount. No evidence, no match.
// Where several purchases fit, one of exactly the same amount comes first, then the nearest in time.
// trip(category) gives a trip's number (0 or undefined for none); label(category) its words, trip name included.
// Returns Map repaymentId -> [{ spend, cents, how }].
export function repayments(txs, { roles, categoryGroup, links = {}, trip = () => 0, label = () => '' }) {
  const isAsset = a => (roles[a] ?? 'asset') === 'asset';
  const spends = txs.filter(t => t.cents < 0 && t.category !== 'transfer' && t.transfer !== 'matched');
  const byId = new Map(spends.map(t => [t.id, t]));
  const left = new Map(spends.map(t => [t.id, -t.cents]));       // what has not been paid back yet
  const out = new Map();
  const given = r => (out.get(r.id) ?? []).reduce((n, x) => n + x.cents, 0);
  const give = (r, s, how) => {
    const cents = Math.min(r.cents - given(r), left.get(s.id));
    if (cents <= 0) return;
    out.set(r.id, [...(out.get(r.id) ?? []), { spend: s, cents, how }]); left.set(s.id, left.get(s.id) - cents);
  };
  // (a refund onto a card counts too)
  const ins = txs.filter(t => t.cents > 0 && t.transfer !== 'matched' && links[t.id] !== 'none' && (t.category !== 'transfer' || (isAsset(t.account) && fromPerson(t))))
    .sort((a, b) => a.date.localeCompare(b.date));
  const gap = (r, s) => day(r.date) - day(s.date);                 // days from the spending to the repayment
  const exact = (r, s) => left.get(s.id) === r.cents;
  const nearest = (r, ok) => spends.filter(s => left.get(s.id) > 0 && ok(s)).sort((a, b) => exact(r, b) - exact(r, a) || Math.abs(gap(r, a)) - Math.abs(gap(r, b)) || a.cents - b.cents);

  for (const r of ins) if (byId.has(links[r.id])) give(r, byId.get(links[r.id]), 'hand');
  const auto = ins.filter(r => !links[r.id]);
  const telling = r => !NOT_SPENDING.has(categoryGroup(r.category)) && r.category !== 'review' && !/^other_/.test(r.category);   // interest and gains are not money back
  for (const r of auto) if (telling(r)) for (const s of nearest(r, x => x.category === r.category && gap(r, x) >= 0 && gap(r, x) <= 365)) give(r, s, 'account');
  for (const r of auto) if (categoryGroup(r.category) === 'onetime' && !given(r)) for (const s of nearest(r, x => categoryGroup(x.category) === 'onetime' && left.get(x.id) >= r.cents && gap(r, x) >= 0 && gap(r, x) <= 365).slice(0, 1)) give(r, s, 'family');
  for (const r of auto) if (r.category === 'income_other' && r.cents >= 2000 && !given(r)) for (const s of nearest(r, x => exact(r, x) && gap(r, x) >= 0 && gap(r, x) <= 180).slice(0, 1)) give(r, s, 'guess');
  for (const r of auto) {
    const n = trip(r.category);
    if (n) for (const s of nearest(r, x => trip(x.category) === n && gap(r, x) >= -30 && gap(r, x) <= 180).sort((a, b) => exact(r, b) - exact(r, a) || a.cents - b.cents)) give(r, s, 'trip');
  }
  for (const r of auto) {
    if (!fromPerson(r) || telling(r) || given(r) || /^income_(paycheck|bonus)$/.test(r.category)) continue;
    const said = new Set(wordsOf((r.description ?? '').includes(':') ? r.description.slice(r.description.indexOf(':') + 1) : ''));
    let best = null, bestScore = 0;
    for (const s of spends) {
      const g = gap(r, s), cost = -s.cents;
      if (left.get(s.id) < r.cents || g < -7 || g > 60) continue;
      const group = categoryGroup(s.category), soon = g >= 0 && g <= 30;
      const word = wordsOf(`${s.description} ${label(s.category)}`).some(w => said.has(w));
      const outing = LEISURE.has(group) || s.category === 'review';
      let even = false;
      for (let n = 2; n <= 12; n++) if (Math.abs(cost / n - r.cents) <= 50) even = true;
      const score = (word ? 200 : 0) + (outing && soon && even && cost >= 3000 ? 80 : 0) + (outing && soon && cost >= BIG ? 60 : 0);
      if (score && score - Math.abs(g) > bestScore) { best = s; bestScore = score - Math.abs(g); }
    }
    if (best) give(r, best, 'guess');
  }
  return out;
}

// txs: the categorized transactions (account, date, cents, category, transfer, pairId, id, description).
// roles: account -> 'asset' | 'liability'. opening: { date, balances: { 'src:<account>': cents } }.
// sources: the ids of the deposits to follow. method: 'fifo' | 'lifo'. until: last date to follow to (optional).
// repaid: what repayments() returned (optional).
export function traceCash(txs, { roles, opening = { date: '1900-01-01', balances: {} }, sources, method = 'fifo', until = '9999-12-31', repaid = new Map() }) {
  const follow = new Set(sources);
  const lots = new Map();                     // asset account -> [{ origin, cents }], oldest first
  const debts = new Map();                    // card -> [{ tx, cents }], oldest charge first
  const paidBy = new Map();                   // spending id -> Map(origin -> cents): the money that paid for it
  const ev = { spent: [], cards: [], transit: [], moves: [], cardCredit: [], back: [] };
  const isAsset = a => (roles[a] ?? 'asset') === 'asset';
  const queue = (map, a) => { if (!map.has(a)) map.set(a, []); return map.get(a); };
  const note = (id, slices) => { const m = paidBy.get(id) ?? new Map(); for (const s of slices) m.set(s.origin, (m.get(s.origin) ?? 0) + s.cents); paidBy.set(id, m); };

  // what you started with
  for (const [key, cents] of Object.entries(opening.balances ?? {})) {
    const a = key.startsWith('src:') ? key.slice(4) : null;
    if (!a || !cents) continue;
    if (isAsset(a)) queue(lots, a).push({ origin: OPENING, cents });
    else queue(debts, a).push({ tx: { id: OPENING, account: a, description: 'Owed at the start', date: opening.date, category: null }, cents });
  }

  const take = (a, cents) => {
    const q = queue(lots, a), got = [];
    let need = cents;
    while (need > 0 && q.length) {
      const lot = method === 'lifo' ? q[q.length - 1] : q[0];
      const n = Math.min(need, lot.cents);
      got.push({ origin: lot.origin, cents: n });
      lot.cents -= n; need -= n;
      if (!lot.cents) { if (method === 'lifo') q.pop(); else q.shift(); }
    }
    if (need > 0) got.push({ origin: 'short', cents: need });       // the account went below what we know it had
    return got;
  };
  const put = (a, slices) => { const q = queue(lots, a); for (const s of slices) if (s.cents > 0) q.push({ ...s }); };

  // paying a card: the dollars paid go to the oldest charges still owed
  const payCard = (card, slices, payTx) => {
    const q = queue(debts, card);
    for (const s of slices) {
      let left = s.cents;
      while (left > 0 && q.length) {
        const d = q[0], n = Math.min(left, d.cents);
        ev.cards.push({ card, charge: d.tx, slices: [{ origin: s.origin, cents: n }], paidOn: payTx.date, payment: payTx });
        note(d.tx.id, [{ origin: s.origin, cents: n }]);
        d.cents -= n; left -= n;
        if (!d.cents) q.shift();
      }
      if (left > 0) ev.cardCredit.push({ slices: [{ origin: s.origin, cents: left }] });   // paid more than was owed: a credit on the card
    }
  };

  const ledger = txs.filter(t => t.date > (opening.date ?? '') && t.date <= until && t.cents !== 0)
    // by date; on the same day, money in before money out
    .sort((a, b) => a.date.localeCompare(b.date) || (b.cents > 0) - (a.cents > 0));
  const byId = new Map(txs.map(t => [t.id, t]));
  const done = new Set();

  for (const t of ledger) {
    if (done.has(t.id)) continue;
    const pair = t.transfer === 'matched' && t.pairId ? byId.get(t.pairId) : null;
    if (pair) {
      // a transfer between your own accounts: handled once, on whichever half comes first
      done.add(t.id); done.add(pair.id);
      const from = t.cents < 0 ? t : pair, to = t.cents < 0 ? pair : t;
      const cents = Math.min(-from.cents, to.cents);                  // a fee taken on the way is booked on its own line
      let slices;
      if (isAsset(from.account)) slices = take(from.account, cents);
      else { queue(debts, from.account).push({ tx: from, cents }); slices = [{ origin: `card:${from.id}`, cents }]; }   // a card paid for it
      if (isAsset(to.account)) { put(to.account, slices); ev.moves.push({ from: from.account, to: to.account, date: to.date, slices }); }
      else payCard(to.account, slices, from);
      continue;
    }
    done.add(t.id);
    if (isAsset(t.account)) {
      if (t.cents > 0) {
        // money arriving from outside; a repayment comes home carrying the tags of what paid for the spending it covers
        const back = repaid.get(t.id) ?? [];
        let rest = t.cents;
        for (const b of back) { put(t.account, [{ origin: `back:${b.spend.id}`, cents: b.cents }]); ev.back.push({ tx: t, spend: b.spend, slices: [{ origin: `back:${b.spend.id}`, cents: b.cents }] }); rest -= b.cents; }
        if (rest > 0) put(t.account, [{ origin: t.id, cents: rest }]);
        continue;
      }
      const slices = take(t.account, -t.cents);
      note(t.id, slices);
      if (t.category === 'transfer') ev.transit.push({ tx: t, slices });   // a transfer whose other half isn't imported
      else ev.spent.push({ tx: t, slices });
    } else if (t.cents < 0) {
      queue(debts, t.account).push({ tx: t, cents: -t.cents });                                   // a card charge
    } else {
      // a refund or an unmatched payment on a card pays off the oldest charges. A refund carries the tags of what paid for the thing
      // refunded; anything else is money we don't follow
      let rest = t.cents;
      const slices = (repaid.get(t.id) ?? []).map(b => { rest -= b.cents; const s = [{ origin: `back:${b.spend.id}`, cents: b.cents }]; ev.back.push({ tx: t, spend: b.spend, slices: s }); return s[0]; });
      payCard(t.account, rest > 0 ? [...slices, { origin: 'other', cents: rest }] : slices, t);
    }
  }

  // How much of each tag is the followed deposit's. A repayment's tag is the deposit's in the share the deposit paid for that spending.
  // The money friends sent back can itself help pay the card bill the tab was on, so a share can depend on itself: the shares are worked
  // out together, repeating until they settle.
  const shares = new Map();
  const share = origin => (follow.has(origin) ? 1 : shares.get(origin) ?? 0);
  const backs = [...new Set(ev.back.map(e => e.spend.id))].filter(id => paidBy.has(id));
  for (let pass = 0, moved = 1; pass < 5000 && moved > 1e-12; pass++) {
    moved = 0;
    for (const id of backs) {
      let total = 0, mine = 0;
      for (const [o, c] of paidBy.get(id)) { total += c; mine += c * share(o); }
      const v = total ? mine / total : 0;
      moved = Math.max(moved, Math.abs(v - share(`back:${id}`)));
      shares.set(`back:${id}`, v);
    }
  }
  const exact = slices => slices.reduce((n, s) => n + s.cents * share(s.origin), 0);
  const total = txs.filter(t => follow.has(t.id)).reduce((n, t) => n + t.cents, 0);

  // Whole cents, adding up exactly: each amount is rounded, and what rounding leaves over goes to the largest one.
  const items = [];
  const add = (kind, x, cents) => { if (cents > 1e-9) items.push({ kind, x, raw: cents }); };
  for (const e of ev.spent) add('spent', e, exact(e.slices));
  for (const e of ev.cards) add('cards', e, exact(e.slices));
  for (const e of ev.transit) add('transit', e, exact(e.slices));
  for (const e of ev.cardCredit) add('cardCredit', e, exact(e.slices));
  for (const e of ev.back) add('back', e, exact(e.slices));
  for (const [account, q] of lots) add('held', { account }, exact(q));
  for (const it of items) it.cents = Math.round(it.raw);
  const netOf = k => items.filter(i => i.kind === k).reduce((n, i) => n + i.cents, 0);
  const sumNow = () => netOf('spent') + netOf('cards') + netOf('transit') + netOf('cardCredit') + netOf('held') - netOf('back');
  const drift = total - sumNow();
  if (drift && items.length) { const big = items.filter(i => i.kind !== 'back').sort((a, b) => b.raw - a.raw)[0]; if (big) big.cents += drift; }

  const pick = k => items.filter(i => i.kind === k && i.cents > 0);
  const held = pick('held').map(i => ({ account: i.x.account, cents: i.cents }));
  const spent = pick('spent').map(i => ({ tx: i.x.tx, cents: i.cents }));
  const cards = pick('cards').map(i => ({ card: i.x.card, charge: i.x.charge, cents: i.cents, paidOn: i.x.paidOn, payment: i.x.payment }));
  const transit = pick('transit').map(i => ({ tx: i.x.tx, cents: i.cents }));
  const paidBack = pick('back').map(i => ({ tx: i.x.tx, spend: i.x.spend, cents: i.cents }));
  const moves = ev.moves.map(m => ({ from: m.from, to: m.to, date: m.date, cents: Math.round(exact(m.slices)) })).filter(m => m.cents > 0);
  const sum = a => a.reduce((n, x) => n + x.cents, 0);
  // Spending with what came back taken off: one line per purchase, whether it was paid in cash or through a card bill.
  const buys = new Map();
  const buy = (tx, k, cents) => { const b = buys.get(tx.id) ?? { tx, gross: 0, back: 0 }; b[k] += cents; buys.set(tx.id, b); };
  for (const x of spent) buy(x.tx, 'gross', x.cents);
  for (const x of cards) buy(x.charge, 'gross', x.cents);
  for (const x of paidBack) buy(x.spend, 'back', x.cents);
  const net = [...buys.values()].map(b => ({ ...b, cents: b.gross - b.back }));
  const T = { held: sum(held), spentGross: sum(spent) + sum(cards), paidBack: sum(paidBack), transit: sum(transit), cardCredit: netOf('cardCredit') };
  return { total, method, held, spent, cards, net, transit, paidBack, moves, cardCredit: T.cardCredit,
    totals: { ...T, spent: sum(spent), cards: sum(cards), netSpent: T.spentGross - T.paidBack } };
}

// Deposits worth following: money that came into a bank, savings or Venmo account from outside (not a transfer between your accounts).
export const deposits = (txs, roles, openingDate = '') => txs
  .filter(t => t.cents > 0 && (roles[t.account] ?? 'asset') === 'asset' && t.category !== 'transfer' && t.transfer !== 'matched' && t.date > openingDate)
  .sort((a, b) => b.date.localeCompare(a.date) || b.cents - a.cents);
