// Clube Shopping Rural: cadastro, pontos, vales, cashback, cancelamento e balcão.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-clube-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';

const { getStore, C } = await import('../server/store/index.js');
const club = await import('../server/services/club.js');
const { config } = await import('../server/config.js');
const { validCpf, formatCpf, cashbackFor, DEFAULT_CLUB } = await import('../public/shared/club.js');

const owner = { id: 'dono', name: 'Dono', role: 'owner' };
const CPF = '529.982.247-25', OTHER = '111.444.777-35';
const reqOf = token => ({ headers: { authorization: `Bearer ${token}` } });
const person = (cpf = CPF, extra = {}) => ({ cpf, name: 'João da Silva', phone: '(34) 99999-0000', password: 'rural2026', accept: true, ...extra });
const later = () => new Date(Date.now() + 1000).toISOString();
const sale = (id, total, extra = {}) => ({ id, at: later(), cpf: CPF, status: 'finalizada', total, discount: 0, items: [], ...extra });
const rules = { ...DEFAULT_CLUB, enabled: true, offers: [{ sku: '14926', name: 'Ração', price: 6800, clubPrice: 6000, until: '2099-12-31', maxQty: 2 }] };
let token, memberId;

test('CPF: confere os números e escreve com pontos', () => {
  assert.ok(validCpf(CPF) && validCpf(OTHER));
  for (const bad of ['529.982.247-24', '111.111.111-11', '123', '']) assert.equal(validCpf(bad), false, bad);
  assert.equal(formatCpf('52998224725'), CPF);
  assert.equal(formatCpf('5299822'), '529.982.2');
});

test('fechado até o dono abrir; só o dono muda as regras', async () => {
  await assert.rejects(() => club.signup(person()), /ainda não abriu/);
  await assert.rejects(() => club.updateClubRules({ ...owner, role: 'manager' }, rules), e => e.status === 403);
  await assert.rejects(() => club.updateClubRules(owner, { ...rules, offers: [{ ...rules.offers[0], clubPrice: 7000 }] }), /menor que o preço normal/);
  const grouped = await club.updateClubRules(owner, { ...rules, offers: [{ ...rules.offers[0], group: 'caes' }, { ...rules.offers[0], sku: '2', group: 'inventado' }] });
  assert.deepEqual(grouped.offers.map(o => o.group), ['caes', ''], 'grupo fora da lista é ignorado');
  await club.updateClubRules(owner, rules);
  await club.updateClubRules(owner, rules);
  assert.equal((await club.clubConfig()).enabled, true);
});

test('cadastro: valida, não repete CPF e nunca devolve a senha', async () => {
  await assert.rejects(() => club.signup(person('529.982.247-24')), /CPF/);
  await assert.rejects(() => club.signup(person(CPF, { accept: false })), /18 anos/);
  await assert.rejects(() => club.signup(person(CPF, { password: '12345678' })), /fácil/);
  const [first, second] = await Promise.allSettled([club.signup(person()), club.signup(person())]);
  const ok = [first, second].find(r => r.status === 'fulfilled'), dup = [first, second].find(r => r.status === 'rejected');
  assert.match(dup.reason.message, /já é do clube/);
  token = ok.value.token;
  const member = await club.authenticateMember(reqOf(token));
  memberId = member.id;
  assert.doesNotMatch(JSON.stringify(ok.value), /scrypt|passwordHash/);
  assert.equal((await getStore().get(C.clubSessions, token)), null, 'o código da sessão não fica no banco');
  await assert.rejects(() => club.authenticateMember(reqOf('x')), e => e.status === 401);
});

test('venda vira ponto uma vez só; quem não é sócio não fica guardado', async () => {
  const body = { sales: [sale('v1', 1200.5), sale('v2', 300, { cpf: OTHER }), sale('v3', 50, { at: '2020-01-01T10:00:00-03:00' }), sale('v4', 80, { cpf: '' }), { id: 'v5' }] };
  const result = await club.receiveSales(body);
  assert.deepEqual([result.credited, result.ignored, result.errors.length], [1, 3, 1]);
  await Promise.all([club.receiveSales(body), club.receiveSales(body)]);
  assert.equal((await getStore().get(C.clubMembers, memberId)).points, 1200);
  const stored = JSON.stringify(await getStore().list(C.clubSales));
  assert.ok(!stored.includes('11144477735') && !stored.includes('v2'));
});

test('preço de sócio volta como cashback, com limite por compra', async () => {
  const items = [{ sku: '14926', qty: 3, unitPrice: 68, total: 204 }];
  await club.receiveSales({ sales: [sale('v10', 204, { items })] });
  const member = await getStore().get(C.clubMembers, memberId);
  assert.equal(member.cashback, 1600);
  assert.equal(member.points, 1404);
  const offers = rules.offers;
  assert.equal(cashbackFor([{ sku: '14926', qty: 1, total: 5900 }], offers, '2026-12-22'), 0, 'já pagou menos');
  assert.equal(cashbackFor([{ sku: '14926', qty: 1, total: 6800 }], offers, '2100-01-01'), 0, 'oferta vencida');
});

