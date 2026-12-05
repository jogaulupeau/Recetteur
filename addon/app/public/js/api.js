// Les URLs sont calculées depuis l'emplacement de ce module et non depuis la page : elles restent
// valables sous l'ingress de Home Assistant (/api/hassio_ingress/<jeton>/), avec ou sans « / » final.
const BASE = new URL('../api/', import.meta.url);

export class ApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(new URL(path, BASE), {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Serveur injoignable. Vérifiez que l’application est démarrée.', 0);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.erreur || `Erreur ${res.status}`, res.status, data);
  return data;
}

/** Adresse absolue d'une route de l'API (pour un lien de téléchargement). */
export const apiUrl = (p) => new URL(p, BASE).href;

export const api = {
  get: (p) => call('GET', p),
  post: (p, b = {}) => call('POST', p, b),
  put: (p, b) => call('PUT', p, b),
  patch: (p, b) => call('PATCH', p, b),
  /** Envoi binaire (image) : le corps est un Blob, pas du JSON. */
  putRaw: async (p, blob) => {
    let res;
    try {
      res = await fetch(new URL(p, BASE), { method: 'PUT', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
    } catch {
      throw new ApiError('Serveur injoignable. Vérifiez que l’application est démarrée.', 0);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(data?.erreur || `Erreur ${res.status}`, res.status, data);
    return data;
  },
  /** Envoi d'un fichier (sauvegarde) : le corps est un Blob envoyé tel quel, la réponse est du JSON. */
  postRaw: async (p, blob, type) => {
    let res;
    try {
      res = await fetch(new URL(p, BASE), { method: 'POST', headers: { 'Content-Type': type }, body: blob });
    } catch {
      throw new ApiError('Serveur injoignable. Vérifiez que l’application est démarrée.', 0);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(data?.erreur || `Erreur ${res.status}`, res.status, data);
    return data;
  },
  del: (p) => call('DELETE', p),
};
