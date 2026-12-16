// Pedidos. Chegam do site próprio pela API da loja (services/store.js) e, com a loja ligada, da Shopee
// (services/shopee-orders.js). O portal não cria pedidos; nos do site a equipe move o andamento
// (separando, pronto, enviado, entregue); nos da Shopee quem manda é o painel dela. Mercado Livre: painel dele.
import { config } from '../config.js';
import { getStore, C } from '../store/index.js';
import { orderTransitions } from './store.js';
import { shopeeTick } from './shopee-orders.js';
import { linkedShopId } from '../integrations/shopee.js';

export async function listOrders(user) {
  const orders = await getStore().list(C.orders, { orderBy: 'createdAt', direction: 'desc', limit: 500 });
  const shopee = !!(await linkedShopId());
  // Alguém abriu a tela: busca os da Shopee em segundo plano (a tela se atualiza sozinha quando chegarem).
  if (shopee) await shopeeTick({ everyMinutes: 2 });
  return { connected: !!config.store.apiToken || shopee, shopee, orders: orders.map(o => ({ ...o, transitions: orderTransitions(o, user) })) };
}
