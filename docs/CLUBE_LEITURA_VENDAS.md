# Clube Shopping Rural: ler as vendas do UniPlus (só leitura)

Roteiro para rodar **no computador da loja** (o que tem o UniPlus), com o Codex ou o Claude Code.
Objetivo: descobrir onde o UniPlus guarda **a venda, o CPF do cliente, os itens e os descontos**,
para o conector mandar ao portal as compras de quem é do clube.

**O que muda e o que não muda**
- O portal **nunca grava** no banco do UniPlus.
- O caixa continua igual: digita o CPF na nota e, quando o cliente usar um vale, dá um desconto comum.
- Com essas vendas o portal dá os pontos, o cashback (inclusive o "preço de sócio" que volta em
  cashback), a raspadinha e os números do sorteio, e confere se os vales foram usados.

Copie o bloco abaixo e cole no Codex/Claude Code aberto na máquina da loja.

```text
Você vai MAPEAR, só lendo, onde o UniPlus guarda as vendas, nesta máquina da loja (Windows).
Responda tudo em português do Brasil. Projeto: Portal Shopping Rural (leia AGENTS.md e
docs/CLUBE_LEITURA_VENDAS.md no repositório C:\ShoppingRural\portal, se existir).

## Regras (não negocie nenhuma)
- SÓ LEITURA. Nunca rode INSERT, UPDATE, DELETE, ALTER, CREATE, DROP, TRUNCATE, GRANT, VACUUM,
  nem nada que mude o banco ou os arquivos do UniPlus.
- Toda consulta roda dentro de uma transação somente leitura e com tempo limite. No PostgreSQL:
    BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = '15s'; <consulta>; ROLLBACK;
  Em outro banco, use o equivalente (usuário só leitura, transação read only).
- Sempre com LIMIT (no máximo 20 linhas) e nunca SELECT * em tabela de clientes.
- Não mostre dados de cliente. CPF, nome, telefone, e-mail e endereço aparecem MASCARADOS
  (ex.: CPF ***.456.***-**, nome "J*** S***"). Valores, datas e códigos de produto podem aparecer.
- Não grave senha nem conexão em arquivo do repositório. Não faça commit nem push.
- Não pare, reinicie nem atualize o UniPlus nem os serviços dele.
- Pare e me mostre o resultado ao fim de cada etapa.

## 1. Achar o banco e a conexão
- A API local que já entrega os produtos ao portal (GET http://127.0.0.1:3001/api/erp/products)
  lê esse mesmo banco. Ache o programa/serviço dela e a configuração de conexão (tipo de banco,
  servidor, porta, nome do banco). Me diga o TIPO do banco e ONDE está a configuração; não me
  mostre a senha.
- Confirme se o usuário usado é só leitura. Se não for, me avise antes de seguir.

## 2. Achar as tabelas de venda
Procure no catálogo do banco (information_schema ou equivalente) tabelas e colunas cujo nome tenha:
venda, cupom, nfce, nota, documento, movimento, pedido, item, cliente, consumidor, cpf, cnpj,
desconto, cancel, pdv, caixa. Me mostre só NOMES de tabelas e colunas (com o tipo de cada coluna).

## 3. Entender uma venda de verdade (mascarada)
Com as tabelas candidatas, me mostre para as 5 vendas mais recentes:
- cabeçalho: id da venda, data e hora, número do caixa/PDV, total bruto, desconto total, total
  líquido, situação (finalizada, cancelada, devolvida), e o CPF do consumidor MASCARADO
  (só para eu ver em que coluna ele fica e se vem com pontos ou só números);
- itens: código do produto (o mesmo "sku"/"codigo" de /api/erp/products), quantidade, unidade/
  embalagem, preço unitário, desconto do item, total do item;
- formas de pagamento (se houver tabela), só o tipo e o valor.
Diga como se ligam (qual coluna une cabeçalho, itens e pagamentos).

## 4. Responder estas perguntas
1. O CPF digitado no caixa ("CPF na nota") fica gravado em qual tabela/coluna? E quando a venda é
   para um cliente cadastrado no UniPlus, o CPF vem do cadastro (qual tabela)?
2. Como sei que uma venda está FINALIZADA (e não aberta, cancelada ou devolvida)?
3. Existe uma coluna que só cresce (id sequencial ou data de alteração) para ler "só o que é novo"
   desde a última leitura?
4. O desconto que o caixa dá no total da venda aparece em qual coluna? E o desconto por item?
5. Quantas vendas por dia, em média, têm CPF? (só o número)
6. Vendas canceladas depois de fechadas mudam a situação na mesma linha ou criam outra?
7. **A venda EM ANDAMENTO (ainda não finalizada) já fica no banco?** Esta é a mais importante.
   Combine com a loja e faça o teste junto com quem está no caixa, numa venda de teste que depois
   será cancelada pelo próprio caixa (você NÃO cancela nada, só lê):
   a) o caixa abre uma venda e digita um CPF de teste, sem passar nenhum item;
   b) você procura essa venda aberta no banco (só leitura): ela aparece? Em qual tabela? O CPF já
      está gravado nela? Qual coluna diz que ela está "aberta"?
   c) o caixa passa 1 item: o item aparece no banco antes de finalizar?
   d) o caixa cancela a venda de teste. Confirme como ela ficou no banco.
   Me diga quanto tempo leva entre o caixa digitar o CPF e o CPF aparecer no banco.
8. Em que momento o caixa digita o CPF: no começo da venda ou só na hora de pagar?

## 5. Me entregar
- O arquivo connector/consultas/vendas.sql: UM SELECT com as vendas FECHADAS (e as canceladas) com CPF
  a partir de $1 (data e hora), em ordem de "at", LIMIT 200, com as colunas:
    id, at (com fuso), cpf, status ('finalizada' ou 'cancelada'), total (líquido), discount,
    items (JSON: [{ "sku", "qty", "total" }], total do item já com o desconto dele)
- Se a pergunta 7 deu certo, o arquivo connector/consultas/vendas-abertas.sql: UM SELECT com as vendas
  ABERTAS agora que já têm CPF: id (o mesmo da venda depois de fechada, se for igual), pdv, cpf, total.
- Eu coloco UNIPLUS_DB_URL no .env (usuário só leitura). Depois rode "npm install" e
  "npm run vendas:testar": ele só lê, mostra o CPF escondido e diz o que acertar. Me mostre o resultado.
- Não mude o código do conector. Eu reviso as consultas antes de religar.
```

