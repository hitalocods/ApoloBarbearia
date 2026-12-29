// api/pacotes.js
// Gestão de Pacotes de Cortes com Contagem Regressiva e integração com Faturamento
import { query, isDbConfigured } from '../lib/db.js';
import { verifyAuth } from '../lib/authCheck.js';
import { ensurePacotesSchema, descontarCortePacote, devolverCortePacote, findActivePacoteByPhone } from '../lib/pacoteHelper.js';

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token');

    if (req.method === 'OPTIONS') return res.status(200).end();

    if (!isDbConfigured) {
        return res.status(200).json({ ok: false, isDbConfigured: false, message: 'DATABASE_URL não configurada.' });
    }

    // Consulta pública somente-leitura do saldo de pacote pelo WhatsApp (usada no agendamento do cliente)
    if (req.method === 'GET' && req.query?.tel) {
        try {
            const matched = await findActivePacoteByPhone(req.query.tel);
            if (!matched) {
                return res.status(200).json({ ok: true, found: false });
            }
            const total = Number(matched.totalCortes || 4);
            const usados = Number(matched.cortesUsados || 0);
            return res.status(200).json({
                ok: true,
                found: true,
                pacote: {
                    tipoPacote: matched.tipoPacote,
                    totalCortes: total,
                    cortesUsados: usados,
                    restantes: Math.max(0, total - usados)
                }
            });
        } catch (err) {
            return res.status(200).json({ ok: true, found: false });
        }
    }

    const auth = await verifyAuth(req);
    if (!auth.isValid) {
        return res.status(401).json({ ok: false, error: 'Acesso restrito. Faça login para continuar.' });
    }

    try {
        await ensurePacotesSchema();

        if (req.method === 'GET') {
            const pacotes = await query`
                SELECT id, cliente_nome as "clienteNome", cliente_tel as "clienteTel",
                       tipo_pacote as "tipoPacote", total_cortes as "totalCortes",
                       cortes_usados as "cortesUsados", valor::float as valor,
                       barbeiro_id as "barbeiroId", to_char(data_compra, 'YYYY-MM-DD') as "dataCompra",
                       observacao as obs, entrada_id as "entradaId", status,
                       created_at as "createdAt"
                FROM pacotes
                ORDER BY CASE WHEN status = 'ativo' THEN 0 ELSE 1 END ASC, created_at DESC
            `;
            return res.status(200).json({ ok: true, pacotes });
        }

        if (req.method === 'POST') {
            const {
                id,
                clienteNome,
                clienteTel,
                tipoPacote,
                totalCortes = 4,
                cortesUsados = 0,
                valor = 0,
                barbeiroId = null,
                dataCompra,
                obs = '',
                lancarFinanceiro = true
            } = req.body || {};

            if (!clienteNome || !clienteTel || !tipoPacote) {
                return res.status(400).json({ ok: false, error: 'Nome do cliente, WhatsApp e tipo do pacote são obrigatórios.' });
            }

            const totalInt = Math.max(1, parseInt(totalCortes, 10) || 4);
            const usadosInt = Math.min(totalInt, Math.max(0, parseInt(cortesUsados, 10) || 0));
            const numValor = parseFloat(valor) || 0;
            const status = usadosInt >= totalInt ? 'concluido' : 'ativo';
            const cleanTel = String(clienteTel).replace(/\D/g, '');
            const todayStr = new Date().toISOString().slice(0, 10);
            const compraDate = dataCompra || todayStr;
            const targetBarbId = barbeiroId || (auth.role === 'barbeiro' ? auth.barbeiroId : null);

            if (id) {
                await query`
                    UPDATE pacotes
                    SET cliente_nome = ${clienteNome.trim()},
                        cliente_tel = ${cleanTel},
                        tipo_pacote = ${tipoPacote.trim()},
                        total_cortes = ${totalInt},
                        cortes_usados = ${usadosInt},
                        valor = ${numValor},
                        barbeiro_id = ${targetBarbId},
                        data_compra = ${compraDate}::date,
                        observacao = ${obs || null},
                        status = ${status}
                    WHERE id = ${id}
                `;
                return res.status(200).json({
                    ok: true,
                    pacote: {
                        id, clienteNome: clienteNome.trim(), clienteTel: cleanTel,
                        tipoPacote: tipoPacote.trim(), totalCortes: totalInt,
                        cortesUsados: usadosInt, valor: numValor,
                        barbeiroId: targetBarbId, dataCompra: compraDate, obs, status
                    }
                });
            }

            const newId = 'pac_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
            let entradaId = null;

            // Lançar automaticamente no Faturamento (entradas) para não cobrar duplicado nos cortes individuais
            if (lancarFinanceiro && numValor > 0) {
                entradaId = 'ent_pac_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
                const descEntrada = `Pacote: ${tipoPacote.trim()} (${totalInt} cortes) — ${clienteNome.trim()}`;
                try {
                    await query`
                        INSERT INTO entradas (id, descricao, valor, data, barbeiro_id, cliente_nome, observacao)
                        VALUES (${entradaId}, ${descEntrada}, ${numValor}, ${compraDate}::date, ${targetBarbId}, ${clienteNome.trim()}, ${obs || 'Venda de pacote de cortes'})
                    `;
                } catch (entErr) {
                    console.error('[Pacotes] Erro ao lançar entrada no faturamento:', entErr.message);
                    entradaId = null;
                }
            }

            await query`
                INSERT INTO pacotes (id, cliente_nome, cliente_tel, tipo_pacote, total_cortes, cortes_usados, valor, barbeiro_id, data_compra, observacao, entrada_id, status)
                VALUES (${newId}, ${clienteNome.trim()}, ${cleanTel}, ${tipoPacote.trim()}, ${totalInt}, ${usadosInt}, ${numValor}, ${targetBarbId}, ${compraDate}::date, ${obs || null}, ${entradaId}, ${status})
            `;

            return res.status(201).json({
                ok: true,
                pacote: {
                    id: newId,
                    clienteNome: clienteNome.trim(),
                    clienteTel: cleanTel,
                    tipoPacote: tipoPacote.trim(),
                    totalCortes: totalInt,
                    cortesUsados: usadosInt,
                    valor: numValor,
                    barbeiroId: targetBarbId,
                    dataCompra: compraDate,
                    obs,
                    entradaId,
                    status
                }
            });
        }

        if (req.method === 'PATCH') {
            const { id, action } = req.body || {};
            if (!id || !action) {
                return res.status(400).json({ ok: false, error: 'ID e ação são obrigatórios.' });
            }

            if (action === 'descontar') {
                const updated = await descontarCortePacote(id);
                if (!updated) return res.status(404).json({ ok: false, error: 'Pacote não encontrado.' });
                return res.status(200).json({ ok: true, pacote: updated });
            }

            if (action === 'devolver') {
                const updated = await devolverCortePacote(id);
                if (!updated) return res.status(404).json({ ok: false, error: 'Pacote não encontrado.' });
                return res.status(200).json({ ok: true, pacote: updated });
            }

            return res.status(400).json({ ok: false, error: 'Ação inválida.' });
        }

        if (req.method === 'DELETE') {
            const id = req.body?.id || req.query?.id;
            if (!id) return res.status(400).json({ ok: false, error: 'ID é obrigatório.' });

            try {
                await query`UPDATE agendamentos SET pacote_id = NULL, pacote_descontado = false WHERE pacote_id = ${id}`;
            } catch (e) {}

            await query`DELETE FROM pacotes WHERE id = ${id}`;
            return res.status(200).json({ ok: true, id });
        }

        return res.status(405).json({ error: 'Método não permitido.' });
    } catch (error) {
        console.error('Erro em /api/pacotes:', error);
        return res.status(500).json({ ok: false, error: error.message });
    }
}
