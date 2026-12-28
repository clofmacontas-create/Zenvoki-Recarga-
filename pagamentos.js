require("dotenv").config({ quiet: true });

const crypto = require("crypto");
const {
  MercadoPagoConfig,
  Payment
} = require("mercadopago");

const {
  criarCobrancaPix,
  salvarDadosPix,
  buscarCobrancaPix,
  buscarCobrancaPixPendente,
  vincularPagamentoPix,
  confirmarPagamentoPix,
  listarCobrancasPixPendentes,
  listarAvisosPixPendentes,
  marcarAvisoPixEnviado
} = require("./database");

const ACCESS_TOKEN = process.env.MERCADOPAGO_ACCESS_TOKEN;
const PAYER_EMAIL = process.env.PAYER_EMAIL;

if (!ACCESS_TOKEN) {
  throw new Error("MERCADOPAGO_ACCESS_TOKEN não configurado.");
}

if (!PAYER_EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(PAYER_EMAIL.trim())) {
  throw new Error("PAYER_EMAIL não configurado corretamente no .env.");
}

const cliente = new MercadoPagoConfig({
  accessToken: ACCESS_TOKEN
});

const payment = new Payment(cliente);
const COLLECTOR_ID = "3519710232";

function gerarReferencia() {
  return "TRPIX-" + crypto.randomUUID();
}

async function recuperarPixPendente(cobranca) {
  const busca = await payment.search({
    options: {
      external_reference: cobranca.external_reference,
      sort: "date_created",
      criteria: "desc",
      limit: 20
    }
  });

  const resultados = Array.isArray(busca.results)
    ? busca.results
    : [];

  for (const resumo of resultados) {
    if (!resumo.id) continue;

    const pagamento = await payment.get({
      id: String(resumo.id)
    });

    const valorCentavos = Math.round(
      Number(pagamento.transaction_amount) * 100
    );

    const valido =
      String(pagamento.external_reference) === cobranca.external_reference &&
      pagamento.live_mode === true &&
      String(pagamento.collector_id) === COLLECTOR_ID &&
      pagamento.currency_id === "BRL" &&
      pagamento.payment_method_id === "pix" &&
      valorCentavos === cobranca.valor_centavos;

    if (!valido) continue;

    const dadosPix =
      pagamento.point_of_interaction?.transaction_data;

    const qrCode = dadosPix?.qr_code;
    const qrCodeBase64 = dadosPix?.qr_code_base64;
    const vencimento =
      pagamento.date_of_expiration || cobranca.date_of_expiration;

    if (!qrCode || !qrCodeBase64 || !vencimento) continue;

    const vinculado = vincularPagamentoPix(
      cobranca.external_reference,
      pagamento.id
    );

    const atual = buscarCobrancaPix(cobranca.external_reference);

    if (
      !vinculado &&
      (!atual || String(atual.payment_id) !== String(pagamento.id))
    ) {
      throw new Error("Conflito ao recuperar o pagamento existente.");
    }

    if (atual.checkout_status !== "criado") {
      const salvo = salvarDadosPix(
        cobranca.external_reference,
        PAYER_EMAIL.trim().toLowerCase(),
        qrCode,
        qrCodeBase64,
        vencimento
      );

      if (!salvo) {
        const conferido = buscarCobrancaPix(cobranca.external_reference);
        if (!conferido || conferido.checkout_status !== "criado") {
          throw new Error("Não foi possível salvar o PIX recuperado.");
        }
      }
    }

    const final = buscarCobrancaPix(cobranca.external_reference);

    return {
      externalReference: cobranca.external_reference,
      paymentId: String(pagamento.id),
      qrCode: final.qr_code,
      qrCodeBase64: final.qr_code_base64,
      dateOfExpiration: final.date_of_expiration,
      valorCentavos: cobranca.valor_centavos
    };
  }

  throw new Error(
    "Já existe uma cobrança pendente, mas não foi possível recuperar o mesmo PIX. Nenhuma nova cobrança foi criada."
  );
}

