// Shopee de mentira para os testes e para ver as telas no portal de demonstração
// (`node tests/helpers/fake-shopee.js` sobe na porta 4199). Confere assinatura, token e loja como a de
// verdade e responde no formato que o portal usa. Os formatos dos produtos e pedidos vieram de um SDK
// público, não da página oficial: a prova final é com a loja de teste da Shopee.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const PARTNER_ID = 2001234;
export const PARTNER_KEY = 'chave-do-app-de-mentira';
export const SHOP_ID = 778899;

const CATEGORIES = [
  { category_id: 1, parent_category_id: 0, display_category_name: 'Animais Domésticos', has_children: true },
  { category_id: 10, parent_category_id: 1, display_category_name: 'Comida para Animais', has_children: true },
  { category_id: 100, parent_category_id: 10, display_category_name: 'Ração para Cachorros', has_children: false },
  { category_id: 101, parent_category_id: 10, display_category_name: 'Ração para Gatos', has_children: false }
];
const ATTRIBUTES = [
  { attribute_id: 500, mandatory: true, name: 'Sabor', attribute_info: { input_type: 1 }, attribute_value_list: [{ value_id: 1, name: 'Carne' }, { value_id: 2, name: 'Frango' }] },
  { attribute_id: 501, mandatory: false, name: 'Cor', attribute_info: { input_type: 3 }, attribute_value_list: [] }
];

export function createFakeShopee() {
  const state = {
    calls: [], items: new Map(), orders: new Map(), tokens: { access: '', refresh: '' }, codes: new Set(['codigo-bom']),
    // fail[caminho]: função chamada antes de responder. Devolva { error, message } para recusar ou 'hang' para cortar a conexão.
    fail: {}, nextItem: 5_000_001, nextToken: 1, images: 0
  };
  const issue = () => {
    const n = state.nextToken++;
    state.tokens = { access: `acesso-${n}`, refresh: `renova-${n}` };
    return { access_token: state.tokens.access, refresh_token: state.tokens.refresh, expire_in: 14400 };
  };
  const item = id => state.items.get(String(id));
  const results = (id, ok, reason) => ({ success_list: ok ? [{ item_id: id }] : [], failure_list: ok ? [] : [{ item_id: id, failed_reason: reason }] });

  const routes = {
    'GET /api/v2/shop/get_profile': () => ({ shop_name: 'Shopping Rural' }),
    'GET /api/v2/product/get_category': () => ({ category_list: CATEGORIES }),
    'GET /api/v2/product/category_recommend': ({ query }) => ({ category_id: /gato/i.test(query.item_name) ? [101] : [100, 101] }),
    'GET /api/v2/product/get_attribute_tree': () => ({ list: [{ attribute_tree: ATTRIBUTES }] }),
    'GET /api/v2/product/get_brand_list': ({ query }) => (Number(query.offset)
      ? { brand_list: [{ brand_id: 72, original_brand_name: 'Quatree' }], has_next_page: false }
      : { brand_list: [{ brand_id: 71, original_brand_name: 'Golden' }], has_next_page: true, next_offset: 100 }),
    'GET /api/v2/logistics/get_channel_list': () => ({ logistics_channel_list: [
      { logistics_channel_id: 90, enabled: true, mask_channel_id: 0, weight_limit: { item_max_weight: 30 }, item_max_dimension: { length: 100, width: 100, height: 100 } },
      { logistics_channel_id: 91, enabled: true, mask_channel_id: 0, weight_limit: { item_max_weight: 2 } },
      { logistics_channel_id: 92, enabled: true, mask_channel_id: 90 },
      { logistics_channel_id: 93, enabled: false, mask_channel_id: 0 }
    ] }),
    'POST /api/v2/product/add_item': ({ body }) => {
      const id = state.nextItem++;
      state.items.set(String(id), { ...body, item_id: id, item_status: body.item_status, stock: body.seller_stock[0].stock, price: body.original_price });
      return { item_id: id };
    },
    'POST /api/v2/product/update_item': ({ body }) => { Object.assign(item(body.item_id), body); return { item_id: body.item_id }; },
    'POST /api/v2/product/update_stock': ({ body }) => { item(body.item_id).stock = body.stock_list[0].seller_stock[0].stock; return results(body.item_id, true); },
    'POST /api/v2/product/update_price': ({ body }) => { item(body.item_id).price = body.price_list[0].original_price; return results(body.item_id, true); },
    'POST /api/v2/product/unlist_item': ({ body }) => {
      const [{ item_id: id, unlist }] = body.item_list;
      item(id).item_status = unlist ? 'UNLIST' : 'NORMAL';
      return results(id, true);
    },
    'GET /api/v2/product/get_item_base_info': ({ query }) => ({ item_list: String(query.item_id_list).split(',').map(item).filter(Boolean) }),
    'GET /api/v2/order/get_order_list': ({ query }) => {
      const list = [...state.orders.values()].filter(o => o.update_time >= Number(query.time_from) && o.update_time < Number(query.time_to) + 1);
      const from = Number(query.cursor) || 0; // uma página por pedido, para provar a paginação
      return { order_list: list.slice(from, from + 1).map(o => ({ order_sn: o.order_sn })), more: from + 1 < list.length, next_cursor: from + 1 < list.length ? String(from + 1) : '' };
    },
    'GET /api/v2/order/get_order_detail': ({ query }) => ({ order_list: query.order_sn_list.split(',').map(sn => state.orders.get(sn)).filter(Boolean) })
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const query = Object.fromEntries(url.searchParams);
    const path = url.pathname;
    const reply = (payload, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ request_id: 'teste', error: '', message: '', ...payload })); };

    // A página de autorização: "o dono" confirma na hora e volta para o portal.
    if (path === '/auth') {
      const back = new URL(query.redirect_uri);
      back.search = new URLSearchParams({ code: 'codigo-bom', shop_id: String(SHOP_ID), state: query.state }).toString();
      state.codes.add('codigo-bom');
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }

    const isPublic = path.startsWith('/api/v2/auth/') || path === '/api/v2/media_space/upload_image';
    const base = `${PARTNER_ID}${path}${query.timestamp}${isPublic ? '' : `${query.access_token}${query.shop_id}`}`;
    if (query.sign !== crypto.createHmac('sha256', PARTNER_KEY).update(base).digest('hex')) return reply({ error: 'error_sign', message: 'Wrong sign.' }, 403);
    if (!isPublic && (query.access_token !== state.tokens.access || Number(query.shop_id) !== SHOP_ID)) return reply({ error: 'invalid_acceess_token', message: 'Invalid access_token.' }, 403);

    const multipart = String(req.headers['content-type']).includes('multipart');
    const body = !multipart && raw.length ? JSON.parse(raw) : undefined;
    state.calls.push({ path, query, body });
    const failure = state.fail[path]?.({ body, query });
    if (failure === 'hang') return req.socket.destroy();
    if (failure) return reply(failure);

    if (path === '/api/v2/auth/token/get') return state.codes.delete(body.code) ? reply(issue()) : reply({ error: 'error_auth', message: 'Invalid code' });
    if (path === '/api/v2/auth/access_token/get') return body.refresh_token === state.tokens.refresh ? reply(issue()) : reply({ error: 'error_auth', message: 'Invalid refresh_token' });
    if (path === '/api/v2/media_space/upload_image') {
      const at = raw.indexOf('\r\n\r\n') + 4; // JPG começa com FF D8
      if (raw[at] !== 0xff || raw[at + 1] !== 0xd8) return reply({ error: 'error_param', message: 'Invalid image' });
      return reply({ response: { image_info: { image_id: `img-${++state.images}` } } });
    }
    const handler = routes[`${req.method} ${path}`];
    return handler ? reply({ response: handler({ query, body }) }) : reply({ error: 'error_not_found', message: path }, 404);
  });
  return {
    state,
    listen: (port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
    count: path => state.calls.filter(c => c.path === path).length
  };
}

