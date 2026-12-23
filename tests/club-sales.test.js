// Clube: leitura das vendas (conector), janela do caixa, papel Caixa e conferência do desconto.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-clube-vendas-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';
process.env.CONNECTOR_TOKEN = 'token-do-conector';

const { getStore, C } = await import('../server/store/index.js');
const club = await import('../server/services/club.js');
const { DEFAULT_CLUB } = await import('../public/shared/club.js');
const { setupFirstOwner, hashPassword, loginLocal } = await import('../server/auth.js');
const { handleApi } = await import('../server/router.js');
const { assertReadOnly, createSalesSync, mapSale, PAGE } = await import('../connector/vendas.js');

const CPF = '52998224725', OTHER = '11144477735';
const owner = { id: 'dono', name: 'Dono', role: 'owner' }, cashier = { id: 'cx', name: 'Lúcia', role: 'cashier' };
const soon = (ms = 1000) => new Date(Date.now() + ms).toISOString();
let memberId;

test('consulta do conector: só deixa ler', () => {
  assert.ok(assertReadOnly("-- vendas\nSELECT id, 'update' AS x FROM venda WHERE at >= $1;", 'v'));
  assert.ok(assertReadOnly('WITH a AS (SELECT 1) SELECT * FROM a', 'v'));
  for (const bad of ['UPDATE venda SET x = 1', 'SELECT 1; DELETE FROM venda', 'WITH a AS (DELETE FROM venda RETURNING *) SELECT * FROM a', 'SELECT * INTO copia FROM venda', '']) {
    assert.throws(() => assertReadOnly(bad, 'v'), /SELECT|ler/, bad);
  }
});

test('conector: manda só o que é novo, anda de página em página e reenvia o que mudou', async () => {
  const base = Date.now() - 3600_000;
  let rows = Array.from({ length: PAGE + 30 }, (_, i) => ({ id: i + 1, at: new Date(base + i * 1000), cpf: '529.982.247-25', status: 'FINALIZADA', total: '10.50', discount: null, items: '[{"sku":"1","qty":1,"total":10.5}]' }));
  rows.push({ ...rows[0], id: 999, cpf: null });
  const posts = [];
  const db = { query: async (_, [from]) => rows.filter(r => r.at.toISOString() >= from).sort((a, b) => a.at - b.at).slice(0, PAGE) };
  let clock = Date.now();
  const make = () => createSalesSync({ db, queries: { closed: 'x' }, stateFile: path.join(dir, 'cursor.json'), now: () => clock, post: async (route, body) => { posts.push([route, body]); return {}; } });
  const sync = make();
  assert.equal(await sync.closed(), PAGE + 30, 'sem CPF não vai');
  assert.deepEqual(posts[0][1].sales[0], { id: '1', at: new Date(base).toISOString(), cpf: CPF, status: 'finalizada', total: 10.5, discount: 0, items: [{ sku: '1', qty: 1, total: 10.5 }] });
  assert.equal(await sync.closed(), 0, 'nada novo, nada enviado');
  rows = rows.map(r => (r.id === 5 ? { ...r, status: 'cancelada' } : r));
  clock += 2 * 3600_000; // na conferência de hora em hora acha a cancelada
  assert.equal(await sync.closed(), 1);
  assert.equal(posts.at(-1)[1].sales[0].status, 'cancelada');
  assert.ok(Date.parse(JSON.parse(fs.readFileSync(path.join(dir, 'cursor.json'))).cursor) >= base);
  assert.throws(() => mapSale({ id: 1, at: 'ontem' }), /data e hora/);
});

test('conector: vendas abertas só avisam quando a lista muda', async () => {
  let rows = [], clock = 1_000_000, posts = 0;
  const sync = createSalesSync({ db: { query: async () => rows }, queries: { open: 'x' }, stateFile: path.join(dir, 'x.json'), now: () => clock, post: async () => { posts++; } });
  await sync.open();
  assert.equal(posts, 0, 'loja vazia não gasta nada');
  rows = [{ id: 7, pdv: 1, cpf: CPF, total: null }];
  await sync.open(); await sync.open();
  assert.equal(posts, 1);
  clock += 130_000; await sync.open();
  assert.equal(posts, 2, 'continua no caixa: avisa que está vivo');
  rows = [{ ...rows[0], cancelado: true }]; await sync.open(); await sync.open();
  assert.equal(posts, 3, 'foi cancelado: avisa na hora');
  rows = []; await sync.open(); await sync.open();
  assert.equal(posts, 4);
});

test('janela do caixa: acende só para sócio e some quando a venda fecha', async () => {
  const saved = await club.updateClubRules(owner, { ...DEFAULT_CLUB, enabled: true });
  assert.equal(saved.enabled, true);
  await club.signup({ cpf: CPF, name: 'João da Silva', phone: '34999990000', password: 'rural2026', accept: true });
  assert.deepEqual(await club.receiveCheckout({ open: [{ id: 'a0', pdv: 1, cpf: OTHER }] }), { received: 1, members: 0 });
  assert.equal(await getStore().get(C.clubCheckout, 'now'), null, 'quem não é sócio não fica guardado');
  await club.receiveCheckout({ open: [{ id: 'a1', pdv: 2, cpf: '529.982.247-25', total: 150 }, { id: 'a2', cpf: OTHER }] });
  const now = await club.deskNow(cashier);
  assert.deepEqual([now.open.length, now.open[0].pdv, now.open[0].total, now.open[0].done], [1, '2', 15000, false]);
  assert.ok(!JSON.stringify(now).includes(CPF) && !JSON.stringify(now).includes('34999990000'), 'caixa não vê CPF inteiro nem celular');
  memberId = now.open[0].member.id;
  await assert.rejects(() => club.deskNow({ role: 'marketing' }), e => e.status === 403);
  await club.receiveCheckout({ open: [] });
  assert.equal((await club.deskNow(cashier)).open.length, 0);
});

