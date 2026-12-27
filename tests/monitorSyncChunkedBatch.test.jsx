// @vitest-environment jsdom

// Caso real: Bodega Maní (188 docs / 40.36 MB). Un supervisor nuevo pedía los
// 188 docs en una sola petición GET (>7 KB de URL) y escribía `bodega_sales_v1`
// 91 veces en IndexedDB. Este suite cubre:
//  1. Descarga en tandas de <= MONITOR_PULL_CHUNK_SIZE.
//  2. Omisión de `bodega_products_v1` legacy cuando existen shards y de franjas
//     de auditoría fuera de la ventana de 7 días.
//  3. Coalescing por familia: 1 sola escritura y 1 solo evento por tanda.
//  4. Reanudación si una tanda falla a mitad del arranque inicial.
//  5. Compatibilidad legacy: sin shards, `bodega_products_v1` sí se descarga.
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import localforage from 'localforage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    metadataRows: [],
    payloadByDocId: new Map(),
    docIdRequests: [],
    failOnRequestIndex: null,
    payloadRequestCount: 0,
    realtime: {},
}));

vi.mock('../src/config/supabaseCloud', () => {
    const makeQuery = (columns) => {
        const isPayload = columns.includes('data');
        let requestedIds = null;
        const query = {
            eq: () => query,
            in: (col, values) => {
                if (col === 'doc_id') requestedIds = values;
                return query;
            },
            limit: () => query,
            then: (onFulfilled, onRejected) => {
                if (!isPayload) {
                    return Promise.resolve({
                        data: h.metadataRows.map((row) => ({ ...row })),
                        error: null,
                    }).then(onFulfilled, onRejected);
                }

                const callIndex = h.payloadRequestCount;
                h.payloadRequestCount += 1;
                h.docIdRequests.push([...(requestedIds || [])]);

                if (h.failOnRequestIndex === callIndex) {
                    return Promise.resolve({
                        data: null,
                        error: { message: 'network timeout' },
                    }).then(onFulfilled, onRejected);
                }

                const rows = (requestedIds || [])
                    .map((id) => h.payloadByDocId.get(id))
                    .filter(Boolean)
                    .map((row) => ({ ...row }));
                return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
            },
        };
        return query;
    };

    return {
        supabaseCloud: {
            from: (table) => {
                if (table === 'sync_document_events') {
                    return {
                        select: () => {
                            const q = {
                                eq: () => q,
                                limit: () => Promise.resolve({ data: [], error: { code: '42P01', message: 'sync_document_events missing' } }),
                            };
                            return q;
                        },
                    };
                }
                return { select: makeQuery };
            },
            channel: () => {
                const callbacks = {};
                const channel = {
                    on: (_kind, params, callback) => {
                        callbacks[params.table] = callback;
                        return channel;
                    },
                    subscribe: (statusCallback) => {
                        h.realtime = callbacks;
                        statusCallback?.('SUBSCRIBED');
                        return channel;
                    },
                };
                return channel;
            },
            removeChannel: () => Promise.resolve(),
        },
    };
});

vi.mock('../src/services/supervisorAuth', () => ({
    ensureSupervisorSession: vi.fn(async () => ({ session: { user: { id: 'auth-1' } }, error: null })),
}));

vi.mock('../src/services/supervisorPairingState', () => ({
    readPairingRow: vi.fn(async () => ({ data: null, error: null })),
    isMonitorPairingActive: vi.fn(() => true),
    isPrimaryPairingActive: vi.fn(() => true),
}));

import {
    MONITOR_PULL_CHUNK_SIZE,
    resetSyncEventsSupportForTests,
    useMonitorSync,
} from '../src/hooks/useMonitorSync';
import { productBucketOf, productsDocIdFor } from '../src/hooks/useCloudSync';
import { auditDocIdForSlot, getAuditSlotOfTs } from '../src/utils/auditSyncFamily';
import { buildSyncEnvelope, getSyncMetadataKey } from '../src/services/supervisorSyncService';

function findProductIdForBucket(bucket) {
    for (let i = 0; i < 5000; i += 1) {
        const candidate = `prod-${bucket}-${i}`;
        if (productBucketOf(candidate) === bucket) return candidate;
    }
    throw new Error(`No id found for bucket ${bucket}`);
}

