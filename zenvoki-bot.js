
require("dotenv").config({ quiet: true });

const TelegramBot = require("node-telegram-bot-api");
const {
  registrarUsuarioComIndicacao,
  consultarSaldo,
  consultarIndicacoes,
  listarPedidosUsuario,
  consultarBloqueioUsuario
} = require("./database");
const {
  criarPixDireto,
  verificarPagamentosPendentes,
  criarPixRecarga,
  verificarPagamentosRecargaPendentes
} = require("./pagamentos");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID);
const SITE = "https://zenvoki.onrender.com";

if (!TOKEN || !ADMIN_ID) {
  throw new Error("Configure o token e o ID do administrador.");
}

const bot = new TelegramBot(TOKEN, { polling: true });

const aguardandoNumero = new Map();
const aguardandoValorSaldo = new Map();

async function verificarAcessoUsuario(telegramId, chatId) {
  const usuario = consultarBloqueioUsuario(telegramId);

  if (!usuario || usuario.bloqueado !== 1) return true;

  aguardandoNumero.delete(String(chatId));
  aguardandoValorSaldo.delete(String(chatId));

  await bot.sendMessage(
    chatId,
    "⛔ SUA CONTA ESTÁ BLOQUEADA\n\n" +
    "Não é possível realizar operações no TOP RECARGAS.\n" +
    "Motivo: " + (usuario.motivo_bloqueio || "Não informado") +
    "\n\nEntre em contato com o suporte: @Silvinoficial"
  );

  return false;
}


async function consultarAPI(rota) {
  const resposta = await fetch(`${SITE}${rota}`);

  if (!resposta.ok) {
    throw new Error(`Erro na API: HTTP ${resposta.status}`);
  }

  return resposta.json();
}

function dinheiro(valor) {
  return Number(valor).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL"
  });
}

bot.onText(/^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]+))?$/, async (msg, match) => {
  const chatId = msg.chat.id;

  try {
    if (String(msg.from.id) !== ADMIN_ID &&
        !(await verificarAcessoUsuario(msg.from.id, chatId))) return;

    const payload = match && match[1] ? match[1] : "";
    const indicadorId = payload.startsWith("ref_") ? payload.slice(4) : "";
    const cadastro = registrarUsuarioComIndicacao(
      msg.from.id,
      msg.from.first_name,
      indicadorId
    );

    if (cadastro.indicacao) {
      console.log("Nova indicação registrada:", msg.from.id);
    }
    const saldoCentavos = consultarSaldo(msg.from.id);
    const saldoFormatado = dinheiro(saldoCentavos / 100);

    const operadoras = ["CLARO", "TIM", "VIVO"];

    const modos = await Promise.all(
      operadoras.map(nome =>
        consultarAPI(`/api/recharge-mode/${nome}`)
      )
    );

    const status = operadoras.map((nome, i) => {
      const modo = modos[i].modoRecarga;
      const tipo = modo === "com_codigo" ? "SMS" : "DIRETO";
      return `${nome} — ${tipo}`;
    });

    await bot.sendMessage(
      chatId,
      `⚡️ Top · Recargas
Olá, ${msg.from.first_name} · ID ${msg.from.id}

Saldo disponível: ${saldoFormatado}

🔴 ${status[0]}
🔵 ${status[1]}
🟣 ${status[2]}

Selecione uma opção abaixo`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📲 FAZER RECARGA", callback_data: "fazer_recarga" },
              { text: "💰 ADICIONAR SALDO", callback_data: "add_saldo" }
            ],
            [
              { text: "🤝 INDICAR AMIGOS", callback_data: "indicar_amigos" },
              { text: "📋 MEUS PEDIDOS", callback_data: "meus_pedidos" }
            ],
            [
              { text: "🆘 SUPORTE", url: "https://t.me/Silvinoficial" }
            ]
          ]
        }
      }
    );
  } catch (erro) {
    console.error("Erro ao consultar modos:", erro.message);
    await bot.sendMessage(chatId, "⚠️ Não foi possível carregar os status das recargas. Tente novamente.");
  }
});

bot.onText(/^\/id$/, async (msg) => {
  await bot.sendMessage(msg.chat.id, `Seu ID: ${msg.from.id}`);
});

