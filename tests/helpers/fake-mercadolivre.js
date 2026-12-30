// Mercado Livre de mentira para os testes e para ver as telas no portal de demonstração
// (`node tests/helpers/fake-mercadolivre.js` sobe na porta 4198). Segue os formatos e as recusas da
// documentação oficial lida em 30/12/2026; a prova final é com um produto na conta de verdade.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const CLIENT_ID = '1234567890';
export const CLIENT_SECRET = 'senha-do-app-de-mentira';
export const SELLER_ID = 445566;

const DOGS = 'MLB1072';
const CATS = 'MLB1081';
const node = (id, name, path, leaf = true) => ({
  id, name, path_from_root: path.map((p, i) => ({ id: `MLB${i}`, name: p })), children_categories: leaf ? [] : [{ id: DOGS }],
  settings: { listing_allowed: leaf, max_title_length: 60, max_pictures_per_item: 10, max_description_length: 50000 }
});
const CATEGORIES = {
  [DOGS]: node(DOGS, 'Rações para Cachorros', ['Pet Shop', 'Cachorros', 'Alimento', 'Rações']),
  [CATS]: node(CATS, 'Rações para Gatos', ['Pet Shop', 'Gatos', 'Alimento', 'Rações']),
  MLB1071: node('MLB1071', 'Animais', ['Pet Shop'], false)
};
const ATTRIBUTES = [
  { id: 'BRAND', name: 'Marca', tags: { required: true, catalog_required: true }, value_type: 'string', values: [{ id: '1', name: 'Golden' }] },
  { id: 'MODEL', name: 'Modelo', tags: { required: true }, value_type: 'string' },
  { id: 'FLAVOR', name: 'Sabor', tags: { required: true }, value_type: 'string', values: [{ id: '10', name: 'Carne' }, { id: '11', name: 'Frango' }] },
  { id: 'NET_WEIGHT', name: 'Peso da unidade', tags: { new_required: true }, value_type: 'number_unit', allowed_units: [{ id: 'g', name: 'g' }, { id: 'kg', name: 'kg' }], default_unit: 'kg' },
  { id: 'BREED_SIZE', name: 'Tamanho da raça', tags: { conditional_required: true }, value_type: 'list', values: [{ id: '20', name: 'Pequena' }, { id: '21', name: 'Grande' }] },
  { id: 'COLOR', name: 'Cor', tags: {}, value_type: 'string' },
  { id: 'GTIN', name: 'Código universal de produto', tags: { conditional_required: true, multivalued: true }, value_type: 'string' },
  { id: 'EMPTY_GTIN_REASON', name: 'Motivo de GTIN vazio', tags: { conditional_required: true }, value_type: 'list', values: [{ id: '17055160', name: 'O produto não tem código cadastrado' }, { id: '17055161', name: 'Outro motivo' }] },
  { id: 'SELLER_SKU', name: 'SKU', tags: { hidden: true }, value_type: 'string' }
];
const refuse = (status, error, message, cause = []) => ({ status, payload: { message, error, status, cause } });
const cause = (code, message, type = 'error') => ({ department: 'items', cause_id: 1, type, code, references: [], message });

