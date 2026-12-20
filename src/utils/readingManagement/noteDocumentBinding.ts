import { getConf, sql } from "@/api";

export type NoteDocumentBindingState =
    | "bound"
    | "not_created"
    | "missing"
    | "invalid";

export interface NoteDocumentBinding {
    state: NoteDocumentBindingState;
    candidateId?: string;
    documentId?: string;
    blockType?: string;
}

function normalizeCandidateId(value: unknown): string {
    return String(value || "").trim();
}

function quoteSqlText(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

/**
 * 属性视图值中的 blockID 表示数据库行，只有 block.id 才能作为笔记文档候选。
 */
export function getAttributeViewNoteDocumentCandidate(value: any): string {
    return normalizeCandidateId(value?.block?.id);
}

async function readBatchSize(): Promise<number> {
    try {
        const limit = (await getConf())?.conf?.search?.limit;
        if (Number.isSafeInteger(limit) && limit > 0) return Math.min(limit, 256);
    } catch {
        // Missing rows are verified individually even when the configured limit is unknown.
    }
    return 64;
}

// Share only the limit within a sync. Confirmation must always re-read the blocks.
export function createBindingQueryContext(errorMessage?: string) {
    let size: Promise<number> | undefined;
    return { errorMessage, batchSize: () => size ??= readBatchSize() };
}

export class BindingQueryError extends Error {
    constructor(message = "DOCUMENT_BINDING_QUERY_FAILED") {
        super(message);
    }
}

async function queryBlocks(ids: string[], types: Map<string, string>) {
    const predicate = ids.length === 1
        ? `id = ${quoteSqlText(ids[0])}`
        : `id IN (${ids.map(quoteSqlText).join(",")})`;
    const rows = await sql(`SELECT id, type FROM blocks WHERE ${predicate} LIMIT ${ids.length}`);
    if (!Array.isArray(rows)) throw new BindingQueryError();
    const expected = new Set(ids);
    for (const row of rows) {
        if (!expected.delete(row?.id) || typeof row.type !== "string" || !row.type.trim()) {
            throw new BindingQueryError();
        }
        types.set(row.id, row.type);
    }
    return expected;
}

export async function validateNoteDocumentBindings(
    candidateIds: Array<string | undefined | null>,
    options: { context?: ReturnType<typeof createBindingQueryContext>; strict?: boolean } = {}
): Promise<Map<string, NoteDocumentBinding>> {
    const uniqueIds = Array.from(new Set(candidateIds.map(normalizeCandidateId).filter(Boolean)));
    const result = new Map<string, NoteDocumentBinding>();
    if (!uniqueIds.length) return result;

    const types = new Map<string, string>();
    const size = uniqueIds.length === 1 ? 1 : await (options.context ?? createBindingQueryContext()).batchSize();
    try {
        for (let start = 0; start < uniqueIds.length; start += size) {
            const batch = uniqueIds.slice(start, start + size);
            const absent = await queryBlocks(batch, types);
            if (batch.length > 1) {
                for (const id of absent) await queryBlocks([id], types);
            }
        }
    } catch {
        if (options.strict) throw new BindingQueryError(options.context?.errorMessage);
        for (const candidateId of uniqueIds) result.set(candidateId, { state: "invalid", candidateId });
        return result;
    }

    for (const candidateId of uniqueIds) {
        const blockType = types.get(candidateId);
        if (!blockType) {
            result.set(candidateId, { state: "missing", candidateId });
        } else if (blockType !== "d") {
            result.set(candidateId, { state: "invalid", candidateId, blockType });
        } else {
            result.set(candidateId, { state: "bound", candidateId, documentId: candidateId, blockType });
        }
    }
    return result;
}

export function getNoteDocumentBinding(
    candidateId: string | undefined | null,
    bindings: Map<string, NoteDocumentBinding>
): NoteDocumentBinding {
    const normalized = normalizeCandidateId(candidateId);
    if (!normalized) return { state: "not_created" };
    return bindings.get(normalized) || { state: "invalid", candidateId: normalized };
}

export function getNoteDocumentBindingLabel(state: NoteDocumentBindingState): string {
    const labels: Record<NoteDocumentBindingState, string> = {
        bound: "已绑定",
        not_created: "未创建笔记",
        missing: "笔记已失效",
        invalid: "绑定异常",
    };
    return labels[state];
}
