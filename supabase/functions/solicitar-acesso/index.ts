import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

// Best-effort throttling per source IP. Auth creation is also constrained by
// Supabase Auth's own protections; no password or email is written to logs.
const attempts = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter(t => now - t < 15 * 60 * 1000);
  if (recent.length >= 5) {
    attempts.set(ip, recent);
    return true;
  }
  recent.push(now);
  attempts.set(ip, recent);
  if (attempts.size > 2000) {
    for (const [key, values] of attempts) {
      const kept = values.filter(t => now - t < 15 * 60 * 1000);
      if (kept.length) attempts.set(key, kept);
      else attempts.delete(key);
    }
  }
  return false;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);

  const forwarded = req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-real-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  if (rateLimited(forwarded)) {
    return json({ error: "Muitas tentativas. Aguarde 15 minutos e tente novamente." }, 429);
  }

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const secret = Deno.env.get("SUPABASE_SECRET_KEY") ||
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !secret) return json({ error: "Serviço de cadastro indisponível." }, 500);

    const body = await req.json().catch(() => ({}));
    const nome = String(body.nome || "").trim();
    const matricula = String(body.matricula || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (!nome || nome.length > 120) return json({ error: "Informe seu nome completo (até 120 caracteres)." }, 400);
    if (matricula.length > 40) return json({ error: "A matrícula deve ter até 40 caracteres." }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return json({ error: "Informe um endereço de e-mail válido." }, 400);
    }
    if (password.length < 8 || password.length > 128) {
      return json({ error: "A senha deve ter entre 8 e 128 caracteres." }, 400);
    }

    const admin = createClient(url, secret, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { nome, matricula: matricula || null }
    });
    if (error) {
      const duplicate = /already|registered|exists/i.test(error.message);
      return json({
        error: duplicate
          ? "Este e-mail já possui cadastro. Tente entrar ou solicite ajuda a um administrador."
          : "Não foi possível criar a solicitação: " + error.message
      }, duplicate ? 409 : 400);
    }
    if (!data.user) return json({ error: "O serviço não retornou o cadastro criado." }, 500);

    // The auth.users trigger creates the profile as pending. This upsert is a
    // defensive guarantee: public signup can never assign a privileged role
    // or activate its own account.
    const { error: profileError } = await admin.from("profiles").upsert({
      id: data.user.id,
      nome,
      matricula: matricula || null,
      role: "fiscal",
      ativo: false,
      status: "pending"
    }, { onConflict: "id" });
    if (profileError) {
      await admin.auth.admin.deleteUser(data.user.id);
      console.error("Falha ao criar perfil da solicitação:", profileError.message);
      return json({ error: "Não foi possível registrar a solicitação. Tente novamente." }, 500);
    }

    return json({
      message: "Solicitação registrada e aguardando aprovação.",
      status: "pending"
    }, 201);
  } catch (error) {
    console.error("solicitar-acesso:", error instanceof Error ? error.message : "erro interno");
    return json({ error: "Ocorreu um erro ao registrar a solicitação." }, 500);
  }
});
