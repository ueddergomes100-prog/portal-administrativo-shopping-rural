# Clube Shopping Rural (fidelidade)

App dos clientes: `C:\Projetos\Clube Shopping Rural` (iPhone, Android e navegador). O portal guarda e decide tudo;
o app só mostra. O UniPlus é **só lido**. Leitura das vendas: `docs/CLUBE_LEITURA_VENDAS.md`.

**Situação em 22/12/2026:** servidor e app prontos e testados com dados de exemplo. **Desligado** até o dono salvar
as regras (`enabled`). Os valores de `DEFAULT_CLUB` são ponto de partida, não decisão da loja. Telas do portal, janela
do caixa e leitura das vendas prontas. A consulta das vendas fechadas existe; faltam: rodá-la na loja, o teste da venda
aberta no caixa (docs/CLUBE_LEITURA_VENDAS.md), regras do dono e textos
legais. O app de iPhone monta na nuvem sem erro (simulador; ainda sem assinatura da Apple).

## Peças
- `public/shared/club.js`: contas (CPF, pontos, cashback). Dinheiro em **centavos**.
- `server/services/club.js`: tudo o mais. Saldo só muda dentro de `store.transaction`.
- `public/js/views/club-rules.js` (`#/clube`): regras. Dono muda, gerente consulta. "Salvar" não abre nem fecha o clube.
- `public/js/views/club-desk.js` (`#/caixa`): janela do caixa. `/?mini=1#/caixa` é a versão sem menu, usada em "Deixar
  sempre na frente" (janela por cima do UniPlus no Chrome e no Edge). Por isso `X-Frame-Options` é `SAMEORIGIN`.
- `connector/vendas.js`: lê vendas fechadas e abertas. `npm run vendas:testar` confere as consultas sem mandar nada.
- `tests/club.test.js`, `tests/club-sales.test.js`.

## Regras
- Pontos = total pago x `pointsPerReal`, arredondado para baixo. Só compras depois do cadastro.
- Preço de sócio = cashback: a pessoa paga normal e a diferença por unidade volta (`offers`, com limite por compra). `group` (`OFFER_GROUPS`) alimenta os filtros do app; sem grupo, a oferta só aparece em Todas.
- O preço "de" da oferta acompanha o UniPlus (até 1 h de atraso). Se a loja baixou até o preço de sócio, a oferta sai do app.
- Vale: troca de pontos, com compra mínima e validade. Um vale por compra, junto com cashback se quiser.
- Venda repetida não conta de novo; cancelada ou devolvida em parte acerta a diferença.
- CPF de quem não é sócio é descartado, não fica guardado (vendas fechadas e abertas).
- "Desconto dado" fica em `pendingUses` do sócio até a venda chegar. Casa pela mesma venda (`saleId`) ou pela hora (1 h
  antes a 2 h depois) e marca `checked` no uso: conferido, ou quanto saiu de verdade.
- Papel **Caixa** (`cashier`): só entra em rota com `cashier: true` (`server/router.js`); não vê CPF inteiro, celular nem
  cria senha provisória. As regras do Firestore (`firebase/firestore.rules`) também fecham o resto para ele: **publicar
  essas regras no Firebase antes de cadastrar o primeiro Caixa**.
- Senha: 8 ou mais; 5 erros bloqueiam por 15 min; esqueceu, o balcão cria uma provisória com documento na mão.
- Apagar a conta remove cadastro, compras e sessões; o registro do caixa fica sem nome.

## Rotas
| Rota | Quem |
|---|---|
| `GET /api/club/config` | pública: regras e ofertas |
| `POST /api/club/signup`, `/login` | pública, com limite de tentativas |
| `GET/PATCH /api/club/me`, `POST /me/password`, `/me/delete`, `/redeem`, `/logout` | sócio (sessão própria) |
| `GET/PUT /api/settings/club` | dono e gerente leem; só o dono muda |
| `GET /api/club/desk/now`, `POST /api/club/desk/find`, `/use`, `/uses/:id/undo` | dono, gerente e caixa |
| `POST /api/club/desk/members/:id/password` | dono e gerente |
| `POST /api/connector/uniplus/sales` | conector: vendas fechadas |
| `POST /api/connector/uniplus/checkout` | conector: `{ open: [{ id, pdv, cpf, total }] }`, a lista inteira de vendas abertas com CPF |

## Coleções
`settings/club`, `clubMembers` (id = resumo do CPF), `clubSessions`, `clubSales`, `clubUses`, `clubCheckout`
(um documento, `now`: sócios no caixa agora; vale por 5 min sem notícia). Só o servidor lê. Das telas ao vivo
(`server/live.js`), só `clubCheckout` avisa.

`CLUB_ALLOWED_ORIGINS`: endereço da versão que abre no navegador (os do app instalado já estão liberados).
Demonstração: CPF 529.982.247-25, senha `clube-demo`.
