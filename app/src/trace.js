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
const SPENDING = new Set(['fixed', 'subscriptions', 'free', 'onetime', 'vacation', 'other']);
const MATCH_DAYS = 90;
const day = iso => Math.round(Date.parse(iso + 'T00:00:00Z') / 86400000);

// Which money-in lines pay back which spending. links: { [repaymentId]: spendingId } chosen by hand. Otherwise money in that is coded
// to a spending account (a friend's Venmo coded to Restaurants or to your Vegas trip) pays back the most recent spending in that
// account, up to 90 days before, as far as it goes. Returns Map repaymentId -> [{ spend, cents }].
export function repayments(txs, { roles, categoryGroup, links = {} }) {
  const isAsset = a => (roles[a] ?? 'asset') === 'asset';
  const byId = new Map(txs.map(t => [t.id, t]));
  const left = new Map();                      // spending id -> cents not yet paid back
  const spendOf = t => (t.cents < 0 && t.category !== 'transfer' && t.transfer !== 'matched' ? -t.cents : 0);
  for (const t of txs) if (spendOf(t)) left.set(t.id, spendOf(t));
  const out = new Map();
  const give = (r, s, cents) => { if (cents <= 0) return; out.set(r.id, [...(out.get(r.id) ?? []), { spend: s, cents }]); left.set(s.id, left.get(s.id) - cents); };
  const ins = txs.filter(t => t.cents > 0 && isAsset(t.account) && t.category !== 'transfer' && t.transfer !== 'matched').sort((a, b) => a.date.localeCompare(b.date));
  // chosen by hand first
  for (const r of ins) {
    const s = byId.get(links[r.id]);
    if (s && left.get(s.id) > 0) give(r, s, Math.min(r.cents, left.get(s.id)));
  }
  for (const r of ins) {
    if (links[r.id] || !SPENDING.has(categoryGroup(r.category))) continue;
    let need = r.cents - (out.get(r.id) ?? []).reduce((n, x) => n + x.cents, 0);
    const before = txs.filter(s => left.get(s.id) > 0 && s.category === r.category && s.date <= r.date && day(r.date) - day(s.date) <= MATCH_DAYS)
      .sort((a, b) => b.date.localeCompare(a.date));
    for (const s of before) { if (need <= 0) break; const n = Math.min(need, left.get(s.id)); give(r, s, n); need -= n; }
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
      // a refund or an unmatched payment on a card: it pays off the oldest charges, with money we don't follow
      payCard(t.account, [{ origin: 'other', cents: t.cents }], t);
    }
  }

  // How much of each tag is the followed deposit's. A repayment's tag is the deposit's in the share the deposit paid for that spending.
  const memo = new Map();
  const share = (origin, depth = 0) => {
    if (follow.has(origin)) return 1;
    if (!origin.startsWith('back:') || depth > 8) return 0;
    if (memo.has(origin)) return memo.get(origin);
    const m = paidBy.get(origin.slice(5));
    let total = 0, mine = 0;
    if (m) for (const [o, c] of m) { total += c; mine += c * share(o, depth + 1); }
    const v = total ? mine / total : 0;
    memo.set(origin, v);
    return v;
  };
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
  const net = k => items.filter(i => i.kind === k).reduce((n, i) => n + i.cents, 0);
  const sumNow = () => net('spent') + net('cards') + net('transit') + net('cardCredit') + net('held') - net('back');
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
  const T = { held: sum(held), spentGross: sum(spent) + sum(cards), paidBack: sum(paidBack), transit: sum(transit), cardCredit: net('cardCredit') };
  return { total, method, held, spent, cards, transit, paidBack, moves, cardCredit: T.cardCredit,
    totals: { ...T, spent: sum(spent), cards: sum(cards), netSpent: T.spentGross - T.paidBack } };
}

// Deposits worth following: money that came into a bank, savings or Venmo account from outside (not a transfer between your accounts).
export const deposits = (txs, roles, openingDate = '') => txs
  .filter(t => t.cents > 0 && (roles[t.account] ?? 'asset') === 'asset' && t.category !== 'transfer' && t.transfer !== 'matched' && t.date > openingDate)
  .sort((a, b) => b.date.localeCompare(a.date) || b.cents - a.cents);
