// Vercel Serverless Function — Puente seguro de Groq Vision para leer facturas de proveedores
// Corre en AWS Virginia (iad1) para evitar el bloqueo geográfico de Groq desde Venezuela
// y reutiliza las mismas GROQ_KEYS rotativas del proyecto.

const VISION_MODELS = [
    ...(process.env.AI_VISION_MODEL ? [process.env.AI_VISION_MODEL] : []),
    'qwen/qwen3.8-27b',
    'meta-models/muse-spark-open',
];
const MAX_IMAGE_DATA_URI_CHARS = 5_500_000; // ~4 MB base64
const GROQ_TIMEOUT_MS = 25_000;

const INVOICE_SYSTEM_PROMPT = `Eres un extractor experto de facturas y notas de entrega de distribuidores y mayoristas en Venezuela.
Devuelve UNICAMENTE un objeto JSON valido (sin texto extra ni bloques markdown) con esta estructura exacta:
{
  "supplierName": "Nombre del proveedor o distribuidora (vacio si no se ve)",
  "invoiceNumber": "Numero de factura o nota de entrega (vacio si no se ve)",
  "invoiceDate": "YYYY-MM-DD (vacio si no se ve)",
  "currency": "USD o BS (elige BS si los montos estan en bolivares/Bs/VES, USD si estan en dolares/$)",
  "invoiceTotal": 0,
  "items": [
    {
      "name": "Nombre limpio y legible del producto (incluye marca y peso/tamaño si aparece, ej: Harina PAN 1Kg)",
      "barcode": "Codigo de barras o SKU si aparece (vacio si no hay)",
      "qty": 1,
      "unitsPerPackage": 1,
      "unitCost": 0,
      "lineTotal": 0,
      "confidence": "high | medium | low"
    }
  ]
}
Reglas estrictas:
1. NO inventes productos ni precios que no esten en la imagen.
2. Si una linea dice bulto/caja con cantidad interna (ej. "2 Bultos x 24 Harina PAN" a $24 el bulto), pon qty=2, unitsPerPackage=24, unitCost=24 (costo del bulto tal como viene en la factura), lineTotal=48.
3. Si un numero es borroso o dudoso, pon "confidence": "low" para que el dueno lo revise.
4. Todos los numeros deben ser numeros JSON con punto decimal (ej. 12.50, nunca "12,50" ni "$12.50").
5. Si no se puede leer ninguna linea de producto, devuelve "items": [].`;

const ALLOWED_ORIGINS = [
    'https://preciosaldiaoficial.vercel.app',
    'https://preciosaldia-app.luigistorelogistics.workers.dev',
    'https://preciosaldia-lan-supervisor.luigistorelogistics.workers.dev',
    'http://localhost:5173',
    'http://localhost:4173',
    'http://localhost:47800',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:47800',
    'null', // Electron file://
];

function applyCors(res, req) {
    const origin = req.headers.origin;
    if (
        !origin
        || origin === 'null'
        || origin.startsWith('file://')
        || origin.startsWith('http://192.168.')
        || origin.startsWith('http://10.')
        || ALLOWED_ORIGINS.includes(origin)
    ) {
        res.setHeader('Access-Control-Allow-Origin', origin || '*');
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-PDA-Device-Id');
        res.setHeader('Access-Control-Max-Age', '86400');
    }
}

function extractJson(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const trimmed = rawText.trim();
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    try {
        return JSON.parse(candidate);
    } catch {
        const start = candidate.indexOf('{');
        const end = candidate.lastIndexOf('}');
        if (start >= 0 && end > start) {
            try {
                return JSON.parse(candidate.slice(start, end + 1));
            } catch {
                return null;
            }
        }
        return null;
    }
}

function toCleanNumber(val, fallback = 0) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val !== 'string') return fallback;
    const cleaned = val.trim().replace(/[^0-9.,-]/g, '');
    if (!cleaned) return fallback;
    let normalized = cleaned;
    if (cleaned.includes(',') && cleaned.includes('.')) {
        normalized = cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
            ? cleaned.replace(/\./g, '').replace(',', '.')
            : cleaned.replace(/,/g, '');
    } else if (cleaned.includes(',')) {
        normalized = cleaned.replace(',', '.');
    }
    const num = Number(normalized);
    return Number.isFinite(num) ? num : fallback;
}

