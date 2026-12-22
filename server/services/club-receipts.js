// "Esqueci de falar o CPF": o sócio lê o QR code da nota no app e os pontos entram (docs/CLUBE.md).
//
// O portal não guarda venda sem CPF. Ele anota a chave da nota em `clubReceipts`, o conector (na loja) procura essa
// venda no UniPlus e devolve. Regras: a nota precisa estar sem CPF, dentro do prazo, e vale uma vez só; cada sócio
// tem um limite de notas em 30 dias (nota achada no lixo ou juntada no caixa não pode virar pontos sem fim).
import crypto from 'node:crypto';
import { getStore, C } from '../store/index.js';
import { badRequest, conflict, forbidden, notFound } from '../http.js';
import { receiptKey } from '../../public/shared/club.js';
import { applySale, getClubRules, memberIdOf, readSale } from './club.js';
import { notifyMember } from './club-notices.js';

const DAY = 86400_000;
const WAIT_MS = 10 * 60_000;  // a venda pode demorar a chegar ao banco: procura por 10 min antes de desistir
const RECHECK_DAYS = 10;      // devolução ou cancelamento depois de lançada
const now = () => new Date().toISOString();
const recent = member => (member.receipts || []).filter(r => Date.now() - Date.parse(r.at) < 30 * DAY);

const REASONS = {
  notfound: 'Não achamos essa nota. Confira se ela é da Shopping Rural e tente de novo.',
  canceled: 'Essa compra foi cancelada na loja.',
  own: 'Essa compra já está com o seu CPF. Os pontos entram sozinhos.',
  taken: 'Essa nota já tem o CPF de outra pessoa ou já foi usada.',
  old: 'O prazo para lançar essa nota já passou.',
  before: 'Essa compra é de antes do seu cadastro no clube.'
};
const view = r => ({ id: r.id, status: r.status, points: r.points || 0, cashback: r.cashback || 0, message: REASONS[r.reason] || '' });

export async function claimReceipt(member, input) {
  const rules = await getClubRules();
  if (!rules.receiptDays) throw forbidden('A loja não está aceitando notas pelo app agora.');
  const key = receiptKey(input.code);
  if (!key) throw badRequest('Essa não parece uma nota da loja. Leia o QR code da nota ou confira os 44 números.');
  const id = crypto.createHash('sha256').update(`nota:${key}`).digest('hex').slice(0, 40);
  const receipt = await getStore().transaction(async t => {
    const saved = await t.get(C.clubReceipts, id);
    const m = await t.get(C.clubMembers, member.id);
    if (!m) throw notFound('Cadastro do clube não encontrado.');
    if (saved && saved.status !== 'failed') {
      if (saved.memberId !== member.id) throw conflict(REASONS.taken);
      if (saved.status === 'done') throw conflict('Você já lançou essa nota.');
      return saved;
    }
    const used = recent(m);
    if (used.length >= rules.receiptsPerMonth) throw badRequest(`Você já lançou ${used.length} ${used.length === 1 ? 'nota' : 'notas'} nos últimos 30 dias. Na próxima compra, fale o CPF no caixa.`);
    const next = { key, memberId: member.id, status: 'pending', at: now() };
    t.set(C.clubReceipts, id, next);
    t.set(C.clubMembers, member.id, { ...m, receipts: [...used, { id, at: next.at }] });
    return { ...next, id };
  });
  return { receipt: view(receipt) };
}

export async function receiptStatus(member, id) {
  const receipt = await getStore().get(C.clubReceipts, id);
  if (!receipt || receipt.memberId !== member.id) throw notFound('Nota não encontrada.');
  return { receipt: view(receipt) };
}

// Nota que não valeu não conta no limite do sócio, e pode ser tentada de novo.
function fail(receipt, reason) {
  return getStore().transaction(async t => {
    const m = await t.get(C.clubMembers, receipt.memberId);
    t.set(C.clubReceipts, receipt.id, { ...receipt, status: 'failed', reason, checkedAt: now() });
    if (m) t.set(C.clubMembers, m.id, { ...m, receipts: (m.receipts || []).filter(r => r.id !== receipt.id) });
  });
}

async function settle(rules, receipt, raw) {
  const store = getStore();
  const done = receipt.status === 'done';
  if (!raw) {
    if (!done && Date.now() - Date.parse(receipt.at) > WAIT_MS) await fail(receipt, 'notfound');
    return;
  }
  const sale = readSale(raw);
  // Já lançada: só acerta a diferença se a loja cancelou ou recebeu parte de volta.
  if (done) return void await applySale(store, rules, receipt.memberId, sale, 'receipt');
  const member = await store.get(C.clubMembers, receipt.memberId);
  if (!member) return void await fail(receipt, 'taken');
  if (sale.cpf) return void await fail(receipt, memberIdOf(sale.cpf) === member.id ? 'own' : 'taken');
  if (sale.canceled) return void await fail(receipt, 'canceled');
  if (sale.at < member.createdAt) return void await fail(receipt, 'before');
  if (Date.parse(receipt.at) - Date.parse(sale.at) > rules.receiptDays * DAY) return void await fail(receipt, 'old');
  await applySale(store, rules, member.id, sale, 'receipt');
  const credited = await store.get(C.clubSales, sale.key);
  if (credited?.memberId !== member.id) return void await fail(receipt, 'taken');
  await store.update(C.clubReceipts, receipt.id, { status: 'done', saleId: sale.id, points: credited.points, cashback: credited.cashback, doneAt: now() });
  if (credited.points) await notifyMember(member.id, { title: `Sua nota deu ${credited.points.toLocaleString('pt-BR')} pontos`, body: 'Eles já estão no app.', open: 'pontos', tag: 'nota', minutes: 1440 });
}

// O conector chama a cada 20 s: { results: [{ id, sale | null }], recheck } -> as notas que faltam procurar.
export async function receiveReceipts(body) {
  const results = body.results ?? [];
  if (!Array.isArray(results) || results.length > 50) throw badRequest('Envie { results: [...] } com até 50 notas.');
  const store = getStore();
  const rules = await getClubRules();
  for (const { id, sale } of results) {
    const receipt = await store.get(C.clubReceipts, String(id || '-'));
    if (!receipt?.memberId || receipt.status === 'failed') continue;
    try { await settle(rules, receipt, sale); } catch (error) { console.error('[clube] nota', receipt.id, error.message); }
  }
  if (results.length) return { receipts: [] };
  const list = await store.list(C.clubReceipts, { where: [['status', '==', 'pending']], limit: 100 });
  if (body.recheck) list.push(...await store.list(C.clubReceipts, { where: [['doneAt', '>=', new Date(Date.now() - RECHECK_DAYS * DAY).toISOString()]], limit: 1000 }));
  return { receipts: list.filter(r => r.memberId).map(({ id, key }) => ({ id, key })) };
}
