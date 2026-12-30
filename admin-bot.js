const TelegramBot = require("node-telegram-bot-api");
const {
  db,
  consultarBloqueioUsuario,
  bloquearUsuario,
  desbloquearUsuario
} = require("./database");

const TOKEN = process.env.ADMIN_BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID || "");

if (!TOKEN || !ADMIN_ID || ADMIN_ID === "undefined") {
  throw new Error("Configure ADMIN_BOT_TOKEN e ADMIN_TELEGRAM_ID.");
}

const bot = new TelegramBot(TOKEN, { polling: true });

const estadosClientes = new Map();

const dinheiro = v => `R$ ${(Number(v || 0) / 100).toFixed(2).replace(".", ",")}`;

function autorizado(msg) {
  return String(msg.from.id) === ADMIN_ID;
}

function menu() {
  return {
    inline_keyboard: [
      [
        { text: "📊 DASHBOARD", callback_data: "dashboard" },
        { text: "💰 VENDAS", callback_data: "vendas" }
      ],
      [
        { text: "👥 CLIENTES", callback_data: "cancelar_cliente" },
        { text: "📦 PEDIDOS", callback_data: "pedidos" }
      ],
      [
        { text: "📱 OPERADORAS", callback_data: "operadoras" },
        { text: "💳 FINANCEIRO", callback_data: "financeiro" }
      ],
      [
        { text: "📢 AVISOS", callback_data: "avisos" },
        { text: "⚙️ CONFIGURAÇÕES", callback_data: "configuracoes" }
      ]
    ]
  };
}

function voltar() {
  return { inline_keyboard: [[{ text: "⬅️ VOLTAR AO MENU", callback_data: "inicio" }]] };
}

async function mostrar(chatId, texto, teclado = voltar(), messageId = null) {
  if (messageId) {
    try {
      return await bot.editMessageText(texto, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: teclado
      });
    } catch (e) {
      if (!String(e.message).includes("message is not modified")) {
        console.error("Erro ao atualizar menu:", e.message);
      }
      return;
    }
  }
  return bot.sendMessage(chatId, texto, { reply_markup: teclado });
}

function dashboard() {
  const clientes = db.prepare(
    "SELECT COUNT(*) AS total FROM usuarios"
  ).get();

  const pedidos = db.prepare(
    "SELECT COUNT(*) AS total FROM pedidos"
  ).get();

  const aprovados = db.prepare(`
    SELECT
      (SELECT COALESCE(SUM(valor_centavos),0)
       FROM cobrancas_pix WHERE status='aprovado') +
      (SELECT COALESCE(SUM(valor_centavos),0)
       FROM cobrancas_pix_recarga WHERE status='aprovado')
       AS total
  `).get();

  const pendentes = db.prepare(
    "SELECT COUNT(*) AS total FROM pedidos WHERE pagamento_status='pendente'"
  ).get();

  return (
    "🔐 TOP RECARGAS ADM\n\n" +
    "📊 RESUMO DO SISTEMA\n\n" +
    `👥 Clientes cadastrados: ${clientes.total}\n` +
    `📦 Total de pedidos: ${pedidos.total}\n` +
    `⏳ Pagamentos pendentes: ${pendentes.total}\n` +
    `💰 Pagamentos aprovados: ${dinheiro(aprovados.total)}\n\n` +
    "Selecione uma área abaixo:"
  );
}

function vendas() {
  const carteira = db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(SUM(valor_centavos),0) AS valor
    FROM cobrancas_pix WHERE status='aprovado'
  `).get();

  const recargas = db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(SUM(valor_centavos),0) AS valor
    FROM cobrancas_pix_recarga WHERE status='aprovado'
  `).get();

  return (
    "💰 RELATÓRIO DE VENDAS\n\n" +
    "💳 Adições de saldo:\n" +
    `${carteira.total} pagamentos — ${dinheiro(carteira.valor)}\n\n` +
    "📱 Pagamentos de recargas:\n" +
    `${recargas.total} pagamentos — ${dinheiro(recargas.valor)}\n\n` +
    `💵 Total recebido: ${dinheiro(carteira.valor + recargas.valor)}`
  );
}

function clientes() {
  const lista = db.prepare(`
    SELECT telegram_id, nome, saldo_centavos, criado_em, bloqueado
    FROM usuarios ORDER BY criado_em DESC LIMIT 10
  `).all();

  const total = db.prepare(
    "SELECT COUNT(*) AS total FROM usuarios"
  ).get().total;

  let texto = `👥 CLIENTES (${total} cadastrados)\n\n`;

  for (const c of lista) {
    texto +=
      `👤 ${c.nome || "Sem nome"}\n` +
      `ID: ${c.telegram_id}\n` +
      `Saldo: ${dinheiro(c.saldo_centavos)}\n\n`;
  }

  if (!lista.length) texto += "Nenhum cliente cadastrado.";

  return texto;
}