test('desconto dado é conferido quando a venda fechada chega', async () => {
  const store = getStore();
  await store.update(C.clubMembers, memberId, { cashback: 5000 });
  const { use } = await club.useBalance(cashier, { memberId, cashback: 1000, purchase: 15000, saleId: 'a1' });
  const loose = (await club.useBalance(cashier, { memberId, cashback: 2000, purchase: 9000 })).use;
  const sale = (id, discount, extra) => ({ id, at: soon(), cpf: CPF, status: 'finalizada', total: 140, discount, items: [], ...extra });
  await club.receiveSales({ sales: [sale('a1', 10), sale('longe', 20, { at: soon(5 * 3600_000) })] });
  assert.deepEqual([(await store.get(C.clubUses, use.id)).checked.ok, (await store.get(C.clubUses, loose.id)).checked], [true, undefined]);
  await club.receiveSales({ sales: [sale('b7', 5)] });
  const checked = (await store.get(C.clubUses, loose.id)).checked;
  assert.deepEqual([checked.ok, checked.discount], [false, 500], 'desconto da venda menor que o anotado');
  assert.deepEqual((await store.get(C.clubMembers, memberId)).pendingUses, []);
  const third = (await club.useBalance(cashier, { memberId, cashback: 500, purchase: 9000 })).use;
  await club.undoUse(cashier, third.id);
  const member = await store.get(C.clubMembers, memberId);
  assert.deepEqual([member.pendingUses, member.cashback], [[], 2000]);
  assert.ok((await club.clubScreen(owner)).salesAt, 'a tela das regras sabe que as vendas estão chegando');
});

test('preço de sócio: o "de" acompanha o UniPlus e a oferta some se a loja já baixou o preço', async () => {
  const { saveCatalog, mapProduct } = await import('../server/integrations/uniplus.js');
  const { invalidateProductCache } = await import('../server/services/products.js');
  const put = async (codigo, preco) => { await saveCatalog([mapProduct({ id: codigo, codigo, nome: 'Ração ' + codigo, preco, estoque: 5 })], { mode: 'delta' }); invalidateProductCache(); };
  await put('501', 120); await put('502', 40);
  const offer = (sku, price, clubPrice) => ({ sku, name: 'Ração ' + sku, price, clubPrice, until: '2099-12-31', maxQty: 2, group: 'caes' });
  await club.updateClubRules(owner, { ...DEFAULT_CLUB, enabled: true, offers: [offer('501', 10000, 9000), offer('502', 5000, 4500), offer('sem-cadastro', 3000, 2000)] });
  assert.deepEqual((await club.clubConfig()).offers.map(o => [o.sku, o.price]), [['501', 12000], ['sem-cadastro', 3000]]);
  assert.equal((await club.clubScreen(owner)).prices['502'], 40);
});

test('papel Vendas na internet: vê a janela do caixa, mas não mexe no saldo', async () => {
  const site = { id: 'st', name: 'Rafael', role: 'site' };
  assert.ok(Array.isArray((await club.deskNow(site)).open));
  await assert.rejects(club.useBalance(site, { memberId, cashback: 100, purchase: 9000 }), { status: 403 });
  await assert.rejects(club.undoUse(site, 'qualquer'), { status: 403 });
  await assert.rejects(club.resetMemberPassword(site, memberId), { status: 403 });
  await assert.rejects(club.deskNow({ id: 'mk', role: 'marketing' }), { status: 403 });
});

test('papel Caixa: só entra na janela do clube', async () => {
  await setupFirstOwner({ name: 'Dono', email: 'dono@loja.com', password: 'senha-do-dono' });
  await getStore().create(C.users, { name: 'Lúcia', email: 'caixa@loja.com', role: 'cashier', active: true, passwordHash: hashPassword('senha-do-caixa'), sessionVersion: 1 }, 'cx');
  const { token } = await loginLocal({ email: 'caixa@loja.com', password: 'senha-do-caixa' });
  const call = async (method, url) => {
    const { Readable } = await import('node:stream');
    const req = Object.assign(Readable.from(method === 'GET' ? [] : ['{}']), { method, url, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    let status;
    const res = { writeHead(s) { status = s; return res; }, setHeader() {}, end() {} };
    await handleApi(req, res, url, new URLSearchParams());
    return status;
  };
  for (const url of ['/api/club/desk/now', '/api/auth/me', '/api/live']) assert.equal(await call('GET', url), 200, url);
  for (const url of ['/api/products', '/api/leads', '/api/orders', '/api/dashboard', '/api/users', '/api/settings/club']) assert.equal(await call('GET', url), 403, url);
  assert.equal(await call('POST', `/api/club/desk/members/${memberId}/password`), 403, 'senha provisória só com gerente ou dono');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
