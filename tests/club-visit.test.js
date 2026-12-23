// Clube: aviso no celular de quem está na loja (pedido do vendedor) e "Esqueci de falar o CPF" (nota sem CPF).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-clube-visita-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';

const { getStore, C } = await import('../server/store/index.js');
const club = await import('../server/services/club.js');
const notices = await import('../server/services/club-notices.js');
const receipts = await import('../server/services/club-receipts.js');
const { setPushSender } = await import('../server/services/push.js');
const { DEFAULT_CLUB, receiptKey } = await import('../public/shared/club.js');
const { createSalesSync } = await import('../connector/vendas.js');

const CPF = '52998224725', OTHER = '11144477735';
const owner = { id: 'dono', name: 'Dono', role: 'owner' }, cashier = { id: 'cx', name: 'Lúcia', role: 'cashier' };
const store = getStore();
const sent = [];
let broken = null;
setPushSender(async (tokens, message) => { sent.push({ tokens, ...message }); return tokens.map(t => (t === broken ? 'messaging/registration-token-not-registered' : null)); });

// Chave de nota de mentira, com o número de conferência certo.
const makeKey = n => {
  const base = `3126121234567800019565001${String(n).padStart(9, '0')}112345678`.slice(0, 43);
  for (let d = 0; d < 10; d++) if (receiptKey(base + d)) return base + d;
};
const join = async (cpf, name) => {
  const { token } = await club.signup({ cpf, name, phone: '34999990000', password: 'rural2026', accept: true });
  return club.authenticateMember({ headers: { authorization: `Bearer ${token}` } });
};
const fresh = m => store.get(C.clubMembers, m.id);
const order = (id, cpf, total) => ({ id: `pedido-${id}`, pdv: '', order: String(id), cpf, total });
let joao, ana;

test('preparar: regras e dois sócios', async () => {
  await club.updateClubRules(owner, { ...DEFAULT_CLUB, enabled: true, receiptsPerMonth: 2 });
  joao = await join(CPF, 'João da Silva');
  ana = await join(OTHER, 'Ana Souza');
});

test('o que o aviso diz: saldo, troca de pontos, compra pequena ou boas-vindas', () => {
  const rules = { ...DEFAULT_CLUB, cashbackMinPurchase: 5000 };
  const voucher = { id: 'v', status: 'active', expires: '2099-01-01', value: 1000, minPurchase: 10000 };
  const say = (member, total) => { const m = notices.visitMessage(member, total, rules); return `${m.title} | ${m.body} | ${m.open}`.replace(/\u00a0/g, ' '); };
  assert.equal(say({ points: 0, cashback: 1240, vouchers: [voucher] }, 15000), 'Você tem R$ 22,40 para usar hoje | Avise o caixa antes de pagar. | card');
  assert.match(say({ points: 0, cashback: 1240, vouchers: [voucher] }, 6000), /^Você tem R\$ 12,40 /, 'o vale não serve para esta compra');
  assert.equal(say({ points: 0, cashback: 0, vouchers: [voucher] }, 6000), 'Você tem R$ 10,00 para usar | Vale em compras a partir de R$ 100,00. | card');
  assert.equal(say({ points: 3100, cashback: 0 }, 30000), 'Seus pontos valem um desconto de R$ 30,00 | Troque aqui no app antes de pagar. | pontos');
  assert.match(say({ points: 3100, cashback: 0 }, 12000), /desconto de R\$ 10,00/, 'só oferece o que dá para usar nesta compra');
  assert.match(say({ points: 40, cashback: 0 }, 8400), /^Que bom ter você .*vale 84 pontos/);
  assert.match(say({ points: 0, cashback: 0, vouchers: [{ ...voucher, expires: '2020-01-01' }] }, 0), /elas viram pontos/);
});

test('pedido do vendedor: avisa só quem ligou os avisos, uma vez por visita', async () => {
  await club.receiveCheckout({ open: [order(1, CPF, 84)] });
  assert.equal(sent.length, 0, 'João não ligou os avisos');
  await notices.saveDevice(joao, { token: 'celular-1' });
  await club.receiveCheckout({ open: [] });
  await club.receiveCheckout({ open: [order(2, CPF, 84), order(3, OTHER, 50), order(4, '12345678909', 50)] });
  assert.deepEqual([sent.length, sent[0].tokens, sent[0].open], [1, ['celular-1'], 'inicio']);
  assert.ok(!JSON.stringify(sent).includes(CPF));
  await club.receiveCheckout({ open: [order(2, CPF, 99)] });
  await club.receiveCheckout({ open: [order(5, CPF, 10)] });
  assert.equal(sent.length, 1, 'a mesma visita não avisa de novo');
});