async function flush(rounds = 40) {
    await act(async () => {
        for (let i = 0; i < rounds; i += 1) await Promise.resolve();
    });
}

function addDoc(docId, payload, updatedAt) {
    h.metadataRows.push({ collection: 'store', doc_id: docId, updated_at: updatedAt });
    h.payloadByDocId.set(docId, {
        collection: 'store',
        doc_id: docId,
        data: buildSyncEnvelope(payload, updatedAt),
        updated_at: updatedAt,
    });
}

function seedLargeBodega() {
    const now = Date.now();
    const updatedAt = new Date(now - 60_000).toISOString();

    // 30 bloques de ventas (como bodega_sales_v1:2026-12 .. #30)
    const salesIds = [];
    for (let i = 1; i <= 30; i += 1) {
        const docId = i === 1 ? 'bodega_sales_v1:2026-12' : `bodega_sales_v1:2026-12#${i}`;
        salesIds.push(docId);
        addDoc(docId, [{
            id: `sale-${i}`,
            tipo: 'VENTA',
            timestamp: new Date(now - i * 60_000).toISOString(),
            totalUsd: 10 + i,
        }], updatedAt);
    }

    // 4 shards de productos + 1 legacy redundante
    const productIds = [];
    const shardIds = [];
    for (let bucket = 0; bucket < 4; bucket += 1) {
        const docId = productsDocIdFor(bucket);
        const prodId = findProductIdForBucket(bucket);
        shardIds.push(docId);
        productIds.push(prodId);
        addDoc(docId, [{ id: prodId, name: `Producto ${bucket}`, stock: 5 + bucket }], updatedAt);
    }
    addDoc('bodega_products_v1', [{ id: 'legacy-p', name: 'Viejo', stock: 1 }], updatedAt);

    // 2 franjas de auditoría vencidas (>7 días) + 1 franja vigente
    const activeAuditSlot = getAuditSlotOfTs(now - 3600_000);
    const activeAuditId = auditDocIdForSlot(activeAuditSlot);
    const expiredAudit1 = auditDocIdForSlot(getAuditSlotOfTs(now - 15 * 86_400_000));
    const expiredAudit2 = auditDocIdForSlot(getAuditSlotOfTs(now - 20 * 86_400_000));

    addDoc(activeAuditId, [{ id: 'audit-now', ts: now - 3600_000, action: 'SALE' }], updatedAt);
    addDoc(expiredAudit1, [{ id: 'audit-old-1', ts: now - 15 * 86_400_000, action: 'SALE' }], updatedAt);
    addDoc(expiredAudit2, [{ id: 'audit-old-2', ts: now - 20 * 86_400_000, action: 'SALE' }], updatedAt);

    return {
        salesIds,
        shardIds,
        productIds,
        activeAuditId,
        expiredAuditIds: [expiredAudit1, expiredAudit2],
        updatedAt,
    };
}

