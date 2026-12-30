// Configuração lida de variáveis de ambiente. Em desenvolvimento local, um arquivo
// `.env` na raiz é carregado automaticamente (sem dependência externa).
// Documentação de cada variável: `.env.example`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv(fileName = '.env') {
  const file = path.resolve(ROOT, fileName);
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match || line.trim().startsWith('#')) continue;
    let value = match[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}
loadDotEnv();
// O conector pode usar um arquivo separado, ignorado pelo Git, com o token da
// nuvem. Assim a configuração do portal local não é substituída pela produção.
if (process.env.CONNECTOR_ENV_FILE) loadDotEnv(process.env.CONNECTOR_ENV_FILE);

const env = (name, fallback = '') => (process.env[name] ?? fallback).trim();
const num = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

// Certificado ou chave numa variável: o texto inteiro (-----BEGIN…) ou o mesmo texto em base64, numa linha só.
const pem = name => { const v = env(name); return !v || v.includes('-----BEGIN') ? v.replaceAll('\\n', '\n') : Buffer.from(v, 'base64').toString('utf8'); };
const spot = text => { const [latitude, longitude] = text.split(',').map(Number); return text && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null; };

const backend = env('DATA_BACKEND', process.env.VERCEL ? 'firestore' : 'local');

export const config = {
  // `local`: dados em data/portal-db.json, login próprio. `firestore`: Firebase Auth + Firestore.
  // `demo`: apresentação — dados fictícios recriados sozinhos, entrada por papel sem senha.
  backend,
  demo: backend === 'demo',
  // Login próprio do portal (e-mail/senha com token assinado): modos local e demo.
  localAuth: backend === 'local' || backend === 'demo',
  isVercel: !!process.env.VERCEL,
  // Permite abrir o portal em celulares na mesma rede; defina HOST=127.0.0.1 no .env caso queira limitar ao PC.
  host: env('HOST', '0.0.0.0'),
  port: num('PORT', 4173),
  // Na demonstração os dados ficam numa pasta temporária (na Vercel é a única gravável).
  dataDir: backend === 'demo' ? path.join(os.tmpdir(), 'portal-shopping-rural-demo') : path.resolve(ROOT, env('DATA_DIR', 'data')),
  mediaDir: path.resolve(ROOT, env('MEDIA_DIR', 'media')),
  sessionSecret: env('SESSION_SECRET'),
  sessionHours: num('SESSION_HOURS', 12),
  connectorToken: env('CONNECTOR_TOKEN'),
  // Opcional: a Vercel manda "Authorization: Bearer <CRON_SECRET>" nas chamadas do Cron Job.
  cronSecret: env('CRON_SECRET'),
  // Agente de IA que prepara os anúncios (server/services/listing-agent.js). Sem a chave, fica desligado
  // e a pessoa de Vendas na internet prepara tudo à mão, como antes.
  agent: {
    apiKey: env('ANTHROPIC_API_KEY'),
    model: env('AGENT_MODEL', 'claude-sonnet-5-6')
  },
  bootstrapOwnerEmail: env('BOOTSTRAP_OWNER_EMAIL').toLowerCase(),

  firebase: {
    projectId: env('FIREBASE_PROJECT_ID', 'portalspr-e0490'),
    serviceAccountJson: env('FIREBASE_SERVICE_ACCOUNT_JSON'),
    serviceAccountFile: env('GOOGLE_APPLICATION_CREDENTIALS'),
    // Configuração PÚBLICA do SDK web (não é segredo). Vai para o navegador.
    web: {
      apiKey: env('FIREBASE_WEB_API_KEY'),
      authDomain: env('FIREBASE_WEB_AUTH_DOMAIN'),
      projectId: env('FIREBASE_PROJECT_ID', 'portalspr-e0490'),
      appId: env('FIREBASE_WEB_APP_ID'),
      // Avisos no celular precisam do número do projeto; ele já está dentro do App ID (1:<número>:web:…).
      messagingSenderId: env('FIREBASE_WEB_MESSAGING_SENDER_ID') || env('FIREBASE_WEB_APP_ID').split(':')[1] || ''
    },
    // Chave pública dos avisos no celular (Firebase → Configurações do projeto → Cloud Messaging →
    // Certificados push da Web). Sem ela, o botão "Ativar avisos" não aparece. Não é segredo.
    vapidKey: env('FIREBASE_WEB_VAPID_KEY')
  },

  uniplus: {
    apiUrl: env('UNIPLUS_API_URL'),
    syncSeconds: num('UNIPLUS_SYNC_SECONDS', 60),
    // Conferência completa (inclui produtos que sumiram do UniPlus) a cada N horas.
    fullSyncHours: num('UNIPLUS_FULL_SYNC_HOURS', 6),
    // Liga a sincronização dentro do servidor local. Na Vercel, use `npm run connector` na máquina da loja.
    autoSync: env('UNIPLUS_AUTO_SYNC', 'true') !== 'false'
  },

  // Arquivos enviados pelo portal: 'auto' usa Vercel Blob se houver token, senão a pasta media/.
  storage: {
    driver: env('STORAGE_DRIVER', 'auto'),
    blobToken: env('BLOB_READ_WRITE_TOKEN')
  },

  // Site próprio da loja: lê o catálogo publicado pelo portal e devolve os pedidos.
  store: {
    // Token que o servidor do site usa para enviar pedidos (POST /api/store/orders).
    apiToken: env('STORE_API_TOKEN'),
    // Endereço público do site, usado para montar o link do produto (ex.: https://www.shoppingrural.com.br).
    publicUrl: env('STORE_PUBLIC_URL').replace(/\/$/, ''),
    // Caminho do produto no site; {slug} é trocado pelo identificador do produto.
    productPath: env('STORE_PRODUCT_PATH', '/produto/{slug}'),
    // Origens que podem ler o catálogo direto do navegador (CORS). Vazio = só servidor a servidor.
    allowedOrigins: env('STORE_ALLOWED_ORIGINS').split(',').map(s => s.trim()).filter(Boolean),
    // Endereço público deste portal, usado nas URLs das imagens do catálogo.
    portalPublicUrl: env('PORTAL_PUBLIC_URL').replace(/\/$/, '')
  },

  // Frete por transportadora (Correios e Jadlog) cotado no Melhor Envio. O token é gerado no painel do
  // Melhor Envio; o e-mail de contato vai no cabeçalho User-Agent, que a API exige.
  melhorEnvio: {
    token: env('MELHOR_ENVIO_TOKEN'),
    sandbox: env('MELHOR_ENVIO_SANDBOX') === 'true',
    contact: env('MELHOR_ENVIO_CONTACT')
  },

  // Shopee (Open Platform, API v2): anúncio, estoque, preço e pedidos. ID e chave são do App criado em
  // open.shopee.com; a loja é ligada em Ajustes › Conexões. Sem eles, a Shopee segue à mão.
  shopee: {
    partnerId: Number(env('SHOPEE_PARTNER_ID')) || 0,
    partnerKey: env('SHOPEE_PARTNER_KEY'),
    sandbox: env('SHOPEE_SANDBOX') === 'true',
    // Só para trocar de endereço (a Shopee tem um por região) ou nos testes.
    apiUrl: env('SHOPEE_API_URL').replace(/\/$/, ''),
    authUrl: env('SHOPEE_AUTH_URL'),
    raceWaitMs: 1500
  },

  // Mercado Livre: anúncio, estoque, preço e pedidos. Código e senha são do App criado em
  // developers.mercadolivre.com.br; a conta é ligada em Ajustes › Conexões. Sem eles, segue à mão.
  mercadoLivre: {
    clientId: env('MERCADOLIVRE_CLIENT_ID'),
    clientSecret: env('MERCADOLIVRE_CLIENT_SECRET'),
    // Só para os testes.
    apiUrl: env('MERCADOLIVRE_API_URL', 'https://api.mercadolibre.com').replace(/\/$/, ''),
    authUrl: env('MERCADOLIVRE_AUTH_URL', 'https://auth.mercadolivre.com.br/authorization'),
    raceWaitMs: 1500
  },

  // Clube (app de fidelidade): de onde o app chama a API. As duas primeiras são o próprio app no iPhone e no
  // Android; CLUB_ALLOWED_ORIGINS acrescenta o endereço da versão que abre no navegador.
  // CLUB_INVITE: código do link de convite (?convite=…), que cadastra com o clube ainda fechado. Vazio = desligado.
  club: {
    invite: env('CLUB_INVITE'),
    allowedOrigins: ['capacitor://localhost', 'https://localhost', ...env('CLUB_ALLOWED_ORIGINS').split(',').map(s => s.trim()).filter(Boolean)]
  },

  // Cartão do clube na Carteira do celular (server/services/club-wallet.js). Cada lado liga sozinho quando as
  // variáveis dele estão preenchidas; sem elas, o botão não aparece no app. Passo a passo em docs/CLUBE.md.
  wallet: {
    // Endereço que os celulares chamam para atualizar o cartão. Fica gravado no cartão: não trocar à toa.
    baseUrl: (env('PORTAL_PUBLIC_URL') || (env('VERCEL_PROJECT_PRODUCTION_URL') && `https://${env('VERCEL_PROJECT_PRODUCTION_URL')}`)).replace(/\/$/, ''),
    appUrl: env('CLUB_APP_URL', 'https://clube-shopping-rural.vercel.app').replace(/\/$/, ''),
    storeLocation: spot(env('CLUB_STORE_LOCATION')),
    apple: {
      passTypeId: env('APPLE_PASS_TYPE_ID'), teamId: env('APPLE_TEAM_ID'),
      cert: pem('APPLE_PASS_CERT'), key: pem('APPLE_PASS_KEY'), wwdr: pem('APPLE_WWDR_CERT'),
      pushUrl: 'https://api.push.apple.com' // só os testes trocam
    },
    google: { issuerId: env('GOOGLE_WALLET_ISSUER_ID'), credentials: env('GOOGLE_WALLET_CREDENTIALS') || env('FIREBASE_SERVICE_ACCOUNT_JSON') }
  },

  // Indicadores sincronizados automaticamente a cada N horas (0 = só manual).
  metricsSyncHours: Number(process.env.METRICS_SYNC_HOURS ?? 6) || 0,
  // GA4: sem GOOGLE_SERVICE_ACCOUNT_JSON, usa a mesma conta de serviço do Firebase (é só dar a ela
  // acesso de Leitor na propriedade do Analytics e ativar a "Google Analytics Data API" no projeto).
  ga4: {
    propertyId: env('GA4_PROPERTY_ID').replace(/^properties\//, '').trim(),
    credentials: env('GOOGLE_SERVICE_ACCOUNT_JSON') || env('FIREBASE_SERVICE_ACCOUNT_JSON'),
    sharedWithFirebase: !env('GOOGLE_SERVICE_ACCOUNT_JSON') && !!env('FIREBASE_SERVICE_ACCOUNT_JSON')
  },
  googleAds: {
    customerId: env('GOOGLE_ADS_CUSTOMER_ID').replaceAll('-', ''),
    loginCustomerId: env('GOOGLE_ADS_LOGIN_CUSTOMER_ID').replaceAll('-', ''),
    developerToken: env('GOOGLE_ADS_DEVELOPER_TOKEN'),
    clientId: env('GOOGLE_ADS_CLIENT_ID'),
    clientSecret: env('GOOGLE_ADS_CLIENT_SECRET'),
    refreshToken: env('GOOGLE_ADS_REFRESH_TOKEN'),
    apiVersion: env('GOOGLE_ADS_API_VERSION', 'v20')
  },
  metaAds: {
    accountId: env('META_AD_ACCOUNT_ID').replace(/^act_/, ''),
    accessToken: env('META_ACCESS_TOKEN'),
    apiVersion: env('META_API_VERSION', 'v21.0'),
    // Formulários de Lead Ads para importar leads (IDs separados por vírgula) e token da página.
    leadFormIds: env('META_LEAD_FORM_IDS').split(',').map(s => s.trim()).filter(Boolean),
    pageAccessToken: env('META_PAGE_ACCESS_TOKEN')
  },
  // Token para ferramentas externas (formulário do site, WhatsApp, Zapier/Make) enviarem leads.
  leadsWebhookToken: env('LEADS_WEBHOOK_TOKEN')
};
