// lib/pacoteHelper.js
// Helpers para controle de pacotes de cortes (contagem regressiva automática e manual)
import { query, isDbConfigured } from './db.js';

let schemaEnsured = false;

export function normalizePhoneTail(tel) {
    const digits = String(tel || '').replace(/\D/g, '');
    if (digits.length < 8) return digits;
    return digits.slice(-8);
}

export async function ensurePacotesSchema() {
    if (!isDbConfigured || schemaEnsured) return;
    try {
        await query`
            CREATE TABLE IF NOT EXISTS pacotes (
                id TEXT PRIMARY KEY,
                cliente_nome TEXT NOT NULL,
                cliente_tel TEXT NOT NULL,
                tipo_pacote TEXT NOT NULL,
                total_cortes INTEGER NOT NULL DEFAULT 4,
                cortes_usados INTEGER NOT NULL DEFAULT 0,
                valor NUMERIC(10, 2) NOT NULL DEFAULT 0,
                barbeiro_id TEXT REFERENCES barbeiros(id) ON DELETE SET NULL,
                data_compra DATE NOT NULL DEFAULT CURRENT_DATE,
                observacao TEXT,
                entrada_id TEXT,
                status TEXT NOT NULL DEFAULT 'ativo',
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
        `;
        await query`ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS pacote_id TEXT;`;
        await query`ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS pacote_descontado BOOLEAN NOT NULL DEFAULT false;`;
        await query`CREATE INDEX IF NOT EXISTS idx_pacotes_status ON pacotes(status);`;
        schemaEnsured = true;
    } catch (err) {
        console.error('[Pacotes] Erro ao garantir schema:', err.message);
    }
}

export async function findActivePacoteByPhone(tel) {
    const tail = normalizePhoneTail(tel);
    if (!tail || tail.length < 8) return null;

    await ensurePacotesSchema();
    const ativos = await query`
        SELECT id, cliente_nome as "clienteNome", cliente_tel as "clienteTel",
               tipo_pacote as "tipoPacote", total_cortes as "totalCortes",
               cortes_usados as "cortesUsados", valor::float as valor,
               barbeiro_id as "barbeiroId", status
        FROM pacotes
        WHERE status = 'ativo' AND cortes_usados < total_cortes
        ORDER BY created_at ASC
    `;

    return ativos.find(p => normalizePhoneTail(p.clienteTel) === tail) || null;
}

export async function descontarCortePacote(pacoteId) {
    if (!pacoteId) return null;
    await ensurePacotesSchema();
    const rows = await query`
        UPDATE pacotes
        SET cortes_usados = LEAST(total_cortes, cortes_usados + 1),
            status = CASE WHEN (cortes_usados + 1) >= total_cortes THEN 'concluido' ELSE 'ativo' END
        WHERE id = ${pacoteId}
        RETURNING id, cliente_nome as "clienteNome", total_cortes as "totalCortes",
                  cortes_usados as "cortesUsados", status
    `;
    return rows[0] || null;
}

export async function devolverCortePacote(pacoteId) {
    if (!pacoteId) return null;
    await ensurePacotesSchema();
    const rows = await query`
        UPDATE pacotes
        SET cortes_usados = GREATEST(0, cortes_usados - 1),
            status = CASE WHEN GREATEST(0, cortes_usados - 1) < total_cortes THEN 'ativo' ELSE status END
        WHERE id = ${pacoteId}
        RETURNING id, cliente_nome as "clienteNome", total_cortes as "totalCortes",
                  cortes_usados as "cortesUsados", status
    `;
    return rows[0] || null;
}

export async function syncAgendamentoPacoteOnStatus({ agId, newStatus }) {
    if (!agId) return null;
    await ensurePacotesSchema();

    const agRows = await query`
        SELECT id, tel, status, pacote_id as "pacoteId", pacote_descontado as "pacoteDescontado"
        FROM agendamentos
        WHERE id = ${agId}
    `;
    const ag = agRows[0];
    if (!ag) return null;

    let pacoteId = ag.pacoteId || null;
    const jaDescontado = Boolean(ag.pacoteDescontado);

    // Se marcou como concluído e ainda não descontou
    if (newStatus === 'concluido' && !jaDescontado) {
        if (!pacoteId) {
            const matched = await findActivePacoteByPhone(ag.tel);
            if (matched) {
                pacoteId = matched.id;
                await query`UPDATE agendamentos SET pacote_id = ${pacoteId} WHERE id = ${agId}`;
            }
        }
        if (pacoteId) {
            // Verifica se o pacote ainda tem saldo
            const pRows = await query`SELECT id, total_cortes, cortes_usados FROM pacotes WHERE id = ${pacoteId}`;
            if (pRows[0] && pRows[0].cortes_usados < pRows[0].total_cortes) {
                const updated = await descontarCortePacote(pacoteId);
                await query`UPDATE agendamentos SET pacote_descontado = true WHERE id = ${agId}`;
                return { action: 'descontado', pacote: updated };
            }
        }
    }

    // Se saiu de concluído (ex: voltou pra pendente ou cancelou) e já tinha descontado
    if (newStatus !== 'concluido' && jaDescontado && pacoteId) {
        const updated = await devolverCortePacote(pacoteId);
        await query`UPDATE agendamentos SET pacote_descontado = false WHERE id = ${agId}`;
        return { action: 'devolvido', pacote: updated };
    }

    return null;
}
