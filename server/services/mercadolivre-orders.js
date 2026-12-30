// Pedidos do Mercado Livre dentro da tela Pedidos (id `mercadolivre-<número>`, channel 'mercadolivre').
// O Mercado Livre manda: etiqueta, nota e cancelamento são feitos lá; o portal só mostra e avisa.
// Guarda o mínimo do cliente (apelido, cidade e estado): nada de CPF, telefone ou endereço.
import { getStore, C } from '../store/index.js';
import { inBackground } from '../background.js';
import { setIntegrationState } from './integrations.js';
import { notify, shortList } from './push.js';
import { checkStatuses, mercadoLivreSync } from './mercadolivre-sync.js';
import { sellerCall, linkedSellerId, mercadoLivreReady } from '../integrations/mercadolivre.js';

const DAY = 86_400_000;
const FIRST_MS = 15 * DAY;       // na primeira vez, os últimos 15 dias
const OVERLAP_MS = 10 * 60_000;  // relê 10 min para trás, para não perder nada na virada
const OPEN_MAX = 30;             // pedidos em andamento conferidos por rodada
const OPEN_DAYS = 60;            // depois disso para de conferir

const UNPAID = ['confirmed', 'payment_required', 'payment_in_process', 'partially_paid'];
const SHIPPING = { pending: 'pago', handling: 'pago', ready_to_ship: 'pago', shipped: 'enviado', not_delivered: 'enviado', delivered: 'entregue' };
const SHIP_HEADERS = { 'x-format-new': 'true' };
const cents = value => Math.round((Number(value) || 0) * 100) / 100;
const iso = value => (value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);

function statusOf(raw, shipment, current) {
  if (['cancelled', 'invalid'].includes(raw.status)) return 'cancelado';
  if (UNPAID.includes(raw.status)) return 'aguardando_pagamento';
  if (shipment?.status === 'ready_to_ship' && shipment.substatus && !['ready_to_print', 'ready_to_fix', 'buffered', 'invoice_pending'].includes(shipment.substatus)) return 'separando';
  return SHIPPING[shipment?.status] || (current && current.status !== 'aguardando_pagamento' ? current.status : 'pago');
}

function attentionOf(raw, shipment) {
  if (raw.tags?.includes('fraud_risk_detected')) return 'O Mercado Livre viu risco neste pedido. Não envie: cancele no painel de lá.';
  if (raw.status === 'pending_cancel') return 'Este pedido está sendo cancelado. Veja no painel do Mercado Livre antes de enviar.';
  if (raw.status === 'cancelled' || raw.status === 'invalid') return '';
  if (shipment?.substatus === 'invoice_pending') return 'Falta mandar a nota fiscal no painel do Mercado Livre.';
  if (shipment?.status === 'not_delivered') return 'O pacote não foi entregue. Veja no painel do Mercado Livre.';
  return '';
}

function toOrder(raw, shipment, shipBy, current) {
  const now = new Date().toISOString();
  const status = statusOf(raw, shipment, current);
  const items = (raw.order_items || []).map(i => ({
    productId: String(i.item?.id || ''), sku: i.item?.seller_sku || '', name: i.item?.title || 'Produto',
    measure: (i.item?.variation_attributes || []).map(v => v.value_name).filter(Boolean).join(', '),
    unitPrice: cents(i.unit_price), qty: Number(i.quantity) || 1
  }));
  const place = shipment?.destination?.shipping_address || {};
  const address = { city: place.city?.name || '', state: (place.state?.id || '').replace(/^BR-/, '') || place.state?.name || '' };
  const shipping = cents(shipment?.lead_time?.cost);
  const timeline = [...(current?.timeline || [])];
  if (timeline.at(-1)?.status !== status) timeline.push({ status, at: iso(raw.last_updated) || now, by: 'Mercado Livre' });
  return {
    channel: 'mercadolivre', externalId: String(raw.id), number: String(raw.id),
    customer: { name: raw.buyer?.nickname || 'Cliente do Mercado Livre' }, items,
    delivery: { method: 'mercadolivre', label: 'Envio pelo Mercado Livre', address: address.city || address.state ? address : null },
    payment: { method: 'mercadolivre', status: status === 'aguardando_pagamento' ? 'pendente' : status === 'cancelado' && !raw.payments?.some(p => p.date_approved) ? 'expirado' : 'aprovado' },
    totals: { subtotal: cents(items.reduce((t, i) => t + i.unitPrice * i.qty, 0)), shipping, total: cents(raw.total_amount) + shipping },
    status, attention: attentionOf(raw, shipment), shipBy, timeline: timeline.slice(-50),
    shipmentId: raw.shipping?.id ? String(raw.shipping.id) : '', shipmentStatus: [shipment?.status, shipment?.substatus].filter(Boolean).join('/'),
    createdAt: iso(raw.date_created) || now, marketStatus: raw.status, marketUpdatedAt: iso(raw.last_updated), syncedAt: now
  };
}