## O que já se sabe (22/12/2026, lido no banco da loja, só leitura)

- PostgreSQL, banco `unico`, o mesmo da API de produtos (porta 3001). No pgAdmin daquele computador, os dois
  servidores cadastrados são da **Brasil Bag** (outra empresa): não servem. O endereço certo está no `.env` da API.
- Venda: `operacao` (`tipo = 1`). Itens: `item` (`idoperacao`; `produto` = código da API; `precoliquido` = total do
  item). Pagamentos: `pagamento`. Clientes: `entidade` (`operacao.cliente = entidade.codigo`).
- CPF digitado no caixa: `operacao.consumidorcpfcnpj`, só números (pode ser CNPJ). No cadastro, `entidade.cnpjcpf`, com pontos.
- Finalizada: `cancelado = 0` e `statusnfce = 1`. Cancelada: `cancelado = 1` ou `statusnfce = 4`, na mesma linha, com `canceladodata`.
- Devolução é outro documento: `devolucao` (`origem = 35`, `idorigem = operacao.id`; status 0 aberta, 3 cancelada; 5 é a
  mais comum, com nota, sem descrição no banco) e `devolucaoitem` (`idoperacaoitem = item.id`).
- Em 30 dias: 7.667 vendas (256 por dia), 2.351 com CPF (31%); 66 devoluções, 39 de venda com CPF.
- São 3 caixas. A venda fechada chegou ao banco em menos de 40 s (uma medida só). O relógio do caixa 1 está uns 5 min adiantado.
- Não há índice por data em `operacao`: consulta por data passa por todas as vendas (quase 3 s). Por isso o corte pela chave.
- **Venda em andamento: ainda não se sabe.** Nenhuma apareceu numa olhada, e a configuração dos caixas cita um banco
  próprio em cada um (`BaseLocal`), sinal de que só a fechada chega ao servidor. Falta o teste com o caixa (pergunta 7).
- `connector/consultas/vendas.sql` está pronta e testada num banco local com 400 mil vendas. A versão anterior, sem o corte
  e sem as devoluções, foi conferida no banco da loja (148 vendas de 3 dias, sem diferença). **Falta rodar a final lá.**

## Como o caixa fica sabendo que o CPF tem benefício

O caixa trabalha no UniPlus, e o UniPlus não sabe do clube. Por isso fica no caixa uma **janela do
clube**: num cantinho da tela do computador do caixa ou num tablet ao lado. Ela acende sozinha.

1. O caixa digita o CPF no UniPlus, como sempre.
2. O conector, lendo o banco a cada 2 ou 3 segundos, vê a **venda aberta** com aquele CPF
   (depende da pergunta 7 do roteiro) e avisa o portal.
3. Se o CPF é do clube, a janela acende: "**João é do clube. Tem R$ 22,40 para usar**
   (vale R$ 10 + cashback R$ 12,40; compra mínima R$ 100)". Se não é, ela não faz nada.
4. (Ainda não feito) Na mesma hora o celular do cliente recebe: "Você está no caixa da Shopping Rural. Tem R$ 22,40
   para usar: peça ao caixa." Assim os dois ficam sabendo.
5. O caixa dá o desconto comum no UniPlus e toca em "Desconto dado" na janela. Depois o portal
   confere lendo a venda fechada.

**Se a venda aberta não ficar no banco** (só aparece depois de finalizada), a janela tem um campo
"CPF do cliente": o caixa digita o CPF ali também, ou lê o QR do app. Funciona, mas é um passo a
mais para o caixa.

Quanto menos coisa o caixa precisar fazer, melhor. Por isso o **preço de sócio** e o **leve 3 pague 2**
viram **cashback que volta sozinho** (nada a fazer no caixa). O caixa só age quando o cliente tem
saldo para usar, e a janela avisa.

## O que o conector manda ao portal

`connector/vendas.js` (já pronto, desligado até existirem `UNIPLUS_DB_URL` e as consultas) lê as vendas
fechadas a cada minuto e as abertas a cada 3 segundos, e manda **só as que têm CPF**. De hora em hora relê
os últimos 10 dias, para pegar devolução. Feito para PostgreSQL; outro banco pede outra conexão.

```json
POST /api/connector/uniplus/sales   (Authorization: Bearer CONNECTOR_TOKEN)
{
  "sales": [
    {
      "id": "<id da venda no UniPlus>",
      "at": "2026-12-02T14:32:00-03:00",
      "cpf": "12345678900",
      "status": "finalizada | cancelada",
      "discount": 10.00, "total": 110.00,
      "items": [{ "sku": "14926", "qty": 2, "total": 120.00 }]
    }
  ]
}
```

- O portal **guarda só as vendas de quem é do clube** e descarta as outras na hora (LGPD: o CPF de
  quem não é sócio não fica guardado).
- A mesma venda pode chegar duas vezes (mesmo `id`): o portal não credita em dobro.
- Venda cancelada depois tira os pontos, o cashback e os números que ela deu.
- O desconto da venda é comparado com o que o caixa marcou em **Caixa do clube**, para conferir os vales.