test('celular que mudou de dono ou sumiu para de receber', async () => {
  await notices.saveDevice(ana, { token: 'celular-1' });
  assert.equal(await notices.notifyMember(joao.id, { title: 'x' }), 0, 'agora o celular é da Ana');
  await notices.removeDevice(joao, { token: 'celular-1' });
  assert.equal(await notices.notifyMember(ana.id, { title: 'x' }), 1, 'João não desliga o celular da Ana');
  broken = 'celular-1';
  await notices.notifyMember(ana.id, { title: 'x' });
  assert.equal((await store.list(C.clubDevices)).length, 0);
  broken = null;
  for (let i = 0; i < 7; i++) await notices.saveDevice(joao, { token: `t${i}` });
  assert.equal((await store.list(C.clubDevices)).length, 5);
});

test('janela do caixa: o pedido continua por uns minutos depois de passar no caixa', async () => {
  await club.receiveCheckout({ open: [order(9, OTHER, 70)] });
  await club.receiveCheckout({ open: [] });
  const { open } = await club.deskNow(cashier);
  assert.deepEqual(open.filter(o => o.saleId === 'pedido-9').map(o => [o.order, o.total]), [['9', 7000]]);
  const doc = await store.get(C.clubCheckout, 'now');
  await store.set(C.clubCheckout, 'now', { ...doc, items: doc.items.map(i => ({ ...i, goneAt: '2020-01-01T00:00:00Z' })) });
  assert.equal((await club.deskNow(cashier)).open.length, 0);
});

test('janela do caixa: pedido cancelado continua à vista, marcado, sem avisar o cliente', async () => {
  const count = sent.length;
  const canceled = n => ({ ...order(n, OTHER, 70), canceled: true });
  assert.equal((await club.receiveCheckout({ open: [canceled(30)] })).members, 0);
  assert.ok(!(await club.deskNow(cashier)).open.some(o => o.saleId === 'pedido-30'), 'cancelado que ninguém viu aberto não aparece');
  await club.receiveCheckout({ open: [order(31, OTHER, 70)] });
  assert.equal((await club.receiveCheckout({ open: [canceled(31), order(32, OTHER, 20)] })).members, 1);
  const list = (await club.deskNow(cashier)).open.filter(o => ['pedido-31', 'pedido-32'].includes(o.saleId));
  assert.deepEqual(list.map(o => [o.saleId, o.canceled]), [['pedido-32', false], ['pedido-31', true]]);
  await club.receiveCheckout({ open: [] });
  assert.ok(!(await club.deskNow(cashier)).open.some(o => o.saleId === 'pedido-31'), 'fora da lista da loja, o cancelado sai na hora');
  assert.equal(sent.length, count);
});

test('janela do caixa: só os 10 clientes mais recentes, com todos os pedidos deles', async () => {
  const before = await store.get(C.clubCheckout, 'now');
  const items = [];
  for (let i = 0; i < 12; i++) {
    await store.set(C.clubMembers, `m${i}`, { id: `m${i}`, name: `Sócio ${i}`, cpf: OTHER, points: 0, cashback: 0, vouchers: [], createdAt: '2026-01-01T00:00:00Z' });
    items.push({ saleId: `pedido-x${i}`, memberId: `m${i}`, pdv: '', order: `x${i}`, total: 100, at: new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString() });
  }
  items.push({ ...items[11], saleId: 'pedido-x11b', order: 'x11b' });
  await store.set(C.clubCheckout, 'now', { items, at: new Date().toISOString() });
  const now = await club.deskNow(cashier);
  assert.deepEqual([now.more, new Set(now.open.map(o => o.member.id)).size, now.open.length, now.open[0].member.id], [2, 10, 11, 'm11']);
  assert.ok(!now.open.some(o => ['m0', 'm1'].includes(o.member.id)));
  assert.ok(now.nextIn > 0 && now.nextIn <= 300_000);
  for (let i = 0; i < 12; i++) await store.remove(C.clubMembers, `m${i}`);
  await store.set(C.clubCheckout, 'now', { ...before, items: [] });
  assert.equal((await club.deskNow(cashier)).nextIn, null);
  await store.set(C.clubCheckout, 'now', before);
});

test('desconto anotado no pedido é conferido quando a venda chega com outro número', async () => {
  await store.update(C.clubMembers, ana.id, { cashback: 1000 });
  const { use } = await club.useBalance(cashier, { memberId: ana.id, cashback: 1000, purchase: 7000, saleId: 'pedido-9' });
  await club.receiveSales({ sales: [{ id: '777', at: new Date(Date.now() + 1000).toISOString(), cpf: OTHER, status: 'finalizada', total: 60, discount: 10, items: [] }] });
  assert.equal((await store.get(C.clubUses, use.id)).checked.ok, true);
});

test('chave da nota: aceita o QR ou os números, e percebe número errado', () => {
  const key = makeKey(1);
  assert.equal(key.length, 44);
  assert.equal(receiptKey(`https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml?p=${key}|2|1|1|ABC`), key);
  assert.equal(receiptKey(key.replace(/(\d{4})/g, '$1 ')), key);
  const wrong = key.slice(0, 30) + ((Number(key[30]) + 1) % 10) + key.slice(31);
  for (const bad of [wrong, key.slice(1), '', 'https://exemplo.com', `https://x.com/?id=${key}`]) assert.equal(receiptKey(bad), '', bad);
});