bot.onText(/^\/admin$/, async (msg) => {
  if (String(msg.from.id) !== ADMIN_ID) {
    return bot.sendMessage(msg.chat.id, "⛔ Acesso não autorizado.");
  }

  await bot.sendMessage(msg.chat.id, "⚙️ PAINEL ADMINISTRATIVO TOP RECARGAS", {
    reply_markup: {
      inline_keyboard: [
        [{ text: "📢 Avisar clientes", callback_data: "admin_aviso" }],
        [{ text: "📊 Status do sistema", callback_data: "admin_status" }]
      ]
    }
  });
});

bot.on("callback_query", async (query) => {
  const chatId = query.message.chat.id;
  const acao = query.data;

  try {
    await bot.answerCallbackQuery(query.id);

    if (String(query.from.id) !== ADMIN_ID &&
        !(await verificarAcessoUsuario(query.from.id, chatId))) return;

    if (acao === "fazer_recarga") {
      await bot.sendMessage(chatId, "🔄 Consultando operadoras e preços...");

      const [opData, recData] = await Promise.all([
        consultarAPI("/api/operadoras"),
        consultarAPI("/api/recharges")
      ]);

      const operadoras = opData.operadoras;
      const recargas = recData.recharges;

      const botoes = [];

      for (const nome of ["TIM", "CLARO", "VIVO"]) {
        if (operadoras[nome] === true) {
          botoes.push([{
            text: `📱 ${nome}`,
            callback_data: `op:${nome}`
          }]);
        }
      }

      if (botoes.length === 0) {
        return bot.sendMessage(chatId, "⚠️ Nenhuma operadora está disponível no momento.");
      }

      await bot.sendMessage(chatId, "📲 Escolha sua operadora:", {
        reply_markup: { inline_keyboard: botoes }
      });
    }

    else if (acao.startsWith("op:")) {
      const operadora = acao.split(":")[1];

      const data = await consultarAPI("/api/recharges");
      const tabela = data.recharges[operadora];

      if (!tabela) {
        return bot.sendMessage(chatId, "Operadora não encontrada.");
      }

      const botoes = [];

      for (const [valor, item] of Object.entries(tabela)) {
        if (item.ativo === true) {
          botoes.push([{
            text: `R$ ${valor} — ${dinheiro(item.preco)}`,
            callback_data: `valor:${operadora}:${valor}`
          }]);
        }
      }

      if (botoes.length === 0) {
        return bot.sendMessage(chatId, "⚠️ Não existem recargas disponíveis.");
      }

      botoes.push([{
        text: "⬅️ Voltar",
        callback_data: "fazer_recarga"
      }]);

      await bot.sendMessage(chatId, `📱 Recargas ${operadora}\n\nEscolha um valor:`, {
        reply_markup: { inline_keyboard: botoes }
      });
    }

    else if (acao.startsWith("valor:")) {
      const [, operadora, valor] = acao.split(":");

      aguardandoValorSaldo.delete(String(chatId));
      aguardandoNumero.set(String(chatId), {
        operadora,
        valor,
        etapa: "numero"
      });

      await bot.sendMessage(
        chatId,
        `✅ Recarga selecionada!\n\nOperadora: ${operadora}\nValor: R$ ${valor}\n\n📱 Agora digite o número com DDD, sem precisar colocar +55.`
      );
    }

    else if (acao === "confirmar_pedido") {
      const pedido = aguardandoNumero.get(String(chatId));

      if (!pedido || pedido.etapa !== "confirmacao") {
        return bot.sendMessage(chatId, "⚠️ Pedido não encontrado. Comece novamente.");
      }

      pedido.etapa = "processando";

      try {
        if (!pedido.codigo) {
          const dadosRecargas = await consultarAPI("/api/recharges");
          const item = dadosRecargas.recharges?.[pedido.operadora]?.[pedido.valor];

          if (!item || item.ativo !== true) {
            throw new Error("Esta recarga não está disponível no momento.");
          }

          const preco = Number(item.preco);
          if (!Number.isFinite(preco) || preco <= 0) {
            throw new Error("Preço da recarga inválido no painel.");
          }

          pedido.valorPagamentoCentavos = Math.round(preco * 100);
          pedido.codigo = "TR-" + require("crypto").randomUUID();
        }

        const pix = await criarPixRecarga({
          pedidoCodigo: pedido.codigo,
          telegramId: query.from.id,
          operadora: pedido.operadora,
          valorNominalCentavos: Math.round(Number(pedido.valor) * 100),
          numero: pedido.numero,
          valorPagamentoCentavos: pedido.valorPagamentoCentavos
        });

        pedido.etapa = "pix_gerado";

        const validade = new Date(pix.dateOfExpiration).toLocaleString(
          "pt-BR",
          {
            timeZone: "America/Fortaleza",
            day: "2-digit",
            month: "2-digit",
            hour: "2-digit",
            minute: "2-digit"
          }
        );

        await bot.sendPhoto(
          chatId,
          Buffer.from(pix.qrCodeBase64, "base64"),
          {
            caption:
              "💳 PIX PARA SUA RECARGA\n\n" +
              `Operadora: ${pedido.operadora}\n` +
              `Recarga: ${dinheiro(Number(pedido.valor))}\n` +
              `Número: ${pedido.numero}\n` +
              `Valor a pagar: ${dinheiro(pix.valorCentavos / 100)}\n` +
              `Pedido: ${pix.pedidoCodigo}\n` +
              `Validade: ${validade}\n\n` +
              "📋 PIX COPIA E COLA:\n" +
              pix.qrCode,
            reply_markup: {
              inline_keyboard: [[{
                text: "📋 COPIAR PIX",
                copy_text: { text: pix.qrCode }
              }]]
            }
          }
        );

      } catch (erro) {
        pedido.etapa = "confirmacao";
        console.error("Erro ao gerar PIX da recarga:", erro.message);
        await bot.sendMessage(
          chatId,
          "⚠️ Não foi possível gerar o PIX da recarga. Seus dados continuam salvos. Tente novamente."
        );
      }
    }

    else if (acao === "corrigir_numero") {
      const pedido = aguardandoNumero.get(String(chatId));

      if (!pedido) {
        return bot.sendMessage(chatId, "⚠️ Selecione a recarga novamente.");
      }

      if (pedido.etapa !== "confirmacao" || pedido.codigo) {
        return bot.sendMessage(
          chatId,
          "⚠️ Este pedido já iniciou o processamento e não pode ter o número alterado."
        );
      }

      pedido.etapa = "numero";

      await bot.sendMessage(chatId, "📱 Digite novamente o número com DDD:");
    }

    else if (acao === "add_saldo") {
      aguardandoNumero.delete(String(chatId));
      aguardandoValorSaldo.set(String(chatId), { etapa: "valor" });
      await bot.sendMessage(
        chatId,
        "💰 ADICIONAR SALDO\n\nDigite o valor que deseja adicionar.\n\nValor mínimo: R$ 5,00"
      );
    }

    else if (acao === "saldo_confirmar") {
      const dados = aguardandoValorSaldo.get(String(chatId));

      if (!dados || dados.etapa !== "confirmacao") {
        return bot.sendMessage(chatId, "⚠️ Solicitação expirada ou já em processamento.");
      }

      dados.etapa = "processando";

      try {
        const pix = await criarPixDireto(
          query.from.id,
          dados.valorCentavos
        );

        aguardandoValorSaldo.delete(String(chatId));

        const validade = new Date(pix.dateOfExpiration).toLocaleString(
          "pt-BR",
          {
            timeZone: "America/Fortaleza",
            day: "2-digit",
            month: "2-digit",
            hour: "2-digit",
            minute: "2-digit"
          }
        );

        await bot.sendPhoto(
          chatId,
          Buffer.from(pix.qrCodeBase64, "base64"),
          {
            caption:
              "💰 PIX PARA ADICIONAR SALDO\n\n" +
              "Valor: " + dinheiro(pix.valorCentavos / 100) + "\n" +
              "Validade até: " + validade + "\n" +
              "Crédito: Automático após o pagamento\n\n" +
              "Leia o QR Code ou copie o código abaixo:\n\n" +
              pix.qrCode,
            reply_markup: {
              inline_keyboard: [[
                {
                  text: "📋 Copiar Pix",
                  copy_text: { text: pix.qrCode }
                }
              ]]
            }
          }
        );
      } catch (erro) {
        dados.etapa = "confirmacao";
        console.error("Erro ao criar Checkout PIX:", erro.message);

        await bot.sendMessage(
          chatId,
          "⚠️ Não foi possível gerar o pagamento agora. Seu valor continua selecionado. Tente novamente."
        );
      }
    }

    else if (acao === "saldo_cancelar") {
      aguardandoValorSaldo.delete(String(chatId));
      await bot.sendMessage(chatId, "❌ Adição de saldo cancelada.");
    }

    else if (acao === "meu_saldo") {
      await bot.sendMessage(chatId, "👛 A carteira será disponibilizada em breve.");
    }

    else if (acao === "indicar_amigos") {
      const link = `https://t.me/Toprecargas_robot?start=ref_${query.from.id}`;
      const stats = consultarIndicacoes(query.from.id);

      await bot.sendMessage(
        chatId,
        `🤝 PROGRAMA DE INDICAÇÕES

Convide seus amigos para o TOP RECARGAS!

🔗 Seu link exclusivo:
${link}

👥 Pessoas indicadas: ${stats.total}
✅ Bônus liberados: ${stats.pagos}
⏳ Bônus pendentes: ${stats.pendentes}

💰 Recompensa: R$ 1,00 por amigo após a primeira recarga concluída e confirmada.`,
        { disable_web_page_preview: true }
      );
    }

    else if (acao === "meus_pedidos") {
      const pedidos = listarPedidosUsuario(query.from.id);

      if (pedidos.length === 0) {
        await bot.sendMessage(chatId, "📋 Você ainda não possui pedidos registrados.");
      } else {
        const lista = pedidos.map((p, i) =>
          `${i + 1}. 📦 ${p.codigo}
Operadora: ${p.operadora}
Valor: ${dinheiro(p.valor_centavos / 100)}
Número: ${p.numero}
Status: ${p.status}
Pagamento: ${p.pagamento_status}
Data: ${p.criado_em}`
        ).join("\n\n");

        await bot.sendMessage(chatId, `📋 SEUS ÚLTIMOS PEDIDOS\n\n${lista}`);
      }
    }

    else if (acao === "atendimento") {
      await bot.sendMessage(chatId, "👨‍💻 Para atendimento, entre em contato com o administrador.");
    }

    else if (acao === "admin_status") {
      if (String(query.from.id) !== ADMIN_ID) return;

      const data = await consultarAPI("/api/operadoras");

      await bot.sendMessage(
        chatId,
        "📊 STATUS DAS OPERADORAS\n\n" +
        Object.entries(data.operadoras)
          .map(([nome, ativo]) => `${nome}: ${ativo ? "🟢 ON" : "🔴 OFF"}`)
          .join("\n")
      );
    }

    else if (acao === "admin_aviso") {
      if (String(query.from.id) !== ADMIN_ID) return;

      await bot.sendMessage(chatId, "📢 Sistema de avisos será implementado na próxima etapa.");
    }

  } catch (erro) {
    console.error("Erro:", erro.message);
    await bot.sendMessage(chatId, "⚠️ Não foi possível concluir. Tente novamente.");
  }
});


