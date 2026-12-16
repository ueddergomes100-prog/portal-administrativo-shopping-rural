// Pedidos da Shopee dentro da tela Pedidos (id `shopee-<número>`, channel 'shopee').
// A Shopee manda: andamento, etiqueta, nota e cancelamento são feitos lá; o portal só mostra e avisa.
// Guarda o mínimo do cliente (usuário da Shopee, cidade e estado): nada de CPF, telefone ou endereço.
import { getStore, C } from '../store/index.js';
import { inBackground } from '../background.js';
import { setIntegrationState } from './integrations.js';
import { notify, shortList } from './push.js';
import { pushPending, reconcile } from './shopee-sync.js';
import { shopCall, linkedShopId, shopeeReady, keepSessionAlive } from '../integrations/shopee.js';

const WINDOW_S = 15 * 86_400 - 60; // a Shopee aceita no máximo 15 dias por consulta
const OVERLAP_S = 10 * 60;         // relê 10 min para trás, para não perder nada na virada
const FIELDS = ['item_list', 'total_amount', 'buyer_username', 'recipient_address', 'shipping_carrier', 'pay_time', 'estimated_shipping_fee', 'actual_shipping_fee'];

const STATUS = {
  UNPAID: 'aguardando_pagamento', INVOICE_PENDING: 'pago', READY_TO_SHIP: 'pago', RETRY_SHIP: 'pago', PROCESSED: 'separando',
  SHIPPED: 'enviado', TO_CONFIRM_RECEIVE: 'enviado', COMPLETED: 'entregue', TO_RETURN: 'entregue', CANCELLED: 'cancelado'
};
const ATTENTION = {
  IN_CANCEL: 'O cliente pediu para cancelar. Responda no painel da Shopee antes de enviar.',
  TO_RETURN: 'O cliente pediu devolução. Veja no painel da Shopee.',
  INVOICE_PENDING: 'Falta mandar a nota fiscal no painel da Shopee.'
};
const cents = value => Math.round((Number(value) || 0) * 100) / 100;
const iso = seconds => (seconds ? new Date(Number(seconds) * 1000).toISOString() : null);

function toOrder(raw, current) {
  const now = new Date().toISOString();
  const status = STATUS[raw.order_status] || current?.status || 'pago';
  const items = (raw.item_list || []).map(i => ({
    productId: String(i.item_id || ''), sku: i.model_sku || i.item_sku || '', name: i.item_name || 'Produto', measure: i.model_name || '',
    unitPrice: cents(i.model_discounted_price || i.model_original_price), qty: Number(i.model_quantity_purchased) || 1
  }));
  const address = raw.recipient_address || {};
  const timeline = [...(current?.timeline || [])];
  if (timeline.at(-1)?.status !== status) timeline.push({ status, at: iso(raw.update_time) || now, by: 'Shopee' });
  return {
    channel: 'shopee', externalId: raw.order_sn, number: raw.order_sn,
    customer: { name: raw.buyer_username || 'Cliente da Shopee' },
    items,
    delivery: { method: 'shopee', label: raw.shipping_carrier || 'Envio pela Shopee', address: address.city || address.state ? { city: address.city || '', state: address.state || '' } : null },
    payment: { method: 'shopee', status: status === 'aguardando_pagamento' ? 'pendente' : status === 'cancelado' && !raw.pay_time ? 'expirado' : 'aprovado' },
    totals: {
      subtotal: cents(items.reduce((t, i) => t + i.unitPrice * i.qty, 0)),
      shipping: cents(raw.actual_shipping_fee || raw.estimated_shipping_fee), total: cents(raw.total_amount)
    },
    status, shopeeStatus: raw.order_status, attention: ATTENTION[raw.order_status] || '',
    shipBy: iso(raw.ship_by_date), timeline: timeline.slice(-50),
    createdAt: iso(raw.create_time) || now, shopeeUpdatedAt: Number(raw.update_time) || 0, syncedAt: now
  };
}