function pedidos() {
  const lista = db.prepare(`
    SELECT codigo, telegram_id, operadora, valor_centavos,
           status, pagamento_status, criado_em
    FROM pedidos ORDER BY id DESC LIMIT 10
  `).all();

  let texto = "📦 ÚLTIMOS PEDIDOS\n\n";

  for (const p of lista) {
    texto +=
      `🔖 ${p.codigo}\n` +
      `${p.operadora} — ${dinheiro(p.valor_centavos)}\n` +
      `Pagamento: ${p.pagamento_status}\n` +
      `Recarga: ${p.status}\n` +
      `Cliente: ${p.telegram_id}\n\n`;
  }

  if (!lista.length) texto += "Nenhum pedido encontrado.";

  return texto;
}

async function abrir(msg) {
  if (!autorizado(msg)) return;
  await bot.sendMessage(msg.chat.id, dashboard(), {
    reply_markup: menu()
  });
}

bot.onText(/^\/start$/, abrir);
bot.onText(/^\/menu$/, abrir);

bot.on("callback_query", async query => {
  if (String(query.from.id) !== ADMIN_ID) {
    return bot.answerCallbackQuery(query.id, {
      text: "Acesso não autorizado.",
      show_alert: true
    });
  }

  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;

  try {
    await bot.answerCallbackQuery(query.id);

    let texto;
    let teclado = voltar();

    switch (query.data) {
      case "inicio":
      case "dashboard":
        texto = dashboard();
        teclado = menu();
        break;

      case "vendas":
        texto = vendas();
        break;

      case "clientes":
        estadosClientes.delete(String(chatId));
        texto = clientes();
        teclado = {
          inline_keyboard: [
            [{ text: "🔎 BUSCAR CLIENTE POR ID", callback_data: "buscar_cliente" }],
            [{ text: "⬅️ VOLTAR AO MENU", callback_data: "inicio" }]
          ]
        };
        break;

      case "cancelar_cliente":
        estadosClientes.delete(String(chatId));
        texto = clientes();
        teclado = {
          inline_keyboard: [
            [{ text: "🔎 BUSCAR CLIENTE POR ID", callback_data: "buscar_cliente" }],
            [{ text: "⬅️ VOLTAR AO MENU", callback_data: "inicio" }]
          ]
        };
        break;

      case "buscar_cliente":
        estadosClientes.set(String(chatId), { etapa: "buscar_id" });
        texto = "🔎 BUSCAR CLIENTE\n\nDigite o ID numérico do Telegram do cliente:";
        break;

      case "confirmar_bloqueio": {
        const estado = estadosClientes.get(String(chatId));
        if (!estado || estado.etapa !== "confirmar_bloqueio") {
          texto = "⚠️ Solicitação expirada. Pesquise o cliente novamente.";
          break;
        }

        const sucesso = bloquearUsuario(estado.telegramId, estado.motivo);
        estadosClientes.delete(String(chatId));

        texto = sucesso
          ? `🔴 CLIENTE BLOQUEADO\n\nID: ${estado.telegramId}\nMotivo: ${estado.motivo}\n\nSaldo e histórico foram preservados.`
          : "⚠️ Não foi possível bloquear. Confira se o cliente ainda existe.";
        break;
      }

      case "confirmar_desbloqueio": {
        const estado = estadosClientes.get(String(chatId));
        if (!estado || estado.etapa !== "confirmar_desbloqueio") {
          texto = "⚠️ Solicitação expirada. Pesquise o cliente novamente.";
          break;
        }

        const sucesso = desbloquearUsuario(estado.telegramId);
        estadosClientes.delete(String(chatId));

        texto = sucesso
          ? `🟢 CLIENTE DESBLOQUEADO\n\nID: ${estado.telegramId}\nO acesso ao bot foi liberado.`
          : "⚠️ Não foi possível desbloquear. Confira se o cliente ainda existe.";
        break;
      }

      case "pedidos":
        texto = pedidos();
        break;

      case "operadoras":
        texto = "📱 OPERADORAS\n\nTIM\nCLARO\nVIVO\n\nÁrea de edição de preços em desenvolvimento.";
        break;

      case "financeiro":
        texto = "💳 FINANCEIRO\n\nConsultas de pagamentos e movimentações.\nGerenciamento de reembolsos será implementado com confirmação e validação.";
        break;

      case "avisos":
        texto = "📢 AVISOS\n\nÁrea de comunicados para clientes e canal. O envio será liberado após implementar prévia e confirmação.";
        break;

      case "configuracoes":
        texto = "⚙️ CONFIGURAÇÕES\n\nBot administrativo protegido pelo seu ID do Telegram.";
        break;

      default:
        if (query.data.startsWith("cliente_bloquear:")) {
          const id = query.data.split(":")[1];
          const cliente = consultarBloqueioUsuario(id);

          if (!cliente) {
            texto = "Cliente não encontrado.";
            break;
          }

          if (cliente.bloqueado) {
            texto = "Este cliente já está bloqueado.";
            break;
          }

          estadosClientes.set(String(chatId), {
            etapa: "motivo_bloqueio",
            telegramId: id
          });

          texto = `🔴 BLOQUEAR CLIENTE\n\nID: ${id}\n\nDigite o motivo do bloqueio:`;
        } else if (query.data.startsWith("cliente_desbloquear:")) {
          const id = query.data.split(":")[1];
          const cliente = consultarBloqueioUsuario(id);

          if (!cliente || !cliente.bloqueado) {
            texto = "Cliente não encontrado ou já está desbloqueado.";
            break;
          }

          estadosClientes.set(String(chatId), {
            etapa: "confirmar_desbloqueio",
            telegramId: id
          });

          texto = `🟢 DESBLOQUEAR CLIENTE\n\nID: ${id}\n\nConfirma a liberação do acesso?`;
          teclado = {
            inline_keyboard: [
              [{ text: "✅ CONFIRMAR DESBLOQUEIO", callback_data: "confirmar_desbloqueio" }],
              [{ text: "❌ CANCELAR", callback_data: "cancelar_cliente" }]
            ]
          };
        } else {
          texto = "Opção não encontrada.";
        }
    }

    await mostrar(chatId, texto, teclado, messageId);
  } catch (erro) {
    console.error("Erro no menu ADM:", erro);
    await bot.sendMessage(chatId, "Não foi possível abrir essa área.");
  }
});

