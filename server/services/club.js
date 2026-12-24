// Clube Shopping Rural: sócios, pontos, vales e cashback (docs/CLUBE.md).
//
// - O UniPlus só é LIDO: o conector manda as vendas com CPF (`receiveSales`) e aqui viram pontos e cashback.
// - Só fica guardada a compra de quem é sócio; o CPF de quem não é, é descartado na hora (LGPD).
// - Saldo nunca é gravado "por cima": toda mudança passa por `store.transaction` (dois toques ou dois
//   caixas ao mesmo tempo não gastam o mesmo vale duas vezes).
// - Dinheiro em centavos.
import crypto from 'node:crypto';
import { getStore, C } from '../store/index.js';
import { audit } from '../audit.js';
import { hashPassword, verifyPassword, requireRole } from '../auth.js';
import { config } from '../config.js';
import { HttpError, badRequest, conflict, forbidden, notFound, unauthorized, clean } from '../http.js';
import { DEFAULT_CLUB, OFFER_GROUPS, cardNumber, cashbackFor, formatCpf, maskCpf, onlyDigits, pointsFor, toCents, validCpf } from '../../public/shared/club.js';
import { todayInSaoPaulo } from '../../public/shared/domain.js';
import { listCatalog } from './store.js';
import { setIntegrationState } from './integrations.js';
import { pricesOf } from './products.js';
import { noticeVisit, removeDevices } from './club-notices.js';
import { cardChanged, closeCard, memberOfCard, walletReady } from './club-wallet.js';

export const TERMS_VERSION = '2026-12-22';
const SESSION_DAYS = 180;
const MANAGERS = ['owner', 'manager'];
const CASHIERS = [...MANAGERS, 'cashier'];
const DESK_VIEWERS = [...CASHIERS, 'site']; // vê a janela do caixa, sem mexer no saldo de ninguém
const now = () => new Date().toISOString();
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const dayPlus = days => todayInSaoPaulo(new Date(Date.now() + days * 86400_000));
// O documento do sócio é achado pelo CPF sem consulta: garante um cadastro por CPF e 1 leitura por venda.
export const memberIdOf = cpf => sha(`clube:${onlyDigits(cpf)}`).slice(0, 40);

// ---------------------------------------------------------------------------
// Regras do clube (settings/club)
// ---------------------------------------------------------------------------
const HOUR = 3600_000;
const RULES_TTL = 30_000;
let rulesCache = null;

export async function getClubRules() {
  if (rulesCache && Date.now() - rulesCache.at < RULES_TTL) return rulesCache.value;
  const { id, updatedAt, updatedBy, ...saved } = (await getStore().get(C.settings, 'club')) || {};
  const value = { ...DEFAULT_CLUB, ...saved };
  rulesCache = { at: Date.now(), value };
  return value;
}

