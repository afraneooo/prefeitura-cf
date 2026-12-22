import { GoogleGenAI } from "@google/genai";

const SUPABASE_URL = "https://vqufgtnqislhafwdtunx.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_UWpJW44sGMcXicLqfDWf-w_koZpQx12";

const AI_TIMEOUT_MS = 50000;
const AUTH_TIMEOUT_MS = 10000;
const AI_MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 900;

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { timeout: AI_TIMEOUT_MS }
});

function statusDoErro(error) {
  const raw = error && (error.status || error.statusCode || error.code);
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric >= 400 && numeric <= 599) return numeric;

  const message = String(error && error.message || "");
  const match = message.match(/\b(408|429|500|502|503|504)\b/);
  if (match) return Number(match[1]);

  if (
    error && (error.name === "AbortError" || error.name === "TimeoutError") ||
    /timeout|timed out|deadline exceeded|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|network error/i.test(message)
  ) return 504;

  return 0;
}

function erroHttp(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function erroTemporario(error) {
  const status = statusDoErro(error);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;

  const message = String(error && error.message || "");
  return status === 0 && /ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|network error|timeout|timed out/i.test(message);
}

function mensagemErro(status) {
  if (status === 429) return "A IA atingiu temporariamente o limite de requisições. Aguarde um pouco e tente novamente.";
  if (status === 503 || status === 502) return "O serviço de IA está temporariamente sobrecarregado. Tente novamente em instantes.";
  if (status === 504 || status === 408) return "A análise demorou mais que o esperado e expirou. Tente novamente.";
  if (status === 400) return "A imagem ou os parâmetros enviados não foram aceitos pela IA.";
  if (status === 401 || status === 403) return "A configuração ou a autorização do serviço de IA precisa ser verificada.";
  return "Não foi possível concluir a análise da imagem. Tente novamente.";
}

async function gerarComRecuperacao(payload, contexto) {
  let ultimoErro;

  for (let tentativa = 1; tentativa <= AI_MAX_ATTEMPTS; tentativa++) {
    const inicioTentativa = Date.now();
    try {
      console.info("Iniciando análise de imagem:", {
        etapa: "gemini",
        tentativa,
        limiteTentativas: AI_MAX_ATTEMPTS
      });

      const response = await ai.models.generateContent(payload);
      const texto = response && response.text;

      if (!texto || !String(texto).trim()) {
        throw erroHttp(502, "A IA retornou uma resposta vazia.", "AI_EMPTY_RESPONSE");
      }

      let dados;
      try {
        dados = JSON.parse(texto);
      } catch {
        throw erroHttp(502, "A IA retornou uma resposta que não pôde ser interpretada.", "AI_INVALID_JSON");
      }

      if (!dados || typeof dados !== "object" || typeof dados.lombada_detectada !== "boolean") {
        throw erroHttp(502, "A resposta da IA veio incompleta.", "AI_INCOMPLETE_RESPONSE");
      }

      console.info("Análise de imagem concluída:", {
        etapa: "concluida",
        tentativa,
        duracaoTentativaMs: Date.now() - inicioTentativa,
        duracaoTotalMs: Date.now() - contexto.inicio
      });
      return dados;
    } catch (error) {
      ultimoErro = error;
      const status = statusDoErro(error);
      const podeTentarNovamente = erroTemporario(error) && tentativa < AI_MAX_ATTEMPTS;

      console.error("Falha na tentativa de análise por IA:", {
        etapa: "gemini",
        tentativa,
        limiteTentativas: AI_MAX_ATTEMPTS,
        status: status || 500,
        codigo: error && error.code || null,
        message: error && error.message || "Erro desconhecido",
        duracaoTentativaMs: Date.now() - inicioTentativa,
        duracaoTotalMs: Date.now() - contexto.inicio,
        novaTentativa: podeTentarNovamente
      });

      if (!podeTentarNovamente) break;
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * tentativa));
    }
  }

  const status = statusDoErro(ultimoErro) || 502;
  throw erroHttp(
    status,
    erroTemporario(ultimoErro) ? mensagemErro(status) : (ultimoErro && ultimoErro.message || mensagemErro(status)),
    ultimoErro && ultimoErro.code || "AI_ERROR"
  );
}