bot.on("message", async msg => {
  if (!msg.text || msg.text.startsWith("/")) return;
  if (!autorizado(msg)) return;

  const chatId = String(msg.chat.id);
  const estado = estadosClientes.get(chatId);
  if (!estado) return;

  const entrada = msg.text.trim();

  if (estado.etapa === "buscar_id") {
    if (!/^\d{5,20}$/.test(entrada)) {
      return bot.sendMessage(chatId, "⚠️ ID inválido. Digite somente os números do Telegram.");
    }

    const cliente = consultarBloqueioUsuario(entrada);
    if (!cliente) {
      estadosClientes.delete(chatId);
      return bot.sendMessage(chatId, "❌ Cliente não encontrado.");
    }

    estadosClientes.delete(chatId);

    const teclado = cliente.bloqueado
      ? { inline_keyboard: [[{ text: "🟢 DESBLOQUEAR CLIENTE", callback_data: `cliente_desbloquear:${entrada}` }]] }
      : { inline_keyboard: [[{ text: "🔴 BLOQUEAR CLIENTE", callback_data: `cliente_bloquear:${entrada}` }]] };

    return bot.sendMessage(
      chatId,
      "👤 DADOS DO CLIENTE\n\n" +
      `Nome: ${cliente.nome || "Sem nome"}\n` +
      `ID: ${cliente.telegram_id}\n` +
      `Situação: ${cliente.bloqueado ? "🔴 BLOQUEADO" : "🟢 ATIVO"}\n` +
      `Motivo: ${cliente.motivo_bloqueio || "—"}\n` +
      `Bloqueado em: ${cliente.bloqueado_em || "—"}\n` +
      `Saldo: ${dinheiro(db.prepare("SELECT saldo_centavos FROM usuarios WHERE telegram_id = ?").get(entrada).saldo_centavos)}`,
      { reply_markup: teclado }
    );
  }

  if (estado.etapa === "motivo_bloqueio") {
    if (entrada.length < 3 || entrada.length > 250) {
      return bot.sendMessage(chatId, "⚠️ Informe um motivo entre 3 e 250 caracteres.");
    }

    estado.motivo = entrada;
    estado.etapa = "confirmar_bloqueio";

    return bot.sendMessage(
      chatId,
      "⚠️ CONFIRMAR BLOQUEIO\n\n" +
      `Cliente: ${estado.telegramId}\n` +
      `Motivo: ${estado.motivo}\n\n` +
      "O cliente perderá acesso às operações do bot. Saldo e histórico serão preservados.",
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "✅ CONFIRMAR BLOQUEIO", callback_data: "confirmar_bloqueio" }],
            [{ text: "❌ CANCELAR", callback_data: "cancelar_cliente" }]
          ]
        }
      }
    );
  }
});

bot.on("polling_error", erro => {
  console.error("Erro no bot ADM:", erro.message);
});

console.log("🔐 TOP RECARGAS ADM iniciado!");