const int = (value, label, { min = 0, max = 100_000_000 } = {}) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${label}: informe um número válido.`);
  return n;
};
// Tela das regras (dono e gerente): as regras, se o dono já salvou alguma vez e se as vendas estão chegando.
export async function clubScreen(user) {
  requireRole(user, MANAGERS);
  const store = getStore();
  const [saved, sales, members] = await Promise.all([store.get(C.settings, 'club'), store.get(C.integrations, 'clubSales'), store.count(C.clubMembers)]);
  const rules = await getClubRules();
  return { rules, prices: await pricesOf(rules.offers.map(o => o.sku)), saved: !!saved, members, salesAt: sales?.lastSyncAt || null };
}

const slug = value => clean.text(value, { max: 60 }).toLowerCase().replace(/[^a-z0-9-]+/g, '-') || crypto.randomUUID().slice(0, 8);

export async function updateClubRules(user, input) {
  requireRole(user, ['owner']);
  const pointsPerReal = Number(input.pointsPerReal);
  if (!(pointsPerReal > 0 && pointsPerReal <= 100)) throw badRequest('Informe quantos pontos vale cada R$ 1 (de 0,1 a 100).');
  const list = (value, max, label) => {
    if (!Array.isArray(value)) throw badRequest(`${label}: envie uma lista.`);
    if (value.length > max) throw badRequest(`${label}: no máximo ${max}.`);
    return value;
  };
  const next = {
    enabled: input.enabled === true,
    pointsPerReal,
    rewardDays: int(input.rewardDays, 'Validade do vale', { min: 1, max: 730 }),
    cashbackMinPurchase: int(input.cashbackMinPurchase ?? 0, 'Compra mínima para usar o cashback'),
    receiptDays: int(input.receiptDays ?? DEFAULT_CLUB.receiptDays, 'Dias para lançar a nota', { max: 30 }),
    receiptsPerMonth: int(input.receiptsPerMonth ?? DEFAULT_CLUB.receiptsPerMonth, 'Notas por cliente', { min: 1, max: 60 }),
    rewards: list(input.rewards, 20, 'Vales').map(r => {
      const reward = {
        id: slug(r.id), value: int(r.value, 'Valor do vale', { min: 100 }),
        cost: int(r.cost, 'Pontos do vale', { min: 1 }), minPurchase: int(r.minPurchase ?? 0, 'Compra mínima do vale')
      };
      if (reward.minPurchase < reward.value) throw badRequest('A compra mínima do vale não pode ser menor que o valor dele.');
      return reward;
    }),
    offers: list(input.offers ?? [], 100, 'Ofertas').map(o => {
      const offer = {
        id: slug(o.id || o.sku), sku: clean.text(o.sku, { max: 60, required: true, label: 'Código do produto' }),
        name: clean.text(o.name, { max: 160, required: true, label: 'Nome do produto' }), photo: clean.fileRef(o.photo),
        group: Object.hasOwn(OFFER_GROUPS, o.group) ? o.group : '',
        price: int(o.price, 'Preço normal', { min: 1 }), clubPrice: int(o.clubPrice, 'Preço de sócio', { min: 1 }),
        from: clean.date(o.from, { label: 'Início da oferta' }), until: clean.date(o.until, { required: true, label: 'O último dia da oferta' }),
        maxQty: int(o.maxQty ?? 5, 'Limite por compra', { min: 1, max: 1000 })
      };
      if (offer.from && offer.from > offer.until) throw badRequest(`${offer.name}: o último dia não pode ser antes do primeiro.`);
      if (offer.clubPrice >= offer.price) throw badRequest(`${offer.name}: o preço de sócio precisa ser menor que o preço normal.`);
      return offer;
    })
  };
  if (new Set(next.rewards.map(r => r.id)).size !== next.rewards.length) throw badRequest('Há dois vales iguais.');
  if (new Set(next.offers.map(o => o.sku)).size !== next.offers.length) throw badRequest('O mesmo produto está em duas ofertas.');
  await fillPhotos(next.offers);
  rulesCache = null;
  const before = await getClubRules();
  await getStore().set(C.settings, 'club', { ...next, updatedAt: now(), updatedBy: user.id });
  rulesCache = { at: Date.now(), value: next };
  await audit(user, { action: 'club.rules', entity: 'settings', entityId: 'club', summary: 'Mudou as regras do clube', before, after: next });
  return next;
}

// Oferta sem foto usa a do site, se o produto está à venda lá. Site fora do ar não impede salvar.
async function fillPhotos(offers) {
  if (offers.every(o => o.photo)) return;
  try {
    const photos = new Map((await listCatalog()).products.map(p => [String(p.sku), p.image]));
    for (const o of offers) if (!o.photo && /^https:/.test(photos.get(o.sku) || '')) o.photo = photos.get(o.sku);
  } catch (error) { console.error('[clube] foto do site:', error.message); }
}

// O preço "de" das ofertas acompanha o UniPlus: muda lá, muda no app em até 1 hora (guardar por 1 hora poupa
// leituras do banco). Se o preço da loja caiu até o de sócio, a oferta some do app: não teria o que devolver.
let pricesCache = { at: 0, value: {} };
async function withStorePrices(offers) {
  if (!offers.length) return offers;
  if (Date.now() - pricesCache.at > HOUR || offers.some(o => !(o.sku in pricesCache.value))) {
    try {
      const prices = await pricesOf(offers.map(o => o.sku));
      pricesCache = { at: Date.now(), value: Object.fromEntries(offers.map(o => [o.sku, toCents(prices[o.sku]) || 0])) };
    } catch (error) { console.error('[clube] preços da loja:', error.message); }
  }
  return offers.map(o => ({ ...o, price: pricesCache.value[o.sku] || o.price })).filter(o => o.clubPrice < o.price);
}

// O que qualquer pessoa pode ver (o app lê antes de entrar).
export async function clubConfig() {
  const rules = await getClubRules();
  const today = todayInSaoPaulo();
  return {
    enabled: rules.enabled, pointsPerReal: rules.pointsPerReal, rewardDays: rules.rewardDays,
    cashbackMinPurchase: rules.cashbackMinPurchase, termsVersion: TERMS_VERSION, receiptDays: rules.receiptDays, wallet: walletReady(),
    rewards: [...rules.rewards].sort((a, b) => a.cost - b.cost),
    offers: await withStorePrices(rules.offers.filter(o => o.until >= today && (!o.from || o.from <= today)))
  };
}

// ---------------------------------------------------------------------------
// Limite de tentativas. Por endereço de internet fica em memória (barato, segura robô comum); o que protege
// a senha de verdade é o bloqueio por CPF, guardado no cadastro.
// ---------------------------------------------------------------------------
const hits = new Map();
export function limitByAddress(req, kind, max, minutes = 60) {
  const ip = String(req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || 'local').split(',')[0].trim();
  const key = `${kind}:${ip}`;
  const entry = hits.get(key);
  if (hits.size > 5000) hits.clear();
  if (!entry || entry.until < Date.now()) return void hits.set(key, { count: 1, until: Date.now() + minutes * 60_000 });
  if (++entry.count > max) throw new HttpError(429, 'Muitas tentativas deste lugar. Aguarde um pouco e tente de novo.');
}

function checkPassword(password, cpf) {
  const text = String(password ?? '');
  if (text.length < 8) throw badRequest('A senha precisa ter pelo menos 8 letras ou números.');
  if (/^(.)\1+$/.test(text) || '01234567890123456789'.includes(text) || onlyDigits(text) === cpf) {
    throw badRequest('Essa senha é fácil de adivinhar. Escolha outra.');
  }
  return text;
}

// ---------------------------------------------------------------------------
// Cadastro, entrada e sessão do sócio
// ---------------------------------------------------------------------------
async function openSession(memberId, version) {
  const token = crypto.randomBytes(32).toString('base64url');
  // Só o resumo do código fica no banco: quem ler o banco não consegue entrar como o sócio.
  await getStore().set(C.clubSessions, sha(token), { memberId, version, createdAt: now(), expiresAt: new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString() });
  return token;
}

// Convite de teste: só vale se tiver 16 letras ou mais, para ninguém acertar no chute.
function invited(code) {
  const sha = v => crypto.createHash('sha256').update(String(v ?? '')).digest();
  return config.club.invite.length >= 16 && crypto.timingSafeEqual(sha(code), sha(config.club.invite));
}

export async function signup(input) {
  if (!invited(input.invite) && !(await getClubRules()).enabled) throw forbidden('O clube ainda não abriu os cadastros. Volte em breve.');
  const cpf = onlyDigits(input.cpf);
  if (!validCpf(cpf)) throw badRequest('Confira o CPF: algum número está errado.');
  const name = clean.text(input.name, { max: 120, required: true, label: 'O nome' });
  if (name.length < 3) throw badRequest('Escreva seu nome.');
  const phone = onlyDigits(input.phone);
  if (phone.length < 10 || phone.length > 11) throw badRequest('Confira o celular: escreva com o DDD.');
  if (input.accept !== true) throw badRequest('Para entrar no clube é preciso ter 18 anos ou mais e aceitar o regulamento.');
  const passwordHash = hashPassword(checkPassword(input.password, cpf));
  const id = memberIdOf(cpf);
  const member = {
    cpf, name, phone, passwordHash, version: 1, points: 0, cashback: 0, vouchers: [], statement: [],
    marketing: input.marketing === true, termsVersion: TERMS_VERSION, acceptedAt: now(), createdAt: now(), updatedAt: now()
  };
  await getStore().transaction(async t => {
    if (await t.get(C.clubMembers, id)) throw conflict('Este CPF já é do clube. Toque em “Já sou do clube” e entre com a sua senha.');
    t.set(C.clubMembers, id, member);
  });
  return { token: await openSession(id, 1), member: memberView({ ...member, id }) };
}

export async function login(input) {
  const cpf = onlyDigits(input.cpf);
  const wrong = () => unauthorized('CPF ou senha incorretos.');
  if (!validCpf(cpf)) throw wrong();
  const store = getStore();
  const id = memberIdOf(cpf);
  const member = await store.get(C.clubMembers, id);
  if (!member) throw wrong();
  if (member.lockedUntil && member.lockedUntil > now()) throw new HttpError(429, 'Muitas tentativas com a senha errada. Aguarde 15 minutos ou peça ajuda no balcão.');
  const ok = verifyPassword(input.password, member.passwordHash);
  if (!ok || member.failed) {
    await store.transaction(async t => {
      const current = await t.get(C.clubMembers, id);
      if (!current) return;
      const failed = ok ? 0 : (current.failed || 0) + 1;
      t.set(C.clubMembers, id, { ...current, failed: failed >= 5 ? 0 : failed, lockedUntil: failed >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : '' });
    });
  }
  if (!ok) throw wrong();
  return { token: await openSession(id, member.version || 1), member: memberView(member) };
}

const bearer = req => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : ''; };

export async function authenticateMember(req) {
  const token = bearer(req);
  const expired = () => unauthorized('Entre de novo no clube para continuar.');
  if (!token) throw expired();
  const store = getStore();
  const session = await store.get(C.clubSessions, sha(token));
  if (!session || session.expiresAt < now()) throw expired();
  const member = await store.get(C.clubMembers, session.memberId);
  if (!member || (member.version || 1) !== session.version) throw expired();
  return member;
}

export async function logout(req) {
  await getStore().remove(C.clubSessions, sha(bearer(req)));
  return { ok: true };
}

const voucherActive = (v, today = todayInSaoPaulo()) => v.status === 'active' && v.expires >= today;

// O que o próprio sócio vê.
export function memberView(member) {
  return {
    name: member.name, cpf: member.cpf, phone: member.phone, marketing: member.marketing === true,
    mustChangePassword: member.mustChangePassword === true, since: member.createdAt,
    points: Math.max(0, member.points), cashback: Math.max(0, member.cashback),
    vouchers: (member.vouchers || []).filter(v => voucherActive(v)).map(({ id, value, minPurchase, expires }) => ({ id, value, minPurchase, expires })),
    statement: member.statement || []
  };
}

const withStatement = (member, entry) => ({ ...member, updatedAt: now(), statement: [{ id: crypto.randomUUID().slice(0, 12), at: now(), ...entry }, ...(member.statement || [])].slice(0, 60) });

// Muda o cadastro do sócio com segurança (ver transaction).
async function changeMember(id, fn) {
  return getStore().transaction(async t => {
    const current = await t.get(C.clubMembers, id);
    if (!current) throw notFound('Cadastro do clube não encontrado.');
    const next = fn(current);
    if (next !== current) t.set(C.clubMembers, id, next);
    return next;
  });
}

export async function updateProfile(member, input) {
  const patch = {};
  if (input.name !== undefined) patch.name = clean.text(input.name, { max: 120, required: true, label: 'O nome' });
  if (input.phone !== undefined) {
    patch.phone = onlyDigits(input.phone);
    if (patch.phone.length < 10 || patch.phone.length > 11) throw badRequest('Confira o celular: escreva com o DDD.');
  }
  if (input.marketing !== undefined) patch.marketing = input.marketing === true;
  const next = await changeMember(member.id, m => ({ ...m, ...patch, updatedAt: now() }));
  if (next.name !== member.name) cardChanged(next);
  return { member: memberView(next) };
}

// Troca a senha e derruba os outros aparelhos.
export async function changePassword(member, input) {
  await confirmPassword(member, input.current);
  const passwordHash = hashPassword(checkPassword(input.password, member.cpf));
  const next = await changeMember(member.id, m => ({ ...m, passwordHash, version: (m.version || 1) + 1, mustChangePassword: false, updatedAt: now() }));
  await removeDevices(member.id); // o app deste celular se registra de novo
  return { token: await openSession(member.id, next.version), member: memberView(next) };
}

// Pedida de novo antes de trocar senha ou apagar a conta; conta para o mesmo bloqueio da entrada.
async function confirmPassword(member, password) {
  try {
    await login({ cpf: member.cpf, password });
  } catch (error) {
    if (error.status === 401) throw badRequest('A senha atual não confere.');
    throw error;
  }
}

// Apagar a conta: some o cadastro, as compras e os aparelhos. O registro do caixa fica sem dizer quem era.
export async function deleteAccount(member, input) {
  await confirmPassword(member, input.password);
  const store = getStore();
  await store.remove(C.clubMembers, member.id);
  await removeDevices(member.id);
  await closeCard(member);
  const mine = { where: [['memberId', '==', member.id]] };
  for (const s of await store.list(C.clubSessions, mine)) await store.remove(C.clubSessions, s.id);
  for (const s of await store.list(C.clubSales, mine)) await store.remove(C.clubSales, s.id);
  // A nota continua marcada como usada, sem dizer por quem.
  for (const r of await store.list(C.clubReceipts, mine)) await store.update(C.clubReceipts, r.id, { memberId: '' });
  for (const u of await store.list(C.clubUses, mine)) await store.update(C.clubUses, u.id, { memberId: '', memberName: 'Conta apagada' });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Trocar pontos por vale
// ---------------------------------------------------------------------------
export async function redeem(member, input) {
  const rules = await getClubRules();
  const reward = rules.rewards.find(r => r.id === input.rewardId);
  if (!reward) throw notFound('Esse vale não está mais disponível.');
  // O app manda um código por toque: se a internet cair e ele repetir, não troca duas vezes.
  const requestId = /^[\w-]{8,60}$/.test(input.requestId || '') ? input.requestId : crypto.randomUUID();
  const next = await changeMember(member.id, m => {
    if ((m.vouchers || []).some(v => v.id === requestId)) return m;
    if (m.points < reward.cost) throw badRequest(`Faltam ${(reward.cost - Math.max(0, m.points)).toLocaleString('pt-BR')} pontos para esse vale.`);
    const voucher = { id: requestId, value: reward.value, minPurchase: reward.minPurchase, cost: reward.cost, at: now(), expires: dayPlus(rules.rewardDays), status: 'active' };
    const vouchers = [voucher, ...(m.vouchers || [])];
    // Guarda todos os que ainda valem e os últimos já usados ou vencidos.
    const kept = [...vouchers.filter(v => voucherActive(v)), ...vouchers.filter(v => !voucherActive(v)).slice(0, 40)];
    return withStatement({ ...m, points: m.points - reward.cost, vouchers: kept }, { kind: 'redeem', points: -reward.cost, value: reward.value });
  });
  cardChanged(next);
  return { voucher: next.vouchers.find(v => v.id === requestId), member: memberView(next) };
}

// ---------------------------------------------------------------------------
// Vendas lidas do UniPlus (conector) -> pontos e cashback
// ---------------------------------------------------------------------------
const money = value => { const n = toCents(value); if (!Number.isFinite(n) || n < 0) throw badRequest('Venda com valor inválido.'); return n; };

export function readSale(raw) {
  const id = String(raw?.id ?? '').trim();
  if (!id || id.length > 120) throw badRequest('Venda sem código.');
  const time = Date.parse(raw.at);
  if (!Number.isFinite(time)) throw badRequest(`Venda ${id}: data inválida.`);
  if (!['finalizada', 'cancelada'].includes(raw.status)) throw badRequest(`Venda ${id}: situação desconhecida.`);
  return {
    id, key: sha(`venda:${id}`).slice(0, 40), cpf: onlyDigits(raw.cpf), at: new Date(time).toISOString(), canceled: raw.status === 'cancelada',
    total: money(raw.total), discount: money(raw.discount || 0),
    items: (Array.isArray(raw.items) ? raw.items : []).slice(0, 500).map(i => ({ sku: String(i.sku ?? ''), qty: Number(i.qty) || 0, total: money(i.total) }))
  };
}

// { sales: [...] } — pode repetir à vontade: a mesma venda nunca conta duas vezes. Cancelou ou devolveu
// parte, os pontos são acertados pela diferença.
export async function receiveSales(body) {
  if (!Array.isArray(body.sales) || body.sales.length > 200) throw badRequest('Envie { sales: [...] } com até 200 vendas.');
  const rules = await getClubRules();
  const store = getStore();
  const result = { received: body.sales.length, credited: 0, reversed: 0, ignored: 0, errors: [] };
  for (const raw of body.sales) {
    let sale;
    // Uma venda estranha não pode travar a fila inteira: é anotada e as outras seguem.
    try { sale = readSale(raw); } catch (error) { result.errors.push({ id: String(raw?.id ?? ''), error: error.message }); continue; }
    if (!validCpf(sale.cpf)) { result.ignored++; continue; }
    const memberId = memberIdOf(sale.cpf);
    if (!(await store.get(C.clubMembers, memberId))) { result.ignored++; continue; }
    result[await applySale(store, rules, memberId, sale)]++;
  }
  await noteSales();
  return result;
}

// "As vendas estão chegando", para a tela das regras. Grava no máximo a cada 5 min, para poupar escritas.
let notedAt = 0;
async function noteSales() {
  if (Date.now() - notedAt < 5 * 60_000) return;
  notedAt = Date.now();
  await setIntegrationState('clubSales', { lastSyncAt: now() });
}

// Descontos dados no caixa que ainda esperam a venda fechada ficam anotados no sócio (`pendingUses`), para
// conferir sem consulta a mais. A venda serve se é a mesma (saleId) ou se fechou perto da hora do desconto.
// O desconto anotado no pedido do vendedor também vai pela hora: a venda do caixa tem outro número.
const ORDER = 'pedido-';
function useOfSale(pending, sale) {
  const apart = u => Date.parse(sale.at) - Date.parse(u.at);
  return pending.find(u => u.saleId === sale.id) || pending.find(u => (!u.saleId || u.saleId.startsWith(ORDER)) && apart(u) > -HOUR && apart(u) < 2 * HOUR) || null;
}

// `kind` é como a compra aparece no extrato: 'sale' (CPF no caixa) ou 'receipt' (nota lançada no app).
export async function applySale(store, rules, memberId, sale, kind = 'sale') {
  let changed, gained;
  const result = await store.transaction(async t => {
    changed = null;
    const member = await t.get(C.clubMembers, memberId);
    const saved = await t.get(C.clubSales, sale.key);
    const pending = member?.pendingUses || [];
    const hit = !saved && !sale.canceled ? useOfSale(pending, sale) : null;
    const use = hit ? await t.get(C.clubUses, hit.id) : null;
    // Compra de antes do cadastro não conta.
    if (!member || (!saved && (sale.canceled || sale.at < member.createdAt))) return 'ignored';
    if (saved && (saved.memberId !== memberId || (saved.canceled === sale.canceled && saved.total === sale.total))) return 'ignored';
    const points = sale.canceled ? 0 : pointsFor(sale.total, rules);
    const cashback = sale.canceled ? 0 : cashbackFor(sale.items, rules.offers, todayInSaoPaulo(new Date(sale.at)));
    const change = { points: points - (saved?.points || 0), cashback: cashback - (saved?.cashback || 0) };
    t.set(C.clubSales, sale.key, { saleId: sale.id, memberId, at: sale.at, total: sale.total, discount: sale.discount, canceled: sale.canceled, points, cashback, updatedAt: now() });
    changed = withStatement(
      { ...member, points: member.points + change.points, cashback: member.cashback + change.cashback, pendingUses: hit ? pending.filter(u => u !== hit) : pending },
      { kind: saved ? 'adjust' : kind, total: sale.total, ...change }
    );
    gained = change.points > 0;
    t.set(C.clubMembers, memberId, changed);
    if (use) t.set(C.clubUses, use.id, { ...use, checked: { at: now(), discount: sale.discount, ok: sale.discount >= use.discount } });
    return change.points < 0 || change.cashback < 0 ? 'reversed' : 'credited';
  });
  if (changed) cardChanged(changed, { gained });
  return result;
}

// ---------------------------------------------------------------------------
// Balcão: quem é o sócio, quanto tem e "Desconto dado"
// ---------------------------------------------------------------------------
export async function findMember(user, input) {
  requireRole(user, DESK_VIEWERS);
  const cpf = onlyDigits(input.cpf), card = cardNumber(input.card);
  if (input.card && !card) throw badRequest('Confira o número do cartão: algum número está errado.');
  if (!card && !validCpf(cpf)) throw badRequest('Confira o CPF: algum número está errado.');
  const member = card ? await memberOfCard(card) : await getStore().get(C.clubMembers, memberIdOf(cpf));
  if (!member) return { member: null };
  // O cartão da Carteira não traz o CPF, e sem o CPF na venda do UniPlus a compra não vira pontos. Por isso quem está
  // no caixa recebe o CPF para pôr na venda, só quando o cliente mostrou o cartão.
  return {
    member: deskView(member), cashbackMinPurchase: (await getClubRules()).cashbackMinPurchase,
    ...(card && CASHIERS.includes(user.role) && { cpf: formatCpf(member.cpf) })
  };
}

// O que o caixa vê do sócio: nunca o CPF inteiro (fora o caso acima) nem o celular.
function deskView(member) {
  const { points, cashback, vouchers } = memberView(member);
  return { id: member.id, name: member.name, cpf: maskCpf(member.cpf), points, cashback, vouchers };
}

// O conector manda a lista INTEIRA de quem está comprando agora com CPF (pedido do vendedor esperando o caixa, ou
// venda aberta no caixa), sempre que ela muda e de vez em quando para dizer que continua ligado. Só fica quem é
// sócio; o CPF dos outros é descartado aqui mesmo. Sócio que acabou de aparecer recebe o aviso no celular.
const CHECKOUT_TTL = 5 * 60_000;
// O pedido sai da lista quando passa no caixa: continua na janela por mais uns minutos, para o caixa achar o cliente.
const LEAVING_MS = 4 * 60_000;
const DESK_PEOPLE = 10; // a janela mostra só os clientes mais recentes; os outros, pelo CPF
const inStore = i => !i.goneAt || Date.now() - Date.parse(i.goneAt) < LEAVING_MS;
export async function receiveCheckout(body) {
  if (!Array.isArray(body.open) || body.open.length > 50) throw badRequest('Envie { open: [...] } com até 50 vendas abertas.');
  const store = getStore();
  const before = (await store.get(C.clubCheckout, 'now'))?.items || [];
  const items = [], arrived = [];
  for (const raw of body.open) {
    const cpf = onlyDigits(raw?.cpf), saleId = String(raw?.id ?? '').trim().slice(0, 120);
    if (!saleId || !validCpf(cpf)) continue;
    const memberId = memberIdOf(cpf);
    const known = before.find(i => i.saleId === saleId && i.memberId === memberId);
    const canceled = raw.canceled === true;
    if (!known && (canceled || !(await store.get(C.clubMembers, memberId)))) continue; // cancelado que ninguém viu aberto não interessa
    const total = toCents(raw.total);
    const item = { saleId, memberId, pdv: clean.text(raw.pdv, { max: 20 }), order: clean.text(raw.order, { max: 20 }), total: total > 0 ? total : 0, at: known?.at || now(), ...(canceled && { canceled }) };
    items.push(item);
    if (!known) arrived.push(item);
  }
  for (const old of before) {
    if (!old.order || old.canceled || items.some(i => i.saleId === old.saleId)) continue;
    const item = { ...old, goneAt: old.goneAt || now() };
    if (inStore(item)) items.push(item);
  }
  // Ninguém do clube antes nem agora: não grava nada (é o caso da maioria das vendas).
  if (items.length || before.length) await store.set(C.clubCheckout, 'now', { items, at: now() });
  if (arrived.length) {
    const rules = await getClubRules();
    await Promise.all(arrived.map(i => noticeVisit(i.memberId, i.total, rules)));
  }
  return { received: body.open.length, members: items.filter(i => !i.goneAt && !i.canceled).length };
}

// Janela do caixa: quem é do clube e está passando compra agora, e os descontos de hoje.
export async function deskNow(user) {
  requireRole(user, DESK_VIEWERS);
  const store = getStore();
  const [doc, uses, rules] = await Promise.all([
    store.get(C.clubCheckout, 'now'), store.list(C.clubUses, { orderBy: 'at', direction: 'desc', limit: MANAGERS.includes(user.role) ? 30 : 12 }), getClubRules()
  ]);
  const live = doc && Date.now() - Date.parse(doc.at) < CHECKOUT_TTL ? doc.items.filter(inStore).sort((a, b) => !!a.canceled - !!b.canceled || b.at.localeCompare(a.at)) : []; // cancelado vai para o fim
  const people = [...new Set(live.map(i => i.memberId))];
  const members = new Map((await Promise.all(people.slice(0, DESK_PEOPLE).map(id => store.get(C.clubMembers, id)))).filter(Boolean).map(m => [m.id, m]));
  const open = [];
  for (const item of live) {
    const member = members.get(item.memberId);
    if (member) open.push({ saleId: item.saleId, pdv: item.pdv, order: item.order || '', total: item.total, at: item.at, canceled: !!item.canceled, done: uses.some(u => u.saleId === item.saleId && !u.undone), member: deskView(member) });
  }
  // Daqui a quanto tempo alguém sai da lista só pelo relógio (nada muda no banco): a janela se atualiza nessa hora.
  const ends = live.map(i => (i.goneAt ? Date.parse(i.goneAt) + LEAVING_MS : Date.parse(doc.at) + CHECKOUT_TTL));
  const today = todayInSaoPaulo();
  const seen = MANAGERS.includes(user.role) ? uses : uses.filter(u => todayInSaoPaulo(new Date(u.at)) === today);
  return {
    enabled: rules.enabled, cashbackMinPurchase: rules.cashbackMinPurchase, open,
    more: Math.max(0, people.length - DESK_PEOPLE), nextIn: ends.length ? Math.max(0, Math.min(...ends) - Date.now()) : null,
    uses: seen.map(u => ({ id: u.id, memberName: u.memberName, discount: u.discount, purchase: u.purchase, at: u.at, by: u.by?.name || '', undone: u.undone, checked: u.checked || null }))
  };
}

export async function useBalance(user, input) {
  requireRole(user, CASHIERS);
  const purchase = int(input.purchase, 'Valor da compra', { min: 1 });
  const cashback = int(input.cashback ?? 0, 'Cashback');
  const rules = await getClubRules();
  const useId = crypto.randomUUID();
  const saleId = clean.text(input.saleId, { max: 120 });
  let use, changed;
  await getStore().transaction(async t => {
    const member = await t.get(C.clubMembers, String(input.memberId || '-'));
    if (!member) throw notFound('Sócio não encontrado.');
    const voucher = input.voucherId ? (member.vouchers || []).find(v => v.id === input.voucherId) : null;
    if (input.voucherId && (!voucher || !voucherActive(voucher))) throw conflict('Esse vale já foi usado ou venceu.');
    if (!voucher && !cashback) throw badRequest('Escolha o vale ou o cashback que o cliente quer usar.');
    const brl = c => `R$ ${(c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
    if (voucher && purchase < voucher.minPurchase) throw badRequest(`Esse vale é para compras a partir de ${brl(voucher.minPurchase)}.`);
    if (cashback && purchase < rules.cashbackMinPurchase) throw badRequest(`O cashback é para compras a partir de ${brl(rules.cashbackMinPurchase)}.`);
    if (cashback > member.cashback) throw conflict('O cliente não tem esse cashback todo.');
    const discount = (voucher?.value || 0) + cashback;
    if (discount > purchase) throw badRequest('O desconto ficou maior que a compra.');
    use = { memberId: member.id, memberName: member.name, voucherId: voucher?.id || '', voucherValue: voucher?.value || 0, cashback, discount, purchase, saleId, at: now(), by: { id: user.id, name: user.name }, undone: false };
    t.set(C.clubUses, useId, use);
    changed = withStatement({
      ...member, cashback: member.cashback - cashback,
      pendingUses: [{ id: useId, saleId, at: use.at }, ...(member.pendingUses || [])].slice(0, 10),
      vouchers: (member.vouchers || []).map(v => (v.id === voucher?.id ? { ...v, status: 'used', usedAt: now() } : v))
    }, { kind: 'use', value: discount, cashback: -cashback });
    t.set(C.clubMembers, member.id, changed);
  });
  cardChanged(changed);
  await audit(user, { action: 'club.use', entity: 'club', entityId: useId, summary: `Clube: desconto de R$ ${(use.discount / 100).toFixed(2).replace('.', ',')} no caixa` });
  return { use: { ...use, id: useId } };
}