export function fakeOrder(sn, status, { at = Math.floor(Date.now() / 1000), qty = 1 } = {}) {
  return {
    order_sn: sn, order_status: status, create_time: at - 60, update_time: at, pay_time: status === 'UNPAID' ? 0 : at - 30, ship_by_date: at + 2 * 86400,
    total_amount: 129.9 * qty, buyer_username: 'maria.rural', shipping_carrier: 'Shopee Xpress', actual_shipping_fee: 12.5,
    recipient_address: { name: 'M****a', phone: '******21', full_address: 'Rua ****', city: 'Goiânia', state: 'GO' },
    item_list: [{ item_id: 5000001, item_name: 'Ração Golden 15 kg', item_sku: 'a', model_name: '', model_sku: '', model_quantity_purchased: qty, model_discounted_price: 129.9 }]
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const fake = createFakeShopee();
  const now = Math.floor(Date.now() / 1000);
  fake.state.orders.set('261216ABC1', fakeOrder('261216ABC1', 'READY_TO_SHIP', { at: now - 600 }));
  fake.state.orders.set('261216ABC2', fakeOrder('261216ABC2', 'SHIPPED', { at: now - 90_000, qty: 2 }));
  fake.state.orders.set('261216ABC3', fakeOrder('261216ABC3', 'IN_CANCEL', { at: now - 4_000 }));
  console.log('Shopee de mentira em', await fake.listen(Number(process.env.PORT) || 4199));
}