bot.on("message", async (msg) => {
  if (!msg.text || msg.text.startsWith("/")) return;

  const chatId = String(msg.chat.id);
  if (String(msg.from.id) !== ADMIN_ID &&
      !(await verificarAcessoUsuario(msg.from.id, chatId))) return;

  const dados = aguardandoValorSaldo.get(chatId);

  if (!dados || dados.etapa !== "valor") return;

  const valorDigitado = msg.text.trim().replace(/^R\$\s*/i, "");
  const formatoValido = /^\d{1,6}(?:[,.]\d{1,2})?$/.test(valorDigitado);

  if (!formatoValido) {
    return bot.sendMessage(chatId, "⚠️ Valor inválido. Digite, por exemplo: 10 ou 10,50.");
  }

  const partes = valorDigitado.replace(",", ".").split(".");
  const valorCentavos = Number(partes[0]) * 100 +
    Number((partes[1] || "").padEnd(2, "0"));

  if (!Number.isSafeInteger(valorCentavos) || valorCentavos < 500) {
    return bot.sendMessage(chatId, "⚠️ O valor mínimo para adicionar saldo é R$ 5,00.");
  }

  dados.valorCentavos = valorCentavos;
  dados.etapa = "confirmacao";

  await bot.sendMessage(
    chatId,
    "📋 CONFIRMAR ADIÇÃO DE SALDO\n\nValor: " +
      dinheiro(valorCentavos / 100) +
      "\n\nDeseja continuar?",
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ CONFIRMAR VALOR", callback_data: "saldo_confirmar" }],
          [{ text: "❌ CANCELAR", callback_data: "saldo_cancelar" }]
        ]
      }
    }
  );
});