async function analisarComOpenAI(image, prompt, contexto) {
  const inicioTentativa = Date.now();
  const timeout = AbortSignal.timeout(40000);
  console.info("Iniciando análise de imagem:", { etapa: "openai_fallback", provedor: "openai" });

  let response;
  try {
    response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + process.env.OPENAI_API_KEY,
        "Content-Type": "application/json"
      },
      signal: timeout,
      body: JSON.stringify({
        model: "gpt-4o-mini",
        store: false,
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: prompt + "\\n\\nResponda usando exatamente o esquema JSON solicitado." },
            { type: "input_image", image_url: image, detail: "high" }
          ]
        }],
        text: {
          format: {
            type: "json_schema",
            name: "analise_lombada",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                lombada_detectada: { type: "boolean" },
                tipo: { type: "string", enum: ["Tipo A", "Tipo B", "Irregular", ""] },
                vertical: { type: "string", enum: ["Bom", "Regular", "Ruim", "Inexistente", ""] },
                horizontal: { type: "string", enum: ["Bom", "Regular", "Ruim", "Inexistente", ""] },
                observacoes: { type: "string" }
              },
              required: ["lombada_detectada", "tipo", "vertical", "horizontal", "observacoes"]
            }
          }
        }
      })
    });
  } catch (error) {
    const timeoutError = error && (error.name === "AbortError" || error.name === "TimeoutError");
    throw erroHttp(timeoutError ? 504 : 503,
      timeoutError ? "A análise pela IA alternativa expirou." : "Falha de conexão com o provedor alternativo de IA.",
      timeoutError ? "OPENAI_TIMEOUT" : "OPENAI_NETWORK_ERROR");
  }

  if (!response.ok) {
    let detalhe = "";
    try {
      const body = await response.json();
      detalhe = body && body.error && body.error.message || "";
    } catch {}
    const status = response.status;
    const code = status === 429 ? "OPENAI_RATE_LIMIT" : status >= 500 ? "OPENAI_UNAVAILABLE" : "OPENAI_REQUEST_ERROR";
    throw erroHttp(status, detalhe || mensagemErro(status), code);
  }

  const result = await response.json();
  const texto = (result.output || [])
    .flatMap(item => item.content || [])
    .filter(item => item.type === "output_text")
    .map(item => item.text || "")
    .join("\\n");

  if (!texto) throw erroHttp(502, "A IA alternativa retornou uma resposta vazia.", "OPENAI_EMPTY_RESPONSE");

  let dados;
  try {
    dados = JSON.parse(texto);
  } catch {
    throw erroHttp(502, "A IA alternativa retornou uma resposta inválida.", "OPENAI_INVALID_JSON");
  }

  if (!dados || typeof dados.lombada_detectada !== "boolean" ||
      typeof dados.tipo !== "string" || typeof dados.vertical !== "string" ||
      typeof dados.horizontal !== "string" || typeof dados.observacoes !== "string") {
    throw erroHttp(502, "A resposta da IA alternativa veio incompleta.", "OPENAI_INCOMPLETE_RESPONSE");
  }

  console.info("Análise de imagem concluída:", {
    etapa: "concluida",
    provedor: "openai",
    duracaoTentativaMs: Date.now() - inicioTentativa,
    duracaoTotalMs: Date.now() - contexto.inicio
  });
  return dados;
}

async function fetchComTimeout(url, options, timeoutMs) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

