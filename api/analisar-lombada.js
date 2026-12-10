import { GoogleGenAI } from "@google/genai";
const SUPABASE_URL = "https://vqufgtnqislhafwdtunx.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_UWpJW44sGMcXicLqfDWf-w_koZpQx12";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

function statusDoErro(error) {
  const raw = error && (error.status || error.statusCode || error.code);
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 400 && n <= 599) return n;
  const msg = String(error && error.message || "");
  const match = msg.match(/\b(408|429|500|502|503|504)\b/);
  return match ? Number(match[1]) : 0;
}

function mensagemErro(status) {
  if (status === 429) return "A IA atingiu temporariamente o limite de requisições. Aguarde um pouco e tente novamente.";
  if (status === 503 || status === 502) return "O serviço de IA está temporariamente sobrecarregado. Tente novamente em instantes.";
  if (status === 504 || status === 408) return "A análise demorou mais que o esperado e expirou. Tente novamente.";
  if (status === 400) return "A imagem ou os parâmetros enviados não foram aceitos pela IA.";
  if (status === 401 || status === 403) return "A configuração ou a autorização do serviço de IA precisa ser verificada.";
  return "Não foi possível concluir a análise da imagem. Tente novamente.";
}

async function gerarComRetentativa(payload) {
  let ultimoErro;
  for (let tentativa = 0; tentativa <= 2; tentativa++) {
    try {
      const response = await ai.models.generateContent(payload);
      const texto = response && response.text;
      if (!texto || !String(texto).trim()) {
        const erro = new Error("A IA retornou uma resposta vazia.");
        erro.status = 502;
        throw erro;
      }
      let dados;
      try { dados = JSON.parse(texto); }
      catch (e) {
        const erro = new Error("A IA retornou uma resposta que não pôde ser interpretada.");
        erro.status = 502;
        throw erro;
      }
      if (!dados || typeof dados !== "object" || typeof dados.lombada_detectada !== "boolean") {
        const erro = new Error("A resposta da IA veio incompleta.");
        erro.status = 502;
        throw erro;
      }
      return dados;
    } catch (error) {
      ultimoErro = error;
      const status = statusDoErro(error);
      const temporario = [408, 429, 500, 502, 503, 504].includes(status);
      if (!temporario || tentativa === 2) break;
      const espera = 800 * Math.pow(2, tentativa) + Math.floor(Math.random() * 350);
      await new Promise(resolve => setTimeout(resolve, espera));
    }
  }
  const status = statusDoErro(ultimoErro);
  const erroFinal = new Error(mensagemErro(status));
  erroFinal.status = status === 429 ? 429 : status === 408 || status === 504 ? 504 : status === 502 || status === 503 ? 503 : status === 400 || status === 401 || status === 403 ? status : 500;
  throw erroFinal;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Método não permitido." });

  try {
    const authorization = req.headers.authorization || "";
    const tokenMatch = authorization.match(/^Bearer\\s+(.+)$/i);
    if (!tokenMatch) return res.status(401).json({ error: "Autenticação necessária.", code: "AUTH_REQUIRED" });

    const authResponse = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: "Bearer " + tokenMatch[1] }
    });
    if (!authResponse.ok) return res.status(401).json({ error: "Sessão inválida ou expirada.", code: "SESSION_EXPIRED" });

    const user = await authResponse.json();
    const profileResponse = await fetch(
      SUPABASE_URL + "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) + "&select=role,ativo",
      { headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: "Bearer " + tokenMatch[1] } }
    );
    if (!profileResponse.ok) return res.status(403).json({ error: "Acesso não autorizado.", code: "FORBIDDEN" });
    const profiles = await profileResponse.json();
    if (!profiles[0] || profiles[0].ativo !== true || !["admin", "fiscal"].includes(profiles[0].role)) {
      return res.status(403).json({ error: "Usuário sem permissão para usar a análise.", code: "FORBIDDEN" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "A chave da IA não está configurada no servidor.", code: "AI_NOT_CONFIGURED" });
    }

    const { image } = req.body || {};
    if (!image || typeof image !== "string" || !/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(image)) {
      return res.status(400).json({ error: "Imagem inválida ou ausente.", code: "INVALID_IMAGE" });
    }
    if (image.length > 14000000) {
      return res.status(413).json({ error: "Imagem muito grande. Reduza o tamanho e tente novamente.", code: "IMAGE_TOO_LARGE" });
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

    const dados = await gerarComRetentativa({
      model: "gemini-3.6-flash",
      contents: [prompt, { inlineData: { data: base64Data, mimeType } }],
      config: { responseMimeType: "application/json" }
    });
    return res.status(200).json(dados);
  } catch (error) {
    const status = Number(error && error.status) || 500;
    console.error("Erro na análise de imagem:", { status, message: error && error.message });
    return res.status(status).json({
      error: error && error.message || "Não foi possível concluir a análise da imagem.",
      code: status === 429 ? "AI_RATE_LIMIT" : status === 503 ? "AI_UNAVAILABLE" : status === 504 ? "AI_TIMEOUT" : "AI_ERROR",
      retryable: [408, 429, 500, 502, 503, 504].includes(status)
    });
  }
}