export function createFakeMercadoLivre() {
  const state = {
    calls: [], items: new Map(), orders: new Map(), shipments: new Map(), pictures: new Map(), codes: new Map(), tokens: { access: '', refresh: '' },
    // fail['PUT /items']: função chamada antes de responder (o número do anúncio sai do caminho). Devolva
    // refuse(…) para recusar ou 'hang' para cortar a conexão.
    fail: {}, userTags: ['normal', 'user_product_seller'], siteId: 'MLB', needBreed: false, nextItem: 3000000001, nextToken: 1
  };
  const issue = () => {
    const n = state.nextToken++;
    state.tokens = { access: `APP_USR-acesso-${n}`, refresh: `TG-renova-${n}` };
    return { status: 200, payload: { access_token: state.tokens.access, token_type: 'bearer', expires_in: 21600, scope: 'offline_access read write', user_id: SELLER_ID, refresh_token: state.tokens.refresh } };
  };
  function token(form) {
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) return refuse(400, 'invalid_client', 'invalid client_id or client_secret');
    if (form.grant_type === 'refresh_token') return form.refresh_token === state.tokens.refresh ? issue() : refuse(400, 'invalid_grant', 'refresh token already used');
    const grant = state.codes.get(form.code);
    state.codes.delete(form.code); // uma vez só
    const challenge = crypto.createHash('sha256').update(form.code_verifier || '').digest('base64url');
    return grant && grant.redirect === form.redirect_uri && grant.challenge === challenge ? issue() : refuse(400, 'invalid_grant', 'Error validating grant');
  }
  // Página de autorização: devolve { code, state } como o Mercado Livre faria no endereço de retorno.
  function authorize(url) {
    const q = new URL(url).searchParams;
    const code = `TG-codigo-${state.nextToken++}`;
    state.codes.set(code, { redirect: q.get('redirect_uri'), challenge: q.get('code_challenge') });
    return { code, state: q.get('state') };
  }

  const problems = body => {
    const out = [];
    const has = id => body.attributes?.some(a => a.id === id && (a.value_id || a.value_name));
    const newModel = state.userTags.includes('user_product_seller');
    if (newModel ? body.title || !body.family_name : !body.title) out.push(cause('body.invalid_fields', newModel ? 'The fields [title] are invalid for requested call.' : 'title is required'));
    const missing = ATTRIBUTES.filter(a => (a.tags.required || a.tags.new_required) && !has(a.id)).map(a => a.id);
    if (missing.length) out.push(cause('item.attributes.missing_required', `The attributes [${missing.join(', ')}] are required for category [${body.category_id}] and channel marketplace.`));
    if (state.needBreed && !has('BREED_SIZE')) out.push(cause('item.attribute.missing_conditional_required', 'Attributes [BREED_SIZE] are required.'));
    if (!has('GTIN') && !has('EMPTY_GTIN_REASON')) out.push(cause('item.attribute.missing_conditional_required', 'Attributes [GTIN] are required.'));
    if (body.attributes?.some(a => a.id.startsWith('SELLER_PACKAGE_') && !/^\d+$/.test(a.value_name))) out.push(cause('item.attribute.invalid.seller.package.dimensions', 'invalid package'));
    if (!body.pictures?.length || body.pictures.some(p => !state.pictures.has(p.id))) out.push(cause('item.listing_type_id.requiresPictures', 'pictures required'));
    if (body.price < 8) out.push(cause('item.price.invalid', 'The category requires a minimum of price 8'));
    return out;
  };
  const item = id => state.items.get(id);
  const invalid = list => refuse(400, 'validation_error', 'Validation error', list);
  const save = (it, patch) => {
    Object.assign(it, patch);
    // Como lá: sem estoque pausa sozinho, e volta sozinho quando chega (menos se quem pausou foi o vendedor).
    if (patch.status === 'paused') it.sub_status = ['paused_by_seller'];
    if (patch.status === 'active') it.sub_status = [];
    if (patch.available_quantity === 0 && it.status === 'active') { it.status = 'paused'; it.sub_status = ['out_of_stock']; }
    if (patch.available_quantity > 0 && it.sub_status.includes('out_of_stock')) { it.status = 'active'; it.sub_status = []; }
    return it;
  };
  const within = (o, q) => o.last_updated >= q['order.date_last_updated.from'] && o.last_updated <= q['order.date_last_updated.to'];

  const routes = [
    ['GET', '/users/me', () => ({ id: SELLER_ID, nickname: 'SHOPPINGRURAL', site_id: state.siteId, tags: state.userTags })],
    ['GET', '/sites/MLB/domain_discovery/search', ({ query }) => {
      const cats = /gato/i.test(query.q);
      const hit = id => ({ domain_id: 'MLB-RACOES', category_id: id, category_name: CATEGORIES[id].name, attributes: [] });
      return /ração|racao|gato|cachorro/i.test(query.q) ? (cats ? [hit(CATS)] : [hit(DOGS), hit(CATS)]) : [];
    }],
    ['GET', '/categories/:id', ({ id }) => CATEGORIES[id] || refuse(404, 'not_found', 'Category not found')],
    ['GET', '/categories/:id/attributes', () => ATTRIBUTES],
    ['POST', '/categories/:id/attributes/conditional', () => ({ required_attributes: [...(state.needBreed ? [{ id: 'BREED_SIZE' }] : []), { id: 'GTIN' }] })],
    ['POST', '/pictures/items/upload', ({ raw }) => {
      if (!raw.includes(Buffer.from([0xff, 0xd8, 0xff]))) return refuse(400, 'bad_request', 'invalid image');
      const id = `${800000 + state.pictures.size}-MLB${state.pictures.size}_122026`;
      state.pictures.set(id, raw.length);
      return { id, variations: [] };
    }],
    ['POST', '/items', ({ body }) => {
      const list = problems(body);
      if (list.length) return invalid(list);
      const id = `MLB${state.nextItem++}`;
      state.items.set(id, { ...body, title: body.title || `${body.family_name} (título do Mercado Livre)`, id, seller_id: SELLER_ID, status: 'active', sub_status: [], sold_quantity: 0, variations: [], permalink: `https://produto.mercadolivre.com.br/MLB-${id.slice(3)}-racao-_JM` });
      return { status: 201, payload: item(id) };
    }],
    ['GET', '/items/bulk', ({ query }) => query.ids.split(',').map(id => (item(id) ? { id, status_code: 200, body: item(id) } : { id, status_code: 404, body: null }))],
    ['GET', '/items/:id', ({ id }) => item(id) || refuse(404, 'not_found', 'Item not found')],
    ['PUT', '/items/:id', ({ id, body }) => {
      if (item(id).status === 'closed') return refuse(400, 'validation_error', 'Item is closed', [cause('item.status.invalid', 'closed')]);
      return save(item(id), body);
    }],
    ['POST', '/items/:id/listing_type', ({ id, body }) => save(item(id), { listing_type_id: body.id })],
    ['POST', '/items/:id/description', ({ id, body }) => { item(id).description = body.plain_text; return { status: 201, payload: body }; }],
    ['PUT', '/items/:id/description', ({ id, body, query }) => {
      if (query.api_version !== '2' || item(id).description === undefined) return refuse(404, 'not_found', 'description not found');
      item(id).description = body.plain_text;
      return body;
    }],
    ['GET', '/users/:id/items/search', ({ query }) => ({ results: [...state.items.values()].filter(i => i.attributes?.some(a => a.id === 'SELLER_SKU' && a.value_name === query.seller_sku)).map(i => i.id) })],
    ['GET', '/orders/search', ({ query }) => {
      // Como lá: a busca do vendedor não traz os cancelados.
      const list = [...state.orders.values()].filter(o => o.status !== 'cancelled' && within(o, query));
      const from = Number(query.offset);
      return { results: list.slice(from, from + 50), paging: { total: list.length, offset: from, limit: 50 } };
    }],
    ['GET', '/orders/:id', ({ id }) => state.orders.get(id) || refuse(404, 'not_found', 'Order not found')],
    ['GET', '/shipments/:id', ({ id }) => state.shipments.get(id) || refuse(404, 'not_found', 'Shipment not found')],
    ['GET', '/shipments/:id/sla', () => ({ status: 'on_time', expected_date: '2027-01-04T23:59:59-03:00' })]
  ].map(([method, path, run]) => ({ method, path, run, regex: new RegExp(`^${path.replace(':id', '(?<id>[^/]+)')}$`) }));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const query = Object.fromEntries(url.searchParams);
    const send = ({ status, payload }) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
    if (url.pathname === '/auth') { // para o portal de demonstração: autoriza na hora
      const back = new URL(query.redirect_uri);
      back.search = new URLSearchParams(authorize(url)).toString();
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }
    const json = req.headers['content-type']?.includes('application/json');
    const body = json && raw.length ? JSON.parse(raw) : null;
    state.calls.push({ method: req.method, path: url.pathname, query, body });
    const failKey = Object.keys(state.fail).find(k => `${req.method} ${url.pathname}`.startsWith(k));
    const failed = failKey && state.fail[failKey]({ body, query, path: url.pathname });
    if (failed === 'hang') return req.socket.destroy();
    if (failed) return send(failed);
    if (url.pathname === '/oauth/token') return send(token(Object.fromEntries(new URLSearchParams(raw.toString()))));
    if (req.headers.authorization !== `Bearer ${state.tokens.access}`) return send(refuse(401, 'unauthorized', 'invalid access token'));
    const route = routes.find(r => r.method === req.method && r.regex.test(url.pathname));
    if (!route) return send(refuse(404, 'not_found', `sem rota ${req.method} ${url.pathname}`));
    const out = route.run({ id: url.pathname.match(route.regex).groups?.id, query, body, raw });
    return send(out?.payload !== undefined && out.status ? out : { status: 200, payload: out });
  });

  return {
    state, authorize, refuse, cause,
    listen: (port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => { server.closeAllConnections(); server.close(); }
  };
}