// Grava um pedido com o andamento do envio. Devolve { order, changed, paidNow }.
async function saveOrder(raw) {
  const store = getStore();
  const id = `mercadolivre-${raw.id}`;
  const current = await store.get(C.orders, id);
  const active = !UNPAID.includes(raw.status) && !['cancelled', 'invalid'].includes(raw.status);
  // O envio pode demorar a aparecer: sem ele, o pedido entra assim mesmo e a próxima rodada completa.
  const shipment = active && raw.shipping?.id ? await sellerCall(`/shipments/${raw.shipping.id}`, { headers: SHIP_HEADERS }).catch(skipMissing) : null;
  const late = ['pending', 'handling', 'ready_to_ship'].includes(shipment?.status);
  const shipBy = !late ? current?.shipBy || null : current?.shipBy
    || iso((await sellerCall(`/shipments/${raw.shipping.id}/sla`).catch(skipMissing))?.expected_date);
  const order = toOrder(raw, shipment, shipBy, current);
  const same = current && ['status', 'marketStatus', 'marketUpdatedAt', 'shipmentStatus', 'attention', 'shipBy'].every(k => (current[k] ?? null) === (order[k] ?? null));
  if (!same) await store.set(C.orders, id, order);
  return { order, changed: !same, paidNow: order.status === 'pago' && (!current || current.status === 'aguardando_pagamento') };
}
// Detalhe que não veio não impede o pedido; sem conexão ou sem autorização, a rodada para e tenta depois.
function skipMissing(error) {
  if (error.offline || ['http_401', 'link_expired', 'not_linked'].includes(error.code)) throw error;
  return null;
}

async function changedBetween(sellerId, from, to) {
  const found = new Map();
  for (let offset = 0; offset < 5000; offset += 50) {
    const page = await sellerCall('/orders/search', { query: {
      seller: sellerId, 'order.date_last_updated.from': from.toISOString(), 'order.date_last_updated.to': to.toISOString(), sort: 'date_desc', limit: 50, offset
    } });
    const results = page?.results || [];
    results.forEach(o => found.set(String(o.id), o));
    if (results.length < 50 || offset + 50 >= (page.paging?.total || 0)) break;
  }
  return found;
}

async function runOrders() {
  const sellerId = await linkedSellerId();
  if (!sellerId) return { received: 0 };
  const state = (await getStore().get(C.integrations, 'mercadolivre')) || {};
  const end = Date.now();
  const same = state.ordersSellerId === sellerId; // outra conta foi ligada: começa de novo
  const known = same ? Number(state.ordersUntil) || 0 : 0;
  const paid = [];
  let received = 0;
  try {
    // O filtro ignora os minutos: sem a hora a mais, os pedidos desta hora só apareceriam na próxima.
    const raws = await changedBetween(sellerId, new Date(known ? known - OVERLAP_MS : end - FIRST_MS), new Date(end + 3600_000));
    // A busca não traz os cancelados, e o envio anda sem mexer no pedido: os que estão em andamento são
    // conferidos um a um, começando pelos que faz mais tempo.
    const open = (same ? state.openOrders || [] : []).filter(o => end - o.since < OPEN_DAYS * DAY).sort((a, b) => a.at - b.at);
    const recheck = open.filter(o => !raws.has(o.id)).slice(0, OPEN_MAX);
    for (const { id } of recheck) {
      const raw = await sellerCall(`/orders/${id}`).catch(skipMissing);
      if (raw?.id) raws.set(id, raw);
    }
    const next = new Map(open.map(o => [o.id, recheck.includes(o) ? { ...o, at: end } : o]));
    const list = [...raws.entries()];
    for (let i = 0; i < list.length; i += 4) {
      const group = list.slice(i, i + 4);
      const saved = await Promise.all(group.map(([, raw]) => saveOrder(raw)));
      saved.forEach(({ order, changed, paidNow }, k) => {
        const [id] = group[k];
        if (changed) received++;
        if (paidNow) paid.push(order);
        if (['entregue', 'cancelado'].includes(order.status)) next.delete(id);
        else next.set(id, { id, at: end, since: next.get(id)?.since || end });
      });
    }
    await setIntegrationState('mercadolivre', { status: 'connected', lastError: '', lastSyncAt: new Date().toISOString(), ordersUntil: end, ordersSellerId: sellerId, openOrders: [...next.values()] });
  } catch (error) {
    await setIntegrationState('mercadolivre', { status: 'error', lastError: error.message, lastErrorAt: new Date().toISOString() });
    throw error;
  }
  // Na primeira vez vêm pedidos antigos: não avisa.
  if (paid.length && known) {
    const one = paid.length === 1;
    await notify({
      to: { roles: ['owner', 'site'] },
      title: one ? 'Venda no Mercado Livre' : `${paid.length} vendas no Mercado Livre`,
      body: `${shortList(paid.map(o => o.items[0]?.name || `Pedido ${o.number}`))}. Veja em Pedidos.`,
      url: one ? `/#/pedidos/mercadolivre-${paid[0].number}` : '/#/pedidos', tag: 'pedidos-mercadolivre'
    });
  }
  return { received };
}

let running = null;
export function syncOrders() {
  running ??= runOrders().finally(() => { running = null; });
  return running;
}

// Batida (conector do UniPlus e tela Pedidos): pedidos, preço e estoque que ficaram para trás, e a situação
// dos anúncios lá. Os tokens se renovam sozinhos no uso.
let lastTick = 0;
let lastStatuses = 0;
export async function mercadoLivreTick({ everyMinutes = 10 } = {}) {
  if (!mercadoLivreReady() || Date.now() - lastTick < everyMinutes * 60_000) return;
  lastTick = Date.now();
  if (!(await linkedSellerId())) return;
  inBackground('mercadolivre-pedidos', async () => {
    await syncOrders();
    await mercadoLivreSync.pushPending();
    if (Date.now() - lastStatuses < 3600_000) return;
    lastStatuses = Date.now();
    await checkStatuses();
  });
}

// Botão "Atualizar agora" (Conexões) e 1x por dia pelo cron da Vercel.
export async function syncMercadoLivreNow() {
  const orders = await syncOrders();
  const result = { ...orders, ...(await mercadoLivreSync.reconcile()) };
  await checkStatuses();
  return result;
}
export async function mercadoLivreDaily() {
  if (await linkedSellerId()) await syncMercadoLivreNow();
}