async function criarPixDireto(telegramId, valorCentavos) {
  if (!Number.isInteger(valorCentavos) || valorCentavos < 500) {
    throw new Error("O valor mínimo é R$ 5,00.");
  }

  const email = PAYER_EMAIL.trim().toLowerCase();

  const pendente = buscarCobrancaPixPendente(String(telegramId));

  if (pendente && Number(pendente.valor_centavos) !== valorCentavos) {
    throw new Error(
      "Você já possui um PIX pendente de outro valor. Use o PIX anterior ou aguarde a resolução antes de solicitar outro."
    );
  }

  if (pendente) {
    if (
      pendente.checkout_status === "criado" &&
      pendente.qr_code &&
      pendente.qr_code_base64
    ) {
      return {
        externalReference: pendente.external_reference,
        paymentId: pendente.payment_id,
        qrCode: pendente.qr_code,
        qrCodeBase64: pendente.qr_code_base64,
        dateOfExpiration: pendente.date_of_expiration,
        valorCentavos: pendente.valor_centavos
      };
    }

    return recuperarPixPendente(pendente);
  }

  const externalReference = gerarReferencia();

  criarCobrancaPix(
    externalReference,
    String(telegramId),
    valorCentavos
  );

  const valor = Number((valorCentavos / 100).toFixed(2));
  const vencimento = new Date(Date.now() + 30 * 60 * 1000);

  try {
    const resultado = await payment.create({
      body: {
        transaction_amount: valor,
        description: "Adição de saldo - TOP RECARGAS",
        payment_method_id: "pix",
        external_reference: externalReference,
        date_of_expiration: vencimento.toISOString(),
        payer: { email }
      },
      requestOptions: {
        idempotencyKey: externalReference
      }
    });

    if (!resultado.id) {
      throw new Error("Mercado Pago não retornou o ID do pagamento.");
    }

    const vinculado = vincularPagamentoPix(
      externalReference,
      resultado.id
    );

    const atual = buscarCobrancaPix(externalReference);

    if (
      !vinculado &&
      (!atual || String(atual.payment_id) !== String(resultado.id))
    ) {
      throw new Error("Não foi possível vincular o pagamento ao banco.");
    }

    const dadosPix =
      resultado.point_of_interaction?.transaction_data;

    const qrCode = dadosPix?.qr_code;
    const qrCodeBase64 = dadosPix?.qr_code_base64;

    if (!qrCode || !qrCodeBase64) {
      throw new Error("Mercado Pago não retornou os dados completos do PIX.");
    }

    const dataExpiracao =
      resultado.date_of_expiration || vencimento.toISOString();

    const salvo = salvarDadosPix(
      externalReference,
      email,
      qrCode,
      qrCodeBase64,
      dataExpiracao
    );

    if (!salvo) {
      throw new Error("Não foi possível salvar os dados do PIX no banco.");
    }

    return {
      externalReference,
      paymentId: String(resultado.id),
      qrCode,
      qrCodeBase64,
      dateOfExpiration: dataExpiracao,
      valorCentavos
    };
  } catch (erro) {
    throw new Error(
      "Falha ao criar ou salvar PIX. Referência: " +
      externalReference +
      ". Detalhe: " +
      (erro.message || "erro desconhecido")
    );
  }
}

async function verificarPagamentoPix(externalReference) {
  const referencia = String(externalReference);
  const cobranca = buscarCobrancaPix(referencia);

  if (!cobranca) {
    return { status: "nao_encontrada" };
  }

  if (cobranca.status === "aprovado") {
    return { status: "ja_creditado" };
  }

  if (
    cobranca.status !== "pendente" ||
    !["aguardando", "criado"].includes(cobranca.checkout_status)
  ) {
    return { status: "aguardando" };
  }

  const busca = await payment.search({
    options: {
      external_reference: referencia,
      sort: "date_created",
      criteria: "desc",
      limit: 20
    }
  });

  const resultados = Array.isArray(busca.results)
    ? busca.results
    : [];

  for (const resumo of resultados) {
    if (!resumo.id) continue;

    const pagamento = await payment.get({
      id: String(resumo.id)
    });

    if (String(pagamento.external_reference) !== referencia) continue;
    if (pagamento.status !== "approved") continue;

    const valorCentavos = Math.round(
      Number(pagamento.transaction_amount) * 100
    );

    const valido =
      pagamento.live_mode === true &&
      String(pagamento.collector_id) === COLLECTOR_ID &&
      pagamento.currency_id === "BRL" &&
      pagamento.payment_method_id === "pix" &&
      valorCentavos === cobranca.valor_centavos &&
      Number(pagamento.transaction_amount_refunded ?? 0) === 0;

    if (!valido) {
      return { status: "pagamento_invalido" };
    }

    const atual = buscarCobrancaPix(referencia);

    if (!atual || atual.status !== "pendente") {
      return {
        status: atual?.status === "aprovado"
          ? "ja_creditado"
          : "aguardando"
      };
    }

    if (
      atual.payment_id !== null &&
      String(atual.payment_id) !== String(pagamento.id)
    ) {
      return { status: "conflito_pagamento" };
    }

    const vinculado = vincularPagamentoPix(
      referencia,
      pagamento.id
    );

    if (!vinculado) {
      const conferido = buscarCobrancaPix(referencia);

      if (
        !conferido ||
        String(conferido.payment_id) !== String(pagamento.id)
      ) {
        return { status: "falha_vinculo" };
      }
    }

    const creditado = confirmarPagamentoPix(
      pagamento.id,
      referencia,
      valorCentavos
    );

    return {
      status: creditado ? "aprovado" : "nao_creditado",
      paymentId: String(pagamento.id)
    };
  }

  return { status: "aguardando" };
}

let verificacaoEmAndamento = false;

async function verificarPagamentosPendentes(enviarAviso) {
  if (verificacaoEmAndamento) return;

  verificacaoEmAndamento = true;

  try {
    const cobrancas = listarCobrancasPixPendentes();

    for (const cobranca of cobrancas) {
      try {
        const resultado = await verificarPagamentoPix(
          cobranca.external_reference
        );

        if (resultado.status === "aprovado") {
          console.log(
            "PIX confirmado e saldo creditado:",
            cobranca.external_reference
          );
        }
      } catch (erro) {
        console.error(
          "Erro ao verificar cobrança:",
          cobranca.external_reference,
          erro.message
        );
      }
    }

    if (typeof enviarAviso === "function") {
      const avisos = listarAvisosPixPendentes();

      for (const aviso of avisos) {
        try {
          await enviarAviso(aviso);

          marcarAvisoPixEnviado(aviso.id);

          console.log(
            "Aviso de PIX enviado:",
            aviso.external_reference
          );
        } catch (erro) {
          console.error(
            "Erro ao enviar aviso de PIX:",
            aviso.external_reference,
            erro.message
          );
        }
      }
    }
  } finally {
    verificacaoEmAndamento = false;
  }
}

module.exports = {
  criarPixDireto,
  buscarCobrancaPix,
  vincularPagamentoPix,
  confirmarPagamentoPix,
  verificarPagamentoPix,
  verificarPagamentosPendentes
};