export function fakeMlOrder(id, { status = 'paid', shipment = null, at = Date.now(), tags = [] } = {}) {
  const when = new Date(at).toISOString();
  return {
    id, status, tags, date_created: when, last_updated: when, total_amount: 150, buyer: { id: 9, nickname: 'MARIA_RURAL', email: 'maria@exemplo.com' },
    order_items: [{ item: { id: 'MLB3000000001', title: 'Ração Golden 15 kg', seller_sku: 'a', variation_attributes: [] }, quantity: 1, unit_price: 150 }],
    payments: status === 'paid' ? [{ date_approved: when }] : [], shipping: { id: shipment }
  };
}
export const fakeShipment = (id, status, substatus = null) => ({
  id, status, substatus, tracking_number: 'BR1', lead_time: { cost: 12.5 },
  destination: { receiver_name: 'Maria', receiver_phone: '119', shipping_address: { street_name: 'Rua das Flores', city: { name: 'Sorocaba' }, state: { id: 'BR-SP', name: 'São Paulo' } } }
});

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const fake = createFakeMercadoLivre();
  const now = Date.now();
  fake.state.orders.set('2000001', fakeMlOrder(2000001, { shipment: 71, at: now - 3600_000 }));
  fake.state.shipments.set('71', fakeShipment(71, 'ready_to_ship', 'ready_to_print'));
  fake.state.orders.set('2000002', fakeMlOrder(2000002, { shipment: 72, at: now - 86400_000 }));
  fake.state.shipments.set('72', fakeShipment(72, 'shipped'));
  console.log(`Mercado Livre de mentira em ${await fake.listen(4198)}`);
}