bot.on("message", async (msg) => {
  if (!msg.text || msg.text.startsWith("/")) return;

  const chatId = String(msg.chat.id);
  if (String(msg.from.id) !== ADMIN_ID &&
      !(await verificarAcessoUsuario(msg.from.id, chatId))) return;

  const pedido = aguardandoNumero.get(chatId);

  if (!pedido || pedido.etapa !== "numero") return;

  const numero = msg.text.replace(/\\D/g, "");

  if (numero.length !== 10 && numero.length !== 11) {
    return bot.sendMessage(
      msg.chat.id,
      "⚠️ Número inválido. Digite o DDD e o número, com 10 ou 11 dígitos."
    );
  }

  pedido.numero = numero;
  pedido.etapa = "confirmacao";

  await bot.sendMessage(
    msg.chat.id,
    `📋 CONFIRME SEU PEDIDO\n\nOperadora: ${pedido.operadora}\nValor: R$ ${pedido.valor}\nNúmero: ${numero}\n\nOs dados estão corretos?`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ CONFIRMAR", callback_data: "confirmar_pedido" }],
          [{ text: "✏️ CORRIGIR NÚMERO", callback_data: "corrigir_numero" }]
        ]
      }
    }
  );
});

bot.on("polling_error", (erro) => {
  console.error("Erro Telegram:", erro.message);
});