test('devolveu parte ou cancelou: acerta a diferença', async () => {
  await club.receiveSales({ sales: [sale('v11', 100)] });
  await club.receiveSales({ sales: [sale('v11', 60)] });
  assert.equal((await getStore().get(C.clubMembers, memberId)).points, 1464);
  for (let i = 0; i < 2; i++) await club.receiveSales({ sales: [sale('v11', 60, { status: 'cancelada' })] });
  assert.equal((await getStore().get(C.clubMembers, memberId)).points, 1404);
});

test('trocar pontos: dois toques juntos não gastam duas vezes', async () => {
  const member = await club.authenticateMember(reqOf(token));
  const same = await Promise.all([1, 2].map(() => club.redeem(member, { rewardId: 'vale-10', requestId: 'toque-0001' })));
  assert.equal(same[0].voucher.id, same[1].voucher.id);
  await assert.rejects(() => club.redeem(member, { rewardId: 'vale-10', requestId: 'toque-0002' }), /Faltam 596 pontos/);
  const after = await getStore().get(C.clubMembers, memberId);
  assert.equal(after.points, 404);
  assert.equal(after.vouchers.length, 1);
});

test('balcão: usa o vale uma vez, respeita a compra mínima e desfaz', async () => {
  await assert.rejects(() => club.findMember({ ...owner, role: 'marketing' }, { cpf: CPF }), e => e.status === 403);
  assert.equal((await club.findMember(owner, { cpf: OTHER })).member, null);
  const { member } = await club.findMember(owner, { cpf: CPF });
  assert.ok(!JSON.stringify(member).includes('52998224725'));
  const input = { memberId: member.id, voucherId: 'toque-0001', cashback: 1600, purchase: 12000 };
  await assert.rejects(() => club.useBalance(owner, { ...input, purchase: 9900 }), /a partir de R\$ 100,00/);
  await assert.rejects(() => club.useBalance(owner, { ...input, cashback: 1601 }), /não tem esse cashback/);
  const tries = await Promise.allSettled([club.useBalance(owner, input), club.useBalance(owner, input)]);
  assert.equal(tries.filter(t => t.status === 'fulfilled').length, 1);
  const { use } = tries.find(t => t.status === 'fulfilled').value;
  assert.equal(use.discount, 2600);
  assert.deepEqual((await club.findMember(owner, { cpf: CPF })).member.vouchers, []);
  await club.undoUse(owner, use.id);
  await assert.rejects(() => club.undoUse(owner, use.id), /já foi desfeito/);
  const back = (await club.findMember(owner, { cpf: CPF })).member;
  assert.deepEqual([back.cashback, back.vouchers.length], [1600, 1]);
});

test('senha: bloqueia depois de 5 erros; o balcão cria uma provisória e derruba os aparelhos', async () => {
  for (let i = 0; i < 5; i++) await assert.rejects(() => club.login({ cpf: CPF, password: 'errada' }), e => e.status === 401);
  await assert.rejects(() => club.login({ cpf: CPF, password: 'rural2026' }), e => e.status === 429);
  const { password } = await club.resetMemberPassword(owner, memberId);
  await assert.rejects(() => club.authenticateMember(reqOf(token)), e => e.status === 401);
  const entered = await club.login({ cpf: CPF, password });
  assert.equal(entered.member.mustChangePassword, true);
  const member = await club.authenticateMember(reqOf(entered.token));
  ({ token } = await club.changePassword(member, { current: password, password: 'nova-senha-1' }));
  await assert.rejects(() => club.authenticateMember(reqOf(entered.token)), e => e.status === 401);
  assert.equal(member.points, 404, 'trocar a senha não mexe no saldo');
});

test('apagar a conta: some tudo da pessoa e o registro do caixa fica sem nome', async () => {
  const member = await club.authenticateMember(reqOf(token));
  await assert.rejects(() => club.deleteAccount(member, { password: 'errada' }), /não confere/);
  await club.deleteAccount(member, { password: 'nova-senha-1' });
  const store = getStore();
  assert.equal(await store.get(C.clubMembers, memberId), null);
  assert.equal((await store.list(C.clubSessions)).length + (await store.list(C.clubSales)).length, 0);
  assert.equal((await store.list(C.clubUses))[0].memberName, 'Conta apagada');
  await assert.rejects(() => club.authenticateMember(reqOf(token)), e => e.status === 401);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('link de convite cadastra com o clube fechado', async () => {
  const { updatedAt, updatedBy, ...now } = await club.getClubRules();
  await club.updateClubRules(owner, { ...now, enabled: false });
  const join = invite => club.signup({ ...person(), cpf: '39053344705', invite });
  await assert.rejects(() => join(''), /ainda não abriu/, 'sem convite configurado');
  config.club.invite = 'convite-de-teste-123';
  await assert.rejects(() => join('errado'), /ainda não abriu/);
  assert.ok((await join('convite-de-teste-123')).token);
  config.club.invite = '';
});