// Banco de mentira: as vendas da loja, achadas pela chave.
const sales = new Map();
const saleRow = (id, extra = {}) => ({ id, key: makeKey(id), at: new Date(), cpf: null, status: 'finalizada', total: '84.00', discount: 0, items: [{ sku: '1', qty: 1, total: 84 }], ...extra });
let clock = Date.now();
const sync = createSalesSync({
  db: { query: async (_, [from, keys]) => { assert.equal(from, null); return keys.map(k => sales.get(k)).filter(Boolean); } },
  queries: { closed: 'x' }, stateFile: path.join(dir, 'c.json'), now: () => clock,
  post: async (_, body) => receipts.receiveReceipts(JSON.parse(JSON.stringify(body)))
});
const put = row => { sales.set(row.key, row); return row.key; };
const claim = async (member, code) => (await receipts.claimReceipt(member, { code })).receipt;
const status = async (member, r) => (await receipts.receiptStatus(member, r.id)).receipt;

test('esqueci o CPF: lê a nota, os pontos entram uma vez só e o celular avisa', async () => {
  const before = (await fresh(joao)).points;
  const key = put(saleRow(101, { at: new Date(Date.now() + 1000) }));
  const [a, b] = await Promise.all([claim(joao, key), claim(joao, key)]);
  assert.deepEqual([a.id, a.status], [b.id, 'pending']);
  await assert.rejects(() => claim(ana, key), /outra pessoa ou já foi usada/);
  await assert.rejects(() => receipts.receiptStatus(ana, a.id), e => e.status === 404);
  await sync.receipts();
  assert.deepEqual([(await status(joao, a)).status, (await status(joao, a)).points], ['done', 84]);
  assert.equal((await fresh(joao)).points, before + 84);
  assert.equal((await fresh(joao)).statement[0].kind, 'receipt');
  assert.match(sent.at(-1).title, /Sua nota deu 84 pontos/);
  await assert.rejects(() => claim(joao, key), /já lançou essa nota/);
  await assert.rejects(() => claim(ana, key), /já foi usada/);
  await sync.receipts();
  assert.equal((await fresh(joao)).points, before + 84);
});

test('devolveu a compra depois de lançar: os pontos saem na conferência de hora em hora', async () => {
  const before = (await fresh(joao)).points;
  sales.get(makeKey(101)).status = 'cancelada';
  await sync.receipts();
  assert.equal((await fresh(joao)).points, before, 'ainda não é hora');
  clock += 2 * 3600_000;
  await sync.receipts();
  assert.equal((await fresh(joao)).points, before - 84);
});

test('nota que não vale: com CPF, cancelada, velha, de antes do cadastro ou de outra loja', async () => {
  const at = new Date(Date.now() + 1000);
  const cases = [
    [saleRow(201, { at, cpf: '529.982.247-25' }), /já está com o seu CPF/],
    [saleRow(202, { at, cpf: OTHER }), /outra pessoa/],
    [saleRow(203, { at, status: 'cancelada' }), /cancelada/],
    [saleRow(204, { at: new Date(Date.now() - 86400_000) }), /antes do seu cadastro/]
  ];
  for (const [row, reason] of cases) {
    const r = await claim(joao, put(row));
    await sync.receipts();
    const now = await status(joao, r);
    assert.equal(now.status, 'failed'); assert.match(now.message, reason);
  }
  const missing = await claim(joao, makeKey(205));
  await sync.receipts();
  assert.equal((await status(joao, missing)).status, 'pending', 'espera a venda chegar ao banco');
  await store.update(C.clubReceipts, missing.id, { at: new Date(Date.now() - 3600_000).toISOString() });
  await sync.receipts();
  assert.match((await status(joao, missing)).message, /Não achamos/);
  await store.update(C.clubMembers, joao.id, { createdAt: '2020-01-01T00:00:00.000Z' });
  const old = await claim(joao, put(saleRow(206, { at: new Date(Date.now() - 9 * 86400_000) })));
  await sync.receipts();
  assert.match((await status(joao, old)).message, /prazo/);
});

test('limite de notas por sócio: só contam as que valeram; o dono pode desligar', async () => {
  const at = new Date(Date.now() + 1000);
  await claim(joao, put(saleRow(301, { at }))); // com a 101, são as 2 do limite
  await assert.rejects(() => claim(joao, put(saleRow(302, { at }))), /já lançou 2 notas/);
  await club.updateClubRules(owner, { ...DEFAULT_CLUB, enabled: true, receiptDays: 0 });
  await assert.rejects(() => claim(ana, makeKey(303)), /não está aceitando/);
});

test('apagar a conta: a nota continua usada, sem dizer por quem; os celulares saem', async () => {
  await club.deleteAccount(await fresh(joao), { password: 'rural2026' });
  assert.ok((await store.list(C.clubReceipts)).every(r => r.memberId !== joao.id));
  assert.equal((await store.list(C.clubDevices, { where: [['memberId', '==', joao.id]] })).length, 0);
});

test.after(() => { setPushSender(null); fs.rmSync(dir, { recursive: true, force: true }); });