// O caixa errou ou o cliente desistiu: devolve o que foi usado.
export async function undoUse(user, id) {
  requireRole(user, CASHIERS);
  let changed;
  await getStore().transaction(async t => {
    const use = await t.get(C.clubUses, id);
    if (!use) throw notFound('Desconto não encontrado.');
    if (use.undone) throw conflict('Esse desconto já foi desfeito.');
    const member = use.memberId ? await t.get(C.clubMembers, use.memberId) : null;
    if (!member) throw notFound('Esse cliente saiu do clube.');
    t.set(C.clubUses, id, { ...use, undone: true, undoneAt: now(), undoneBy: { id: user.id, name: user.name } });
    changed = withStatement({
      ...member, cashback: member.cashback + use.cashback, pendingUses: (member.pendingUses || []).filter(u => u.id !== id),
      vouchers: (member.vouchers || []).map(v => (v.id === use.voucherId ? { ...v, status: 'active', usedAt: '' } : v))
    }, { kind: 'undo', value: use.discount, cashback: use.cashback });
    t.set(C.clubMembers, member.id, changed);
  });
  cardChanged(changed);
  await audit(user, { action: 'club.undo', entity: 'club', entityId: id, summary: 'Clube: desfez um desconto dado no caixa' });
  return { ok: true };
}

// Esqueceu a senha: no balcão, com documento na mão. Mostra a senha provisória uma vez só.
export async function resetMemberPassword(user, id) {
  requireRole(user, MANAGERS);
  const password = Array.from({ length: 8 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[crypto.randomInt(31)]).join('');
  const passwordHash = hashPassword(password);
  await changeMember(id, m => ({ ...m, passwordHash, version: (m.version || 1) + 1, mustChangePassword: true, failed: 0, lockedUntil: '', updatedAt: now() }));
  await removeDevices(id);
  await audit(user, { action: 'club.password', entity: 'club', entityId: id, summary: 'Clube: criou senha provisória para um sócio' });
  return { password };
}
