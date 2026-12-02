// Compras de mercancía: lectura en vivo y escritura (la escritura publica sola
// por storageService → familia por mes en la nube).
import { useCallback, useEffect, useState } from 'react';
import { storageService } from '../utils/storageService';
import { MERCHANDISE_PURCHASES_KEY, removePurchase, upsertPurchase } from '../utils/merchandisePurchases';
import { withLock } from '../utils/withLock';
import { logEvent } from '../services/auditService';
import { useAuthStore } from './store/useAuthStore';

const readList = async () => {
    const value = await storageService.getItem(MERCHANDISE_PURCHASES_KEY, []);
    return Array.isArray(value) ? value : [];
};

export function useMerchandisePurchases({ enabled = true } = {}) {
    const [purchases, setPurchases] = useState([]);
    const [loaded, setLoaded] = useState(false);

    useEffect(() => {
        if (!enabled) return undefined;
        let mounted = true;
        const load = async () => {
            const list = await readList();
            if (mounted) { setPurchases(list); setLoaded(true); }
        };
        load();
        const onUpdate = (event) => {
            if (event?.detail?.key === MERCHANDISE_PURCHASES_KEY) load();
        };
        window.addEventListener('app_storage_update', onUpdate);
        return () => {
            mounted = false;
            window.removeEventListener('app_storage_update', onUpdate);
        };
    }, [enabled]);

    // Siempre sobre lo guardado (no sobre el estado de React) y bajo pos_write_lock:
    // otra pestaña, el sync o una orden remota del Supervisor pudo escribir entre medio.
    const savePurchase = useCallback(async (purchase, { isEdit = false } = {}) => {
        const next = await withLock('pos_write_lock', async () => {
            const list = upsertPurchase(await readList(), purchase);
            await storageService.setItem(MERCHANDISE_PURCHASES_KEY, list);
            return list;
        });
        setPurchases(next);
        logEvent(
            'PROVEEDOR',
            isEdit ? 'COMPRA_EDITADA' : 'COMPRA_REGISTRADA',
            `${purchase.supplier}: $${purchase.amountUsd} (${purchase.date})`,
            useAuthStore.getState().usuarioActivo,
        );
    }, []);

    const deletePurchase = useCallback(async (purchase) => {
        const next = await withLock('pos_write_lock', async () => {
            const list = removePurchase(await readList(), purchase.id);
            await storageService.setItem(MERCHANDISE_PURCHASES_KEY, list);
            return list;
        });
        setPurchases(next);
        logEvent(
            'PROVEEDOR',
            'COMPRA_ELIMINADA',
            `${purchase.supplier}: $${purchase.amountUsd} (${purchase.date})`,
            useAuthStore.getState().usuarioActivo,
        );
    }, []);

    return { purchases, loaded, savePurchase, deletePurchase };
}
