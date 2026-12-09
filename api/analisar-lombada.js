import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const SUPABASE_URL = "https://vqufgtnqislhafwdtunx.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_UWpJW44sGMcXicLqfDWf-w_koZpQx12";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Método não permitido" });

  try {
    const authorization = req.headers.authorization || "";
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) return res.status(401).json({ error: "Autenticação necessária." });

    const authResponse = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: "Bearer " + tokenMatch[1]
      }
    });
    if (!authResponse.ok) return res.status(401).json({ error: "Sessão inválida ou expirada." });

    const user = await authResponse.json();
    const profileResponse = await fetch(
      SUPABASE_URL + "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) + "&select=role,ativo",
      {
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: "Bearer " + tokenMatch[1]
        }
      }
    );
    if (!profileResponse.ok) return res.status(403).json({ error: "Acesso não autorizado." });
    const profiles = await profileResponse.json();
    if (!profiles[0] || profiles[0].ativo !== true || !["admin", "fiscal"].includes(profiles[0].role)) {
      return res.status(403).json({ error: "Usuário sem permissão para usar a análise." });
    }

    const { image } = req.body || {};
    if (!image || typeof image !== "string" || !/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(image)) {
      return res.status(400).json({ error: "Imagem inválida ou ausente." });
    }
    if (image.length > 14000000) return res.status(413).json({ error: "Imagem muito grande." });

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

    const response = await ai.models.generateContent({
      model: "gemini-3.6-flash",
      contents: [
        prompt,
        { inlineData: { data: base64Data, mimeType } }
      ],
      config: { responseMimeType: "application/json" }
    });

    const dados = JSON.parse(response.text);
    return res.status(200).json(dados);
  } catch (error) {
    console.error("Erro na análise de imagem:", error);
    return res.status(500).json({ error: "Erro interno ao analisar a imagem." });
  }
}