async function enviarAvisoCreditoPix(aviso) {
  const valor = new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL"
  }).format(aviso.valor_centavos / 100);

  await bot.sendMessage(
    String(aviso.telegram_id),
    "✅ PIX CONFIRMADO!\n\n" +
    "Seu pagamento foi aprovado e o saldo de " + valor +
    " já foi adicionado à sua carteira TOP RECARGAS."
  );
}

async function enviarAvisoPagamentoRecarga(aviso) {
  await bot.sendMessage(
    String(aviso.telegram_id),
    "✅ PIX DA RECARGA CONFIRMADO!\n\n" +
    `Pedido: ${aviso.pedido_codigo}\n` +
    `Operadora: ${aviso.operadora}\n` +
    `Recarga: ${dinheiro(aviso.valor_recarga / 100)}\n` +
    `Número: ${aviso.numero}\n\n` +
    "💳 Pagamento aprovado. Sua recarga está aguardando processamento."
  );
}

console.log("🤖 TOP RECARGAS Bot iniciado!");

verificarPagamentosPendentes(enviarAvisoCreditoPix).catch((erro) => {
  console.error("Erro na verificação inicial de PIX:", erro.message);
});

setInterval(() => {
  verificarPagamentosPendentes(enviarAvisoCreditoPix).catch((erro) => {
    console.error("Erro no monitor de PIX:", erro.message);
  });
}, 15000);

console.log("💠 Monitor PIX automático ativado (15 segundos).");



verificarPagamentosRecargaPendentes(enviarAvisoPagamentoRecarga).catch((erro) => {
  console.error("Erro na verificação inicial de PIX de recarga:", erro.message);
});

setInterval(() => {
  verificarPagamentosRecargaPendentes(enviarAvisoPagamentoRecarga).catch((erro) => {
    console.error("Erro no monitor de PIX de recarga:", erro.message);
  });
}, 15000);

console.log("📱 Monitor PIX de recargas ativado (15 segundos).");

const { iniciarPainel } = require("./admin-server");
iniciarPainel(bot);

require("./admin-bot");