async function changedBetween(from, to) {
  const numbers = new Set();
  let cursor = '';
  for (let page = 0; page < 50; page++) {
    const r = await shopCall('/api/v2/order/get_order_list', { query: { time_range_field: 'update_time', time_from: from, time_to: to, page_size: 100, cursor } });
    (r.order_list || []).forEach(o => numbers.add(o.order_sn));
    if (!r.more || !r.next_cursor) break;
    cursor = r.next_cursor;
  }
  return [...numbers];
}

// Grava os pedidos que mudaram entre `from` e `to`. Devolve quantos mudaram e os que acabaram de ser pagos.
async function saveOrders(from, to) {
  const store = getStore();
  const numbers = await changedBetween(from, to);
  const paid = [];
  let received = 0;
  for (let i = 0; i < numbers.length; i += 50) {
    const { order_list: list = [] } = await shopCall('/api/v2/order/get_order_detail', { query: { order_sn_list: numbers.slice(i, i + 50), response_optional_fields: FIELDS } });
    for (const raw of list) {
      const id = `shopee-${raw.order_sn}`;
      const current = await store.get(C.orders, id);
      if (current && current.shopeeUpdatedAt >= Number(raw.update_time) && current.shopeeStatus === raw.order_status) continue;
      const order = toOrder(raw, current);
      await store.set(C.orders, id, order);
      received++;
      if (order.status === 'pago' && current?.status !== 'pago') paid.push(order);
    }
  }
  return { received, paid };
}

async function runOrders() {
  const shopId = await linkedShopId();
  if (!shopId) return { received: 0 };
  const state = (await getStore().get(C.integrations, 'shopee')) || {};
  const end = Math.floor(Date.now() / 1000);
  // Primeira vez (ou outra loja foi ligada): os últimos 15 dias.
  const known = state.ordersShopId === shopId ? Number(state.ordersUntil) || 0 : 0;
  const paid = [];
  let received = 0;
  try {
    for (let from = known ? known - OVERLAP_S : end - WINDOW_S; from < end; from += WINDOW_S) {
      const r = await saveOrders(from, Math.min(end, from + WINDOW_S));
      received += r.received;
      paid.push(...r.paid);
    }
    await setIntegrationState('shopee', { status: 'connected', lastError: '', lastSyncAt: new Date().toISOString(), ordersUntil: end, ordersShopId: shopId });
  } catch (error) {
    await setIntegrationState('shopee', { status: 'error', lastError: error.message, lastErrorAt: new Date().toISOString() });
    throw error;
  }
  // Na primeira vez vêm pedidos antigos: não avisa.
  if (paid.length && known) {
    const one = paid.length === 1;
    await notify({
      to: { roles: ['owner', 'site'] },
      title: one ? 'Venda na Shopee' : `${paid.length} vendas na Shopee`,
      body: `${shortList(paid.map(o => o.items[0]?.name || `Pedido ${o.number}`))}. Veja em Pedidos.`,
      url: one ? `/#/pedidos/shopee-${paid[0].number}` : '/#/pedidos', tag: 'pedidos-shopee'
    });
  }
  return { received };
}

let running = null;
export function syncOrders() {
  running ??= runOrders().finally(() => { running = null; });
  return running;
}

// Batida: pedidos novos + o que ficou para trás de preço e estoque. O conector do UniPlus chama a API
// toda hora, então é ele que marca o ritmo (o plano da Vercel só tem um agendador por dia). Abrir a
// tela Pedidos também chama, com intervalo menor.
let lastTick = 0;
export async function shopeeTick({ everyMinutes = 10 } = {}) {
  if (!shopeeReady() || Date.now() - lastTick < everyMinutes * 60_000) return;
  lastTick = Date.now();
  if (!(await linkedShopId())) return;
  inBackground('shopee-pedidos', async () => { await syncOrders(); await pushPending(); });
}

// Botão "Atualizar agora" (Conexões) e, com a sessão renovada antes, 1x por dia pelo cron da Vercel.
export async function syncShopeeNow() {
  const orders = await syncOrders();
  return { ...orders, ...(await reconcile()) };
}
export async function shopeeDaily() {
  if (!(await linkedShopId())) return;
  await keepSessionAlive();
  await syncShopeeNow();
}