describe('useMonitorSync · descarga por tandas y coalescing por familia', () => {
    let container;
    let root;
    let hookRef;

    function Probe({ deviceId }) {
        hookRef = useMonitorSync(deviceId);
        return null;
    }

    beforeEach(async () => {
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        vi.useFakeTimers();
        resetSyncEventsSupportForTests();
        h.metadataRows = [];
        h.payloadByDocId = new Map();
        h.docIdRequests = [];
        h.failOnRequestIndex = null;
        h.payloadRequestCount = 0;
        h.realtime = {};
        hookRef = null;
        localStorage.clear();
        await localforage.clear();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => root?.unmount());
        container?.remove();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('descarga en tandas <= 12, omite duplicados y auditoría vencida, y escribe 1 vez por tanda', async () => {
        const seeded = seedLargeBodega();
        const setItemSpy = vi.spyOn(localforage, 'setItem');
        const salesEvents = [];
        const onUpdate = (event) => {
            if (event?.detail?.key === 'bodega_sales_v1') salesEvents.push(event);
        };
        window.addEventListener('app_storage_update', onUpdate);

        try {
            await act(async () => {
                root.render(<Probe deviceId="caja-grande-1" />);
            });
            await flush(80);

            // Todas las tandas respetan MONITOR_PULL_CHUNK_SIZE
            expect(h.docIdRequests.length).toBeGreaterThan(1);
            for (const req of h.docIdRequests) {
                expect(req.length).toBeGreaterThan(0);
                expect(req.length).toBeLessThanOrEqual(MONITOR_PULL_CHUNK_SIZE);
            }

            const allRequestedIds = h.docIdRequests.flat();
            // Legacy de productos y franjas de auditoría viejas omitidos
            expect(allRequestedIds).not.toContain('bodega_products_v1');
            for (const expiredId of seeded.expiredAuditIds) {
                expect(allRequestedIds).not.toContain(expiredId);
            }
            // Franja vigente sí se pidió
            expect(allRequestedIds).toContain(seeded.activeAuditId);

            // Coalescing: escrituras y eventos de ventas <= cantidad de tandas con ventas (mucho menos que 30)
            const chunksWithSales = h.docIdRequests.filter((chunk) => chunk.some((id) => id.startsWith('bodega_sales_v1:'))).length;
            const salesSetItemCalls = setItemSpy.mock.calls.filter(([key]) => key === 'bodega_sales_v1').length;
            expect(salesSetItemCalls).toBe(chunksWithSales);
            expect(salesSetItemCalls).toBeLessThan(seeded.salesIds.length);
            expect(salesEvents.length).toBe(chunksWithSales);

            // Integridad: las 30 ventas y los 4 productos quedaron guardados
            const savedSales = await localforage.getItem('bodega_sales_v1');
            const savedProducts = await localforage.getItem('bodega_products_v1');
            expect(savedSales).toHaveLength(30);
            expect(savedProducts.map((p) => p.id).sort()).toEqual([...seeded.productIds].sort());
            expect(hookRef.syncState).toBe('connected');
        } finally {
            window.removeEventListener('app_storage_update', onUpdate);
        }
    });

    it('retoma desde la tanda pendiente si falla la red a mitad del arranque inicial', async () => {
        seedLargeBodega();
        // La tanda 0 completa OK; la tanda 1 falla por red
        h.failOnRequestIndex = 1;

        await act(async () => {
            root.render(<Probe deviceId="caja-grande-1" />);
        });
        await flush(80);

        const firstChunkIds = h.docIdRequests[0];
        expect(firstChunkIds).toHaveLength(MONITOR_PULL_CHUNK_SIZE);
        // Los watermarks de la tanda 0 quedaron persistidos
        for (const docId of firstChunkIds) {
            expect(localStorage.getItem(getSyncMetadataKey(docId))).toBeTruthy();
        }
        // El arranque no marcó lastSync porque la tanda 1 falló
        expect(localStorage.getItem('monitor_last_sync')).toBeNull();

        const salesAfterPartial = await localforage.getItem('bodega_sales_v1');
        expect(salesAfterPartial).toHaveLength(firstChunkIds.filter((id) => id.startsWith('bodega_sales_v1:')).length);

        // Reintento sin fallo de red: NO debe volver a pedir los ids de la tanda 0
        h.failOnRequestIndex = null;
        h.docIdRequests = [];
        h.payloadRequestCount = 0;

        await act(async () => {
            await hookRef.triggerRefresh();
        });
        await flush(80);

        const retryRequestedIds = h.docIdRequests.flat();
        expect(retryRequestedIds.length).toBeGreaterThan(0);
        for (const alreadySavedId of firstChunkIds) {
            expect(retryRequestedIds).not.toContain(alreadySavedId);
        }

        const finalSales = await localforage.getItem('bodega_sales_v1');
        expect(finalSales).toHaveLength(30);
        expect(localStorage.getItem('monitor_last_sync')).toBeTruthy();
    });

    it('mantiene compatibilidad legacy: sin shards sí descarga bodega_products_v1', async () => {
        const updatedAt = new Date().toISOString();
        addDoc('bodega_products_v1', [{ id: 'legacy-1', name: 'Harina', stock: 12 }], updatedAt);

        await act(async () => {
            root.render(<Probe deviceId="caja-legacy-1" />);
        });
        await flush(40);

        expect(h.docIdRequests.flat()).toContain('bodega_products_v1');
        const savedProducts = await localforage.getItem('bodega_products_v1');
        expect(savedProducts).toEqual([{ id: 'legacy-1', name: 'Harina', stock: 12 }]);
    });
});