export default async function handler(req, res) {
  const inicio = Date.now();
  let etapa = "inicializacao";

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Método não permitido." });

  try {
    etapa = "autenticacao";
    const authorization = req.headers.authorization || "";
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) {
      return res.status(401).json({
        error: "Autenticação necessária.",
        code: "AUTH_REQUIRED",
        retryable: false
      });
    }

    let authResponse;
    try {
      authResponse = await fetchComTimeout(
        SUPABASE_URL + "/auth/v1/user",
        {
          headers: {
            apikey: SUPABASE_PUBLISHABLE_KEY,
            Authorization: "Bearer " + tokenMatch[1]
          }
        },
        AUTH_TIMEOUT_MS
      );
    } catch (error) {
      const timeout = error && (error.name === "AbortError" || error.name === "TimeoutError");
      throw erroHttp(503, timeout
        ? "A verificação da sessão demorou mais que o esperado. Tente novamente."
        : "Não foi possível verificar a sessão por uma falha temporária de conexão.", "AUTH_SERVICE_UNAVAILABLE");
    }

    if (authResponse.status === 401 || authResponse.status === 403) {
      return res.status(401).json({
        error: "Sessão inválida ou expirada.",
        code: "SESSION_EXPIRED",
        retryable: false
      });
    }
    if (!authResponse.ok) {
      throw erroHttp(503, "O serviço de autenticação está temporariamente indisponível.", "AUTH_SERVICE_UNAVAILABLE");
    }

    const user = await authResponse.json();

    etapa = "verificacao_perfil";
    let profileResponse;
    try {
      profileResponse = await fetchComTimeout(
        SUPABASE_URL + "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) + "&select=role,ativo",
        {
          headers: {
            apikey: SUPABASE_PUBLISHABLE_KEY,
            Authorization: "Bearer " + tokenMatch[1]
          }
        },
        AUTH_TIMEOUT_MS
      );
    } catch {
      throw erroHttp(503, "Não foi possível verificar as permissões por uma falha temporária de conexão.", "PROFILE_SERVICE_UNAVAILABLE");
    }

    if (profileResponse.status === 401 || profileResponse.status === 403) {
      return res.status(403).json({
        error: "Acesso não autorizado.",
        code: "FORBIDDEN",
        retryable: false
      });
    }
    if (!profileResponse.ok) {
      throw erroHttp(503, "O serviço de perfis está temporariamente indisponível.", "PROFILE_SERVICE_UNAVAILABLE");
    }

    const profiles = await profileResponse.json();
    if (!profiles[0] || profiles[0].ativo !== true || !["admin", "fiscal"].includes(profiles[0].role)) {
      return res.status(403).json({
        error: "Usuário sem permissão para usar a análise.",
        code: "FORBIDDEN",
        retryable: false
      });
    }

    if (!process.env.GEMINI_API_KEY) {
      throw erroHttp(503, "A chave da IA não está configurada no servidor.", "AI_NOT_CONFIGURED");
    }

    etapa = "validacao_imagem";
    const { image } = req.body || {};
    if (!image || typeof image !== "string" || !/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(image)) {
      return res.status(400).json({
        error: "Imagem inválida ou ausente.",
        code: "INVALID_IMAGE",
        retryable: false
      });
    }
    if (image.length > 14000000) {
      return res.status(413).json({
        error: "Imagem muito grande. Reduza o tamanho e tente novamente.",
        code: "IMAGE_TOO_LARGE",
        retryable: false
      });
    }

    const base64Data = image.replace(/^data:image\/\w+;base64,/, "");
    const mimeMatch = image.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,/i);
    const mimeType = mimeMatch ? mimeMatch[1] : "image/jpeg";

    const prompt = `Você é um engenheiro de tráfego especialista em vistorias de lombadas urbanas em Cabo Frio.
    Analise a imagem enviada e retorne estritamente um objeto JSON válido com estes exatos campos:
    - "lombada_detectada": true se houver uma lombada ou via sendo vistoriada; false se for uma foto aleatória sem relação com trânsito.
    - "tipo": se lombada_detectada for true, classifique entre "Tipo A", "Tipo B" ou "Irregular". Se false, deixe "".
    - "vertical": avalie placas entre "Bom", "Regular", "Ruim" ou "Inexistente". Se false, deixe "".
    - "horizontal": avalie pintura no chão entre "Bom", "Regular", "Ruim" ou "Inexistente". Se false, deixe "".
    - "observacoes": se true, descreva o estado da lombada. Se false, descreva o que aparece na foto e avise que nenhuma lombada foi identificada.`;

    let dados;
    try {
      if (!process.env.GEMINI_API_KEY) {
        throw erroHttp(503, "A chave do Gemini não está configurada.", "GEMINI_NOT_CONFIGURED");
      }
      etapa = "gemini";
      dados = await gerarComRecuperacao({
        model: "gemini-3.6-flash",
        contents: [prompt, { inlineData: { data: base64Data, mimeType } }],
        config: { responseMimeType: "application/json" }
      }, { inicio });
    } catch (geminiError) {
      if (!erroTemporario(geminiError) || !process.env.OPENAI_API_KEY) throw geminiError;

      console.warn("Gemini não concluiu a análise; acionando provedor alternativo:", {
        provedor: "gemini",
        status: statusDoErro(geminiError) || 500,
        codigo: geminiError && geminiError.code || null,
        duracaoTotalMs: Date.now() - inicio,
        fallback: "openai"
      });

      etapa = "openai_fallback";
      dados = await analisarComOpenAI(image, prompt, { inicio });
    }

    return res.status(200).json(dados);
  } catch (error) {
    const status = statusDoErro(error) || 500;
    const retryable = erroTemporario(error);
    console.error("Erro na análise de imagem:", {
      etapa,
      status,
      codigo: error && error.code || null,
      message: error && error.message || "Erro desconhecido",
      duracaoTotalMs: Date.now() - inicio,
      retryable
    });

    return res.status(status).json({
      error: error && error.message || mensagemErro(status),
      code: error && error.code || (status === 429 ? "AI_RATE_LIMIT" : status === 503 ? "AI_UNAVAILABLE" : status === 504 ? "AI_TIMEOUT" : "AI_ERROR"),
      retryable
    });
  }
}
