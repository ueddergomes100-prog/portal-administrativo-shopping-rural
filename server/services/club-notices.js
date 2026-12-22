// Avisos no celular do sócio (docs/CLUBE.md). O pedido do vendedor aparece no banco antes de o cliente chegar ao
// caixa: dá tempo de lembrar que ele tem desconto para usar.
//
// - Só recebe quem ligou os avisos no app. Cada aparelho é um documento em `clubDevices` (id = resumo do código do
//   aparelho): se outra pessoa entrar no mesmo celular, o aviso passa a ser dela.
// - Um aviso por visita: o mesmo sócio não recebe outro por 4 horas.
// - Nada aqui derruba a venda nem a janela do caixa: se falhar, fica só no log.
import crypto from 'node:crypto';
import { getStore, C } from '../store/index.js';
import { badRequest } from '../http.js';
import { sendToPhones } from './push.js';
import { pointsFor } from '../../public/shared/club.js';
import { todayInSaoPaulo } from '../../public/shared/domain.js';

const VISIT_MS = 4 * 3600_000;
const MAX_DEVICES = 5;
const deviceId = token => crypto.createHash('sha256').update(token).digest('hex').slice(0, 40);
const brl = cents => `R$ ${(cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;

const tokenOf = input => {
  const token = String(input?.token ?? '').trim();
  if (!token || token.length > 4096) throw badRequest('Aparelho não informado.');
  return token;
};
const devicesOf = memberId => getStore().list(C.clubDevices, { where: [['memberId', '==', memberId]] });

export async function saveDevice(member, input) {
  const token = tokenOf(input), id = deviceId(token);
  await getStore().set(C.clubDevices, id, { memberId: member.id, token, updatedAt: new Date().toISOString() });
  const old = (await devicesOf(member.id)).filter(d => d.id !== id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(MAX_DEVICES - 1);
  for (const d of old) await getStore().remove(C.clubDevices, d.id);
  return { ok: true };
}

// Só tira o aparelho se ele for mesmo deste sócio.
export async function removeDevice(member, input) {
  const id = deviceId(tokenOf(input));
  if ((await getStore().get(C.clubDevices, id))?.memberId === member.id) await getStore().remove(C.clubDevices, id);
  return { ok: true };
}

export async function removeDevices(memberId) {
  for (const d of await devicesOf(memberId)) await getStore().remove(C.clubDevices, d.id);
}

export async function notifyMember(memberId, message) {
  try {
    const devices = await devicesOf(memberId);
    if (!devices.length) return 0;
    const { sent, gone } = await sendToPhones(devices.map(d => d.token), message);
    await Promise.all(gone.map(token => getStore().remove(C.clubDevices, deviceId(token))));
    return sent;
  } catch (error) {
    console.error('[clube] aviso no celular:', error.message);
    return 0;
  }
}

// O que dizer a quem está na loja. `total` é o valor do pedido em centavos (0 = ainda não se sabe).
// `open` é a tela que o app abre no toque.
export function visitMessage(member, total, rules) {
  const today = todayInSaoPaulo();
  const cashback = Math.max(0, member.cashback || 0), points = Math.max(0, member.points || 0);
  const vouchers = (member.vouchers || []).filter(v => v.status === 'active' && v.expires >= today);
  const fits = min => !total || total >= min;
  const best = vouchers.filter(v => fits(v.minPurchase)).sort((a, b) => b.value - a.value)[0];
  const sum = (best?.value || 0) + (fits(rules.cashbackMinPurchase) ? cashback : 0);
  const usable = total ? Math.min(sum, total) : sum;
  if (usable) return { title: `Você tem ${brl(usable)} para usar hoje`, body: 'Avise o caixa antes de pagar.', open: 'card' };

  const reward = rules.rewards.filter(r => r.cost <= points && fits(r.minPurchase)).sort((a, b) => b.value - a.value)[0];
  if (reward) return { title: `Seus pontos valem um desconto de ${brl(reward.value)}`, body: 'Troque aqui no app antes de pagar.', open: 'pontos' };

  // Tem saldo, mas a compra não chegou no mínimo: diz quanto falta para valer.
  const near = [...vouchers.map(v => ({ value: v.value, min: v.minPurchase })), ...(cashback ? [{ value: cashback, min: rules.cashbackMinPurchase }] : [])].sort((a, b) => a.min - b.min)[0];
  if (near) return { title: `Você tem ${brl(near.value)} para usar`, body: `Vale em compras a partir de ${brl(near.min)}.`, open: 'card' };

  const gain = pointsFor(total, rules);
  return { title: 'Que bom ter você na Shopping Rural', body: gain ? `Esta compra vale ${gain.toLocaleString('pt-BR')} ${gain === 1 ? 'ponto' : 'pontos'} no clube. Boas compras!` : 'Aproveite as compras: elas viram pontos no clube.', open: 'inicio' };
}

export async function noticeVisit(memberId, total, rules) {
  try {
    if (!(await devicesOf(memberId)).length) return false;
    // Marca antes de mandar, dentro da transação: dois pedidos juntos não viram dois avisos.
    const member = await getStore().transaction(async t => {
      const m = await t.get(C.clubMembers, memberId);
      if (!m || (m.visitAt && Date.now() - Date.parse(m.visitAt) < VISIT_MS)) return null;
      t.set(C.clubMembers, memberId, { ...m, visitAt: new Date().toISOString() });
      return m;
    });
    if (!member) return false;
    return (await notifyMember(memberId, { ...visitMessage(member, total, rules), tag: 'visita', minutes: 20 })) > 0;
  } catch (error) {
    console.error('[clube] aviso de visita:', error.message);
    return false;
  }
}