function normalizeInvoice(raw) {
    const obj = raw && typeof raw === 'object' ? raw : {};
    const currencyRaw = String(obj.currency || 'USD').trim().toUpperCase();
    const currency = currencyRaw === 'BS' || currencyRaw === 'VES' || currencyRaw === 'BS.' ? 'BS' : 'USD';
    const rawItems = Array.isArray(obj.items) ? obj.items : [];

    const items = rawItems
        .map((it) => {
            if (!it || typeof it !== 'object') return null;
            const name = String(it.name || '').trim();
            if (!name) return null;
            const qty = Math.max(0, toCleanNumber(it.qty, 1));
            const unitsPerPackage = Math.max(1, Math.trunc(toCleanNumber(it.unitsPerPackage, 1)) || 1);
            const unitCost = Math.max(0, toCleanNumber(it.unitCost, 0));
            const lineTotal = Math.max(0, toCleanNumber(it.lineTotal, qty * unitCost));
            const confRaw = String(it.confidence || 'medium').toLowerCase();
            const confidence = confRaw === 'high' || confRaw === 'low' ? confRaw : 'medium';
            return {
                name,
                barcode: String(it.barcode || '').trim(),
                qty: qty > 0 ? qty : 1,
                unitsPerPackage,
                unitCost,
                lineTotal,
                confidence,
            };
        })
        .filter(Boolean);

    return {
        supplierName: String(obj.supplierName || '').trim(),
        invoiceNumber: String(obj.invoiceNumber || '').trim(),
        invoiceDate: /^\d{4}-\d{2}-\d{2}$/.test(String(obj.invoiceDate || '').trim())
            ? String(obj.invoiceDate).trim()
            : '',
        currency,
        invoiceTotal: Math.max(0, toCleanNumber(obj.invoiceTotal, 0)),
        items,
    };
}

export default async function handler(req, res) {
    applyCors(res, req);

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        const imageDataUri = req.body?.imageDataUri;
        if (typeof imageDataUri !== 'string' || !/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(imageDataUri)) {
            return res.status(400).json({ error: 'Imagen inválida. Sube una foto JPG, PNG o WEBP.' });
        }
        if (imageDataUri.length > MAX_IMAGE_DATA_URI_CHARS) {
            return res.status(413).json({ error: 'La foto es muy pesada. Intenta con una foto más liviana.' });
        }

        const aiBaseUrl = (process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
        const rawKeys = process.env.AI_API_KEYS || process.env.GROQ_KEYS || '';
        const keysList = rawKeys.split(',').map((k) => k.trim()).filter(Boolean);

        if (keysList.length === 0) {
            return res.status(503).json({ error: 'El lector de facturas con IA no tiene llaves configuradas.' });
        }

        const startIndex = Math.trunc(Math.random() * keysList.length);
        let lastStatus = 503;

        for (const modelId of VISION_MODELS) {
            const payload = JSON.stringify({
                model: modelId,
                temperature: 0.1,
                max_tokens: 2048,
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'text',
                                text: `${INVOICE_SYSTEM_PROMPT}\n\nLee esta factura o nota de entrega de proveedor y devuelve el JSON indicado.`,
                            },
                            {
                                type: 'image_url',
                                image_url: { url: imageDataUri },
                            },
                        ],
                    },
                ],
            });

            let tryNextModel = false;

            for (let attempt = 0; attempt < keysList.length; attempt++) {
                const apiKey = keysList[(startIndex + attempt) % keysList.length];
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), GROQ_TIMEOUT_MS);
                let response;
                try {
                    response = await fetch(`${aiBaseUrl}/chat/completions`, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${apiKey}`,
                            'Content-Type': 'application/json',
                        },
                        body: payload,
                        signal: controller.signal,
                    });
                } catch {
                    clearTimeout(timer);
                    lastStatus = 503;
                    continue;
                }
                clearTimeout(timer);

                if (response.status === 429 || response.status === 401 || response.status === 403 || response.status >= 500) {
                    lastStatus = response.status;
                    continue;
                }

                if (!response.ok) {
                    // Modelo no disponible o deprecado (400/404): pasar al siguiente modelo de visión
                    tryNextModel = true;
                    break;
                }

                const data = await response.json();
                const content = data?.choices?.[0]?.message?.content || '';
                const parsed = extractJson(content);
                if (!parsed) {
                    tryNextModel = true;
                    break;
                }

                return res.status(200).json({
                    success: true,
                    invoice: normalizeInvoice(parsed),
                    model: modelId,
                });
            }

            if (!tryNextModel) break;
        }

        return res.status(lastStatus === 429 ? 429 : 503).json({
            error: 'El servicio de lectura con IA está ocupado en este momento. Intenta de nuevo en unos segundos.',
        });
    } catch {
        return res.status(500).json({ error: 'Error interno al procesar la factura.' });
    }
}
