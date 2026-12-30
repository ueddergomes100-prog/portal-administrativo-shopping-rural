// Pedidos. Chegam do site próprio pela API da loja (services/store.js) e, com a conta ligada, da Shopee
// e do Mercado Livre (services/shopee-orders.js e mercadolivre-orders.js). O portal não cria pedidos; nos do site a equipe move o andamento
// (separando, pronto, enviado, entregue); nos marketplaces quem manda é o painel de lá.
import { config } from '../config.js';
import { getStore, C } from '../store/index.js';
import { orderTransitions } from './store.js';
import { shopeeTick } from './shopee-orders.js';
import { mercadoLivreTick } from './mercadolivre-orders.js';
import { linkedMarkets } from './markets.js';

export async function listOrders(user) {
  const orders = await getStore().list(C.orders, { orderBy: 'createdAt', direction: 'desc', limit: 500 });
  const markets = await linkedMarkets();
  // Alguém abriu a tela: busca os de lá em segundo plano (a tela se atualiza sozinha quando chegarem).
  await Promise.all([shopeeTick({ everyMinutes: 2 }), mercadoLivreTick({ everyMinutes: 2 })]);
  return { connected: !!config.store.apiToken || markets.length > 0, markets, orders: orders.map(o => ({ ...o, transitions: orderTransitions(o, user) })) };
}
